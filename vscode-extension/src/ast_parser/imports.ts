const COMMENT = String.raw`\/\/[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/`;
const NAMES_IN_BRACES = String.raw`\{(?:${COMMENT}|[^}'"\`/])*\}`;
const IMPORT_START = String.raw`import\s(?:${COMMENT}|[^'"\`;=(){}/])*`;
const EXPORT_START = String.raw`export\s+(?:type\s+)?(?:\*[^'"\`;=(){}/]*)?`;

// everything up to the package name, which may be spread over several lines
const BEFORE_PACKAGE_NAME = new RegExp(
  String.raw`^[ \t\uFEFF]*(?:${IMPORT_START}|${EXPORT_START})(?:${NAMES_IN_BRACES})?(?:${COMMENT}|\s)*from(?:${COMMENT}|\s)*(?=['"])`,
  'gm'
);

// leaves out types, such as import('pkg').Name and typeof import('pkg')
const IMPORT_CALL = String.raw`(?<![\w$.]|typeof\s+)import(?!\s*\([^()]*\)\s*\.(?!\s*(?:then|catch|finally)\b))`;

// import('pkg') or require('pkg'), which may also be spread over several lines
const LOAD_CALL = new RegExp(
  String.raw`(require|${IMPORT_CALL})\s*\((?:${COMMENT}|\s)*(['"])([^'"\n]+)\2`,
  'g'
);

function joinSplitImports(content: string): string {
  return content
    .replace(BEFORE_PACKAGE_NAME, text =>
      text.replace(new RegExp(COMMENT, 'g'), ' ').replace(/\s+/g, ' ')
    )
    .replace(LOAD_CALL, `$1('$3'`);
}

export function extractImports(content: string, ext: string): string[] {
  const imports: string[] = [];

  if (ext === '.cs') {
    // c#: using OpenAI; or using Azure.AI.OpenAI;
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      const m = trimmed.match(/^using\s+([\w.]+)\s*;/);
      if (m) { imports.push(m[1]); }
    }
    return imports;
  }

  if (ext === '.java') {
    // java: import com.openai.OpenAIClient; or import com.openai.*;
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      const m = trimmed.match(/^import\s+(?:static\s+)?([\w.]+(?:\.\*)?)\s*;/);
      if (m) { imports.push(m[1]); }
    }
    return imports;
  }

  if (ext === '.go') {
    // go imports are inside `import (...)` blocks or single `import "..."` lines.
    // gofmt guarantees consistent formatting so this scan is reliable.
    let inBlock = false;
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === 'import (') { inBlock = true; continue; }
      if (inBlock && trimmed === ')') { inBlock = false; continue; }
      if (inBlock) {
        // strip optional alias: `alias "path"` or just `"path"`
        const m = trimmed.match(/"([^"]+)"/);
        if (m) { imports.push(m[1]); }
      } else {
        // single-line: import "path" or import alias "path"
        const m = trimmed.match(/^import\s+(?:[\w.]+\s+)?"([^"]+)"/);
        if (m) { imports.push(m[1]); }
      }
    }
    return imports;
  }

  const statements = ext === '.py' ? content : joinSplitImports(content);
  for (const line of statements.split('\n')) {
    const trimmed = line.trim();
    if (ext === '.py') {
      if (trimmed.startsWith('import ') || trimmed.startsWith('from ')) {
        imports.push(trimmed);
      }
    } else {
      if (trimmed.startsWith('import ') || /^export\b.*\bfrom\s*['"]/.test(trimmed)) {
        imports.push(trimmed);
        continue;
      }
      const code = trimmed.replace(/^(?:\/\*.*?\*\/|\*\/)\s*/, '');
      const isComment = /^(?:\*(?:\s|$)|\/[/*])/.test(code);
      // the rest of the line may hold a key, as in require('stripe')('sk_...')
      for (const [, call, , name] of isComment ? [] : code.matchAll(LOAD_CALL)) {
        imports.push(`${call}('${name}')`);
      }
    }
  }
  return imports;
}
