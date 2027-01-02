# quota vscode extension

this is the vscode extension for tracking api costs. it parses your code, finds calls to paid apis from your imports, and prices them. gemini can help with the unclear ones, but it's off by default.

## setup

1. open `vscode-extension/` itself as the folder in vs code, not the repo root.
2. `npm install`
3. `npm run compile`
4. hit `f5` to launch the extension host. it opens the sample project in `example/`.

python 3 and go need to be on your path to fully parse python and go files. without them, a simpler regex parser is used.

to use gemini, `cp ../.env.example .env`, add your `GEMINI_API_KEY`, and turn on `quota.enhancedAiClassification` in settings.

## how it works

- **parser** (`src/parser.ts`, `src/ast_parser/`): pulls out functions and calls using ast.
- **classifier** (`src/intelligence.ts`): matches imports to paid providers (openai, stripe, etc). if gemini is on, it checks the code that no import explains.
- **codelens** (`src/codelens_provider.ts`): shows the price tag right above the code.
- **sidebar** (`src/treeview_provider.ts`): math for the total cost and scale projections.

## commands

- **refresh cost analysis**: scans files that changed and updates the costs.
- **update user count for simulation**: changes the projection math.

## testing

`npm test` runs the suite in plain node, with a small stand-in for the vs code api (`src/test/vscode_stub.ts`). it opens no window.

`npm run test:vscode` runs the same suite in a real vs code window, which takes focus. run it after changing how the extension uses the vs code api, since the stand-in can't catch mistakes there.

both need node 22 or newer.

`example/` is a small project with costly code to try things on. run `npm run watch` while devving.
