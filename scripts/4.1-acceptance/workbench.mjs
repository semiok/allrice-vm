/* global CSS, document, setTimeout */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import {
  distribution,
  hostTimeline,
  id,
  resourceSummary,
} from './evidence.mjs';
import { measureM1Processes } from './m1-resources.mjs';

function watchBrowser(page, origin, muxPath) {
  let navigations = 0;
  let opened = 0;
  let active = 0;
  let peak = 0;
  // Same-document History updates emit framenavigated in Playwright.
  // DOMContentLoaded counts real main-frame documents, including reloads.
  page.on('domcontentloaded', () => navigations++);
  page.on('websocket', (socket) => {
    const url = new URL(socket.url());
    if (url.pathname !== muxPath) return;
    const http = url.protocol === 'wss:' ? 'https:' : 'http:';
    if (`${http}//${url.host}` !== origin) return;
    opened++;
    peak = Math.max(peak, ++active);
    socket.once('close', () => active--);
  });
  return () => ({ navigations, opened, active, peak });
}

export async function workbench(context, employeeCount) {
  const { lease, driver, signal, record } = context;
  const { page, roster, entryPath, muxPath } = await driver.openWorkbench(
    employeeCount,
    signal,
  );
  try {
    const resourceProbe = await readFile(
      new URL('./guest-probe.mjs', import.meta.url),
      'utf8',
    );
    assert.equal(roster.length, employeeCount, 'wrong synthetic roster size');
    for (const key of ['employee', 'thread', 'session']) {
      assert.ok(
        roster.every((row) => id(row[key])),
        'missing exact roster identity',
      );
      assert.equal(
        new Set(roster.map((row) => row[key])).size,
        employeeCount,
        'duplicated roster identity',
      );
    }
    const entry = new URL(entryPath, lease.origin);
    assert.equal(entry.origin, lease.origin, 'workbench escaped loopback');
    assert.equal(
      entry.search,
      '',
      'workbench entry must not contain credentials or selectors',
    );
    assert.equal(entry.hash, '', 'unexpected URL fragment');
    assert.ok(
      typeof muxPath === 'string' &&
        muxPath.startsWith('/') &&
        !muxPath.includes('?'),
      'malformed mux route',
    );
    const browser = watchBrowser(page, lease.origin, muxPath);
    page.setDefaultTimeout(6500);
    await page.goto(entry.href, {
      waitUntil: 'domcontentloaded',
      timeout: 15000,
    });
    assert.equal(new URL(page.url()).origin, lease.origin);
    const row = (target) =>
      page.locator(`[data-row-key="session:${target.thread}"]`);
    const editor = (target) =>
      page.locator(
        `[data-conversation-session="${target.session}"] [data-composer-input][contenteditable="true"]`,
      );
    const draft = (target) => `qa-a8-${lease.runId}-${target.employee}`;
    await driver.expandRoster(page, signal);
    for (const target of roster) {
      signal.throwIfAborted();
      await row(target).click();
      await editor(target).fill(draft(target));
    }
    assert.equal(
      await page.locator('iframe').count(),
      0,
      'legacy iframe in account workbench',
    );
    const initial = await driver.currentHost(signal);
    assert.equal(initial.vmId, lease.vmId);
    assert.equal(initial.version, '0.2.1-rc.2');
    for (const mode of ['quiet', 'two-active']) {
      record('phase', { name: mode });
      const workload = await driver.setWorkload(mode, signal);
      assert.equal(workload.active, mode === 'quiet' ? 0 : 2);
      const switches = [];
      const samples = [];
      async function sample() {
        const measurement = await driver.resourceTarget(signal);
        assert.equal(measurement.vmId, lease.vmId);
        assert.equal(measurement.jobId, initial.jobId);
        assert.equal(measurement.generation, initial.generation);
        assert.equal(
          measurement.activeWork,
          workload.active,
          'workload varied during measurement',
        );
        const m1 = measureM1Processes(measurement);
        const input = {
          pid: measurement.guestPid,
          birth: measurement.guestBirth,
          ticksPerSecond: measurement.guestTicksPerSecond,
        };
        const execution = await driver.resourceProbe(
          { code: resourceProbe, input },
          signal,
        );
        assert.equal(execution.vmId, lease.vmId);
        assert.equal(execution.exitCode, 0);
        assert.ok(id(execution.receipt));
        const guest = JSON.parse(execution.stdout);
        assert.equal(guest.pid, input.pid);
        assert.equal(guest.birth, input.birth);
        const finalHost = await driver.currentHost(signal);
        assert.equal(finalHost.jobId, initial.jobId);
        assert.equal(finalHost.generation, initial.generation);
        const observation = {
          atMs: performance.now(),
          vmMemoryBytes: measurement.vmMemoryBytes,
          jobId: measurement.jobId,
          generation: measurement.generation,
          liveDsh: measurement.liveDsh,
          activeWork: measurement.activeWork,
          oomKills: guest.oomKills,
          guestTotalBytes: guest.guestTotalBytes,
          guestUsedBytes: guest.guestUsedBytes,
          dshRssBytes: guest.dshRssBytes,
          guestCpuNs: guest.guestCpuNs,
          dshCpuNs: guest.dshCpuNs,
          ...m1,
        };
        samples.push(observation);
        record('resource', { mode, ...observation });
      }
      // Start each batch with a real selection change, including batch two.
      await row(roster.at(-1)).click();
      await editor(roster.at(-1)).waitFor();
      await sample();
      for (let index = 0; index < 100; index++) {
        signal.throwIfAborted();
        const iteration = performance.now();
        const target = roster[index % employeeCount];
        const timing = await row(target).evaluate(
          async (node, { session, text }) => {
            if (node.getAttribute('aria-selected') === 'true')
              throw Error('No selection change');
            const start = performance.now();
            node.click();
            let selected;
            for (;;) {
              if (node.getAttribute('aria-selected') === 'true')
                selected ??= performance.now() - start;
              const input = document.querySelector(
                `[data-conversation-session="${CSS.escape(session)}"] [data-composer-input][contenteditable="true"]`,
              );
              if (
                selected !== undefined &&
                input?.getClientRects().length &&
                !input.closest('[inert], [hidden], [aria-disabled="true"]')
              ) {
                if (input.textContent.trim() !== text)
                  throw Error('Draft belongs to another session');
                const focusedEditor = document.activeElement?.closest(
                  '[data-composer-input]',
                );
                if (focusedEditor && focusedEditor !== input)
                  throw Error('Another session has editor focus');
                return {
                  selectedMs: selected,
                  usableMs: performance.now() - start,
                };
              }
              if (performance.now() - start > 6000)
                throw Error('Target editor did not become usable');
              await new Promise((resolve) => setTimeout(resolve, 4));
            }
          },
          { session: target.session, text: draft(target) },
          { timeout: 7000 },
        );
        switches.push(timing);
        record('switch', {
          mode,
          index,
          rosterIndex: index % employeeCount,
          ...timing,
        });
        if (performance.now() - samples.at(-1).atMs >= 5000) await sample();
        await delay(
          Math.max(0, 600 - (performance.now() - iteration)),
          undefined,
          { signal },
        );
      }
      while (
        samples.length < 12 ||
        samples.at(-1).atMs - samples[0].atMs < 55000
      ) {
        await delay(5000, undefined, { signal });
        await sample();
      }
      const selectedMs = distribution(switches.map((row) => row.selectedMs));
      const usableMs = distribution(switches.map((row) => row.usableMs));
      record('workbench-summary', {
        mode,
        employeeCount,
        selectedMs,
        usableMs,
        resources: resourceSummary(samples),
        rfcTimingTarget:
          selectedMs.p50 <= 10 && usableMs.p50 <= 20 && usableMs.p95 <= 50,
      });
    }
    assert.deepEqual(
      browser(),
      { navigations: 1, opened: 1, active: 1, peak: 1 },
      'workbench document or physical mux changed',
    );
    assert.equal(await page.locator('iframe').count(), 0);
    const current = await driver.currentHost(signal);
    assert.equal(current.jobId, initial.jobId);
    const journal = await driver.hostJournal(signal);
    assert.equal(
      journal.complete,
      true,
      'truncated process-owner event journal',
    );
    record(
      'host-journal',
      hostTimeline(journal.events, journal.startSeq, {
        vmId: lease.vmId,
        first: initial.jobId,
        last: initial.jobId,
        phase: 'workbench',
      }),
    );
  } finally {
    await page.close({ runBeforeUnload: false });
  }
}
