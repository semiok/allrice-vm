import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertions,
  CaseSkippedError,
  RegressionAssertionError,
} from './assertions.mjs';
import { createBrowserController } from './browser.mjs';
import { createFeatureGateProber } from './feature-gates.mjs';
import { loadRegistry } from './registry.mjs';
import { writeReports } from './reporter.mjs';
import {
  assertSafePoolConfig,
  createSandboxTenant,
  SafetyGuardError,
} from './sandbox-tenant.mjs';
import { selectSubmodules } from './selector.mjs';
import {
  captureVersionSnapshot,
  evaluateVersionLock,
} from './version-lock.mjs';
import { createWave2TimingCollector } from './wave2-timing.mjs';

export function checkHostMemoryPressure() {
  if (process.platform !== 'darwin') {
    return { checked: false, ok: true, freePercent: null, note: 'non-macos' };
  }
  try {
    const raw = execFileSync('memory_pressure', ['-Q'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const match = raw.match(/(\d+)%/);
    const freePercent = match ? Number.parseInt(match[1], 10) : null;
    return {
      checked: true,
      ok: freePercent === null ? true : freePercent >= 20,
      recommendedOk: freePercent === null ? true : freePercent >= 40,
      freePercent,
      raw: raw.trim(),
    };
  } catch {
    return { checked: false, ok: true, freePercent: null, note: 'unavailable' };
  }
}

export function checkHostFreeDiskGiB(targetDir = os.homedir()) {
  try {
    const stat = fs.statfsSync(targetDir);
    const freeBytes = Number(stat.bavail) * Number(stat.bsize);
    return Number((freeBytes / 1024 ** 3).toFixed(2));
  } catch {
    return null;
  }
}

export function buildDefaultOutputDir(sha) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const shortSha = (
    sha && /^[0-9a-f]{7,40}$/i.test(sha) ? sha : 'unknown'
  ).slice(0, 8);
  return path.join(
    os.homedir(),
    'allrice40-dev',
    'qa',
    'dev-regression',
    `${stamp}-${shortSha}`,
  );
}

function summarizeSubmoduleStatus(caseResults, gatedReason) {
  if (gatedReason) return 'skip';
  if (caseResults.some((c) => c.status === 'fail')) return 'fail';
  if (caseResults.length > 0 && caseResults.every((c) => c.status === 'skip')) {
    return 'skip';
  }
  return 'pass';
}

function buildRerunCommand(targetMode, tier, submoduleId) {
  const targetFlag = targetMode === 'public' ? '--public' : '--dev';
  return `node scripts/dev-regression/cli.mjs run ${targetFlag} --tier ${tier} --modules ${submoduleId}`;
}

function collectCaseTelemetry(handles) {
  const consoleErrors = [];
  const pageErrors = [];
  const httpErrors = [];
  for (const h of handles) {
    consoleErrors.push(...(h.telemetry?.consoleErrors ?? []));
    pageErrors.push(...(h.telemetry?.pageErrors ?? []));
    httpErrors.push(...(h.telemetry?.httpErrors ?? []));
  }
  return { consoleErrors, pageErrors, httpErrors };
}

/**
 * Core regression runner with strict isolation and continue-on-error semantics:
 * - Validates safety pool guard BEFORE any network or filesystem I/O
 * - Captures start/end Web & Worker SHA version locks
 * - Uses fixed rotating regression-* sandbox tenant with strict safety guard
 * - Isolates per-case handles & telemetry (never leaks across cases)
 * - Auto-fails cases on uncaught pageerror, HTTP 5xx, or unexpected console.error
 * - Always runs 100% product-API cleanup in finally and redacts entire summary
 */
export async function runRegression(options = {}) {
  const startedAt = new Date().toISOString();
  const runT0 = Date.now();

  // Fail-closed BEFORE any network calls or output directory creation (P2-4).
  assertSafePoolConfig({
    poolPrefix: options.poolPrefix,
    poolSlots: options.poolSlots,
    slotIndex: options.slotIndex,
  });

  const registry =
    options.registry ?? loadRegistry({ suiteRoot: options.suiteRoot });
  const plan = selectSubmodules(registry, {
    all: options.all,
    modules: options.modules,
    tag: options.tag,
    pack: options.pack,
    exclude: options.exclude,
    tier: options.tier ?? 'fast',
  });

  const targetMode = options.targetMode ?? 'dev';
  const env = {
    targetMode,
    webUrl: String(options.webUrl ?? 'http://127.0.0.1:3311').replace(
      /\/$/,
      '',
    ),
    adminUrl: String(
      options.adminUrl ?? options.webUrl ?? 'http://127.0.0.1:3311',
    ).replace(/\/$/, ''),
    workerUrl: options.workerUrl
      ? String(options.workerUrl).replace(/\/$/, '')
      : '',
    sciencePacksDir:
      options.sciencePacksDir ??
      process.env.ALLRICE_SCIENCE_PACKS_DIR ??
      path.join(os.homedir(), 'allrice40-dev', 'science-packs'),
    repoRoot: options.repoRoot ?? path.resolve(registry.suiteRoot, '../..'),
    allowColdVmUser: Boolean(options.allowColdVmUser),
    freeDiskGiB: checkHostFreeDiskGiB(),
  };

  const memoryGuard = options.skipMemoryCheck
    ? { checked: false, ok: true, freePercent: null, note: 'skipped' }
    : checkHostMemoryPressure();

  const wave2Collector = createWave2TimingCollector();
  const gates = createFeatureGateProber({
    webUrl: env.webUrl,
    fetchImpl: options.fetchImpl,
    overrides: options.featureGateOverrides,
  });

  const sandbox = createSandboxTenant({
    webUrl: env.webUrl,
    adminUrl: env.adminUrl,
    credsPath: options.credsPath,
    poolPrefix: options.poolPrefix,
    poolSlots: options.poolSlots,
    slotIndex: options.slotIndex,
    fetchImpl: options.fetchImpl,
  });

  const versionStart = options.skipVersionLock
    ? {
        capturedAt: new Date().toISOString(),
        web: {
          ok: true,
          status: 'ready',
          sourceSha: '0'.repeat(40),
          bootId: 'mock',
        },
        worker: {
          ok: true,
          skipped: true,
          sourceSha: '0'.repeat(40),
          bootId: '',
        },
      }
    : await captureVersionSnapshot(env, { fetchImpl: options.fetchImpl });

  const outDir = path.resolve(
    options.outDir ?? buildDefaultOutputDir(versionStart.web.sourceSha),
  );
  fs.mkdirSync(outDir, { recursive: true });

  const browser = createBrowserController({
    headless: options.headless !== false,
    browserExecutable: options.browserExecutable,
    playwrightCorePath: options.playwrightCorePath,
    browserFactory: options.browserFactory,
    repoRoot: env.repoRoot,
    wave2Collector,
    redact: sandbox.redact,
  });

  const submoduleResults = [];
  const setupResults = [];
  const sharedState = {
    employees: [],
    panelEmployeeInstanceId: null,
    activeSessionId: null,
    uploadedFiles: [],
    createdMemories: [],
    createdTasks: [],
  };
  let cleanupReceipt = null;
  let fatalSetupError = null;

  async function executeSubmodule(sub, isSetupOnly) {
    const subT0 = Date.now();
    const caseManifestMap = new Map(sub.cases.map((c) => [c.id, c]));
    const caseResults = [];
    const submoduleHandles = [];

    if (sub.featureGate) {
      const gateStatus = await gates.check(sub.featureGate, {
        cookie: sandbox.state.userA?.cookie,
      });
      if (!gateStatus.available) {
        for (const c of sub.cases) {
          caseResults.push({
            id: c.id,
            title: c.title,
            tier: c.tier,
            status: 'skip',
            gated: true,
            gateName: sub.featureGate,
            reason: gateStatus.reason,
            durationMs: 0,
            sourceRefs: c.sourceRefs,
            consoleErrors: [],
            pageErrors: [],
            httpErrors: [],
            metrics: {},
            screenshot: null,
          });
        }
        return {
          id: sub.id,
          moduleId: sub.moduleId,
          moduleName: sub.moduleName,
          name: sub.name,
          riskLevel: sub.riskLevel,
          prRefs: sub.prRefs ?? [],
          featureGate: sub.featureGate,
          isSetupOnly,
          status: 'skip',
          note: gateStatus.reason,
          durationMs: Date.now() - subT0,
          cases: caseResults,
          rerunCommand: buildRerunCommand(targetMode, plan.tier, sub.id),
        };
      }
    }

    let modExports;
    try {
      const loader =
        options.moduleLoader ??
        ((entryPath) => import(pathToFileURL(entryPath).href));
      modExports = await loader(sub.entryPath, sub);
      if (typeof modExports?.run !== 'function') {
        throw new Error(
          `Submodule ${sub.id} does not export async function run(ctx)`,
        );
      }
    } catch (error) {
      const errMsg = sandbox.redact(
        error instanceof Error ? error.message : String(error),
      );
      for (const c of sub.cases) {
        caseResults.push({
          id: c.id,
          title: c.title,
          tier: c.tier,
          status: 'fail',
          gated: false,
          reason: `Module load failed: ${errMsg}`,
          expected: 'valid submodule run(ctx) export',
          actual: errMsg,
          durationMs: 0,
          sourceRefs: c.sourceRefs,
          consoleErrors: [],
          pageErrors: [],
          httpErrors: [],
          metrics: {},
          screenshot: null,
        });
      }
      return {
        id: sub.id,
        moduleId: sub.moduleId,
        moduleName: sub.moduleName,
        name: sub.name,
        riskLevel: sub.riskLevel,
        prRefs: sub.prRefs ?? [],
        featureGate: sub.featureGate ?? null,
        isSetupOnly,
        status: 'fail',
        note: `Module load failed: ${errMsg}`,
        durationMs: Date.now() - subT0,
        cases: caseResults,
        rerunCommand: buildRerunCommand(targetMode, plan.tier, sub.id),
      };
    }

    async function runCase(caseId, fn) {
      const meta = caseManifestMap.get(caseId) ?? {
        id: caseId,
        title: caseId,
        tier: 'fast',
        sourceRefs: [],
      };
      if (plan.tier === 'fast' && meta.tier === 'full') {
        caseResults.push({
          id: meta.id,
          title: meta.title,
          tier: meta.tier,
          status: 'skip',
          gated: false,
          reason: 'skipped: tier=fast (runs in --tier full)',
          durationMs: 0,
          sourceRefs: meta.sourceRefs,
          consoleErrors: [],
          pageErrors: [],
          httpErrors: [],
          metrics: {},
          screenshot: null,
        });
        return;
      }

      const caseT0 = Date.now();
      const metrics = {};
      const notes = [];
      const caseHandles = [];
      let allowConsoleErrors = false;

      const t = {
        skip(reason, details = {}) {
          throw new CaseSkippedError(reason, details);
        },
        allowConsoleErrors() {
          allowConsoleErrors = true;
        },
        attachMetric(key, value) {
          metrics[key] = sandbox.redact(value);
        },
        note(text) {
          notes.push(sandbox.redact(String(text)));
        },
        async newPage(viewport, colorScheme, extra = {}) {
          const handle = await browser.newIsolatedPage({
            viewport,
            colorScheme,
            baseUrl: env.webUrl,
            cookie: extra.anonymous
              ? null
              : (extra.cookie ?? sandbox.state.userA?.cookie),
            reducedMotion: extra.reducedMotion,
          });
          caseHandles.push(handle);
          return handle;
        },
      };

      try {
        await fn(t);
        const { consoleErrors, pageErrors, httpErrors } =
          collectCaseTelemetry(caseHandles);

        // Auto-fail on uncaught pageerror, HTTP 5xx, or unexpected console.error (P2-2).
        if (
          pageErrors.length > 0 ||
          httpErrors.length > 0 ||
          (!allowConsoleErrors && consoleErrors.length > 0)
        ) {
          const summaryBits = [];
          if (pageErrors.length > 0) {
            summaryBits.push(
              `${pageErrors.length} uncaught pageerror (${pageErrors[0]})`,
            );
          }
          if (httpErrors.length > 0) {
            summaryBits.push(
              `${httpErrors.length} HTTP 5xx (${httpErrors[0].method} ${httpErrors[0].url} -> ${httpErrors[0].status})`,
            );
          }
          if (!allowConsoleErrors && consoleErrors.length > 0) {
            summaryBits.push(
              `${consoleErrors.length} console.error (${consoleErrors[0]})`,
            );
          }
          throw new RegressionAssertionError(
            `Runtime error captured during case: ${summaryBits.join('; ')}`,
            {
              expected: '0 pageerror, 0 HTTP 5xx, 0 console.error',
              actual: summaryBits.join('; '),
              sourceRefs: meta.sourceRefs,
            },
          );
        }

        caseResults.push({
          id: meta.id,
          title: meta.title,
          tier: meta.tier,
          status: 'pass',
          gated: false,
          reason: notes.join(' · ') || 'ok',
          durationMs: Date.now() - caseT0,
          sourceRefs: meta.sourceRefs,
          consoleErrors,
          pageErrors,
          httpErrors,
          metrics,
          screenshot: null,
        });
      } catch (error) {
        if (error instanceof SafetyGuardError) {
          throw error;
        }
        if (error instanceof CaseSkippedError) {
          caseResults.push({
            id: meta.id,
            title: meta.title,
            tier: meta.tier,
            status: 'skip',
            gated: error.gated,
            gateName: error.gateName,
            reason: sandbox.redact(error.reason),
            durationMs: Date.now() - caseT0,
            sourceRefs: meta.sourceRefs,
            consoleErrors: [],
            pageErrors: [],
            httpErrors: [],
            metrics,
            screenshot: null,
          });
          return;
        }

        // Only screenshot a live (non-closed) handle belonging strictly to THIS case (P2-1).
        const openHandle = [...caseHandles]
          .reverse()
          .find((h) => !h.isClosed?.());
        const shot = openHandle
          ? await browser.captureFailureScreenshot(
              openHandle.page,
              outDir,
              sub.id,
              meta.id,
            )
          : null;
        const { consoleErrors, pageErrors, httpErrors } =
          collectCaseTelemetry(caseHandles);
        const isAssertion = error instanceof RegressionAssertionError;
        const message = sandbox.redact(
          error instanceof Error ? error.message : String(error),
        );
        const expected = isAssertion
          ? sandbox.redact(String(error.expected ?? ''))
          : 'no uncaught exception';
        const actual = isAssertion
          ? sandbox.redact(String(error.actual ?? message))
          : message;

        caseResults.push({
          id: meta.id,
          title: meta.title,
          tier: meta.tier,
          status: 'fail',
          gated: false,
          reason: message,
          expected,
          actual,
          durationMs: Date.now() - caseT0,
          sourceRefs:
            isAssertion && error.sourceRefs.length > 0
              ? error.sourceRefs
              : meta.sourceRefs,
          consoleErrors,
          pageErrors,
          httpErrors,
          metrics,
          screenshot: shot?.relativePath ?? null,
        });
      } finally {
        for (const h of caseHandles) {
          await h.close();
        }
      }
    }

    const ctx = {
      tier: plan.tier,
      isSetupOnly,
      env,
      outDir,
      sandbox,
      shared: sharedState,
      gates,
      wave2: wave2Collector,
      assert: assertions,
      case: runCase,
      newPage: async (viewport, colorScheme, extra = {}) => {
        const handle = await browser.newIsolatedPage({
          viewport,
          colorScheme,
          baseUrl: env.webUrl,
          cookie: extra.anonymous
            ? null
            : (extra.cookie ?? sandbox.state.userA?.cookie),
          reducedMotion: extra.reducedMotion,
        });
        submoduleHandles.push(handle);
        return handle;
      },
    };

    try {
      await modExports.run(ctx);
    } catch (error) {
      if (error instanceof SafetyGuardError) throw error;
      const msg = sandbox.redact(
        error instanceof Error ? error.message : String(error),
      );
      const openSubHandle = [...submoduleHandles]
        .reverse()
        .find((h) => !h.isClosed?.());
      const { consoleErrors, pageErrors, httpErrors } =
        collectCaseTelemetry(submoduleHandles);
      caseResults.push({
        id: `${sub.id}__unhandled`,
        title: `${sub.name} (unhandled submodule error)`,
        tier: plan.tier,
        status: 'fail',
        gated: false,
        reason: msg,
        expected: 'submodule completes without unhandled throw',
        actual: msg,
        durationMs: Date.now() - subT0,
        sourceRefs: sub.cases[0]?.sourceRefs ?? [],
        consoleErrors,
        pageErrors,
        httpErrors,
        metrics: {},
        screenshot: openSubHandle
          ? ((
              await browser.captureFailureScreenshot(
                openSubHandle.page,
                outDir,
                sub.id,
                'unhandled',
              )
            )?.relativePath ?? null)
          : null,
      });
    } finally {
      for (const h of submoduleHandles) {
        await h.close();
      }
    }

    const status = summarizeSubmoduleStatus(caseResults, null);
    const failedCase = caseResults.find((c) => c.status === 'fail');
    const skippedCase = caseResults.find((c) => c.status === 'skip' && c.gated);
    const passedCount = caseResults.filter((c) => c.status === 'pass').length;
    const executedCount = caseResults.filter((c) => c.status !== 'skip').length;
    const tierSkippedCount = caseResults.filter(
      (c) => c.status === 'skip' && !c.gated,
    ).length;
    const note = failedCase
      ? `${failedCase.id}: ${failedCase.reason}`
      : skippedCase
        ? skippedCase.reason
        : `${passedCount}/${executedCount} 用例通过${tierSkippedCount > 0 ? `（${tierSkippedCount} 项 full 档跳过）` : ''}`;

    return {
      id: sub.id,
      moduleId: sub.moduleId,
      moduleName: sub.moduleName,
      name: sub.name,
      riskLevel: sub.riskLevel,
      prRefs: sub.prRefs ?? [],
      featureGate: sub.featureGate ?? null,
      isSetupOnly,
      status,
      note,
      durationMs: Date.now() - subT0,
      cases: caseResults,
      rerunCommand: buildRerunCommand(targetMode, plan.tier, sub.id),
    };
  }

  try {
    if (!options.skipSandboxInit) {
      await sandbox.init(options.adminCredentials ?? null);
    }

    for (const setupSub of plan.setupSubmodules) {
      const result = await executeSubmodule(setupSub, true);
      setupResults.push(result);
    }

    for (const sub of plan.selectedSubmodules) {
      const result = await executeSubmodule(sub, false);
      submoduleResults.push(result);
    }
  } catch (error) {
    if (error instanceof SafetyGuardError) {
      throw error;
    }
    fatalSetupError = sandbox.redact(
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    await browser.closeAll();
    cleanupReceipt = await sandbox.cleanup();
  }

  const versionEnd = options.skipVersionLock
    ? versionStart
    : await captureVersionSnapshot(env, { fetchImpl: options.fetchImpl });
  const versionLock = evaluateVersionLock(
    versionStart,
    versionEnd,
    options.expectSha ?? null,
  );

  const passedSubmodules = submoduleResults.filter(
    (s) => s.status === 'pass',
  ).length;
  const failedSubmodules = submoduleResults.filter(
    (s) => s.status === 'fail',
  ).length;
  const skippedSubmodules = submoduleResults.filter(
    (s) => s.status === 'skip',
  ).length;
  const allCases = submoduleResults.flatMap((s) => s.cases);
  const consoleErrorCount = allCases.reduce(
    (sum, c) =>
      sum + (c.consoleErrors?.length ?? 0) + (c.pageErrors?.length ?? 0),
    0,
  );
  const http5xxCount = allCases.reduce(
    (sum, c) => sum + (c.httpErrors?.length ?? 0),
    0,
  );

  // Full defense-in-depth redaction pass across the entire summary before persisting (P1-3).
  const summary = sandbox.redact({
    schemaVersion: 1,
    runId: path.basename(outDir),
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - runT0,
    tier: plan.tier,
    targetMode,
    env: {
      webUrl: env.webUrl,
      adminUrl: env.adminUrl,
      workerUrl: env.workerUrl,
      sciencePacksDir: env.sciencePacksDir,
    },
    memoryGuard,
    versionLock,
    fatalSetupError,
    featureGates: gates.snapshot(),
    cleanupReceipt,
    wave2Timing: wave2Collector.summarize(),
    counts: {
      totalSubmodules: submoduleResults.length,
      passedSubmodules,
      failedSubmodules,
      skippedSubmodules,
      executedSubmodules: passedSubmodules + failedSubmodules,
      totalCases: allCases.length,
      passedCases: allCases.filter((c) => c.status === 'pass').length,
      failedCases: allCases.filter((c) => c.status === 'fail').length,
      skippedCases: allCases.filter((c) => c.status === 'skip').length,
      consoleErrorCount,
      http5xxCount,
    },
    modules: registry.modules
      .map((mod) => {
        const subs = submoduleResults.filter((s) => s.moduleId === mod.id);
        return {
          id: mod.id,
          name: mod.name,
          description: mod.description,
          packId: mod.packId ?? null,
          submodules: subs,
        };
      })
      .filter((m) => m.submodules.length > 0),
    setupResults,
    ok:
      !fatalSetupError &&
      failedSubmodules === 0 &&
      versionLock.ok &&
      Boolean(cleanupReceipt?.poolRestored),
  });

  const artifacts = writeReports(summary, outDir, {
    suiteRoot: registry.suiteRoot,
  });

  return {
    summary,
    outDir,
    artifacts,
  };
}
