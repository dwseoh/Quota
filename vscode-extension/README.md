# quota vscode extension

this is the vscode extension for tracking api costs. it parses your code, finds calls to paid apis from your imports, and prices them. an ai model can help with the unclear ones, but it's off by default.

## setup

1. open `vscode-extension/` itself as the folder in vs code, not the repo root.
2. `npm install`
3. `npm run compile`
4. hit `f5` to launch the extension host. it opens the sample project in `example/`.

python 3 and go need to be on your path to fully parse python and go files. without them, a simpler regex parser is used.

## ai classification

to use it, `cp ../.env.example .env`, add the key for your provider, and turn on `quota.enhancedAiClassification` in settings. then pick the provider with `quota.aiProvider`:

| `quota.aiProvider` | key | default model |
| --- | --- | --- |
| `gemini` (default) | `GEMINI_API_KEY` | `gemini-3.5-flash-lite` |
| `anthropic` | `ANTHROPIC_API_KEY` | `claude-haiku-5-5` |
| `openai` | `OPENAI_API_KEY` | `gpt-6-luna` |
| `openrouter` | `OPENROUTER_API_KEY` | `deepseek/deepseek-v4.1-flash-1214` |

set `quota.aiModel` to use another model from that provider. quota sends it the imports, api calls and keywords of the unclear code, not whole files. calls include their arguments, so a password written inside one is sent too.

each scan sends up to `quota.enhancedAiMaxUnits` pieces of unclear code, so a big project takes a few scans. code is sent again only if it or its imports change, the request failed, or you switch provider or model.

## how it works

- **parser** (`src/parser.ts`, `src/ast_parser/`): pulls out functions and calls using ast.
- **classifier** (`src/intelligence.ts`): matches imports to paid providers (openai, stripe, etc). if ai classification is on, a model checks the code that no import explains.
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
