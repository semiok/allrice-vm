import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { scanCss } from './css.mjs';
import { scanControls } from './controls.mjs';
import {
  literal,
  member,
  nameOf,
  staticExpressions,
  unwrapped,
} from './inline.mjs';

export const workbenchEntry = 'packages/ui/src/workbench/index.ts';
const publicUi = '@allrice/ui/workbench';
const nativeUi = '@deepseek-ai/dsh-client-ui-primitives';
const controls = new Set([
  'Button',
  'IconButton',
  'Switch',
  'SelectTrigger',
  'SelectItem',
  'TabsTrigger',
  'DropdownMenuItem',
  'SegmentedTabs',
  'SegmentedControl',
]);
const dialogs = new Set(['DialogContent', 'Modal', 'DshDialog', 'dialog']);
const domControls = new Set(['button', 'select', 'input', 'textarea']);
const sizes = {
  control:
    /^(?:(?:min-|max-)?(?:height|block-size)|padding(?:-block(?:-start|-end)?|-top|-bottom)?)$/,
  dialog:
    /^(?:(?:min-|max-)?(?:width|inline-size|height|block-size)|(?:inset|margin-inline)(?:-.*)?|left|right|top|bottom)$/,
};
const factories = new Set(['createElement', 'h', 'jsx', 'jsxs', 'jsxDEV']);
const neutral =
  /^(?:--dsw-alias-(?:bg-(?:base|layer-[1-4]|module-platform|mask-[1-3])|border-l[1-4]|interactive-bg-(?:hover(?:-solid)?|active)|label-primary(?:-foreground)?|button-(?:elevated-fill|ghost-active-(?:fill|hover)|primary-dimmed))|--dsw-static-neutral(?:-bluish)?-\d+|--ar-(?:surface(?:-raised|-floating|-subtle|-hover|-active)?|border(?:-subtle|-strong)?|scrim))$/;
const typography =
  /^(?:--dsw-font-(?:s-14|xs-13|base-16|l-20|xl-24)(?:-font-size|-line-height)?|--ar-font-(?:body|label|caption|heading|title|display|reading|code))$/;
const backgroundWords = new Set(
  'none transparent inherit unset initial revert revert-layer in srgb srgb-linear oklab oklch lab lch hsl hue to at top right bottom left center ellipse circle closest-side farthest-side closest-corner farthest-corner no-repeat repeat round space cover contain border-box padding-box content-box'.split(
    ' ',
  ),
);
const syntaxOnly = { inspect() {} };

function governs(file) {
  return /^(?:apps\/web\/|packages\/dsh-web-composition\/src\/)/.test(file);
}

function roleOf(name) {
  if (dialogs.has(name)) return 'dialog';
  if (controls.has(name) || domControls.has(name)) return 'control';
}

function locate(node, source) {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function renderedTag(expression) {
  const node = unwrapped(expression);
  if (!node) return;
  if (ts.isJsxElement(node)) return node.openingElement.tagName;
  if (ts.isJsxSelfClosingElement(node)) return node.tagName;
  if (
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isFunctionDeclaration(node)
  ) {
    const body = node.body;
    if (body && !ts.isBlock(body)) return renderedTag(body);
    const statement = body?.statements.at(-1);
    if (statement && ts.isReturnStatement(statement))
      return renderedTag(statement.expression);
  }
}

function isMappedRow(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isJsxElement(current) && current !== node.parent) return false;
    if (ts.isArrowFunction(current) || ts.isFunctionExpression(current))
      return (
        ts.isCallExpression(current.parent) &&
        member(current.parent.expression)[1] === 'map'
      );
  }
  return false;
}

function attributeExpressions(attrs, key, values, source) {
  if (!attrs) return [];
  if (!ts.isJsxAttributes(attrs))
    return values.lookup(attrs, key).assignments.map(([, value]) => value);
  let resolved = [];
  for (const prop of attrs.properties) {
    if (ts.isJsxSpreadAttribute(prop)) {
      const { assignments, optional } = values.lookup(prop.expression, key);
      if (!optional) resolved = [];
      resolved.push(...assignments.map(([, value]) => value));
    } else if (nameOf(prop.name, source) === key && prop.initializer) {
      const init = prop.initializer;
      resolved = [ts.isJsxExpression(init) ? init.expression : init];
    }
  }
  return resolved.filter(Boolean);
}

function neutralValue(value, tokenRule, definitions, seen = new Set()) {
  const text = value.replace(/\s*!important\s*$/i, '').trim();
  if (!text) return true;
  if (
    /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\(/i.test(
      text,
    )
  )
    return false;
  for (const [, token] of text.matchAll(/var\(\s*(--[\w-]+)/g)) {
    if (tokenRule.test(token)) continue;
    if (seen.has(token)) return false;
    const candidates = definitions.get(token);
    if (candidates) {
      const chain = new Set([...seen, token]);
      if (
        !candidates.every((input) =>
          neutralValue(input, tokenRule, definitions, chain),
        )
      )
        return false;
    } else return false;
  }
  const remainder = text.replace(/var\(\s*--[\w-]+\s*,?/g, '(');
  if (tokenRule === typography)
    return /^(?:inherit|normal|initial|unset|revert|revert-layer)?$/.test(
      remainder.replace(/[(),\s]/g, ''),
    );
  if (
    /#|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|url)\s*\(/i.test(
      remainder,
    )
  )
    return false;
  const words =
    remainder
      .toLowerCase()
      .replace(
        /\b(?:color-mix|(?:repeating-)?(?:linear|radial|conic)-gradient)\s*\(/g,
        '(',
      )
      .replace(/-?(?:\d*\.)?\d+(?:[a-z%]+)?/g, '')
      .match(/[a-z][a-z-]*/g) ?? [];
  return words.every((word) => backgroundWords.has(word));
}

function cssRole(subjects, tracked, property) {
  return subjects
    .flatMap((subject) => {
      if (
        /^\[role=['"]?(?:alertdialog|dialog)\b|^\[data-slot=['"]?workbench-dialog-content\b/.test(
          subject,
        )
      )
        return 'dialog';
      if (
        /^\[role=['"]?(?:tab|switch|menuitem|option|combobox)\b|^\[data-slot=['"]?workbench-(?:button|switch|tabs-trigger|select-(?:trigger|item)|menu-item)\b/.test(
          subject,
        )
      )
        return 'control';
      if (subject.startsWith('.'))
        return [...(tracked?.get(subject.slice(1)) ?? [])];
      return roleOf(subject);
    })
    .find((role) => role && sizes[role].test(property));
}

function hasCardSurface(properties) {
  return (
    properties.has('border-radius') &&
    ['border', 'border-width', 'box-shadow'].some((property) =>
      properties.has(property),
    ) &&
    ['background', 'background-color'].some((property) =>
      properties.has(property),
    )
  );
}

export function collectWorkbenchIssues(root, roots, scope, graph) {
  const {
    resolveLocal,
    isOwned,
    traceableSource,
    sourceFile,
    importsOf,
    visitNodes,
  } = graph;
  const sources = new Map();
  const css = new Map();
  const seen = new Set();
  const definitions = new Map();
  const styledRoles = new Map();
  const migrated = new Set();
  const issues = [];
  const checks = [];
  const domainOf = (file) =>
    Object.keys(scope).find((domain) =>
      scope[domain].some((path) => file.startsWith(path)),
    ) ?? 'shared';
  function collect(file) {
    if (!file || !traceableSource(file) || seen.has(file)) return;
    seen.add(file);
    const input = readFileSync(join(root, file), 'utf8');
    if (file.endsWith('.css')) {
      const rules = scanCss(input, undefined, syntaxOnly);
      css.set(file, rules);
      for (const item of rules.imports) collect(resolveLocal(file, item));
    } else {
      const source = sourceFile(file, input);
      sources.set(file, { source, values: staticExpressions(source) });
      for (const item of importsOf(source)) collect(resolveLocal(file, item));
    }
  }
  for (const file of roots) collect(file);

  const capabilityFiles = new Set();
  function markCapabilityDependencies(file) {
    const entry = sources.get(file);
    if (!entry || capabilityFiles.has(file)) return;
    capabilityFiles.add(file);
    for (const specifier of importsOf(entry.source))
      markCapabilityDependencies(resolveLocal(file, specifier));
  }
  for (const file of sources.keys())
    if (domainOf(file) === 'capabilities') markCapabilityDependencies(file);

  function report(file, rule, target, line, detail) {
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([file, rule, target]))
      .digest('hex');
    issues.push({
      domain: domainOf(file),
      file,
      rule,
      detail,
      line,
      fingerprint,
    });
  }

  function remember(property, value) {
    if (!definitions.has(property)) definitions.set(property, []);
    definitions.get(property).push(value);
  }

  function inspect(file, property, value, line, target, role) {
    const identity = [target, property, value];
    const emit = (rule, remedy) =>
      report(file, rule, identity, line, `${property}: ${value} → ${remedy}`);
    if (
      /^--(?:dsw-|ar-workbench-)/.test(property) ||
      neutral.test(property) ||
      typography.test(property)
    )
      emit('ui-token-override', '使用工作台组件公开属性');
    if (role && sizes[role].test(property))
      emit(
        role === 'dialog' ? 'ui-dialog-size' : 'ui-control-size',
        role === 'dialog'
          ? '使用 DialogContent 的 size preset'
          : '使用工作台控件尺寸',
      );
    if (
      /^(?:font|font-size|line-height)$/.test(property) &&
      !neutralValue(value, typography, definitions)
    )
      emit('ui-type-role', '使用 DSH 语义排印');
    if (
      /^background(?:-color|-image)?$/.test(property) &&
      !neutralValue(value, neutral, definitions)
    )
      emit('ui-card-and-surface', '使用中性底色或公共危险状态组件');
  }

  function imported(file, module, name, walked) {
    if (!module || !name) return;
    if (
      module === publicUi ||
      module === nativeUi ||
      (factories.has(name) && module.startsWith('react'))
    )
      return { module, name };
    const from = resolveLocal(file, module);
    const entry = sources.get(from);
    if (!entry || walked.has(from)) return;
    const next = new Set([...walked, from]);
    for (const node of entry.source.statements) {
      if (
        name === 'default' &&
        ts.isExportAssignment(node) &&
        !node.isExportEquals
      )
        return binding(
          from,
          renderedTag(node.expression) ?? node.expression,
          next,
        );
      if (
        node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)
      ) {
        if (
          ts.isFunctionDeclaration(node) &&
          (node.name?.text === name ||
            (name === 'default' &&
              node.modifiers.some(
                ({ kind }) => kind === ts.SyntaxKind.DefaultKeyword,
              )))
        )
          return binding(from, renderedTag(node), next);
        if (ts.isVariableStatement(node)) {
          const declaration = node.declarationList.declarations.find(
            (item) => ts.isIdentifier(item.name) && item.name.text === name,
          );
          if (declaration) return binding(from, declaration.name, next);
        }
      }
      if (!ts.isExportDeclaration(node) || node.isTypeOnly) continue;
      const specifier = literal(node.moduleSpecifier);
      if (!node.exportClause && specifier) {
        const match = imported(from, specifier, name, next);
        if (match) return match;
      } else if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const item of node.exportClause.elements) {
          if (item.name.text !== name) continue;
          const sourceName = (item.propertyName ?? item.name).text;
          return specifier
            ? imported(from, specifier, sourceName, next)
            : binding(from, item.propertyName ?? item.name, next);
        }
      }
    }
  }

  function binding(
    file,
    expression,
    walked = new Set([file]),
    local = new Set(),
  ) {
    const entry = sources.get(file);
    const node = unwrapped(expression);
    if (!entry || !node || local.has(node)) return;
    const next = new Set([...local, node]);
    const [object, memberName] = member(node);
    const id = object ?? node;
    if (!ts.isIdentifier(id)) return;
    const declaration = entry.values.declarationOf(id);
    if (!declaration) {
      if (
        !object &&
        (ts.isJsxOpeningElement(node.parent) ||
          ts.isJsxSelfClosingElement(node.parent))
      )
        return { name: node.text, file, element: node.parent };
      return;
    }
    if (ts.isVariableDeclaration(declaration))
      return binding(
        file,
        renderedTag(declaration.initializer) ?? declaration.initializer,
        walked,
        next,
      );
    if (ts.isFunctionDeclaration(declaration))
      return binding(file, renderedTag(declaration), walked, next);
    if (ts.isImportSpecifier(declaration))
      return imported(
        file,
        literal(declaration.parent.parent.parent.moduleSpecifier),
        (declaration.propertyName ?? declaration.name).text,
        walked,
      );
    if (ts.isNamespaceImport(declaration))
      return imported(
        file,
        literal(declaration.parent.parent.moduleSpecifier),
        memberName,
        walked,
      );
    if (ts.isImportClause(declaration))
      return imported(
        file,
        literal(declaration.parent.moduleSpecifier),
        memberName ?? 'default',
        walked,
      );
  }

  function forClasses(file, entry, expressions, accept) {
    const visited = new Set();
    function inspectClasses(expression) {
      if (visited.has(expression)) return;
      visited.add(expression);
      visitNodes(expression, (node) => {
        if (ts.isIdentifier(node)) {
          for (const value of entry.values.values(node))
            if (value !== node) inspectClasses(value);
        }
        const [object, key] = member(node);
        if (!key || !object || !ts.isIdentifier(object)) return;
        const declaration = entry.values.declarationOf(object);
        if (!declaration || !ts.isImportClause(declaration)) return;
        const specifier = literal(declaration.parent.moduleSpecifier);
        if (!specifier?.endsWith('.module.css')) return;
        const target = resolveLocal(file, specifier);
        if (!target || !isOwned(target)) return;
        accept(target, key);
      });
    }
    for (const expression of expressions) inspectClasses(expression);
  }

  function* localClasses(file, className, visited = new Set()) {
    if (!file || !isOwned(file)) return;
    const key = JSON.stringify([file, className]);
    if (visited.has(key)) return;
    visited.add(key);
    yield [file, className];
    for (const declaration of css.get(file)?.declarations ?? []) {
      if (
        !['composes', 'compose-with'].includes(declaration.property) ||
        !declaration.subjects.includes('.' + className)
      )
        continue;
      const composed = declaration.value.match(
        /^([\w\s-]+?)(?:\s+from\s+(['"])(.+)\2)?$/,
      );
      if (!composed || /\sfrom\s+global$/.test(composed[1])) continue;
      const target = composed[3] ? resolveLocal(file, composed[3]) : file;
      for (const name of composed[1].trim().split(/\s+/))
        yield* localClasses(target, name, visited);
    }
  }

  function isCardSurface(file, className) {
    const properties = new Set();
    for (const [path, name] of localClasses(file, className))
      for (const declaration of css.get(path)?.declarations ?? [])
        if (declaration.subjects.includes('.' + name))
          properties.add(declaration.property);
    return hasCardSurface(properties);
  }

  function markRole(file, className, role) {
    for (const [path, name] of localClasses(file, className)) {
      if (!styledRoles.has(path)) styledRoles.set(path, new Map());
      const classes = styledRoles.get(path);
      if (!classes.has(name)) classes.set(name, new Set());
      classes.get(name).add(role);
    }
  }

  function markMigrated(file) {
    if (!file || migrated.has(file) || !isOwned(file)) return;
    migrated.add(file);
    const entry = sources.get(file);
    const imports = entry
      ? importsOf(entry.source)
      : (css.get(file)?.imports ?? []);
    for (const specifier of imports) {
      const target = resolveLocal(file, specifier);
      if (target?.endsWith('.module.css')) markMigrated(target);
    }
  }

  for (const [file, entry] of sources) {
    if (!isOwned(file) || !governs(file)) continue;
    const { source, values } = entry;
    scanControls(
      source,
      (specifier) => css.get(resolveLocal(file, specifier)),
      (rule, identity, line, detail) =>
        report(file, rule, identity, line, detail),
      { cssOnly: true, tracker: syntaxOnly },
    );
    const imports = importsOf(source);
    if (imports.has(publicUi)) markMigrated(file);
    const factoryAliases = new Set(factories);
    for (const statement of source.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !['react', 'react/jsx-runtime', 'react/jsx-dev-runtime'].includes(
          literal(statement.moduleSpecifier),
        )
      )
        continue;
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings))
        for (const item of bindings.elements)
          if (factories.has((item.propertyName ?? item.name).text))
            factoryAliases.add(item.name.text);
    }
    for (const specifier of imports) {
      if (
        specifier === '@base-ui/react' ||
        specifier.startsWith('@base-ui/react/') ||
        (specifier !== publicUi &&
          resolveLocal(file, specifier)?.startsWith(
            'packages/ui/src/workbench/',
          ))
      )
        report(
          file,
          'ui-control-owner',
          specifier,
          1,
          `${specifier} → 使用 ${publicUi}`,
        );
    }
    visitNodes(source, (node) => {
      let tag, attrs;
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        tag = node.tagName;
        attrs = node.attributes;
      } else if (ts.isCallExpression(node)) {
        const name = ts.isIdentifier(node.expression)
          ? node.expression.text
          : member(node.expression)[1];
        if (factoryAliases.has(name)) [tag, attrs] = node.arguments;
        const [object, setter] = member(node.expression);
        if (setter === 'setProperty' && member(object)[1] === 'style') {
          const [property] = node.arguments.map(literal);
          const value = node.arguments[1]?.getText(source);
          if (property && value !== undefined)
            checks.push([
              file,
              property,
              literal(node.arguments[1]) ?? value,
              locate(node, source),
              'style.setProperty',
            ]);
        }
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        const [object, property] = member(node.left);
        if (property && member(object)[1] === 'style')
          checks.push([
            file,
            property.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()),
            literal(unwrapped(node.right)) ?? node.right.getText(source),
            locate(node, source),
            'style assignment',
          ]);
      }
      if (!tag) return;
      const origin = binding(file, tag);
      if (origin?.module === publicUi) markMigrated(file);
      const tagName = origin?.name ?? literal(tag) ?? tag.getText(source);
      const roleValue = attributeExpressions(attrs, 'role', values, source).map(
        literal,
      );
      const role = roleValue.some(
        (value) => value === 'dialog' || value === 'alertdialog',
      )
        ? 'dialog'
        : roleOf(tagName);
      const line = locate(node, source);
      const target = tag.getText(source);
      const styles = attributeExpressions(attrs, 'style', values, source);
      const classNames = attributeExpressions(
        attrs,
        'className',
        values,
        source,
      );
      if (role) {
        const propSpreads =
          attrs && ts.isJsxAttributes(attrs)
            ? attrs.properties
                .filter(ts.isJsxSpreadAttribute)
                .map(({ expression }) => expression)
            : attrs
              ? [attrs]
              : [];
        for (const spread of propSpreads)
          if (!values.hasKnownStyleKeys(spread, { allowStyleFreeRest: true }))
            report(
              file,
              'ui-control-style',
              [target, spread.getText(source)],
              line,
              `${target} 的透传属性可能覆写控件样式`,
            );
        forClasses(file, entry, classNames, (target, name) =>
          markRole(target, name, role),
        );
        if (
          origin?.module === nativeUi &&
          (domainOf(file) !== 'shared' || dialogs.has(tagName))
        )
          report(
            file,
            'ui-control-owner',
            [tagName, node.getText(source).replace(/\s+/g, ' ')],
            line,
            `${target} → 使用 ${publicUi}`,
          );
      }
      for (const style of styles) {
        const properties = [...values.styles(style, true)];
        if (role && !values.hasKnownStyleKeys(style))
          report(
            file,
            'ui-control-style',
            [target, style.getText(source)],
            line,
            `${target} 的 style 无法静态核对，使用工作台组件公开属性`,
          );
        for (const { node: valueNode, name, text } of properties) {
          if (name.startsWith('--')) remember(name, text);
          checks.push([
            file,
            name,
            text,
            locate(valueNode, source),
            target,
            role,
          ]);
        }
      }
      if (capabilityFiles.has(file)) {
        let card = tagName === 'article' && domainOf(file) === 'capabilities';
        if (
          ['div', 'li', 'section', 'article'].includes(tagName) &&
          isMappedRow(node)
        ) {
          const owner = origin?.element ? sources.get(origin.file) : entry;
          const rowAttrs = origin?.element?.attributes ?? attrs;
          const rowClasses = attributeExpressions(
            rowAttrs,
            'className',
            owner.values,
            owner.source,
          );
          forClasses(
            origin?.file ?? file,
            owner,
            rowClasses,
            (target, name) => {
              card ||= isCardSurface(target, name);
            },
          );
          const rowStyles = attributeExpressions(
            rowAttrs,
            'style',
            owner.values,
            owner.source,
          );
          for (const style of rowStyles)
            card ||= hasCardSurface(
              new Set(
                [...owner.values.styles(style, true)].map(({ name }) => name),
              ),
            );
        }
        if (card)
          report(
            file,
            'ui-capability-card',
            [tagName, target],
            line,
            '能力目录卡片 → 使用 CapabilityCard',
          );
      }
      if (
        (tagName === 'Tag' || tagName === 'Badge') &&
        origin?.module !== publicUi
      ) {
        for (const value of attributeExpressions(
          attrs,
          'tone',
          values,
          source,
        ).flatMap((item) => [...values.values(item)].map(literal)))
          if (value && value !== 'neutral')
            report(
              file,
              'ui-card-and-surface',
              [tagName, value],
              line,
              `彩色状态 ${value} → 使用工作台 Badge`,
            );
      }
    });
  }

  for (const [file, { declarations, canonical }] of css) {
    if (!isOwned(file) || (!governs(file) && !styledRoles.has(file))) continue;
    if (canonical && file === 'apps/web/app/dsh-upstream/design-platform.css')
      continue;
    for (const {
      property,
      value,
      scope: selectors,
      subjects,
      localSelector,
      line,
    } of declarations) {
      if (property.startsWith('--')) remember(property, value);
      if (
        selectors.some((item) => !item.startsWith('@')) &&
        !selectors.some((item) => /^@(?:-\w+-)?keyframes\b/.test(item)) &&
        !localSelector
      )
        report(
          file,
          'ui-shell-style',
          [selectors, property, value],
          line,
          '样式必须限定在业务组件范围',
        );
      checks.push([
        file,
        property,
        value,
        line,
        selectors,
        cssRole(subjects, styledRoles.get(file), property),
      ]);
    }
  }
  for (const args of checks) inspect(...args);
  return issues.map((issue) => ({
    ...issue,
    migrated: migrated.has(issue.file),
  }));
}
