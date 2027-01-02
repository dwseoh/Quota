/**
 * parser.ts - Main Parser Orchestration
 * Coordinates workspace indexing, AST parsing, and LLM classification
 */

import * as vscode from "vscode";
import {
  llm_call,
  CodespaceGraph,
  FileNode,
  CodeUnit,
  ApiClassification,
  ContextBundle,
} from "./types";
import { scanWorkspace, createHashMap, getModifiedFiles } from "./scanner";
import { parseFile, bundleContext } from "./ast_parser";
import {
  initializeGemini,
  batchClassifyApis,
  getGenAI,
  warnIfGeminiKeyMissing,
} from "./intelligence.js";
import { hasLlmCallSite } from "./data/provider_registry";
import {
  initializeStore,
  saveIndex,
  loadIndex,
  saveFileHashes,
  loadFileHashes,
} from "./store";
import { estimate_tokens, calculate_cost } from "./cost_calculator";
import * as fs from "fs";
import * as path from "path";

// Global cache
let cachedGraph: CodespaceGraph | null = null;

/**
 * Initialize the parser system
 * @param workspaceRoot - workspace root path
 * @param apiKey - optional Gemini API key
 */
export async function initializeParser(
  workspaceRoot: string,
  apiKey?: string,
): Promise<void> {
  await initializeStore(workspaceRoot);
  initializeGemini(apiKey);
}

/**
 * Index entire workspace
 * @param rootPath - workspace root directory
 * @returns complete codespace graph
 */
/**
 * @param onGeminiRefinementComplete when set, gemini fallback runs async after quick index is saved (fast ui).
 *   when omitted, gemini fallback is awaited so the returned graph includes llm refinements (e.g. analyzeWorkspace).
 */
export async function indexWorkspace(
  rootPath: string,
  onGeminiRefinementComplete?: () => void,
): Promise<CodespaceGraph> {
  const config = vscode.workspace.getConfiguration("quota");
  const maxUnits = Math.max(
    0,
    Math.min(500, config.get<number>("enhancedAiMaxUnits", 40)),
  );
  const useGemini =
    config.get<boolean>("enhancedAiClassification", false) && maxUnits > 0;
  if (useGemini) {
    warnIfGeminiKeyMissing((message) => {
      void vscode.window.showWarningMessage(message);
    });
  }

  try {
    const previousGraph = await loadIndex(rootPath);
    const previousHashes = await loadFileHashes(rootPath);
    const files = await scanWorkspace(rootPath);
    const currentHashes = createHashMap(files);
    const modifiedFilePaths = getModifiedFiles(currentHashes, previousHashes);

    const currentPaths = new Set(files.map((file) => file.path));
    const modifiedPaths = new Set(modifiedFilePaths);
    const unchangedUnits: CodeUnit[] = [];
    const allClassifications: Record<string, ApiClassification> =
      previousGraph?.classifications || {};

    // unit ids hold only the file's base name, so files in different folders can
    // share one. drop every id a deleted or modified file used, then reclassify
    // the unchanged units left without an entry
    for (const unit of previousGraph?.units || []) {
      const filePath = unit.location.fileUri;
      if (currentPaths.has(filePath) && !modifiedPaths.has(filePath)) {
        unchangedUnits.push(unit);
      } else {
        delete allClassifications[unit.id];
      }
    }

    const newUnits: CodeUnit[] = [];
    for (const filePath of modifiedFilePaths) {
      newUnits.push(...(await parseFile(filePath)));
    }
    const allUnits = [...unchangedUnits, ...newUnits];

    // new units go first and win a shared id, since gemini refines only the first few
    const newIds = new Set(newUnits.map((u) => u.id));
    const unitsToClassify = [
      ...newUnits,
      ...unchangedUnits.filter(
        (u) => !allClassifications[u.id] && !newIds.has(u.id),
      ),
    ];
    const newUnitsToClassify: { unit: CodeUnit; bundle: ContextBundle }[] =
      unitsToClassify.map((unit) => ({ unit, bundle: bundleContext(unit) }));

    // a saved index can hold entries whose unit is already gone
    const unitIds = new Set(allUnits.map((u) => u.id));
    for (const unitId in allClassifications) {
      if (!unitIds.has(unitId)) {
        delete allClassifications[unitId];
      }
    }

    // quick classify new units, then optional gemini fallback (batched, capped)
    if (newUnitsToClassify.length > 0) {
      const bundles = newUnitsToClassify.map((item) => item.bundle);
      const quickClassifications = await batchClassifyApis(bundles, true);
      for (let i = 0; i < newUnitsToClassify.length; i++) {
        allClassifications[newUnitsToClassify[i].unit.id] =
          quickClassifications[i];
      }

      if (useGemini && getGenAI()) {
        const ambiguousIndices: number[] = [];
        for (let i = 0; i < quickClassifications.length; i++) {
          if (needsLlmFallback(quickClassifications[i])) {
            ambiguousIndices.push(i);
          }
        }
        const capped = ambiguousIndices.slice(0, maxUnits);
        if (capped.length > 0) {
          if (onGeminiRefinementComplete) {
            void runGeminiRefinementAsync(
              rootPath,
              newUnitsToClassify,
              capped,
              quickClassifications,
              batchClassifyApis,
              onGeminiRefinementComplete,
            );
          } else {
            const bundlesForLlm = capped.map((i) => bundles[i]);
            const llmResults = await batchClassifyApis(bundlesForLlm, false);
            applyLlmRefinement(
              capped,
              llmResults,
              quickClassifications,
              newUnitsToClassify,
              allClassifications,
            );
          }
        }
      }
    }

    // Build file nodes
    const fileNodes: FileNode[] = files.map((file) => ({
      path: file.path,
      hash: file.hash,
      lastModified: file.lastModified,
      units: allUnits
        .filter((u) => u.location.fileUri === file.path)
        .map((u) => u.id),
    }));

    // Create graph
    const graph: CodespaceGraph = {
      version: "1.0.0",
      timestamp: Date.now(),
      files: fileNodes,
      units: allUnits,
      classifications: allClassifications,
    };

    // Save state
    await saveIndex(rootPath, graph);
    await saveFileHashes(rootPath, currentHashes);

    // Cache for quick access
    cachedGraph = graph;

    return graph;
  } catch (error) {
    throw error;
  }
}

/**
 * Parse LLM calls from a document (backward compatible)
 * @param document - vscode text document to parse
 * @returns array of detected llm calls
 */
export function parse_llm_calls(document: vscode.TextDocument): llm_call[] {
  const calls: llm_call[] = [];

  if (!cachedGraph) {
    return calls;
  }

  // Find units in this document
  const documentUri = document.uri.fsPath;
  const documentUnits = cachedGraph.units.filter(
    (u) => u.location.fileUri === documentUri,
  );

  // Convert classified units to llm_call format
  for (const unit of documentUnits) {
    const classification = cachedGraph.classifications[unit.id];

    if (classification && classification.role === "consumer") {
      const isLlm = classification.category === "llm";
      if (isLlm && !hasLlmCallSite(unit.body, classification.provider, documentUri)) {
        continue;
      }
      const model = isLlm ? extractModelFromCode(unit.body) : null;
      const promptText = isLlm ? extractPromptFromCode(unit.body) : "";
      const tokens = isLlm ? estimate_tokens(promptText) : 0;
      const cost = isLlm ? calculate_cost(model, tokens) : null;

      calls.push({
        line: unit.location.startLine,
        file_path: documentUri,
        provider: classification.provider,
        model,
        prompt_text: promptText,
        estimated_tokens: tokens,
        estimated_cost: cost,
      });
    }
  }

  return calls;
}

/**
 * Extract model name from code
 * @param code - code body
 * @param provider - provider name
 * @returns model name
 */
// extracts the model string from code. returns null if no model string is found.
// no fallback defaults — unknown model means we can't estimate cost.
export function extractModelFromCode(code: string): string | null {
  const patterns = [
    /\bmodel\s*[:=]\s*["'`]([^"'`\n]+)["'`]/,
    /\bmodelName\s*[:=]\s*["'`]([^"'`\n]+)["'`]/, // langchain
    /\bengine\s*[:=]\s*["'`]([^"'`\n]+)["'`]/, // older openai api
    /\bdeployment(?:Name)?\s*[:=]\s*["'`]([^"'`\n]+)["'`]/, // azure openai
  ];
  for (const pattern of patterns) {
    const match = code.match(pattern);
    if (match) {
      return match[1];
    }
  }
  return null;
}

/**
 * Extract prompt text from code
 * @param code - code body
 * @returns prompt text
 */
export function extractPromptFromCode(code: string): string {
  // Look for content or messages
  const contentMatch = code.match(/content\s*[:=]\s*["']([^"']+)["']/);
  if (contentMatch) {
    return contentMatch[1];
  }

  const messagesMatch = code.match(/messages\s*[:=]\s*\[(.*?)\]/s);
  if (messagesMatch) {
    return messagesMatch[1].substring(0, 500);
  }

  return code.substring(0, 500);
}

/**
 * Get cached graph
 * @returns cached codespace graph or null
 */
export function getCachedGraph(): CodespaceGraph | null {
  return cachedGraph;
}

/**
 * Clear cache
 */
export function clearCache(): void {
  cachedGraph = null;
}

function needsLlmFallback(c: ApiClassification): boolean {
  return c.provider === "unknown" && c.category === "other";
}

function shouldPreferLlmResult(
  quick: ApiClassification,
  llm: ApiClassification,
): boolean {
  if (llm.provider !== "unknown" && quick.provider === "unknown") {
    return true;
  }
  if (
    llm.role === "consumer" &&
    quick.role !== "consumer" &&
    llm.category !== "other"
  ) {
    return true;
  }
  if (llm.confidence > quick.confidence && llm.confidence >= 0.35) {
    return true;
  }
  return false;
}

function applyLlmRefinement(
  cappedIndices: number[],
  llmResults: ApiClassification[],
  quickClassifications: ApiClassification[],
  newUnitsToClassify: { unit: CodeUnit; bundle: ContextBundle }[],
  allClassifications: Record<string, ApiClassification>,
): void {
  for (let j = 0; j < cappedIndices.length; j++) {
    const i = cappedIndices[j];
    const quick = quickClassifications[i];
    const llm = llmResults[j];
    if (shouldPreferLlmResult(quick, llm)) {
      allClassifications[newUnitsToClassify[i].unit.id] = llm;
    }
  }
}

async function runGeminiRefinementAsync(
  rootPath: string,
  newUnitsToClassify: { unit: CodeUnit; bundle: ContextBundle }[],
  cappedIndices: number[],
  quickClassifications: ApiClassification[],
  batchClassifyApisFn: (
    bundles: ContextBundle[],
    useQuickDetection: boolean,
  ) => Promise<ApiClassification[]>,
  onComplete?: () => void,
): Promise<void> {
  try {
    const bundlesForLlm = cappedIndices.map(
      (i) => newUnitsToClassify[i].bundle,
    );
    const llmResults = await batchClassifyApisFn(bundlesForLlm, false);
    const g = getCachedGraph();
    if (!g) {
      onComplete?.();
      return;
    }
    for (let j = 0; j < cappedIndices.length; j++) {
      const i = cappedIndices[j];
      const quick = quickClassifications[i];
      const llm = llmResults[j];
      if (shouldPreferLlmResult(quick, llm)) {
        g.classifications[newUnitsToClassify[i].unit.id] = llm;
      }
    }
    await saveIndex(rootPath, g);
    cachedGraph = g;
  } catch (e) {
    console.warn("quota: gemini refinement failed", e);
  } finally {
    onComplete?.();
  }
}

/**
 * Main function to analyze workspace - Simple API for extension use
 *
 * @param workspaceRoot - Root directory of workspace
 * @param options - Configuration options
 * @returns Analysis results with detected APIs
 *
 * @example
 * ```typescript
 * const results = await analyzeWorkspace('/path/to/workspace', {
 *   useGemini: true,
 *   scope: 'src/',
 *   forceClean: false,
 *   onProgress: (message) => console.log(message)
 * });
 *
 * console.log(`Found ${results.totalApis} paid APIs`);
 * console.log(`Categories:`, results.byCategory);
 * ```
 */
export async function analyzeWorkspace(
  workspaceRoot: string,
  options: {
    useGemini?: boolean; // Use Gemini classification (default: true for quick detection)
    scope?: string; // Limit to specific directory
    forceClean?: boolean; // Remove existing index
    geminiApiKey?: string; // Gemini API key (optional, reads from env)
    onProgress?: (message: string) => void; // Progress callback
  } = {},
): Promise<{
  success: boolean;
  graph: CodespaceGraph;
  stats: {
    filesIndexed: number;
    codeUnits: number;
    classifications: number;
    totalApis: number;
    byCategory: Record<string, number>;
    byProvider: Record<string, number>;
  };
  sampleDetections: Array<{
    name: string;
    file: string;
    line: number;
    provider: string;
    category: string;
    confidence: number;
  }>;
  duration: number;
  error?: string;
}> {
  const startTime = Date.now();
  const progress = options.onProgress || (() => {});

  try {
    // Clean index if requested
    if (options.forceClean) {
      progress("Cleaning existing index...");
      const analyticsDir = path.join(workspaceRoot, ".delta-analytics-config");
      if (fs.existsSync(analyticsDir)) {
        fs.rmSync(analyticsDir, { recursive: true, force: true });
        progress("Removed .delta-analytics-config/");
      }
    }

    // Initialize parser
    progress("Initializing parser...");
    await initializeParser(workspaceRoot, options.geminiApiKey);
    progress("Parser initialized");

    // Index workspace
    progress("Starting workspace indexing...");
    const graph = await indexWorkspace(workspaceRoot);
    progress("Indexing complete");

    // Calculate statistics
    const stats = {
      filesIndexed: graph.files.length,
      codeUnits: graph.units.length,
      classifications: Object.keys(graph.classifications).length,
      totalApis: 0,
      byCategory: {} as Record<string, number>,
      byProvider: {} as Record<string, number>,
    };

    // Analyze classifications
    for (const [unitId, classification] of Object.entries(
      graph.classifications,
    )) {
      if (
        classification.role === "consumer" &&
        classification.category !== "other"
      ) {
        stats.totalApis++;

        // Count by category
        if (!stats.byCategory[classification.category]) {
          stats.byCategory[classification.category] = 0;
        }
        stats.byCategory[classification.category]++;

        // Count by provider
        if (!stats.byProvider[classification.provider]) {
          stats.byProvider[classification.provider] = 0;
        }
        stats.byProvider[classification.provider]++;
      }
    }

    // Get sample detections
    const sampleDetections = graph.units
      .filter((u) => {
        const c = graph.classifications[u.id];
        return c && c.role === "consumer" && c.category !== "other";
      })
      .slice(0, 10)
      .map((u) => {
        const c = graph.classifications[u.id];
        return {
          name: u.name,
          file: path.basename(u.location.fileUri),
          line: u.location.startLine,
          provider: c.provider,
          category: c.category,
          confidence: c.confidence,
        };
      });

    const duration = (Date.now() - startTime) / 1000;
    progress(`Analysis complete in ${duration.toFixed(2)}s`);

    return {
      success: true,
      graph,
      stats,
      sampleDetections,
      duration,
    };
  } catch (error) {
    const duration = (Date.now() - startTime) / 1000;
    return {
      success: false,
      graph: {
        version: "1.0.0",
        timestamp: Date.now(),
        files: [],
        units: [],
        classifications: {},
      },
      stats: {
        filesIndexed: 0,
        codeUnits: 0,
        classifications: 0,
        totalApis: 0,
        byCategory: {},
        byProvider: {},
      },
      sampleDetections: [],
      duration,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
