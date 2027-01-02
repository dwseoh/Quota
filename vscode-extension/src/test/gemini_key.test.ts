import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const OUT = path.join(__dirname, '..');
const NODE_MODULES = path.join(OUT, '../node_modules');

// indexes an empty workspace twice, as on startup and then after a save
const SCRIPT = `
const [out, workspace, aiOption] = process.argv.slice(1);
require(out + '/test/vscode_stub.js');
const vscode = require('vscode');
const warnings = [];
vscode.window.showWarningMessage = async message => { warnings.push(message); };
vscode.workspace.getConfiguration = () => ({ get: (key, fallback) => key === 'enhancedAiClassification' ? aiOption === 'on' : fallback });
const { initializeParser, indexWorkspace } = require(out + '/parser.js');
const { getGenAI } = require(out + '/intelligence.js');
(async () => {
    await initializeParser(workspace);
    await indexWorkspace(workspace);
    await indexWorkspace(workspace);
    process.stdout.write('\\n' + JSON.stringify({ found: getGenAI() !== null, warnings }));
})();
`;

// runs a copy of the extension in its own folder, so a developer's real .env is never read or changed
suite('gemini key', () => {
    let extension: string;
    let workspace: string;
    setup(() => {
        extension = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'quota-key-')));
        workspace = path.join(extension, 'workspace');
        fs.mkdirSync(workspace);
        fs.cpSync(OUT, path.join(extension, 'out'), { recursive: true });
    });
    teardown(() => { fs.rmSync(extension, { recursive: true, force: true }); });

    const start = (aiOption: 'on' | 'off'): { found: boolean; warnings: string[] } => {
        const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: NODE_MODULES, ELECTRON_RUN_AS_NODE: '1' };
        delete env.GEMINI_API_KEY;
        const args = ['-e', SCRIPT, path.join(extension, 'out'), workspace, aiOption];
        const output = execFileSync(process.execPath, args, { cwd: path.parse(extension).root, env, encoding: 'utf8' });
        return JSON.parse(output.trim().split('\n').pop() ?? '');
    };

    test('is found in the extension folder when started from another folder', () => {
        fs.writeFileSync(path.join(extension, '.env'), 'GEMINI_API_KEY=test-key\n');
        assert.deepStrictEqual(start('on'), { found: true, warnings: [] });
    });

    test('warns once and says where to put the key when it is missing', () => {
        const { found, warnings } = start('on');
        assert.strictEqual(found, false);
        assert.strictEqual(warnings.length, 1);
        assert.ok(warnings[0].includes(path.join(extension, '.env')), warnings[0]);
    });

    test('does not warn when the ai option is off', () => {
        assert.deepStrictEqual(start('off').warnings, []);
    });
});
