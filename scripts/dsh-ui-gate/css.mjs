import { createHash } from 'node:crypto';
import postcss from 'prettier/plugins/postcss';

const parser = postcss.parsers.css;
const colors =
  /^(?:color|background(?:-color)?|(?:outline|border(?:-(?:block|inline|top|right|bottom|left|start|end))*)(?:-color)?|(?:box|text)-shadow|fill|stroke)$/;
const colorSyntax = new Set(
  (
    'none transparent currentcolor inherit initial revert revert-layer unset auto normal ' +
    'in srgb srgb-linear display-p3 a98-rgb prophoto-rgb rec2020 xyz xyz-d50 xyz-d65 oklab oklch lab lch hsl hwb shorter longer increasing decreasing hue ' +
    'to at top right bottom left center circle ellipse closest-side closest-corner farthest-side farthest-corner ' +
    'inset hidden dotted dashed solid double groove ridge outset thin medium thick ' +
    'repeat no-repeat repeat-x repeat-y round space fixed local scroll border-box padding-box content-box text cover contain'
  ).split(' '),
);
const sizes =
  /^(?:font-size|line-height|border-(?:(?:start|end|top|bottom|left|right)-){0,2}radius)$/;
const keywords =
  /^(?:none|transparent|currentcolor|inherit|initial|revert(?:-layer)?|unset|auto|normal)$/i;
const allowedToken =
  /^(?:--(?:dsw-|ar-)[\w-]+|--ds-font-family-code|--dsh-(?:content|code|terminal)-font-(?:size|delta)(?:-secondary)?)$/;
// Existing token dictionaries supply the literals behind these semantics.
// Only the byte-exact published sources earn this treatment. A local
// override in a component stylesheet still follows the usual visual gate.
const canonicalDefinitions = new Map([
  [
    '15716c3ca991a30e1d64481cda76fe3f7744725cd8e4a4add61116e7337078a1',
    new Set([
      '--dsw-static-neutral-1000',
      '--dsw-static-neutral-bluish-200',
      '--dsw-static-red-100',
      '--dsw-alias-bg-mask-1',
    ]),
  ],
  [
    '09a75fcb8bc0f3d53cf6ad56585b17c0f4fc6a3038733a98fd3f0497b5001b23',
    new Set(['--ar-radius-pill']),
  ],
]);

const visualProperty = (property) =>
  colors.test(property) ||
  sizes.test(property) ||
  /^font(?:-family)?$/.test(property);
const tokenNames = (value) =>
  [...value.matchAll(/var\(\s*(--[\w-]+)/g)].map((match) => match[1]);

export function hardcodedVisual(property, value) {
  if (!visualProperty(property)) return false;
  const withoutImportance = value.replace(/\s*!important\s*$/i, '').trim();
  if (keywords.test(withoutImportance)) return false;
  if (tokenNames(value).some((name) => !allowedToken.test(name))) return true;
  // Inspect var() fallbacks too. A valid token must not hide a new raw value.
  const literal = withoutImportance
    .replace(/var\(\s*--[\w-]+\s*,?/g, '(')
    .replace(/url\((?:"[^"]*"|'[^']*'|[^)])*\)/g, '');
  if (sizes.test(property)) {
    const size = property.endsWith('radius')
      ? literal.replace(/\b(?:50|100)%/g, '')
      : literal;
    return (
      /(?:^|[^\w-])-?(?:[1-9]\d*|0?\.\d+)(?:[a-z%]+)?(?=$|[^\w-])/i.test(
        size,
      ) ||
      /\b(?:xx?-small|xx?-large|small|medium|large|smaller|larger)\b/i.test(
        size,
      )
    );
  }
  if (/^font(?:-family)?$/.test(property)) {
    return (
      !/^(?:caption|icon|menu|message-box|small-caption|status-bar)$/.test(
        literal,
      ) && literal.replace(/[(),\s]/g, '').length > 0
    );
  }
  if (
    /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\(/i.test(
      literal,
    )
  )
    return true;
  const words =
    literal
      .toLowerCase()
      .replace(/\b[a-z-]+(?=\()/g, '')
      .replace(/-?(?:\d*\.)?\d+(?:[a-z%]+)?/g, '')
      .match(/[a-z][a-z-]*/g) ?? [];
  return words.some((word) => !colorSyntax.has(word));
}

/** Follow authored custom properties across the reachable stylesheets and
 * inline declarations. An alias must not hide a literal visual value. */
export function createVisualTracker(knownTokens) {
  const definitions = new Map();
  const references = [];
  const reported = new Set();
  function fail(report, unknown) {
    if (reported.has(report)) return;
    reported.add(report);
    report(unknown);
  }
  function readTokens(property, value, report) {
    for (const name of tokenNames(value))
      references.push({ property, name, report });
  }
  return {
    inspect(property, value, report, canonical = false) {
      if (property.startsWith('--')) {
        const declarations = definitions.get(property) ?? [];
        declarations.push({ value, report, canonical });
        definitions.set(property, declarations);
      } else if (visualProperty(property)) {
        if (hardcodedVisual(property, value)) fail(report);
        readTokens(property, value, report);
      }
    },
    finish() {
      const seen = new Set();
      for (const { property, name, report } of references) {
        if (
          knownTokens &&
          allowedToken.test(name) &&
          !knownTokens.has(name) &&
          !definitions.has(name)
        )
          fail(report, name);
        const key = property + ':' + name;
        if (seen.has(key)) continue;
        seen.add(key);
        for (const definition of definitions.get(name) ?? []) {
          const canonical =
            definition.canonical &&
            (name === '--ar-radius-pill'
              ? property.endsWith('radius')
              : colors.test(property));
          if (!canonical && hardcodedVisual(property, definition.value))
            fail(definition.report);
          readTokens(property, definition.value, definition.report);
        }
      }
    },
  };
}

function selectorText(css, rule) {
  return css.slice(
    rule.selector.source.startOffset,
    rule.selector.source.endOffset,
  );
}

function decodeSelector(css, rule) {
  const raw = selectorText(css, rule);
  if (!raw.includes('\\'))
    return { tree: rule.selector, restore: (name) => name };
  // The bundled parser treats the optional space after a hex escape as a
  // combinator. Protect each escaped code point before parsing the selector.
  const escapes = [];
  let marker = '__dsh_css_escape_';
  while (raw.includes(marker)) marker += '_';
  const text = raw.replace(
    /\\(?:([\da-f]{1,6})(?:\r\n|[\t\n\f\r ])?|([^\n\f\r]))/gi,
    (_, hex, character) => {
      const code = hex && Number.parseInt(hex, 16);
      escapes.push(
        hex
          ? String.fromCodePoint(code > 0 && code <= 0x10ffff ? code : 0xfffd)
          : character,
      );
      return marker + (escapes.length - 1) + '__';
    },
  );
  return {
    tree: parser.parse(text + ' {}').nodes[0].selector,
    restore: (name) =>
      name.replace(
        new RegExp(marker + '(\\d+)__', 'g'),
        (_, index) => escapes[index],
      ),
  };
}

function readClasses(node, local, classes, restore) {
  if (node.type === 'selector-class' && local) classes.add(restore(node.value));
  for (const child of node.nodes ?? []) {
    if (
      child.type === 'selector-pseudo' &&
      [':global', ':local'].includes(child.value)
    ) {
      const childLocal = child.value === ':local';
      if (child.nodes?.length) readClasses(child, childLocal, classes, restore);
      else local = childLocal;
    } else readClasses(child, local, classes, restore);
  }
}

function* selectorSubjects(node, restore, parent) {
  if (node.type === 'selector-selector') {
    const children = node.nodes ?? [];
    const boundary = children.findLastIndex(
      (child) => child.type === 'selector-combinator',
    );
    if (boundary >= 0) yield '*';
    for (const child of children.slice(boundary + 1))
      yield* selectorSubjects(child, restore, parent);
  } else if (
    node.type === 'selector-root' ||
    (node.type === 'selector-pseudo' &&
      [':is', ':where', ':global', ':local'].includes(node.value))
  ) {
    for (const child of node.nodes ?? [])
      yield* selectorSubjects(child, restore, parent);
  } else if (node.type === 'selector-nesting') {
    yield* parent;
  } else if (node.type === 'selector-class') yield '.' + restore(node.value);
  else if (node.type === 'selector-universal') yield '*';
  else if (node.type === 'selector-tag') yield restore(node.value);
  else if (node.type === 'selector-attribute')
    yield `[${node.attribute}${node.operator ?? ''}${node.value ?? ''}]`;
}

function isLocalSelector(node) {
  if (node.type === 'selector-selector') {
    let local = true;
    for (const child of node.nodes ?? []) {
      if (child.type === 'selector-pseudo' && !child.nodes?.length) {
        if (child.value === ':global') local = false;
        if (child.value === ':local') local = true;
      }
      if (local && (child.type === 'selector-class' || isLocalSelector(child)))
        return true;
    }
    return false;
  }
  return (
    (node.type === 'selector-root' ||
      (node.type === 'selector-pseudo' &&
        [':is', ':where', ':local'].includes(node.value))) &&
    !!node.nodes?.length &&
    node.nodes.every(isLocalSelector)
  );
}

export function scanCss(css, report = () => {}, tracker) {
  const visuals = tracker ?? createVisualTracker();
  const canonical = canonicalDefinitions.get(
    createHash('sha256').update(css).digest('hex'),
  );
  const tree = parser.parse(css);
  const classes = new Set();
  const imports = [];
  const declarations = [];
  function visit(node, scope, subjects, localSelector) {
    if (node.type === 'css-rule' && node.selector?.type === 'selector-root') {
      const { tree: selector, restore } = decodeSelector(css, node);
      readClasses(selector, true, classes, restore);
      const selected = [...selectorSubjects(selector, restore, subjects)];
      if (selected.length > 0) subjects = selected;
      const raw = selectorText(css, node).trim().replace(/\s+/g, ' ');
      localSelector ||= raw === ':export' || isLocalSelector(selector);
      if (raw === ':export') {
        for (const child of node.nodes ?? []) {
          if (child.type === 'css-decl') classes.add(child.prop);
        }
      }
      scope = [...scope, raw];
    }
    if (node.type === 'css-atrule') {
      const prelude = css.slice(
        node.source.startOffset,
        node.nodes?.[0]?.source.startOffset ?? node.source.endOffset,
      );
      if (node.name === 'import') {
        const params = node.params?.text?.replace(
          /^\s*(?:\/\*[\s\S]*?\*\/\s*)*/,
          '',
        );
        const location = params?.match(
          /^(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s;)]+))/i,
        );
        const specifier = location?.[1] ?? location?.[2] ?? location?.[3];
        if (specifier) imports.push(specifier);
      }
      scope = [...scope, prelude.split('{', 1)[0].trim().replace(/\s+/g, ' ')];
    }
    if (node.type === 'css-decl') {
      const value = node.value?.text?.trim() ?? '';
      const property = node.prop.startsWith('--')
        ? node.prop
        : node.prop.toLowerCase();
      declarations.push({
        property,
        value,
        scope,
        subjects,
        localSelector,
        line: node.source.start.line,
      });
      visuals.inspect(
        property,
        value,
        (unknown) =>
          report(
            'visual-token',
            [...scope, node.prop, value],
            node.source.start.line,
            `${node.prop}: ${value}${unknown ? ` uses undefined token ${unknown}` : ''}`,
          ),
        canonical?.has(property),
      );
      if (node.prop === 'composes' || node.prop === 'compose-with') {
        const specifier = value.match(/\bfrom\s+["']([^"']+)["']/)?.[1];
        if (specifier) imports.push(specifier);
      }
    }
    for (const child of node.nodes ?? [])
      visit(child, scope, subjects, localSelector);
  }
  visit(tree, [], [], false);
  if (!tracker) visuals.finish();
  return { classes, imports, declarations, canonical: !!canonical };
}
