/** minimal stand-in for the vscode module, so the tests run in plain node. add members here as tests need them. */

import * as fs from 'fs';
import Module = require('module');
import * as path from 'path';

const LANGUAGE_IDS: Record<string, string> = { '.ts': 'typescript', '.yml': 'yaml', '.tf': 'terraform' };

const fileUri = (fsPath: string) => ({ fsPath, path: fsPath, scheme: 'file', toString: () => `file://${fsPath}` });

class Value {
  readonly args: unknown[];
  constructor(...args: unknown[]) {
    this.args = args;
  }
}

class EventEmitter {
  event = () => ({ dispose() {} });
  fire() {}
}

class TreeItem {
  constructor(public label: string, public collapsibleState?: number) {}
}

const stub = {
  EventEmitter,
  MarkdownString: Value,
  Position: Value,
  Range: Value,
  ThemeColor: Value,
  ThemeIcon: Value,
  TreeItem,
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  Uri: { file: fileUri },
  commands: { executeCommand: async () => [] },
  languages: {},
  window: {},
  workspace: {
    getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }),
    openTextDocument: async ({ fsPath }: { fsPath: string }) => {
      const text = fs.readFileSync(fsPath, 'utf8');
      return {
        uri: fileUri(fsPath),
        fileName: fsPath,
        languageId: LANGUAGE_IDS[path.extname(fsPath)] ?? 'plaintext',
        getText: () => text,
      };
    },
  },
};

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = (request, ...rest) => (request === 'vscode' ? stub : load.call(Module, request, ...rest));
