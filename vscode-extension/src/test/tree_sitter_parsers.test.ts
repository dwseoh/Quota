import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseCSharpFile } from '../ast_parser/cs_parse';
import { parseJavaFile } from '../ast_parser/java_parse';

// the regex fallback misses constructors without a modifier, so these fail when it is used
const SOURCE = `class Demo {
    Demo() { }
    int Run() { return 1; }
}
`;
const UNITS = ['Demo', 'Demo.Demo', 'Demo.Run'];

suite('tree-sitter parsers', () => {
    let dir: string;
    setup(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-parsers-')); });
    teardown(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    const write = (name: string) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, SOURCE);
        return file;
    };

    test('java', async () => {
        const units = await parseJavaFile(write('Demo.java'));
        assert.deepStrictEqual(units.map(u => u.name), UNITS);
    });

    test('c#', async () => {
        const units = await parseCSharpFile(write('Demo.cs'));
        assert.deepStrictEqual(units.map(u => u.name), UNITS);
    });
});
