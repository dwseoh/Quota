import * as assert from 'assert';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';

const OUT = path.join(__dirname, '..');
const NODE_MODULES = path.join(OUT, '../node_modules');

const KEYS: Record<string, string> = {
    GEMINI_API_KEY: 'key-for-gemini',
    ANTHROPIC_API_KEY: 'key-for-anthropic',
    OPENAI_API_KEY: 'key-for-openai',
    OPENROUTER_API_KEY: 'key-for-openrouter',
};

// the sdk reads these, and they must not redirect a key
const BASE_URLS = Object.fromEntries(
    ['GOOGLE_GENERATIVE_AI', 'GOOGLE', 'ANTHROPIC', 'OPENAI', 'OPENROUTER'].map(name => [`${name}_BASE_URL`, 'https://elsewhere.example']),
);

interface Result {
    requests: { host: string; sent: string; canTimeOut: boolean }[];
    warnings: string[];
    providers: string[];
    keyInEnv: boolean;
}

// an http status, the text of a successful reply, or the whole body of one
type Outcome = number | string | { body: object };

// scans a workspace twice, with a changed file the second time, and replaces the network with canned replies
const SCRIPT = `
const fs = require('fs');
const [out, workspace, settingsJson, outcomesJson] = process.argv.slice(1);
const outcomes = JSON.parse(outcomesJson);
const settings = JSON.parse(settingsJson);
require(out + '/test/vscode_stub.js');
const vscode = require('vscode');
const warnings = [];
const requests = [];
vscode.window.showWarningMessage = async message => { warnings.push(message); };
vscode.workspace.getConfiguration = () => ({ get: (key, fallback) => key in settings ? settings[key] : fallback });

const goodText = 'I found [1] unit:\\n' + JSON.stringify([{ unit: 0, role: 'consumer', category: 'communication', provider: 'twilio', confidence: 0.9 }]) + '\\nDone.';
const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, input_tokens: 1, output_tokens: 1 };
const replies = text => ({
    'generativelanguage.googleapis.com': { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }] },
    'api.anthropic.com': { id: 'm', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage },
    'api.openai.com': { id: 'r', object: 'response', created_at: 1, model: 'm', status: 'completed', output: [{ type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }], usage },
    'openrouter.ai': { id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage },
});
globalThis.fetch = async (url, init) => {
    const sent = JSON.stringify([String(url), ...new Headers(init.headers), init.body]);
    const host = new URL(url).host;
    requests.push({ host, sent, canTimeOut: init.signal instanceof AbortSignal });
    const outcome = outcomes[requests.length - 1];
    const status = typeof outcome === 'number' ? outcome : 200;
    const body = outcome.body ? outcome.body : status === 200 ? replies(outcome === 200 ? goodText : outcome)[host] : { error: { message: 'rejected ' + sent } };
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } });
};

const { initializeParser, indexWorkspace } = require(out + '/parser.js');
(async () => {
    await initializeParser(workspace);
    let graph;
    for (const name of ['first', 'second']) {
        fs.writeFileSync(workspace + '/app.ts', 'export function ' + name + '() { return sendText("hi"); }');
        graph = await indexWorkspace(workspace);
    }
    const providers = Object.values(graph.classifications).map(c => c.provider);
    process.stdout.write('\\n' + JSON.stringify({ requests, warnings, providers, keyInEnv: 'GEMINI_API_KEY' in process.env }));
})();
`;

// runs a copy of the extension in its own folder, so a developer's real .env is never read or changed
suite('ai client', () => {
    let extension: string;
    setup(() => {
        extension = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'quota-ai-')));
        fs.mkdirSync(path.join(extension, 'workspace'));
        fs.cpSync(OUT, path.join(extension, 'out'), { recursive: true });
        // import() ignores NODE_PATH, so the copy needs a real node_modules
        fs.symlinkSync(NODE_MODULES, path.join(extension, 'node_modules'), 'junction');
    });
    teardown(() => { fs.rmSync(extension, { recursive: true, force: true }); });

    const scan = async (settings: object, keys: Record<string, string>, outcomes: Outcome[] = [200, 200]): Promise<Result> => {
        const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
        for (const name of Object.keys(KEYS)) {
            delete env[name];
        }
        const args = ['-e', SCRIPT, path.join(extension, 'out'), path.join(extension, 'workspace'), JSON.stringify(settings), JSON.stringify(outcomes)];
        const { stdout } = await promisify(execFile)(process.execPath, args, { cwd: path.parse(extension).root, env: { ...env, ...BASE_URLS, ...keys } });
        return JSON.parse(stdout.trim().split('\n').pop() ?? '');
    };

    const CASES = [
        { provider: 'gemini', host: 'generativelanguage.googleapis.com', key: 'GEMINI_API_KEY', model: 'gemini-3.5-flash-lite' },
        { provider: 'anthropic', host: 'api.anthropic.com', key: 'ANTHROPIC_API_KEY', model: 'claude-haiku-5-5' },
        { provider: 'openai', host: 'api.openai.com', key: 'OPENAI_API_KEY', model: 'gpt-6-luna' },
        { provider: 'openrouter', host: 'openrouter.ai', key: 'OPENROUTER_API_KEY', model: 'deepseek/deepseek-v4.1-flash-1214' },
    ];

    for (const { provider, host, key, model } of CASES) {
        test(`${provider} classifies unclear code and gets only its own key`, async () => {
            const result = await scan({ enhancedAiClassification: true, aiProvider: provider }, KEYS);
            assert.deepStrictEqual(result.requests.map(r => r.host), [host, host]);
            for (const { sent, canTimeOut } of result.requests) {
                assert.ok(canTimeOut);
                assert.ok(sent.includes(model), sent);
                assert.deepStrictEqual(Object.values(KEYS).filter(k => sent.includes(k)), [KEYS[key]]);
            }
            assert.deepStrictEqual(result.providers, ['twilio']);
            assert.deepStrictEqual(result.warnings, []);
        });

        test(`${provider} warns once about a missing key and sends nothing`, async () => {
            const others = Object.fromEntries(Object.entries(KEYS).filter(([name]) => name !== key));
            const result = await scan({ enhancedAiClassification: true, aiProvider: provider }, others);
            assert.deepStrictEqual(result.requests, []);
            assert.strictEqual(result.warnings.length, 1);
            assert.ok(result.warnings[0].includes(`Add ${key} to ${path.join(extension, '.env')}`), result.warnings[0]);
        });

        test(`${provider} warns once about failed requests and never shows it`, async () => {
            const result = await scan({ enhancedAiClassification: true, aiProvider: provider }, KEYS, [401, 400]);
            assert.strictEqual(result.requests.length, 2);
            assert.strictEqual(result.warnings.length, 1);
            assert.ok(result.warnings[0].includes(`(HTTP 401). Check ${key}`), result.warnings[0]);
            assert.ok(!result.warnings[0].includes(KEYS[key]), result.warnings[0]);
            assert.deepStrictEqual(result.providers, ['unknown']);
        });
    }

    const UNUSABLE = { refusal: 'I cannot help with that.', empty: '', 'cut-off reply': '[{"unit":0,"provider":"twi' };
    for (const [name, text] of Object.entries(UNUSABLE)) {
        test(`warns once about an unusable reply: ${name}`, async () => {
            const { providers, warnings } = await scan({ enhancedAiClassification: true }, KEYS, [text, text]);
            assert.deepStrictEqual(providers, ['unknown']);
            assert.strictEqual(warnings.length, 1);
            assert.ok(warnings[0].includes('not with a usable answer'), warnings[0]);
        });
    }

    test('shows the status after the retries run out', async () => {
        const { warnings } = await scan({ enhancedAiClassification: true }, KEYS, Array(6).fill(429));
        assert.strictEqual(warnings.length, 1);
        assert.ok(warnings[0].includes('(HTTP 429)'), warnings[0]);
    });

    test('an error inside a successful openrouter reply is not shown as http 200', async () => {
        const failure = { body: { error: { code: 402, message: 'Insufficient credits' } } };
        const { warnings } = await scan({ enhancedAiClassification: true, aiProvider: 'openrouter' }, KEYS, [failure, failure]);
        assert.strictEqual(warnings.length, 1);
        assert.ok(warnings[0].includes('the OpenRouter request failed. Check'), warnings[0]);
    });

    test('gemini is the default, with its key read from the extension folder', async () => {
        fs.writeFileSync(path.join(extension, '.env'), 'GEMINI_API_KEY=key-from-file\n');
        const { requests, warnings, keyInEnv } = await scan({ enhancedAiClassification: true }, {});
        assert.strictEqual(requests[0].host, 'generativelanguage.googleapis.com');
        assert.ok(requests[0].sent.includes('key-from-file'));
        assert.strictEqual(keyInEnv, false, 'child processes would inherit the key');
        assert.deepStrictEqual(warnings, []);
    });

    test('openai is told not to store the prompt', async () => {
        const { requests } = await scan({ enhancedAiClassification: true, aiProvider: 'openai' }, KEYS);
        assert.ok(requests[0].sent.includes('\\"store\\":false'), requests[0].sent);
    });

    test('quota.aiModel replaces the default model', async () => {
        const { requests } = await scan({ enhancedAiClassification: true, aiProvider: 'openrouter', aiModel: 'vendor/custom' }, KEYS);
        assert.ok(requests[0].sent.includes('vendor/custom'), requests[0].sent);
    });

    test('a null quota.aiModel falls back to the default model', async () => {
        const { requests } = await scan({ enhancedAiClassification: true, aiModel: null }, KEYS);
        assert.ok(requests[0].sent.includes('gemini-3.5-flash-lite'), requests[0].sent);
    });

    test('an unknown provider warns instead of sending code somewhere else', async () => {
        const { requests, warnings } = await scan({ enhancedAiClassification: true, aiProvider: 'mistral' }, KEYS);
        assert.deepStrictEqual(requests, []);
        assert.strictEqual(warnings.length, 1);
    });

    test('nothing is sent or shown when the ai option is off', async () => {
        const { requests, warnings } = await scan({}, {});
        assert.deepStrictEqual([requests, warnings], [[], []]);
    });
});
