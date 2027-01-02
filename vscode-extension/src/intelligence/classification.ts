import { ContextBundle, ApiClassification } from '../types';
import {
  extractPackageFromImport,
  hasLlmCallSite,
  hasManifestCallSite,
  lookupBarePackage,
  lookupProvider,
  ProviderInfo,
  usesBarePackageNames,
} from '../data/provider_registry';
import { AskAi } from './ai_client';

function listDependencies(bundle: ContextBundle): string[] {
  const imports = bundle.imports.split('\n').filter(i => i.trim());
  return [...imports, ...(bundle.manifestPackages ?? [])];
}

export function extractApiPatterns(bundle: ContextBundle): {
  imports: string[];
  apiCalls: string[];
  keywords: string[];
} {
  const patterns = {
    imports: [] as string[],
    apiCalls: [] as string[],
    keywords: [] as string[]
  };

  patterns.imports = listDependencies(bundle);

  const apiCallPatterns = [
    /(\w+)\.(\w+)\([^)]*\)/g,
    /await\s+(\w+)\([^)]*\)/g,
    /fetch\s*\([^)]*\)/g,
    /axios\.\w+\([^)]*\)/g,
    /client\.\w+\([^)]*\)/g,
    /api\.\w+\([^)]*\)/g,
    /new\s+(\w+)\([^)]*\)/g
  ];

  for (const pattern of apiCallPatterns) {
    const matches = bundle.code.match(pattern);
    if (matches) {
      patterns.apiCalls.push(...matches.slice(0, 10));
    }
  }

  const keywordPatterns = [
    /\b(api|client|service|provider|sdk)\b/gi,
    /\b(http|https|request|response)\b/gi,
    /\b(auth|token|key|secret)\b/gi,
    /\b(database|db|query|collection)\b/gi,
    /\b(payment|charge|subscription)\b/gi
  ];

  for (const pattern of keywordPatterns) {
    const matches = bundle.code.match(pattern);
    if (matches) {
      patterns.keywords.push(...new Set(matches.map(m => m.toLowerCase())));
    }
  }

  return patterns;
}

const UNKNOWN: ApiClassification = { role: 'none', category: 'other', provider: 'unknown', confidence: 0 };

export function classifyQuick(bundles: ContextBundle[]): ApiClassification[] {
  return bundles.map(bundle => detectProvidersQuick(bundle) ?? { ...UNKNOWN });
}

export async function classifyWithAi(bundles: ContextBundle[], askAi: AskAi): Promise<ApiClassification[]> {
  const allPatterns = bundles.map((bundle, idx) => ({
    index: idx,
    patterns: extractApiPatterns(bundle)
  }));
  const response = await askAi(buildBatchClassificationPrompt(allPatterns));
  return response === null ? bundles.map(() => ({ ...UNKNOWN })) : parseBatchResponse(response, bundles.length);
}

function buildBatchClassificationPrompt(
  patterns: Array<{ index: number; patterns: ReturnType<typeof extractApiPatterns> }>
): string {
  const unitsData = patterns.map(p => `
Unit ${p.index}:
Imports: ${p.patterns.imports.slice(0, 5).join(', ')}
API Calls: ${p.patterns.apiCalls.slice(0, 5).join(', ')}
Keywords: ${p.patterns.keywords.slice(0, 10).join(', ')}
`).join('\n');

  return `Analyze these code units and identify if they use paid APIs or services.

${unitsData}

For each unit, determine:
1. Is it a "consumer" (calls external APIs), "provider" (defines endpoints), or "none"
2. Category: "llm", "payment", "database", "cloud", "analytics", "email", "storage", "other"
3. Specific provider name (e.g., "openai", "stripe", "aws", "mongodb")
4. Is it a PAID service? (true/false)
5. Confidence (0-1)

Return ONLY a JSON array (no markdown):
[
  {
    "unit": 0,
    "role": "consumer",
    "category": "llm",
    "provider": "openai",
    "isPaid": true,
    "confidence": 0.95
  },
  ...
]`;
}

function parseBatchResponse(
  response: string,
  expectedCount: number
): ApiClassification[] {
  try {
    let cleaned = response.trim();
    if (cleaned.startsWith('```json')) {
      cleaned = cleaned.replace(/```json\n?/g, '').replace(/```\n?/g, '');
    } else if (cleaned.startsWith('```')) {
      cleaned = cleaned.replace(/```\n?/g, '');
    }

    const parsed = JSON.parse(cleaned);

    if (!Array.isArray(parsed)) {
      throw new Error('Response is not an array');
    }

    const results: ApiClassification[] = [];
    for (let i = 0; i < expectedCount; i++) {
      const item = parsed.find((p: { unit: number }) => p.unit === i);

      if (item) {
        results.push({
          role: item.role || 'none',
          category: item.category || 'other',
          provider: item.provider || 'unknown',
          confidence: item.confidence || 0
        });
      } else {
        results.push({
          role: 'none',
          category: 'other',
          provider: 'unknown',
          confidence: 0
        });
      }
    }

    return results;

  } catch {
    return Array(expectedCount).fill({
      role: 'none',
      category: 'other',
      provider: 'unknown',
      confidence: 0
    });
  }
}

function detectFromBarePackages(packages: string[], bundle: ContextBundle): ProviderInfo | null {
  const filePath = bundle.location.fileUri;
  const lookupAll = (names: string[]) =>
    names.map(name => lookupBarePackage(name, filePath)).filter(info => info !== null);
  const isCalled = (info: ProviderInfo) =>
    info.category === 'llm' && hasLlmCallSite(bundle.code, info.provider, filePath);

  const imported = lookupAll(packages);
  const fromManifest = lookupAll(bundle.manifestPackages ?? []);

  return imported.find(isCalled)
    ?? fromManifest.find(info => hasManifestCallSite(bundle.code, info.provider, filePath))
    ?? imported.find(info => info.category !== 'llm')
    ?? imported[0]
    ?? null;
}

function detectFromImportStatements(lines: string[]): ProviderInfo | null {
  for (const line of lines) {
    const pkg = extractPackageFromImport(line);
    const info = pkg ? lookupProvider(pkg) : null;
    if (info) {
      return info;
    }
  }
  return null;
}

export function detectProvidersQuick(bundle: ContextBundle): ApiClassification | null {
  const importLines = bundle.imports.split('\n').filter(l => l.trim());
  const info = usesBarePackageNames(bundle.location.fileUri)
    ? detectFromBarePackages(importLines, bundle)
    : detectFromImportStatements(importLines);

  return info && {
    role: 'consumer',
    category: info.category,
    provider: info.provider,
    confidence: 0.9,
  };
}
