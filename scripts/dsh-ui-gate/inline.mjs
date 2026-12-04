import ts from 'typescript';

export function unwrapped(node) {
  while (
    node &&
    (ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isTypeAssertionExpression(node) ||
      ts.isExpressionWithTypeArguments(node))
  ) {
    node = node.expression;
  }
  return node;
}

function outerExpression(node) {
  let expression = node;
  while (unwrapped(expression.parent) === node) expression = expression.parent;
  return expression;
}

function isAssignmentPattern(input) {
  const expression = outerExpression(input);
  const parent = expression.parent;
  if (ts.isBinaryExpression(parent))
    return (
      parent.left === expression &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
    );
  if (ts.isForOfStatement(parent) || ts.isForInStatement(parent))
    return parent.initializer === expression;
  if (ts.isArrayLiteralExpression(parent)) return isAssignmentPattern(parent);
  if (
    (ts.isPropertyAssignment(parent) && parent.initializer === expression) ||
    ts.isSpreadElement(parent) ||
    ts.isSpreadAssignment(parent)
  )
    return isAssignmentPattern(parent.parent);
  return false;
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
    allowJs: true,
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
      : ts.isExportSpecifier(parent) && !parent.parent.parent.moduleSpecifier
        ? checker.getExportSpecifierLocalTargetSymbol(parent)
        : checker.getSymbolAtLocation(node);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  }
  function* values(input, visited = new Set(), objectSpread = false) {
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
        yield* values(decl.initializer, ancestors, objectSpread);
      } else yield node;
    } else if (ts.isConditionalExpression(node)) {
      yield* values(node.whenTrue, ancestors, objectSpread);
      yield* values(node.whenFalse, ancestors, objectSpread);
    } else if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
    ) {
      // The short-circuited branch of an object spread has no enumerable keys.
      if (
        !objectSpread ||
        node.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken
      )
        yield* values(node.left, ancestors, objectSpread);
      yield* values(node.right, ancestors, objectSpread);
    } else if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    ) {
      const [object, key] = member(node);
      if (key === undefined) {
        yield node;
        return;
      }
      const { optional, assignments } = lookup(object, key, ancestors);
      for (const [, value] of assignments)
        yield* values(value, ancestors, objectSpread);
      if (optional) yield node;
    } else yield node;
  }
  function resolveProperty(records, prior) {
    const survives =
      !records.length || records.some((entry) => !entry || entry.optional);
    return {
      optional: survives && (!prior || prior.optional),
      assignments: [
        ...(survives && prior ? prior.assignments : []),
        ...records.flatMap((entry) => entry?.assignments ?? []),
      ],
    };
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
              table.set(key, resolveProperty(replacements, table.get(key)));
            }
            continue;
          }
          if (!property.name) continue;
          const keys = ts.isComputedPropertyName(property.name)
            ? new Set(
                [...values(property.name.expression, ancestors)].map(literal),
              )
            : new Set([nameOf(property.name, source)]);
          if (keys.size !== 1) continue;
          const [key] = keys;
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
            assignments: value ? [[property, value, key]] : [],
          });
        }
      }
      yield table;
    }
  }
  function lookup(input, key, visited) {
    return resolveProperty(
      [...propertyTables(input, visited)].map((table) => table.get(key)),
    );
  }
  function* properties(input) {
    for (const table of propertyTables(input))
      for (const entry of table.values()) yield* entry.assignments;
  }
  function* styles(object, includeDynamic = false) {
    for (const [property, initializer, key] of properties(object)) {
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
        if (text !== undefined || includeDynamic)
          yield { node: property, name, text: text ?? value.getText(source) };
      }
    }
  }
  const safeRestUses = new WeakMap();
  function isStyleFreeRest(declaration) {
    if (
      !declaration ||
      !ts.isBindingElement(declaration) ||
      !declaration.dotDotDotToken ||
      !ts.isIdentifier(declaration.name) ||
      !ts.isObjectBindingPattern(declaration.parent)
    )
      return false;
    if (safeRestUses.has(declaration)) return safeRestUses.get(declaration);
    const removed = new Set(
      declaration.parent.elements
        .filter((item) => !item.dotDotDotToken)
        .map((item) => nameOf(item.propertyName ?? item.name, source)),
    );
    function unsafeUse(node) {
      if (
        ts.isIdentifier(node) &&
        node !== declaration.name &&
        node.text === declaration.name.text &&
        declarationOf(node) === declaration
      ) {
        const reference = outerExpression(node);
        const use = reference.parent;
        if (ts.isJsxSpreadAttribute(use) || ts.isTypeQueryNode(use)) return;
        if (ts.isSpreadAssignment(use)) return isAssignmentPattern(use.parent);
        if (
          ts.isVariableDeclaration(use) &&
          ts.isObjectBindingPattern(use.name)
        )
          return;
        const [target, key] = member(use);
        // Passing the object to a call or alias can put removed keys back.
        // Non-style property reads do not expose the rest object itself.
        const memberUse = outerExpression(use);
        const invokesMember =
          (ts.isCallExpression(memberUse.parent) &&
            memberUse.parent.expression === memberUse) ||
          (ts.isTaggedTemplateExpression(memberUse.parent) &&
            memberUse.parent.tag === memberUse);
        if (
          target !== reference ||
          !key ||
          key === 'style' ||
          key === 'className' ||
          invokesMember
        )
          return true;
      }
      return ts.forEachChild(node, unsafeUse);
    }
    const safe =
      removed.has('style') && removed.has('className') && !unsafeUse(source);
    safeRestUses.set(declaration, safe);
    return safe;
  }

  function hasKnownStyleKeys(
    input,
    { allowStyleFreeRest = false } = {},
    seen = new Set(),
  ) {
    const candidates = [...values(input, new Set(), true)];
    return (
      candidates.length > 0 &&
      candidates.every((node) => {
        if (seen.has(node)) return false;
        if (
          allowStyleFreeRest &&
          ts.isIdentifier(node) &&
          isStyleFreeRest(declarationOf(node))
        )
          return true;
        if (
          node.kind === ts.SyntaxKind.NullKeyword ||
          (ts.isIdentifier(node) && node.text === 'undefined')
        )
          return true;
        if (!ts.isObjectLiteralExpression(node)) return false;
        const next = new Set([...seen, node]);
        return node.properties.every((property) => {
          if (ts.isSpreadAssignment(property))
            return hasKnownStyleKeys(
              property.expression,
              { allowStyleFreeRest },
              next,
            );
          if (
            !ts.isPropertyAssignment(property) &&
            !ts.isShorthandPropertyAssignment(property)
          )
            return false;
          return property.name && nameOf(property.name, source) !== undefined;
        });
      })
    );
  }
  return { declarationOf, values, lookup, styles, hasKnownStyleKeys };
}
