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
    requestsPerStep: number[];
    warnings: string[];
    providers: string[];
    keyInEnv: boolean;
}

// an http status, the text of a successful reply, or the whole body of one
type Outcome = number | string | { body: object };

interface Step {
    settings: object;
    files?: Record<string, string>;
    // ask the ai without waiting for it, like the extension does. replies arrive after the last step
    background?: boolean;
    // how many scans to start at once
    overlapping?: number;
}

// runs a scan per step and replaces the network with canned replies, one outcome per request
const SCRIPT = `
const fs = require('fs');
const [out, workspace, stepsJson, outcomesJson] = process.argv.slice(1);
const outcomes = JSON.parse(outcomesJson);
const steps = JSON.parse(stepsJson);
let settings = {};
require(out + '/test/vscode_stub.js');
const vscode = require('vscode');
const warnings = [];
const requests = [];
let releaseReplies;
const lastStepDone = new Promise(resolve => { releaseReplies = resolve; });
let holdReplies = false;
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
    if (holdReplies) { await lastStepDone; }
    const status = typeof outcome === 'number' ? outcome : 200;
    const body = outcome.body ? outcome.body : status === 200 ? replies(outcome === 200 ? goodText : outcome)[host] : { error: { message: 'rejected ' + sent } };
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } });
};

const { initializeParser, indexWorkspace } = require(out + '/parser.js');
(async () => {
    await initializeParser(workspace);
    const requestsPerStep = [];
    const pending = [];
    for (const step of steps) {
        settings = step.settings;
        for (const [name, code] of Object.entries(step.files ?? {})) {
            fs.writeFileSync(workspace + '/' + name, code);
        }
        const before = requests.length;
        if (step.background) {
            holdReplies = true;
            let done;
            const answered = new Promise(resolve => { done = resolve; });
            await indexWorkspace(workspace, done);
            // the sdk loads and builds the request first
            await new Promise(resolve => setTimeout(resolve, 1500));
            if (requests.length > before) { pending.push(answered); }
        } else {
            await Promise.all(Array.from({ length: step.overlapping ?? 1 }, () => indexWorkspace(workspace)));
        }
        requestsPerStep.push(requests.length - before);
    }
    releaseReplies();
    await Promise.all(pending);
    const graph = JSON.parse(fs.readFileSync(workspace + '/.delta-analytics-config/index.json', 'utf8'));
    const providers = Object.values(graph.classifications).map(c => c.provider);
    process.stdout.write('\\n' + JSON.stringify({ requests, requestsPerStep, warnings, providers, keyInEnv: 'GEMINI_API_KEY' in process.env }));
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

    const unclear = (name: string) => `export function ${name}() { return sendText("hi"); }`;

    // two scans, with a changed file the second time
    const scan = (settings: object, keys: Record<string, string>, outcomes?: Outcome[]) =>
        runSteps(['first', 'second'].map(name => ({ settings, files: { 'app.ts': unclear(name) } })), keys, outcomes);

    const runSteps = async (steps: Step[], keys = KEYS, outcomes: Outcome[] = [200, 200]): Promise<Result> => {
        const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
        for (const name of Object.keys(KEYS)) {
            delete env[name];
        }
        const args = ['-e', SCRIPT, path.join(extension, 'out'), path.join(extension, 'workspace'), JSON.stringify(steps), JSON.stringify(outcomes)];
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

    const ON = { enhancedAiClassification: true };
    const STAYS_UNCLEAR = '[]';

    test('sends unclear code from unchanged files once the ai option is turned on, then never again', async () => {
        const { requestsPerStep, providers } = await runSteps(
            [{ settings: {}, files: { 'app.ts': unclear('first') } }, { settings: ON }, { settings: ON }],
            KEYS, [STAYS_UNCLEAR],
        );
        assert.deepStrictEqual(requestsPerStep, [0, 1, 0]);
        assert.deepStrictEqual(providers, ['unknown']);
    });

    test('sends unchanged code again after a failed request', async () => {
        const { requestsPerStep, providers } = await runSteps(
            [{ settings: ON, files: { 'app.ts': unclear('first') } }, { settings: ON }, { settings: ON }],
            KEYS, [401, 200],
        );
        assert.deepStrictEqual(requestsPerStep, [1, 1, 0]);
        assert.deepStrictEqual(providers, ['twilio']);
    });

    test('an unusable reply is not paid for twice, but another model gets the code', async () => {
        const { requestsPerStep } = await runSteps(
            [{ settings: ON, files: { 'app.ts': unclear('first') } }, { settings: ON }, { settings: { ...ON, aiModel: 'other' } }],
            KEYS, ['I cannot help with that.', 200],
        );
        assert.deepStrictEqual(requestsPerStep, [1, 0, 1]);
    });

    test('each scan sends at most quota.enhancedAiMaxUnits, new code first', async () => {
        const capped = { ...ON, enhancedAiMaxUnits: 1 };
        const call = (name: string) => `export function ${name}() { return client.send_${name}("hi"); }`;
        const { requests, requestsPerStep } = await runSteps(
            [
                { settings: {}, files: { 'a.ts': call('old'), 'b.ts': call('older') } },
                { settings: capped, files: { 'c.ts': call('fresh') } },
                { settings: capped }, { settings: capped }, { settings: capped },
            ],
            KEYS, [STAYS_UNCLEAR, STAYS_UNCLEAR, STAYS_UNCLEAR],
        );
        assert.deepStrictEqual(requestsPerStep, [0, 1, 1, 1, 0]);
        const sentNames = requests.map(r => ['old', 'older', 'fresh'].filter(name => r.sent.includes(`send_${name}(`)));
        assert.deepStrictEqual(sentNames[0], ['fresh']);
        assert.deepStrictEqual(sentNames.flat().sort(), ['fresh', 'old', 'older']);
    });

    test('editing one function does not send the unclear ones around it again', async () => {
        const sent = (name: string) => `export function ${name}() { return client.send_${name}("hi"); }\n`;
        const { requests, requestsPerStep, providers } = await runSteps(
            [
                { settings: ON, files: { 'app.ts': sent('alpha') + sent('beta') } },
                { settings: ON, files: { 'app.ts': '\n' + sent('alpha') + sent('beta') } },
                { settings: ON, files: { 'app.ts': '\n' + sent('alpha') + sent('gamma') } },
            ],
            KEYS, [200, STAYS_UNCLEAR],
        );
        assert.deepStrictEqual(requestsPerStep, [1, 0, 1]);
        assert.ok(!requests[1].sent.includes('send_alpha('), requests[1].sent);
        assert.deepStrictEqual(providers.sort(), ['twilio', 'unknown']);
    });

    test('keeps an answer when a same-named file is edited', async () => {
        fs.mkdirSync(path.join(extension, 'workspace/a'));
        fs.mkdirSync(path.join(extension, 'workspace/b'));
        const { requestsPerStep, providers } = await runSteps(
            [
                { settings: ON, files: { 'b/app.ts': unclear('run') } },
                { settings: ON, files: { 'a/app.ts': unclear('run').replace('hi', 'hello') } },
                { settings: ON },
            ],
            KEYS, [200, STAYS_UNCLEAR],
        );
        assert.deepStrictEqual(providers, ['twilio']);
        assert.strictEqual(requestsPerStep[2], 0);
    });

    test('overlapping scans send unclear code once', async () => {
        const { requestsPerStep, providers } = await runSteps(
            [{ settings: ON, files: { 'app.ts': unclear('first') }, overlapping: 3 }],
            KEYS, [200, 200, 200],
        );
        assert.deepStrictEqual(requestsPerStep, [1]);
        assert.deepStrictEqual(providers, ['twilio']);
    });

    test('a scan during a request does not send the same code twice or lose the answer', async () => {
        const { requestsPerStep, providers } = await runSteps(
            [
                { settings: ON, files: { 'app.ts': unclear('first') }, background: true },
                { settings: ON, background: true },
            ],
            KEYS, [200],
        );
        assert.deepStrictEqual(requestsPerStep, [1, 0]);
        assert.deepStrictEqual(providers, ['twilio']);
    });
});
