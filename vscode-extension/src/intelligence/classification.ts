import { ContextBundle, ApiClassification } from '../types';
import {
  extractPackageFromImport,
  hasKnownLlmCall,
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

/** Returns null when the request failed, so no model has looked at the code. */
export async function classifyWithAi(bundles: ContextBundle[], askAi: AskAi): Promise<ApiClassification[] | null> {
  const allPatterns = bundles.map((bundle, idx) => ({
    index: idx,
    patterns: extractApiPatterns(bundle)
  }));
  return askAi.ask(
    buildBatchClassificationPrompt(allPatterns),
    reply => parseBatchResponse(reply, bundles.length),
    bundles.map(() => ({ ...UNKNOWN }))
  );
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
  // models often wrap the array in a code fence or a sentence, which can hold brackets of its own
  const array = response.match(/\[\s*(\{[\s\S]*\}\s*)?\]/);
  if (!array) {
    throw new Error('Response has no array of units');
  }
  const parsed: ({ unit: number } & Partial<ApiClassification>)[] = JSON.parse(array[0]);

  return Array.from({ length: expectedCount }, (_, i) => {
    const item = parsed.find(p => p.unit === i);
    return {
      role: item?.role || UNKNOWN.role,
      category: item?.category || UNKNOWN.category,
      provider: item?.provider || UNKNOWN.provider,
      confidence: item?.confidence || UNKNOWN.confidence
    };
  });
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

function detectFromImportStatements(lines: string[], code: string, filePath: string): ProviderInfo | null {
  const imported = lines
    .map(extractPackageFromImport)
    .map(pkg => pkg ? lookupProvider(pkg) : null)
    .filter(info => info !== null);

  return imported.find(info => info.category === 'llm' && hasKnownLlmCall(code, info.provider))
    ?? imported.find(info => info.category !== 'llm' || hasLlmCallSite(code, info.provider, filePath))
    ?? imported[0]
    ?? null;
}

export function detectProvidersQuick(bundle: ContextBundle): ApiClassification | null {
  const importLines = bundle.imports.split('\n').filter(l => l.trim());
  const info = usesBarePackageNames(bundle.location.fileUri)
    ? detectFromBarePackages(importLines, bundle)
    : detectFromImportStatements(importLines, bundle.code, bundle.location.fileUri);

  return info && {
    role: 'consumer',
    category: info.category,
    provider: info.provider,
    confidence: 0.9,
  };
}
