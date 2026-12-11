#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadRegistry, validateSuite } from './core/registry.mjs';
import { writeReports } from './core/reporter.mjs';
import { runRegression } from './core/runner.mjs';
import { redactSecrets, SafetyGuardError } from './core/sandbox-tenant.mjs';
import { selectSubmodules } from './core/selector.mjs';

const HELP_TEXT = `AllRice Dev Modular Functional Regression CLI (scripts/dev-regression)

Usage:
  node scripts/dev-regression/cli.mjs list [--json]
  node scripts/dev-regression/cli.mjs validate [--json]
  node scripts/dev-regression/cli.mjs run [options]
  node scripts/dev-regression/cli.mjs report --input <result.json> [--out <dir>]

Run options:
  --dev                     Target local shared Dev (http://127.0.0.1:3311 + worker 3312)
  --public                  Target public Dev (https://allrice.bplabs.xyz + allrice-admin.bplabs.xyz)
  --web-url <url>           Override Web base URL
  --admin-url <url>         Override Admin base URL
  --worker-url <url>        Override Worker base URL
  --tier <fast|full>        Speed tier (default: fast)
  --all                     Run all 5 top-level modules x 23 submodules
  --modules <csv>           Select modules, module.submodule, or aliases (e.g. core,base.team,team)
  --tag <csv>               Filter submodules by tag (e.g. high-risk)
  --pack <csv>              Filter industry pack by packId (e.g. allrice.materials-science)
  --exclude <csv>           Exclude modules/submodules/aliases
  --expect-sha <sha>        Require running Web/Worker SHA prefix (7-40 hex chars)
  --creds <file>            Path to 0600 regression-admin.json credentials
  --pool-prefix <prefix>    Fixed rotating org prefix (must start with regression-, default: regression-fixed)
  --pool-slots <1|2>        Fixed rotating tenant slot count (1 or 2, default: 2)
  --slot-index <1|2>        Pin specific fixed rotating slot
  --allow-cold-vm-user      Allow full-tier cold VM probe to boot a fresh user (requires >=100 GiB free disk)
  --science-packs-dir <dir> Local M1 science-packs directory (default: ~/allrice40-dev/science-packs)
  --out <dir>               Output directory for result.json, REPORT.md, report.html, screenshots/
  --browser <path>          Explicit Chrome/Chromium executable path
  --headed                  Run browser non-headless
  --dry-run                 Resolve plan and print selected execution graph without running
  --json                    Machine-readable JSON output
`;

const BOOLEAN_FLAGS = new Set([
  'help',
  'all',
  'dev',
  'public',
  'json',
  'dry-run',
  'headed',
  'allow-cold-vm-user',
  'skip-version-lock',
  'skip-memory-check',
]);

const VALUE_FLAGS = new Set([
  'web-url',
  'admin-url',
  'worker-url',
  'tier',
  'modules',
  'tag',
  'pack',
  'exclude',
  'expect-sha',
  'creds',
  'pool-prefix',
  'pool-slots',
  'slot-index',
  'science-packs-dir',
  'out',
  'browser',
  'input',
]);

export class CliArgumentError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CliArgumentError';
    this.exitCode = 2;
  }
}

export function parseArgs(argv) {
  const args = [...argv];
  let command = 'help';
  if (args[0] && !args[0].startsWith('-')) {
    command = args.shift();
  }
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new CliArgumentError(`Unexpected positional argument "${token}"`);
    }
    const eq = token.indexOf('=');
    const key = eq !== -1 ? token.slice(2, eq) : token.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      if (eq !== -1) {
        const rawVal = token.slice(eq + 1);
        if (rawVal !== 'true' && rawVal !== 'false') {
          throw new CliArgumentError(
            `Flag --${key} takes no value (or true/false), got "${rawVal}"`,
          );
        }
        flags[key] = rawVal === 'true';
      } else {
        flags[key] = true;
      }
      continue;
    }
    if (VALUE_FLAGS.has(key)) {
      let value;
      if (eq !== -1) {
        value = token.slice(eq + 1);
      } else {
        const next = args[i + 1];
        if (!next || next.startsWith('--')) {
          throw new CliArgumentError(`Flag --${key} requires a value`);
        }
        value = next;
        i += 1;
      }
      if (!value) {
        throw new CliArgumentError(`Flag --${key} requires a non-empty value`);
      }
      flags[key] = value;
      continue;
    }
    throw new CliArgumentError(
      `Unknown flag "--${key}". Run with --help to see supported options.`,
    );
  }
  return { command, flags };
}

function handleList(flags) {
  const registry = loadRegistry();
  if (flags.json) {
    const payload = {
      modules: registry.modules.map((m) => ({
        id: m.id,
        name: m.name,
        order: m.order,
        packId: m.packId ?? null,
        submodules: m.submodules.map((s) => ({
          id: s.id,
          name: s.name,
          aliases: s.aliases,
          riskLevel: s.riskLevel,
          tier: s.tier,
          tags: s.tags,
          dependsOn: s.dependsOn,
          cleanupPolicy: s.cleanupPolicy,
          featureGate: s.featureGate ?? null,
          estimatedSeconds: s.estimatedSeconds,
          caseCount: s.cases.length,
        })),
      })),
      totalModules: registry.modules.length,
      totalSubmodules: registry.submodulesById.size,
    };
    console.log(JSON.stringify(payload, null, 2));
    return 0;
  }

  console.log(
    `AllRice Dev Regression Suite (${registry.modules.length} modules x ${registry.submodulesById.size} submodules)\n`,
  );
  for (const mod of registry.modules) {
    const packLabel = mod.packId ? ` [packId: ${mod.packId}]` : '';
    console.log(
      `[${mod.id}] ${mod.name}${packLabel} (${mod.submodules.length} submodules)`,
    );
    for (const sub of mod.submodules) {
      const risk = sub.riskLevel === 'critical' ? ' [CRITICAL]' : '';
      const gate = sub.featureGate ? ` [gated:${sub.featureGate}]` : '';
      const aliasStr = sub.aliases.length
        ? ` aliases=${sub.aliases.join(',')}`
        : '';
      console.log(
        `  - ${sub.id}${risk}${gate}: ${sub.name} (fast:${sub.estimatedSeconds.fast}s / full:${sub.estimatedSeconds.full}s, cases:${sub.cases.length}${aliasStr})`,
      );
    }
    console.log('');
  }
  return 0;
}

function handleValidate(flags) {
  const result = validateSuite();
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(
      `dev-regression validate PASS: ${result.stats.modules} modules, ${result.stats.submodules} submodules, ${result.stats.cases} cases, 0 errors.`,
    );
  } else {
    console.error(
      `dev-regression validate FAIL (${result.errors.length} error(s)):`,
    );
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
  }
  return result.ok ? 0 : 1;
}

function handleReport(flags) {
  if (!flags.input || typeof flags.input !== 'string') {
    console.error('report requires --input <path/to/result.json>');
    return 2;
  }
  const inputPath = path.resolve(flags.input);
  const summary = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const outDir = path.resolve(flags.out ?? path.dirname(inputPath));
  const artifacts = writeReports(summary, outDir, {
    screenshotBaseDir: path.dirname(inputPath),
  });
  if (flags.json) {
    console.log(JSON.stringify(artifacts, null, 2));
  } else {
    console.log(`Rendered report artifacts to ${outDir}:`);
    console.log(`  - ${artifacts.reportHtmlPath}`);
    console.log(`  - ${artifacts.reportMdPath}`);
  }
  return 0;
}

async function handleRun(flags) {
  const isPublic = Boolean(flags.public);
  const targetMode = isPublic ? 'public' : 'dev';
  const webUrl =
    flags['web-url'] ??
    (isPublic ? 'https://allrice.bplabs.xyz' : 'http://127.0.0.1:3311');
  const adminUrl =
    flags['admin-url'] ??
    (isPublic ? 'https://allrice-admin.bplabs.xyz' : webUrl);
  const workerUrl =
    flags['worker-url'] ?? (isPublic ? '' : 'http://127.0.0.1:3312');

  if (flags['dry-run']) {
    const registry = loadRegistry();
    const plan = selectSubmodules(registry, {
      all: Boolean(flags.all),
      modules: flags.modules,
      tag: flags.tag,
      pack: flags.pack,
      exclude: flags.exclude,
      tier: flags.tier ?? 'fast',
    });
    const out = {
      dryRun: true,
      targetMode,
      webUrl,
      adminUrl,
      workerUrl,
      tier: plan.tier,
      setupIds: plan.setupIds,
      selectedIds: plan.selectedIds,
      excludedIds: plan.excludedIds,
      executionOrder: plan.executionOrder,
      estimatedRawSeconds: plan.estimatedRawSeconds,
    };
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }

  const { summary, outDir, artifacts } = await runRegression({
    targetMode,
    webUrl,
    adminUrl,
    workerUrl,
    tier: flags.tier ?? 'fast',
    all: Boolean(flags.all),
    modules: flags.modules,
    tag: flags.tag,
    pack: flags.pack,
    exclude: flags.exclude,
    expectSha: flags['expect-sha'] ?? null,
    credsPath: flags.creds ?? undefined,
    poolPrefix: flags['pool-prefix'] ?? undefined,
    poolSlots: flags['pool-slots'] ? Number(flags['pool-slots']) : undefined,
    slotIndex: flags['slot-index'] ? Number(flags['slot-index']) : undefined,
    allowColdVmUser: Boolean(flags['allow-cold-vm-user']),
    sciencePacksDir: flags['science-packs-dir'] ?? undefined,
    outDir: flags.out ?? undefined,
    browserExecutable: flags.browser ?? undefined,
    headless: !flags.headed,
    skipVersionLock: Boolean(flags['skip-version-lock']),
    skipMemoryCheck: Boolean(flags['skip-memory-check']),
  });

  if (flags.json) {
    console.log(
      JSON.stringify(
        { ok: summary.ok, outDir, artifacts, counts: summary.counts },
        null,
        2,
      ),
    );
  } else {
    const c = summary.counts;
    console.log(
      `dev-regression ${summary.ok ? 'PASS' : 'FAIL'}: ${c.passedSubmodules}/${c.executedSubmodules} passed, ${c.failedSubmodules} failed, ${c.skippedSubmodules} skipped`,
    );
    console.log(`  HTML: ${artifacts.reportHtmlPath}`);
    console.log(`  MD:   ${artifacts.reportMdPath}`);
    console.log(`  JSON: ${artifacts.resultJsonPath}`);
  }
  return summary.ok ? 0 : 1;
}

export async function main(argv = process.argv.slice(2)) {
  try {
    const { command, flags } = parseArgs(argv);
    if (flags.help || command === 'help') {
      console.log(HELP_TEXT);
      return 0;
    }
    if (command === 'list') return handleList(flags);
    if (command === 'validate') return handleValidate(flags);
    if (command === 'report') return handleReport(flags);
    if (command === 'run') return await handleRun(flags);
    console.error(`Unknown command: ${command}\n`);
    console.error(HELP_TEXT);
    return 2;
  } catch (error) {
    if (
      error instanceof SafetyGuardError ||
      error instanceof CliArgumentError
    ) {
      console.error(redactSecrets(error.message));
      return error.exitCode;
    }
    console.error(
      redactSecrets(error instanceof Error ? error.message : String(error)),
    );
    return 1;
  }
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  process.exitCode = await main();
}
