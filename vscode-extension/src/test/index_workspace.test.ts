import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { collectLlmCallsFromGraph } from '../analysis/collect_llm_calls';
import { indexWorkspace, initializeParser } from '../parser';
import { CodespaceGraph } from '../types';

const llmFunction = (name: string) => `import openai

def ${name}():
    client.chat.completions.create(model="gpt-4o", messages=[])
`;

const callFiles = (graph: CodespaceGraph, root: string) =>
    collectLlmCallsFromGraph(graph).map(c => path.relative(root, c.file_path ?? '')).sort();

suite('indexWorkspace', () => {
    let root: string;

    const write = (relativePath: string, content: string) => {
        const filePath = path.join(root, relativePath);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content);
    };

    setup(async () => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-index-'));
        await initializeParser(root);
    });

    teardown(() => fs.rmSync(root, { recursive: true, force: true }));

    test('drops everything from a deleted file', async () => {
        write('keep.py', llmFunction('keep'));
        write('gone.py', llmFunction('gone'));
        assert.deepStrictEqual(callFiles(await indexWorkspace(root), root), ['gone.py', 'keep.py']);

        fs.rmSync(path.join(root, 'gone.py'));
        const graph = await indexWorkspace(root);

        assert.deepStrictEqual(callFiles(graph, root), ['keep.py']);
        assert.deepStrictEqual(graph.units.map(u => u.name), ['keep']);
        assert.deepStrictEqual(Object.keys(graph.classifications), graph.units.map(u => u.id));
    });

    test('cleans up stale entries already saved in the index', async () => {
        write('keep.py', llmFunction('keep'));
        const graph = await indexWorkspace(root);

        // the old behavior left the deleted file in index.json but not in the hash map
        const indexPath = path.join(root, '.delta-analytics-config', 'index.json');
        const staleId = 'gone.py:3:gone';
        graph.units.push({
            ...graph.units[0],
            id: staleId,
            name: 'gone',
            location: { ...graph.units[0].location, fileUri: path.join(root, 'gone.py') }
        });
        graph.classifications[staleId] = { ...graph.classifications[graph.units[0].id] };
        fs.writeFileSync(indexPath, JSON.stringify(graph));

        const cleaned = await indexWorkspace(root);

        assert.deepStrictEqual(callFiles(cleaned, root), ['keep.py']);
        assert.ok(!(staleId in cleaned.classifications));
    });

    test('keeps calls in a same-named file when the other is deleted or edited', async () => {
        write('a/client.py', llmFunction('run'));
        write('b/client.py', llmFunction('run'));
        write('c/client.py', `# extra line so this file's unit ids differ\n${llmFunction('other')}`);
        await indexWorkspace(root);

        fs.rmSync(path.join(root, 'a/client.py'));
        write('c/client.py', llmFunction('edited'));

        assert.deepStrictEqual(
            callFiles(await indexWorkspace(root), root),
            [path.join('b', 'client.py'), path.join('c', 'client.py')]
        );
    });

    const anthropicFunction = `import anthropic

def run():
    client.messages.create(model="claude-sonnet-4", messages=[])
`;

    test('reclassifies a file that shared a unit id with a deleted one', async () => {
        write('a/client.py', llmFunction('run'));
        write('b/client.py', anthropicFunction);
        await indexWorkspace(root);

        fs.rmSync(path.join(root, 'b/client.py'));
        const calls = collectLlmCallsFromGraph(await indexWorkspace(root));

        assert.deepStrictEqual(calls.map(c => c.provider), ['openai']);
    });

    test('reclassifies a file that shared a unit id with an edited one', async () => {
        write('a/client.py', llmFunction('run'));
        write('b/client.py', anthropicFunction);
        await indexWorkspace(root);

        write('b/client.py', `# extra line so the unit ids differ\n${anthropicFunction}`);
        const calls = collectLlmCallsFromGraph(await indexWorkspace(root));

        assert.deepStrictEqual(calls.map(c => c.provider).sort(), ['anthropic', 'openai']);
    });

    test('restores a classification missing from the saved index', async () => {
        write('keep.py', llmFunction('keep'));
        const graph = await indexWorkspace(root);

        graph.classifications = {};
        fs.writeFileSync(path.join(root, '.delta-analytics-config', 'index.json'), JSON.stringify(graph));

        assert.deepStrictEqual(callFiles(await indexWorkspace(root), root), ['keep.py']);
    });

    test('finds a call when the import spans several lines', async () => {
        write('app.ts', `import {\n  OpenAI,\n} from 'openai';\nexport function run(client: OpenAI) {\n  return client.chat.completions.create({ model: 'gpt-4o', messages: [] });\n}\n`);
        assert.deepStrictEqual(callFiles(await indexWorkspace(root), root), ['app.ts']);
    });

    test('finds a call when the sdk is loaded with import()', async () => {
        const load = `const { default: OpenAI } = await import('openai');`;
        const call = `return new OpenAI().chat.completions.create({ model: 'gpt-4o', messages: [] });`;
        write('inside.ts', `export async function run() {\n  ${load}\n  ${call}\n}\n`);
        write('top.ts', `${load}\nexport function run() {\n  ${call}\n}\n`);
        assert.deepStrictEqual(callFiles(await indexWorkspace(root), root), ['inside.ts', 'top.ts']);
    });

    test('only exports that name a package count as imports', async () => {
        write('app.ts', `export * from 'openai';\nexport const KEY = 'secret';\nexport function run() { return KEY; }\n`);
        const { units } = await indexWorkspace(root);
        assert.deepStrictEqual(units.map(u => u.dependencies), [[`export * from 'openai';`]]);
    });
});
