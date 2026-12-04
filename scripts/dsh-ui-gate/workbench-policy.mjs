import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectWorkbenchIssues } from './workbench.mjs';

const folder = 'scripts/dsh-ui-gate';
const scopePath = `${folder}/workbench-scopes.json`;
const seedPath = `${folder}/workbench-seed.json`;
export const workbenchSeedSource = 'a7f0163d39f1822e25c0ebc626a0a82305b20ccc';
const seedDigest =
  '0bd9564c51f6fae36a3c1c2dd3793e5c5b79a3da10696e6616533e3414f5ff8d';
const domains = ['capabilities', 'employees', 'operations', 'shared'];
const shardPath = (domain) => `${folder}/workbench-baseline/${domain}.json`;
const keyOf = ({ rule, fingerprint }) => rule + ':' + fingerprint;

function readJson(root, path) {
  return JSON.parse(readFileSync(join(root, path), 'utf8'));
}

function atCommit(root, commit, path) {
  const git = (args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  if (!git(['ls-tree', '--name-only', commit, '--', path]).trim()) return;
  return JSON.parse(git(['show', `${commit}:${path}`]));
}

export function workbenchDebt(issues) {
  const debt = Object.fromEntries(domains.map((name) => [name, {}]));
  for (const issue of issues)
    (debt[issue.domain][issue.file] ??= []).push(keyOf(issue));
  return Object.fromEntries(
    domains.map((domain) => [
      domain,
      Object.fromEntries(
        Object.entries(debt[domain])
          .sort(([a], [b]) => a.localeCompare(b, 'en'))
          .map(([file, keys]) => [file, keys.sort()]),
      ),
    ]),
  );
}

export function addedWorkbenchDebt(current, previous) {
  const additions = [];
  for (const [file, keys] of Object.entries(current)) {
    const allowed = [...(previous[file] ?? [])];
    for (const key of keys) {
      const index = allowed.indexOf(key);
      if (index === -1) additions.push({ file, key });
      else allowed.splice(index, 1);
    }
  }
  return additions;
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Read the actual comparison tree. This also works in a shallow CI checkout. */
function debtAtCommit(root, commit, scope, readGraph) {
  const snapshot = mkdtempSync(join(tmpdir(), 'allrice-ui-baseline-'));
  try {
    const archive = execFileSync(
      'git',
      [
        'archive',
        commit,
        'apps/web',
        'packages/dsh-web-composition',
        'packages/ui',
        'tsconfig.base.json',
      ],
      { cwd: root, maxBuffer: 128 * 1024 * 1024 },
    );
    execFileSync('tar', ['-xf', '-', '-C', snapshot], { input: archive });
    const { roots, graph } = readGraph(snapshot);
    return workbenchDebt(collectWorkbenchIssues(snapshot, roots, scope, graph));
  } finally {
    rmSync(snapshot, { recursive: true, force: true });
  }
}

export function assertWorkbenchPolicy(root, roots, graph, readGraph, base) {
  const scope = readJson(root, scopePath);
  const seedSource = readFileSync(join(root, seedPath));
  if (createHash('sha256').update(seedSource).digest('hex') !== seedDigest)
    throw Error(
      'Workbench debt seed differs from the reviewed source snapshot',
    );
  const seed = JSON.parse(seedSource);
  if (
    seed.source !== workbenchSeedSource ||
    !same(Object.keys(seed.debt), domains) ||
    !same(Object.keys(scope), domains.slice(0, -1)) ||
    Object.values(scope).some(
      (paths) =>
        !Array.isArray(paths) ||
        !paths.length ||
        paths.some((path) => typeof path !== 'string' || !path),
    )
  )
    throw Error('Invalid workbench scope or seed provenance');
  const previousSeed = base && atCommit(root, base, seedPath);
  if (
    previousSeed &&
    (!same(previousSeed, seed) || !same(atCommit(root, base, scopePath), scope))
  )
    throw Error('Frozen workbench scope and debt seed must be preserved');
  const before = base && debtAtCommit(root, base, scope, readGraph);
  if (base === seed.source && !same(seed.debt, before))
    throw Error('Workbench debt does not match its pinned source tree');
  const problems = [];
  const effective = {};
  for (const domain of domains) {
    const file = shardPath(domain);
    const shard = existsSync(join(root, file))
      ? readJson(root, file)
      : undefined;
    const previous = base && atCommit(root, base, file);
    effective[domain] = shard ?? seed.debt[domain];
    if (previous && !shard)
      problems.push(
        `${file}: removing a tightened debt file would restore allowances`,
      );
    for (const { file, key } of addedWorkbenchDebt(
      effective[domain],
      previous || seed.debt[domain],
    ))
      problems.push(`New workbench debt (${domain}) ${file} ${key}`);
  }

  const issues = collectWorkbenchIssues(root, roots, scope, graph);
  const allowance = JSON.parse(JSON.stringify(effective));
  for (const issue of issues) {
    const approved = allowance[issue.domain][issue.file];
    const stillPresent = before && before[issue.domain][issue.file];
    const key = keyOf(issue);
    const index = approved?.indexOf(key) ?? -1;
    const previousIndex = stillPresent ? stillPresent.indexOf(key) : -1;
    if (issue.migrated || index < 0 || (before && previousIndex < 0))
      problems.push(
        `${issue.file}:${issue.line} [${issue.rule}] ${issue.detail}`,
      );
    else {
      approved.splice(index, 1);
      if (stillPresent) stillPresent.splice(previousIndex, 1);
    }
  }
  if (problems.length)
    throw Error('Workbench UI conventions failed\n' + problems.join('\n'));
  console.log(
    `Workbench UI • ${issues.length} matched legacy findings • 0 violations`,
  );
}
