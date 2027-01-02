/**
 * shared types for cost tracking
 * this file is the foundation for parallel work - all team members need this
 */

export interface llm_call {
  line: number;
  file_path?: string;
  provider: string;
  model: string | null;    // null if no model string found in code
  prompt_text: string;
  estimated_tokens: number;
  estimated_cost: number | null;  // null if model is unknown or not in pricing table
}

export interface cost_breakdown {
  input_tokens: number;
  output_tokens: number;
  input_cost: number;
  output_cost: number;
  total_cost: number;
}

export interface pricing_info {
  input: number; // per 1k tokens
  output: number; // per 1k tokens
}

export type pricing_table = Record<string, pricing_info>;

// --- Advanced Parser Types ---

export interface LocationMetadata {
  fileUri: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface CodeUnit {
  id: string;              // unique identifier (file:line:name)
  type: 'function' | 'class' | 'method';
  name: string;
  body: string;            // source code
  dependencies: string[];  // import statements
  manifestPackages?: string[]; // from pom.xml, build.gradle or .csproj
  location: LocationMetadata;
  aiAnswer?: AiAnswer;     // kept even when the code stayed unclear, so it isn't sent again
}

export interface AiAnswer {
  checkedBy: string;       // provider and model
  classification: ApiClassification;
}

export interface ContextBundle {
  code: string;            // function body
  imports: string;         // relevant dependencies
  manifestPackages?: string[];
  location: LocationMetadata;
}

export interface ApiClassification {
  role: 'consumer' | 'provider' | 'none';
  category: 'llm' | 'payment' | 'database' | 'communication' | 'cloud' | 'search' | 'auth' | 'monitoring' | 'maps' | 'other';
  provider: string;
  confidence: number;
}

export interface FileEntry {
  path: string;
  hash: string;
  lastModified: number;
}

export interface FileNode {
  path: string;
  hash: string;
  lastModified: number;
  units: string[];         // IDs of CodeUnits in this file
}

export interface CodespaceGraph {
  version: string;         // schema version
  timestamp: number;       // last update time
  files: FileNode[];
  units: CodeUnit[];
  classifications: Record<string, ApiClassification>;
}
