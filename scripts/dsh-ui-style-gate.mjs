import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { scanControls } from './dsh-ui-gate/controls.mjs';
import { createVisualTracker, scanCss } from './dsh-ui-gate/css.mjs';
import {
  createResolver,
  importsOf,
  ownedSource,
  productionRoots,
  sourceFile,
  traceableSource,
} from './dsh-ui-gate/scope.mjs';

const baselinePath = 'scripts/dsh-ui-gate/baseline.json';
const repository = fileURLToPath(new URL('../', import.meta.url));
const resolveNative = createRequire(
  join(repository, 'packages/dsh-web-composition/package.json'),
).resolve;

export function nativeVisualTokens() {
  const tokens = new Set();
  for (const entry of [
    '@deepseek-ai/dsh-client-ui-theme/client',
    '@deepseek-ai/dsh-client-ui-primitives',
  ]) {
    const source = readFileSync(resolveNative(entry), 'utf8');
    for (const match of source.matchAll(/(--[\w-]+)["']?\s*:/g))
      tokens.add(match[1]);
    for (const match of source.matchAll(
      /\.setProperty\(\s*["'](--[\w-]+)["']/g,
    ))
      tokens.add(match[1]);
    // The published theme's font-size settings provide the variable name
    // in a role spec. The applier consumes that spec rather than literals.
    for (const match of source.matchAll(/\bvariable:\s*["'](--[\w-]+)["']/g))
      tokens.add(match[1]);
  }
  return tokens;
}

export function inspectUi(root) {
  const issues = [];
  const visited = new Set();
  const css = new Map();
  const tracker = createVisualTracker(nativeVisualTokens());
  const resolveLocal = createResolver(root);
  const ownSource = ownedSource(root);
  function reportFor(file) {
    return (rule, identity, line, detail) => {
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([file, rule, identity]))
        .digest('hex');
      issues.push({ file, rule, fingerprint, line, detail });
    };
  }
  function readCss(file) {
    if (!css.has(file)) {
      const input = readFileSync(join(root, file), 'utf8');
      css.set(
        file,
        ownSource(file)
          ? scanCss(input, reportFor(file), tracker)
          : scanCss(input),
      );
    }
    return css.get(file);
  }
  function trace(file) {
    if (!traceableSource(file) || visited.has(file)) return;
    visited.add(file);
    if (file.endsWith('.css')) {
      for (const specifier of readCss(file).imports) follow(file, specifier);
      return;
    }
    const source = sourceFile(file, readFileSync(join(root, file), 'utf8'));
    for (const specifier of importsOf(source)) follow(file, specifier);
    const cssOnly = !ownSource(file);
    scanControls(
      source,
      (specifier) => {
        const path = resolveLocal(file, specifier);
        if (path && (ownSource(path) || !cssOnly)) return readCss(path);
        if (!path && !cssOnly) return { classes: new Set() };
      },
      reportFor(file),
      { tracker, cssOnly },
    );
  }
  function follow(file, specifier) {
    const path = resolveLocal(file, specifier);
    if (path) trace(path);
  }
  for (const entry of productionRoots(root)) trace(entry);
  tracker.finish();
  return { issues, files: [...visited].filter(ownSource).length };
}

function entries(baseline, includeGroupA) {
  return Object.entries(baseline.exceptions).flatMap(([group, paths]) =>
    group === 'group-a-pending' && !includeGroupA
      ? []
      : Object.entries(paths).flatMap(([file, fingerprints]) =>
          fingerprints.map((fingerprint) =>
            JSON.stringify([group, file, fingerprint]),
          ),
        ),
  );
}

export function newExceptions(baseline, previous) {
  const allowance = counts(entries(previous, true));
  return entries(baseline, true).filter((key) => !consume(allowance, key));
}

function counts(keys) {
  const result = new Map();
  for (const key of keys) result.set(key, (result.get(key) ?? 0) + 1);
  return result;
}
function consume(count, key) {
  const remaining = count.get(key) ?? 0;
  if (!remaining) return false;
  count.set(key, remaining - 1);
  return true;
}

export function unapproved(issues, baseline, includeGroupA = true) {
  const allowance = counts(
    entries(baseline, includeGroupA).map((entry) => {
      const [, file, fingerprint] = JSON.parse(entry);
      return JSON.stringify([file, fingerprint]);
    }),
  );
  return issues.filter(
    ({ file, fingerprint }) =>
      !consume(allowance, JSON.stringify([file, fingerprint])),
  );
}

function check() {
  const args = process.argv.slice(2);
  const base = args[args.indexOf('--base') + 1];
  const baseline = JSON.parse(
    readFileSync(join(repository, baselinePath), 'utf8'),
  );
  const { issues, files } = inspectUi(repository);
  const violations = unapproved(
    issues,
    baseline,
    !args.includes('--without-group-a-pending'),
  );
  const head = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repository,
    encoding: 'utf8',
  }).trim();
  let additions = [];
  if (args.includes('--base')) {
    if (!/^[a-f0-9]{40}$/.test(base ?? ''))
      throw Error('Expected an exact base commit');
    const git = (args) =>
      execFileSync('git', args, { cwd: repository, encoding: 'utf8' }).trim();
    const existed = git(['ls-tree', '--name-only', base, baselinePath]);
    if (existed) {
      const previous = JSON.parse(git(['show', base + ':' + baselinePath]));
      if (baseline.source !== previous.source)
        throw Error('DSH UI baseline provenance changed');
      additions = newExceptions(baseline, previous);
    }
  }
  console.log(
    `DSH UI ${head} • regression base ${base && args.includes('--base') ? base : baseline.source} • ${files} files • ${issues.length - violations.length} reviewed nodes • ${violations.length + additions.length} violations`,
  );
  for (const violation of violations) {
    console.error(
      `${violation.file}:${violation.line} [${violation.rule}] ${violation.detail} (${violation.fingerprint})`,
    );
  }
  for (const entry of additions)
    console.error(`New DSH UI exception: ${entry}`);
  process.exitCode = violations.length || additions.length ? 1 : 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  check();
