import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const CLIENT = path.join(__dirname, '../intelligence/gemini_client.js');
const NODE_MODULES = path.join(__dirname, '../../node_modules');

const SCRIPT = `
const client = require(process.argv[1]);
const warnings = [];
client.initializeGemini();
client.warnIfGeminiKeyMissing(m => warnings.push(m));
client.warnIfGeminiKeyMissing(m => warnings.push(m));
process.stdout.write('\\n' + JSON.stringify({ found: client.getGenAI() !== null, warnings }));
`;

// runs a copy of the client in its own folder, so a developer's real .env is never read or changed
suite('gemini key', () => {
    let extension: string;
    setup(() => {
        extension = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'quota-key-')));
        fs.mkdirSync(path.join(extension, 'out/intelligence'), { recursive: true });
        fs.copyFileSync(CLIENT, path.join(extension, 'out/intelligence/gemini_client.js'));
    });
    teardown(() => { fs.rmSync(extension, { recursive: true, force: true }); });

    const start = (): { found: boolean; warnings: string[] } => {
        const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: NODE_MODULES, ELECTRON_RUN_AS_NODE: '1' };
        delete env.GEMINI_API_KEY;
        const client = path.join(extension, 'out/intelligence/gemini_client.js');
        const output = execFileSync(process.execPath, ['-e', SCRIPT, client], { cwd: path.parse(extension).root, env, encoding: 'utf8' });
        return JSON.parse(output.trim().split('\n').pop() ?? '');
    };

    test('is found in the extension folder when started from another folder', () => {
        fs.writeFileSync(path.join(extension, '.env'), 'GEMINI_API_KEY=test-key\n');
        assert.deepStrictEqual(start(), { found: true, warnings: [] });
    });

    test('warns once and says where to put the key when it is missing', () => {
        const { found, warnings } = start();
        assert.strictEqual(found, false);
        assert.strictEqual(warnings.length, 1);
        assert.ok(warnings[0].includes(path.join(extension, '.env')), warnings[0]);
    });
});
