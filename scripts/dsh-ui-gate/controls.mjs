import ts from 'typescript';
import { visitNodes } from './scope.mjs';
import { createVisualTracker } from './css.mjs';

const controls = new Set(['button', 'input', 'select', 'textarea']);
const factoryNames = new Set(['createElement', 'h', 'jsx', 'jsxs', 'jsxDEV']);
const factories = new Set([
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
]);

function unwrapped(node) {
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

function literal(node) {
  return node && ts.isStringLiteralLike(node) ? node.text : undefined;
}

function member(node) {
  if (ts.isPropertyAccessExpression(node))
    return [node.expression, node.name.text];
  if (ts.isElementAccessExpression(node))
    return [node.expression, literal(node.argumentExpression)];
  return [];
}

function attributesOf(node) {
  if (!node) return [];
  if (ts.isJsxAttributes(node))
    return node.properties.filter(ts.isJsxAttribute);
  if (ts.isObjectLiteralExpression(node))
    return node.properties.filter(ts.isPropertyAssignment);
  return [];
}

function nameOf(node, source) {
  if (ts.isComputedPropertyName(node))
    return literal(unwrapped(node.expression));
  return literal(node) ?? node.getText(source);
}

function attributeValue(node) {
  const value = node.initializer;
  if (!value) return true;
  const expression = unwrapped(
    ts.isJsxExpression(value) ? value.expression : value,
  );
  if (expression?.kind === ts.SyntaxKind.TrueKeyword) return true;
  return literal(expression);
}

function tokens(node, source) {
  const children = node.getChildren(source);
  return children.length
    ? children.flatMap((child) => tokens(child, source))
    : [node.getText(source)];
}

function contextOf(node, source) {
  const context = [];
  for (
    let cursor = node.parent;
    cursor && !ts.isSourceFile(cursor);
    cursor = cursor.parent
  ) {
    if (ts.isJsxElement(cursor)) {
      context.push(tokens(cursor.openingElement, source));
    } else if (
      ts.isFunctionDeclaration(cursor) ||
      ts.isMethodDeclaration(cursor) ||
      ts.isVariableDeclaration(cursor) ||
      ts.isPropertyAssignment(cursor)
    ) {
      if (cursor.name) context.push(cursor.name.getText(source));
    }
  }
  return context.reverse();
}

export function scanControls(
  source,
  cssFor,
  report,
  { tracker, cssOnly = false } = {},
) {
  const visuals = tracker ?? createVisualTracker();
  const aliases = new Map();
  const render = new Set(factoryNames);
  for (const node of source.statements) {
    if (
      !ts.isImportDeclaration(node) ||
      !ts.isStringLiteral(node.moduleSpecifier)
    )
      continue;
    const path = node.moduleSpecifier.text;
    const name = node.importClause?.name?.text;
    if (name && path.endsWith('.module.css')) aliases.set(name, path);
    const bindings = node.importClause?.namedBindings;
    if (factories.has(path) && bindings && ts.isNamedImports(bindings)) {
      for (const binding of bindings.elements) {
        if (factoryNames.has((binding.propertyName ?? binding.name).text))
          render.add(binding.name.text);
      }
    }
  }
  function emit(rule, node, identity, detail) {
    const line =
      source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    report(rule, [contextOf(node, source), identity], line, detail);
  }
  function inspectVisual(attribute) {
    if (nameOf(attribute.name, source) !== 'style') return;
    const value = attribute.initializer;
    const inline = unwrapped(
      value && ts.isJsxExpression(value) ? value.expression : value,
    );
    for (const style of attributesOf(inline)) {
      const property = nameOf(style.name, source)?.replace(
        /[A-Z]/g,
        (char) => '-' + char.toLowerCase(),
      );
      const initial = unwrapped(style.initializer);
      const text =
        literal(initial) ??
        (initial &&
        (ts.isNumericLiteral(initial) ||
          (ts.isPrefixUnaryExpression(initial) &&
            ts.isNumericLiteral(initial.operand)))
          ? initial.getText(source)
          : undefined);
      if (property && text !== undefined) {
        visuals.inspect(property, text, () =>
          emit('visual-token', style, [property, text], `${property}: ${text}`),
        );
      }
    }
  }

  function inspectMember(node, object, key) {
    const alias =
      object && ts.isIdentifier(object) ? aliases.get(object.text) : undefined;
    const css = alias && key !== undefined && cssFor(alias);
    if (css && !css.classes.has(key)) {
      emit(
        'css-member',
        node,
        [alias, key],
        `${node.getText(source)} is absent from ${alias}`,
      );
    }
  }

  visitNodes(source, (node) => {
    const [object, key] = member(node);
    if (object) inspectMember(node, unwrapped(object), key);
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name)
    ) {
      const owner = unwrapped(node.initializer);
      for (const name of node.name.elements) {
        if (
          !name.dotDotDotToken &&
          (name.propertyName || ts.isIdentifier(name.name))
        ) {
          inspectMember(
            name,
            owner,
            nameOf(name.propertyName ?? name.name, source),
          );
        }
      }
    }

    if (cssOnly) return;
    let tag;
    let attributes;
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      tag = node.tagName.getText(source);
      attributes = node.attributes;
    } else if (ts.isCallExpression(node)) {
      const [, name] = member(node.expression);
      if (
        (ts.isIdentifier(node.expression) &&
          render.has(node.expression.text)) ||
        factoryNames.has(name)
      ) {
        tag = literal(node.arguments[0]);
        attributes = unwrapped(node.arguments[1]);
      }
    }
    const props = attributesOf(attributes);
    for (const prop of props) inspectVisual(prop);
    if (!controls.has(tag)) return;
    const type = props.find((prop) => nameOf(prop.name, source) === 'type');
    const hidden = props.find((prop) => nameOf(prop.name, source) === 'hidden');
    const unknownProps =
      attributes &&
      (ts.isJsxAttributes(attributes)
        ? attributes.properties.some(ts.isJsxSpreadAttribute)
        : ts.isObjectLiteralExpression(attributes) &&
          attributes.properties.length !== props.length);
    if (
      tag === 'input' &&
      !unknownProps &&
      type &&
      (attributeValue(type) === 'hidden' ||
        (attributeValue(type) === 'file' &&
          hidden &&
          attributeValue(hidden) === true))
    )
      return;
    const control =
      ts.isJsxOpeningElement(node) && ts.isJsxElement(node.parent)
        ? node.parent
        : node;
    emit(
      'raw-control',
      node,
      tokens(control, source),
      `<${tag}> needs a DSH primitive or a reviewed styled exception`,
    );
  });
  if (!tracker) visuals.finish();
}
