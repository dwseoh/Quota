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
} from "./types";
import { scanWorkspace, createHashMap, getModifiedFiles } from "./scanner";
import { parseFile, bundleContext } from "./ast_parser";
import {
  classifyQuick,
  classifyWithAi,
  createAskAi,
  type AskAi,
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

// code in a request that hasn't been answered yet, so a scan in the meantime doesn't send it again
const unitsBeingAsked = new Set<string>();

// scans and late ai answers both read and rewrite the saved index, so they run one at a time
let lastIndexTask: Promise<unknown> = Promise.resolve();
function afterLastIndexTask<T>(task: () => Promise<T>): Promise<T> {
  const result = lastIndexTask.then(task);
  lastIndexTask = result.catch(() => undefined);
  return result;
}

/**
 * Initialize the parser system
 * @param workspaceRoot - workspace root path
 */
export async function initializeParser(workspaceRoot: string): Promise<void> {
  await initializeStore(workspaceRoot);
}

/**
 * Index entire workspace
 * @param rootPath - workspace root directory
 * @returns complete codespace graph
 */
/**
 * @param onAiRefinementComplete when set, ai fallback runs async after quick index is saved (fast ui).
 *   when omitted, ai fallback is awaited so the returned graph includes llm refinements (e.g. analyzeWorkspace).
 */
export function indexWorkspace(
  rootPath: string,
  onAiRefinementComplete?: () => void,
): Promise<CodespaceGraph> {
  return afterLastIndexTask(() => scanAndIndex(rootPath, onAiRefinementComplete));
}

async function scanAndIndex(
  rootPath: string,
  onAiRefinementComplete?: () => void,
): Promise<CodespaceGraph> {
  const config = vscode.workspace.getConfiguration("quota");
  const maxUnits = Math.max(
    0,
    Math.min(500, config.get<number>("enhancedAiMaxUnits", 40)),
  );
  const useAi =
    config.get<boolean>("enhancedAiClassification", false) && maxUnits > 0;
  const askAi = useAi
    ? createAskAi(
        config.get<string>("aiProvider", "gemini"),
        config.get<string>("aiModel", ""),
        (message) => void vscode.window.showWarningMessage(message),
      )
    : null;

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

    // new units go first and win a shared id, since the ai refines only the first few
    const newIds = new Set(newUnits.map((u) => u.id));
    const unitsToClassify = [
      ...newUnits,
      ...unchangedUnits.filter(
        (u) => !allClassifications[u.id] && !newIds.has(u.id),
      ),
    ];

    // a saved index can hold entries whose unit is already gone
    const unitIds = new Set(allUnits.map((u) => u.id));
    for (const unitId in allClassifications) {
      if (!unitIds.has(unitId)) {
        delete allClassifications[unitId];
      }
    }

    const quickClassifications = classifyQuick(unitsToClassify.map(bundleContext));
    unitsToClassify.forEach((unit, i) => {
      allClassifications[unit.id] = quickClassifications[i];
    });

    const savedAnswers = new Map(
      (previousGraph?.units ?? []).map((unit) => [contentKey(unit), unit.aiAnswer]),
    );
    for (const unit of newUnits) {
      unit.aiAnswer = savedAnswers.get(contentKey(unit));
    }
    applyAiAnswers([...newUnits, ...unchangedUnits], allClassifications);

    if (askAi) {
      const unitsToAsk = [...newUnits, ...unchangedUnits]
        .filter(
          (unit) =>
            needsLlmFallback(allClassifications[unit.id]) &&
            unit.aiAnswer?.checkedBy !== askAi.id &&
            !unitsBeingAsked.has(contentKey(unit)),
        )
        .slice(0, maxUnits);
      if (unitsToAsk.length > 0) {
        if (onAiRefinementComplete) {
          void runAiRefinementAsync(
            rootPath,
            unitsToAsk,
            askAi,
            onAiRefinementComplete,
          );
        } else {
          const answers = await classifyWithAi(unitsToAsk.map(bundleContext), askAi);
          if (answers) {
            saveAiAnswers(allUnits, unitsToAsk.map(contentKey), answers, askAi.id);
            applyAiAnswers([...newUnits, ...unchangedUnits], allClassifications);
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

/** Stays the same when the code only moves within its file, unlike the unit's id. */
function contentKey(unit: CodeUnit): string {
  const { type, name, body, dependencies, manifestPackages, location } = unit;
  return JSON.stringify([location.fileUri, type, name, body, dependencies, manifestPackages]);
}

function saveAiAnswers(
  units: CodeUnit[],
  askedKeys: string[],
  classifications: ApiClassification[],
  checkedBy: string,
): void {
  const byKey = new Map(askedKeys.map((key, i) => [key, classifications[i]]));
  for (const unit of units) {
    const classification = byKey.get(contentKey(unit));
    if (classification) {
      unit.aiAnswer = { checkedBy, classification };
    }
  }
}

function applyAiAnswers(
  units: CodeUnit[],
  classifications: Record<string, ApiClassification>,
): void {
  for (const { id, aiAnswer } of units) {
    const current = classifications[id];
    // units can share an id, and the first clear answer wins
    if (aiAnswer && needsLlmFallback(current) && shouldPreferLlmResult(current, aiAnswer.classification)) {
      classifications[id] = aiAnswer.classification;
    }
  }
}

async function runAiRefinementAsync(
  rootPath: string,
  units: CodeUnit[],
  askAi: AskAi,
  onComplete: () => void,
): Promise<void> {
  const keys = units.map(contentKey);
  keys.forEach((key) => unitsBeingAsked.add(key));
  try {
    const answers = await classifyWithAi(units.map(bundleContext), askAi);
    if (answers) {
      await afterLastIndexTask(async () => {
        const graph = getCachedGraph();
        if (!graph) {
          return;
        }
        saveAiAnswers(graph.units, keys, answers, askAi.id);
        applyAiAnswers(graph.units, graph.classifications);
        await saveIndex(rootPath, graph);
      });
    }
  } catch (e) {
    console.warn("quota: ai refinement failed", e);
  } finally {
    keys.forEach((key) => unitsBeingAsked.delete(key));
    onComplete();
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
    scope?: string; // Limit to specific directory
    forceClean?: boolean; // Remove existing index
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
    await initializeParser(workspaceRoot);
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
