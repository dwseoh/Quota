import ast, json, sys

DEFS = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)

def definitions(node):
    # also looks inside if, try and with blocks, but not inside another definition
    for child in ast.iter_child_nodes(node):
        if isinstance(child, DEFS):
            yield child
        else:
            yield from definitions(child)

def add_units(node, prefix, lines, units):
    for d in definitions(node):
        if isinstance(d, ast.ClassDef):
            kind = 'class'
        else:
            kind = 'method' if isinstance(node, ast.ClassDef) else 'function'
        name = prefix + d.name
        body = '\n'.join(lines[d.lineno - 1:d.end_lineno])
        units.append({'type': kind, 'name': name, 'startLine': d.lineno, 'endLine': d.end_lineno, 'body': body})
        add_units(d, name + '.', lines, units)

def extract(fp):
    with open(fp, 'r', encoding='utf-8', errors='replace') as f:
        src = f.read()
    # splitlines() also breaks on form feeds, which ast does not count as new lines
    lines = src.split('\n')
    # a syntax error must exit non-zero, so the caller uses its regex fallback
    tree = ast.parse(src, filename=fp)
    # file order, since the first known import decides the provider
    nodes = [n for n in ast.walk(tree) if isinstance(n, (ast.Import, ast.ImportFrom))]
    nodes.sort(key=lambda n: (n.lineno, n.col_offset))
    imps = [seg for seg in (ast.get_source_segment(src, n) for n in nodes) if seg]
    units = []
    add_units(tree, '', lines, units)
    print(json.dumps({'units': units, 'imports': imps}))

extract(sys.argv[1])
