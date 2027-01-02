import * as assert from 'assert';
import { extractImports } from '../ast_parser/imports';

const joined: [name: string, source: string, expected: string[]][] = [
    ['named', `import {\n  OpenAI,\n} from 'openai';`, [`import { OpenAI, } from 'openai';`]],
    ['default and named', `import OpenAI, {\n  toFile,\n} from 'openai';`, [`import OpenAI, { toFile, } from 'openai';`]],
    ['type', `import type {\n  OpenAI,\n} from 'openai';`, [`import type { OpenAI, } from 'openai';`]],
    ['namespace', `import * as openai\n  from 'openai';`, [`import * as openai from 'openai';`]],
    ['Windows line endings', `import {\r\n  OpenAI, // client\r\n} from 'openai';\r\n`, [`import { OpenAI, } from 'openai';`]],
    ['comments', `import {\n  OpenAI, // don't rename {this}\n  /* "old" */ toFile,\n} // sdk\n  from 'openai';`, [`import { OpenAI, toFile, } from 'openai';`]],
    ['comment before the braces', `import type /* a */ {\n  OpenAI,\n} from 'openai';`, [`import type { OpenAI, } from 'openai';`]],
    ['comment after from', `import {\n  OpenAI,\n} from // sdk\n  'openai';`, [`import { OpenAI, } from 'openai';`]],
    ['byte order mark', `\uFEFFimport {\n  OpenAI,\n} from 'openai';`, [`import { OpenAI, } from 'openai';`]],
    ['a name that contains from', `import {\n  from,\n} from 'rxjs';`, [`import { from, } from 'rxjs';`]],
    ['export', `export {\n  OpenAI,\n} from 'openai';`, [`export { OpenAI, } from 'openai';`]],
    ['export type', `export type {\n  OpenAI,\n} from 'openai';`, [`export type { OpenAI, } from 'openai';`]],
    ['export everything', `export * as openai\n  from 'openai';`, [`export * as openai from 'openai';`]],
];

const loaded: [name: string, source: string, expected: string[]][] = [
    ['import()', `const { default: OpenAI } = await import('openai');`, [`import('openai')`]],
    ['import() at the start of a line', `import("openai").then(run);`, [`import('openai')`]],
    ['import() over several lines', `const sdk = await import(\n  'openai'\n);`, [`import('openai')`]],
    ['import() with a comment', `import(/* webpackChunkName: "sdk" */ 'openai')`, [`import('openai')`]],
    ['several on a line', `Promise.all([import('openai'), import('stripe')]);`, [`import('openai')`, `import('stripe')`]],
    ['require', `const OpenAI = require('openai');`, [`require('openai')`]],
    ['require over several lines', `const OpenAI = require(\r\n  'openai'\r\n);`, [`require('openai')`]],
    ['require with a key', `const stripe = require('stripe')('sk_live_1');`, [`require('stripe')`]],
    ['require after another string', `const sdk = { name: 'mine', load: require('openai') };`, [`require('openai')`]],
    ['import = require', `import OpenAI = require('openai');`, [`import OpenAI = require('openai');`]],
    ['import() with then on the next line', `import('openai')\n  .then(run);`, [`import('openai')`]],
    ['a space before the bracket', `await import ('openai');`, [`import('openai')`]],
    ['a renamed require', `const sdk = _require('openai');`, [`require('openai')`]],
    ['a comment before the code', `/** @type {any} */ const sdk = require('openai');`, [`require('openai')`]],
    ['a comment ending before the code', `/*\n note\n*/ const sdk = require('openai');`, [`require('openai')`]],
    ['a generator method', `*run() { const sdk = require('openai'); }`, [`require('openai')`]],
    ['types', `let a: import('stripe').Stripe;\nlet b: typeof import('stripe');`, []],
    ['quotes that do not match', `require('openai")`, []],
    ['comments', `// require('openai')\n/** @type {import('stripe').Stripe} */\n/**\n * @param {import('stripe').Stripe} a\n */`, []],
    ['other calls', `store.import('openai'); reimport('openai'); import(name); require(name);`, []],
];

suite('extractImports', () => {
    for (const [name, source, expected] of loaded) {
        test(`reads a loaded package: ${name}`, () => {
            assert.deepStrictEqual(extractImports(source, '.ts'), expected);
        });
    }

    for (const [name, source, expected] of joined) {
        test(`joins a split import: ${name}`, () => {
            assert.deepStrictEqual(extractImports(source, '.ts'), expected);
        });
    }

    test('keeps each import separate without semicolons', () => {
        const source = `import './setup'\nimport {\n  a,\n} from 'a'\nexport { b }\nimport c from 'c'\n`;
        assert.deepStrictEqual(extractImports(source, '.ts'), [
            `import './setup'`,
            `import { a, } from 'a'`,
            `import c from 'c'`,
        ]);
    });

    test('leaves exported values out', () => {
        const source = `const KEY = 'secret';\nexport {\n  KEY,\n};\nexport default KEY\nimport a from 'a';\n`;
        assert.deepStrictEqual(extractImports(source, '.ts'), [`import a from 'a';`]);
    });

    test('leaves out code that only looks like the start of an import', () => {
        const source = `import settings = config.load({ key })\n  from 'settings';`;
        assert.deepStrictEqual(extractImports(source, '.ts'), ['import settings = config.load({ key })']);
    });

    test('keeps a URL as the package name', () => {
        const source = `import {\n  OpenAI,\n} from 'https://esm.sh/openai';`;
        assert.deepStrictEqual(extractImports(source, '.js'), [`import { OpenAI, } from 'https://esm.sh/openai';`]);
    });
});
