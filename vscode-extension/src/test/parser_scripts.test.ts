import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { findPythonBin, parsePythonFile } from '../ast_parser/python_parse';
import { findGoBin, parseGoFile } from '../ast_parser/go_parse';
import { LoopDetector } from '../optimization/detectors/loop_detector';

const PYTHON = `class A:
    def m(self):
        return 1
`;

const GO = `package demo

import "net/http"

type Server struct{}

func (s *Server) Handle() {
	for i := 0; i < 3; i++ {
		http.Get("https://example.com")
	}
}
`;

suite('parser scripts', () => {
    let dir: string;
    setup(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-scripts-')); });
    teardown(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    const write = (name: string, content: string) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, content);
        return file;
    };

    suite('python', () => {
        suiteSetup(async function () {
            if (!await findPythonBin()) { this.skip(); }
        });

        // only the script joins class and method names, the regex fallback gives "m"
        test('parses with the script', async () => {
            const units = await parsePythonFile(write('a.py', PYTHON));
            assert.deepStrictEqual(units.map(u => u.name), ['A', 'A.m']);
        });

        test('finds functions inside top-level blocks', async () => {
            const units = await parsePythonFile(write('a.py', 'try:\n    def f():\n        pass\nexcept Exception:\n    pass\n\nclass A:\n    if True:\n        def m(self):\n            pass\n'));
            assert.deepStrictEqual(units.map(u => u.name), ['f', 'A', 'A.m']);
        });

        test('keeps bodies aligned after a form feed', async () => {
            const units = await parsePythonFile(write('a.py', 'x = 1\n\f\ndef f():\n    return 2\n'));
            assert.deepStrictEqual(units.map(u => u.body), ['def f():\n    return 2']);
        });

        test('falls back to regex on a syntax error', async () => {
            const units = await parsePythonFile(write('a.py', `${PYTHON}\ndef broken(:\n`));
            assert.deepStrictEqual(units.map(u => u.name), ['A', 'm', 'broken']);
        });
    });

    suite('go', () => {
        suiteSetup(async function () {
            this.timeout(20000);
            if (!await findGoBin()) { this.skip(); }
        });

        // only the script joins receiver and method names, the regex fallback gives "Handle"
        test('parses with the script', async function () {
            this.timeout(20000);
            const units = await parseGoFile(write('a.go', GO));
            assert.deepStrictEqual(units.map(u => u.name), ['Server.Handle']);
            assert.deepStrictEqual(units[0].dependencies, ['net/http']);
        });

        test('falls back to regex on a syntax error', async function () {
            this.timeout(20000);
            const units = await parseGoFile(write('a.go', `${GO}\nfunc {\n`));
            assert.deepStrictEqual(units.map(u => u.name), ['Handle']);
        });

        test('finds a costly call in a loop', async function () {
            this.timeout(20000);
            const uri = vscode.Uri.file(write('a.go', GO));
            const suggestions = await new LoopDetector().analyze({ uri, content: GO, languageId: 'go' });
            assert.deepStrictEqual(suggestions.map(s => s.location.startLine), [9]);
        });
    });

    test('falls back to regex when python and go are not installed', async () => {
        const modules = ['../ast_parser/python_parse', '../ast_parser/go_parse'].map(m => require.resolve(m));
        const loaded = modules.map(m => require.cache[m]);
        const savedPath = process.env.PATH;
        try {
            // fresh copies, since each module remembers whether its language was found
            modules.forEach(m => { delete require.cache[m]; });
            process.env.PATH = '';
            const python = await require(modules[0]).parsePythonFile(write('a.py', PYTHON));
            const go = await require(modules[1]).parseGoFile(write('a.go', GO));
            assert.deepStrictEqual(python.map((u: { name: string }) => u.name), ['A', 'm']);
            assert.deepStrictEqual(go.map((u: { name: string }) => u.name), ['Handle']);
        } finally {
            process.env.PATH = savedPath;
            modules.forEach((m, i) => { require.cache[m] = loaded[i]; });
        }
    });
});
