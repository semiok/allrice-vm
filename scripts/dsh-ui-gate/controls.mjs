import ts from 'typescript';
import { visitNodes } from './scope.mjs';
import { createVisualTracker } from './css.mjs';
import {
  staticExpressions,
  literal,
  member,
  nameOf,
  unwrapped,
} from './inline.mjs';

const controls = new Set(['button', 'input', 'select', 'textarea']);
const factoryNames = new Set(['createElement', 'h', 'jsx', 'jsxs', 'jsxDEV']);
const factories = new Set([
  'react',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
]);

function attributesOf(node) {
  if (!node) return [];
  if (ts.isJsxAttributes(node))
    return node.properties.filter(ts.isJsxAttribute);
  if (ts.isObjectLiteralExpression(node))
    return node.properties.filter(ts.isPropertyAssignment);
  return [];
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
    let child = node, cursor = node.parent;
    cursor && !ts.isSourceFile(cursor);
    child = cursor, cursor = cursor.parent
  ) {
    if (ts.isConditionalExpression(cursor) || ts.isIfStatement(cursor)) {
      const conditional = ts.isConditionalExpression(cursor);
      const condition = conditional ? cursor.condition : cursor.expression;
      const consequent = conditional ? cursor.whenTrue : cursor.thenStatement;
      const alternate = conditional ? cursor.whenFalse : cursor.elseStatement;
      if (child === consequent || child === alternate)
        context.push([
          'branch',
          tokens(condition, source),
          child === consequent ? 'then' : 'else',
        ]);
    } else if (
      ts.isBinaryExpression(cursor) &&
      child === cursor.right &&
      [
        ts.SyntaxKind.AmpersandAmpersandToken,
        ts.SyntaxKind.BarBarToken,
        ts.SyntaxKind.QuestionQuestionToken,
      ].includes(cursor.operatorToken.kind)
    ) {
      context.push([
        cursor.operatorToken.getText(source),
        tokens(cursor.left, source),
      ]);
    } else if (ts.isCallExpression(cursor)) {
      const position = cursor.arguments.indexOf(child);
      if (position >= 0)
        context.push([
          'call',
          tokens(cursor.expression, source),
          position,
          cursor.arguments
            .slice(0, position)
            .map((argument) => tokens(argument, source)),
        ]);
    } else if (ts.isJsxElement(cursor)) {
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
  const expressions = staticExpressions(source);
  const aliases = new Map();
  const render = new Set(factoryNames);
  for (const node of source.statements) {
    if (
      !ts.isImportDeclaration(node) ||
      !ts.isStringLiteral(node.moduleSpecifier)
    )
      continue;
    const path = node.moduleSpecifier.text;
    if (node.importClause?.name && path.endsWith('.module.css'))
      aliases.set(node.importClause, path);
    const bindings = node.importClause?.namedBindings;
    if (factories.has(path) && bindings && ts.isNamedImports(bindings)) {
      for (const binding of bindings.elements) {
        if (factoryNames.has((binding.propertyName ?? binding.name).text))
          render.add(binding.name.text);
      }
    }
  }
  function emit(rule, node, identity, detail, consumer = node) {
    const line =
      source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    report(rule, [contextOf(consumer, source), identity], line, detail);
  }
  function inspectStyleObject(value, consumer) {
    for (const { node, name, text } of expressions.styles(value)) {
      visuals.inspect(name, text, (unknown) =>
        emit(
          'visual-token',
          node,
          [tokens(consumer, source), name, text],
          `${name}: ${text}${unknown ? ` uses undefined token ${unknown}` : ''}`,
          consumer,
        ),
      );
    }
  }

  function inspectProps(props, consumer) {
    if (!props) return;
    let styles = [];
    if (ts.isJsxAttributes(props)) {
      for (const attribute of props.properties) {
        if (ts.isJsxSpreadAttribute(attribute)) {
          const { optional, assignments } = expressions.lookup(
            attribute.expression,
            'style',
          );
          if (!optional) styles = [];
          styles.push(...assignments.map(([, value]) => value));
        } else if (nameOf(attribute.name, source) === 'style') {
          const value = attribute.initializer;
          styles = [
            value && ts.isJsxExpression(value) ? value.expression : value,
          ];
        }
      }
    } else {
      styles = expressions
        .lookup(props, 'style')
        .assignments.map(([, value]) => value);
    }
    for (const value of styles) inspectStyleObject(value, consumer);
  }

  function cssAliases(object) {
    if (!object || !aliases.size) return [];
    return new Set(
      [...expressions.values(object)]
        .filter(ts.isIdentifier)
        .map((expression) => aliases.get(expressions.declarationOf(expression)))
        .filter(Boolean),
    );
  }

  function inspectMember(node, alias, key) {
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
    for (const alias of cssAliases(object)) {
      if (key === undefined && ts.isElementAccessExpression(node)) {
        for (const value of expressions.values(node.argumentExpression))
          inspectMember(node, alias, literal(value));
      } else inspectMember(node, alias, key);
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name)
    ) {
      for (const alias of cssAliases(node.initializer)) {
        for (const name of node.name.elements) {
          if (
            !name.dotDotDotToken &&
            (name.propertyName || ts.isIdentifier(name.name))
          ) {
            inspectMember(
              name,
              alias,
              nameOf(name.propertyName ?? name.name, source),
            );
          }
        }
      }
    }

    if (cssOnly) return;
    let tags = [];
    let attributes;
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName;
      tags =
        ts.isIdentifier(tag) && /^[a-z]/.test(tag.text)
          ? [tag.text]
          : [...expressions.values(tag)].map(literal);
      attributes = node.attributes;
    } else if (ts.isCallExpression(node)) {
      const [, name] = member(node.expression);
      if (
        (ts.isIdentifier(node.expression) &&
          render.has(node.expression.text)) ||
        factoryNames.has(name)
      ) {
        tags = [...expressions.values(node.arguments[0])].map(literal);
        attributes = unwrapped(node.arguments[1]);
      }
    }
    inspectProps(attributes, node);
    const raw = [...new Set(tags.filter((tag) => controls.has(tag)))];
    if (!raw.length) return;
    const props = attributesOf(attributes);
    const type = props.find((prop) => nameOf(prop.name, source) === 'type');
    const hidden = props.find((prop) => nameOf(prop.name, source) === 'hidden');
    const unknownProps =
      attributes &&
      (ts.isJsxAttributes(attributes)
        ? attributes.properties.some(ts.isJsxSpreadAttribute)
        : ts.isObjectLiteralExpression(attributes) &&
          attributes.properties.length !== props.length);
    if (
      raw.every((tag) => tag === 'input') &&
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
    for (const tag of raw) {
      emit(
        'raw-control',
        node,
        tokens(control, source),
        `<${tag}> needs a DSH primitive or a reviewed styled exception`,
      );
    }
  });
  if (!tracker) visuals.finish();
}
