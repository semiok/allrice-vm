import ts from 'typescript';

export function unwrapped(node) {
  while (
    node &&
    (ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node))
  ) {
    node = node.expression;
  }
  return node;
}

export function literal(node) {
  return node && ts.isStringLiteralLike(node) ? node.text : undefined;
}

export function member(node) {
  if (ts.isPropertyAccessExpression(node))
    return [node.expression, node.name.text];
  if (ts.isElementAccessExpression(node))
    return [node.expression, literal(node.argumentExpression)];
  return [];
}

export function nameOf(node, source) {
  if (ts.isComputedPropertyName(node))
    return literal(unwrapped(node.expression));
  return literal(node) ?? node.getText(source);
}

function checkerFor(source) {
  const options = {
    jsx: ts.JsxEmit.Preserve,
    noLib: true,
    noResolve: true,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) =>
    name === source.fileName ? source : undefined;
  return ts.createProgram([source.fileName], options, host).getTypeChecker();
}

/** Follow only statically identifiable values in this source file. The public
 * compiler binder keeps a local parameter or mutable variable from borrowing
 * a same-named outer const's style. */
export function staticExpressions(source) {
  let checker;
  function declarationOf(node) {
    checker ??= checkerFor(source);
    const parent = node.parent;
    const symbol = ts.isShorthandPropertyAssignment(parent)
      ? checker.getShorthandAssignmentValueSymbol(parent)
      : checker.getSymbolAtLocation(node);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  }
  function* values(input, visited = new Set()) {
    const node = unwrapped(input);
    if (!node || visited.has(node)) return;
    const ancestors = new Set(visited);
    ancestors.add(node);
    if (ts.isIdentifier(node)) {
      const decl = declarationOf(node);
      if (
        decl &&
        ts.isVariableDeclaration(decl) &&
        decl.parent.flags & ts.NodeFlags.Const
      ) {
        yield* values(decl.initializer, ancestors);
      } else yield node;
    } else if (ts.isConditionalExpression(node)) {
      yield* values(node.whenTrue, ancestors);
      yield* values(node.whenFalse, ancestors);
    } else if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
    ) {
      yield* values(node.left, ancestors);
      yield* values(node.right, ancestors);
    } else if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    ) {
      const [object, key] = member(node);
      if (key !== undefined)
        for (const [property, value] of properties(object, ancestors)) {
          if (nameOf(property.name, source) === key)
            yield* values(value, ancestors);
        }
    } else yield node;
  }
  function* propertyTables(input, visited) {
    for (const candidate of values(input, visited)) {
      const table = new Map();
      if (ts.isObjectLiteralExpression(candidate)) {
        const ancestors = new Set([...(visited ?? []), candidate]);
        for (const property of candidate.properties) {
          if (ts.isSpreadAssignment(property)) {
            const options = [...propertyTables(property.expression, ancestors)];
            const keys = new Set(
              options.flatMap((option) => [...option.keys()]),
            );
            for (const key of keys) {
              const replacements = options.map((option) => option.get(key));
              const survives = replacements.some(
                (entry) => !entry || entry.optional,
              );
              const prior = table.get(key);
              table.set(key, {
                optional: survives && (!prior || prior.optional),
                assignments: [
                  ...(survives && prior ? prior.assignments : []),
                  ...replacements.flatMap((entry) => entry?.assignments ?? []),
                ],
              });
            }
            continue;
          }
          const key = property.name && nameOf(property.name, source);
          if (key === undefined) continue;
          // Last own property wins. Accessors and methods have a known key
          // but do not expose a static data value.
          const value = ts.isPropertyAssignment(property)
            ? property.initializer
            : ts.isShorthandPropertyAssignment(property)
              ? property.name
              : undefined;
          table.set(key, {
            optional: false,
            assignments: value ? [[property, value]] : [],
          });
        }
      }
      yield table;
    }
  }
  function* properties(input, visited) {
    for (const table of propertyTables(input, visited))
      for (const entry of table.values()) yield* entry.assignments;
  }
  function* styles(object) {
    for (const [property, initializer] of properties(object)) {
      const key = nameOf(property.name, source);
      if (!key) continue;
      const name = key.startsWith('--')
        ? key
        : key.replace(/[A-Z]/g, (char) => '-' + char.toLowerCase());
      for (const value of values(initializer)) {
        const text =
          literal(value) ??
          (ts.isNumericLiteral(value) ||
          (ts.isPrefixUnaryExpression(value) &&
            ts.isNumericLiteral(value.operand))
            ? value.getText(source)
            : undefined);
        if (text !== undefined) yield { node: property, name, text };
      }
    }
  }
  return { declarationOf, values, properties, styles };
}
