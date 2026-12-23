import { addAbortListener } from 'node:events';
import { randomUUID } from 'node:crypto';
import { DataAccessError } from '@allrice/database';
import type {
  PrincipalScopeCommand,
  PrincipalSkillObservation,
  PrincipalSkillRead,
  PrincipalSkillResult,
} from '@allrice/d-entry-principal/types';
import { PersonVmError } from '@allrice/person-vm';
import { SkillAuthorityError } from '../native-web/skill-dispatch-fence.js';
import {
  accountAuthorityTemporarilyUnavailable,
  awaitAccountAuthorityRead,
} from '../person-vm/model-authorization/authority-read.js';

export type PrincipalSkillSource = {
  read(
    read: PrincipalSkillRead,
    signal: AbortSignal,
  ): Promise<PrincipalSkillResult>;
  watch(
    signal: AbortSignal,
    changed: () => void,
    lost: (error: unknown) => void,
    setup: AbortSignal,
  ): Promise<{
    close(): void;
    throughCommit(signal: AbortSignal): Promise<void>;
  }>;
};

type Catalog = Extract<PrincipalSkillResult, { kind: 'catalog' }>;
type ObservedCatalog = { cut: number; result: Catalog };
const unavailable = { kind: 'unavailable' } as const;
const catalogRead = { kind: 'list', history: true } as const;
const skillReadDeadlineMs = 3_000;

function skillReadFailure(error: unknown) {
  if (error instanceof SkillAuthorityError) return error.reason;
  if (accountAuthorityTemporarilyUnavailable(error)) return 'lock_busy';
  if (
    error instanceof DataAccessError ||
    (error instanceof PersonVmError &&
      ['AUTHORIZATION_DENIED', 'LEASE_LOST'].includes(error.code))
  )
    return 'scope_lost';
  return 'read_failed';
}

function retrySkillRead(error: unknown) {
  return (
    accountAuthorityTemporarilyUnavailable(error) ||
    (error instanceof SkillAuthorityError &&
      ['lock_busy', 'revision_changed', 'catalog_changed'].includes(
        error.reason,
      ))
  );
}

async function waitForRead<T>(reading: Promise<T>, signal: AbortSignal) {
  signal.throwIfAborted();
  let listener: Disposable | undefined;
  try {
    return await Promise.race([
      reading,
      new Promise<never>((_, reject) => {
        listener = addAbortListener(signal, () => reject(signal.reason));
      }),
    ]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

/** The scope already pins the login, employee, thread and VM binding. A hint
 * freezes its delivery synchronously. Only a new verified catalog (or loss of
 * proof) retires the Guest's previous revision. */
export function observePrincipalSkills(
  source: PrincipalSkillSource,
  lifetime: AbortSignal,
  send: (command: PrincipalScopeCommand) => void,
  pageChanged: () => void,
  track: (task: Promise<void>) => void,
) {
  let cut = 0;
  let feedLost = false;
  let watcher: ReturnType<PrincipalSkillSource['watch']> | undefined;
  let watcherSetup: AbortSignal | undefined;
  let detach: (() => void) | undefined;
  let catalog: { id: string; digest: string; result: Catalog } | undefined;
  let page: string | undefined;
  let reviewing: Promise<ObservedCatalog | undefined> | undefined;
  let sharedCatalog:
    { reading: Promise<ObservedCatalog>; active: AbortSignal } | undefined;
  const expiry = () => AbortSignal.timeout(skillReadDeadlineMs);
  const deadline = (signal: AbortSignal, expires = expiry()) =>
    AbortSignal.any([lifetime, signal, expires]);

  function updatePage(result?: Catalog) {
    if (page === undefined) return;
    const next = JSON.stringify(
      result?.entries.filter((entry) => entry.userInvocable) ?? [],
    );
    if (next === page) return;
    page = next;
    pageChanged();
  }

  function retireCatalog(force = false) {
    if (catalog || force) send({ type: 'skills-changed' });
    catalog = undefined;
    updatePage();
  }

  function lost() {
    if (lifetime.aborted || feedLost) return;
    feedLost = true;
    retireCatalog(true);
  }

  function adopt(result: Catalog) {
    const digest = JSON.stringify([
      result.fence,
      [...result.entries].sort((a, b) => a.name.localeCompare(b.name)),
    ]);
    if (catalog?.digest === digest) return catalog.result;
    if (catalog) send({ type: 'skills-changed' });
    catalog = { id: randomUUID(), digest, result };
    return result;
  }

  function scopedWatch(signal: AbortSignal) {
    if (watcher && !watcherSetup?.aborted) return watcher;
    watcherSetup = signal;
    const ready = source.watch(lifetime, changed, lost, signal).then(
      (observation) => {
        if (lifetime.aborted || signal.aborted) observation.close();
        else {
          watcherSetup = undefined;
          detach = observation.close;
        }
        return observation;
      },
      (error: unknown) => {
        if (watcher === ready) watcher = undefined;
        throw error;
      },
    );
    watcher = ready;
    trackRead(ready);
    return ready;
  }

  function trackRead(read: Promise<unknown>) {
    track(
      read.then(
        () => {},
        () => {},
      ),
    );
  }

  function assertFeed(signal: AbortSignal) {
    signal.throwIfAborted();
    if (feedLost) throw new SkillAuthorityError('feed_lost');
  }

  async function readAtCut(read: PrincipalSkillRead, signal: AbortSignal) {
    assertFeed(signal);
    const watch = await waitForRead(scopedWatch(signal), signal);
    assertFeed(signal);
    const observed = cut;
    const result = await source.read(read, signal);
    assertFeed(signal);
    try {
      await watch.throughCommit(signal);
    } catch {
      assertFeed(signal);
      lost();
      throw new SkillAuthorityError('feed_lost');
    }
    assertFeed(signal);
    if (observed !== cut) throw new SkillAuthorityError('catalog_changed');
    return { cut: observed, result };
  }

  function readCatalog(signal: AbortSignal, expires: AbortSignal) {
    if (!sharedCatalog || sharedCatalog.active.aborted) {
      const active = deadline(lifetime, expires);
      const reading = awaitAccountAuthorityRead(
        active,
        async () => {
          const { cut, result } = await readAtCut(catalogRead, active);
          if (result.kind !== 'catalog' || !result.fence)
            throw new SkillAuthorityError('scope_lost');
          return { cut, result };
        },
        retrySkillRead,
      ).finally(() => {
        if (sharedCatalog?.reading === reading) sharedCatalog = undefined;
      });
      sharedCatalog = { reading, active };
      trackRead(reading);
    }
    return waitForRead(sharedCatalog.reading, signal);
  }

  function readBody(read: PrincipalSkillRead, signal: AbortSignal) {
    const reading = awaitAccountAuthorityRead(
      signal,
      () => readAtCut(read, signal),
      retrySkillRead,
    );
    trackRead(reading);
    return waitForRead(reading, signal);
  }

  function changed() {
    if (lifetime.aborted || feedLost) return;
    cut++;
    if (reviewing) return;
    send({ type: 'skills-pending' });
    const expires = expiry();
    const active = deadline(lifetime, expires);
    reviewing = (async () => {
      try {
        for (;;) {
          const next = await readCatalog(active, expires);
          assertFeed(active);
          if (next.cut !== cut) continue;
          const result = adopt(next.result);
          updatePage(result);
          return { cut: next.cut, result };
        }
      } catch (error) {
        if (!lifetime.aborted && !feedLost) {
          console.warn('[d-entry skill read] unavailable', {
            reason: skillReadFailure(error),
            kind: 'list',
          });
          retireCatalog(true);
        }
      } finally {
        reviewing = undefined;
        if (!lifetime.aborted && !feedLost) send({ type: 'skills-stable' });
      }
    })();
    track(reviewing.then(() => {}));
  }

  return {
    pinPublication(proof: PrincipalSkillObservation) {
      const observed = catalog;
      const assertCurrent = () => {
        assertFeed(lifetime);
        if (
          reviewing ||
          !observed ||
          catalog !== observed ||
          observed.id !== proof.id ||
          observed.result.fence !== proof.fence
        )
          throw new SkillAuthorityError('catalog_changed');
      };
      return {
        catalog: observed?.result.entries,
        assertCurrent,
        async verify(signal: AbortSignal) {
          const active = deadline(signal);
          for (;;) {
            assertFeed(active);
            const pending = reviewing;
            if (!pending) {
              const watch = await waitForRead(scopedWatch(active), active);
              try {
                await watch.throughCommit(active);
              } catch {
                assertFeed(active);
                lost();
                throw new SkillAuthorityError('feed_lost');
              }
            } else {
              await waitForRead(pending, active);
            }
            assertFeed(active);
            if (pending || reviewing) continue;
            assertCurrent();
            return;
          }
        },
      };
    },
    async deliver(
      read: PrincipalSkillRead,
      signal: AbortSignal,
      deliver: (result: PrincipalSkillResult) => void,
    ) {
      const expires = expiry();
      const active = deadline(signal, expires);
      if (read.kind === 'list' && read.page) page ??= '[]';
      let result: PrincipalSkillResult;
      try {
        for (;;) {
          assertFeed(active);
          const pending = reviewing;
          if (pending && read.kind === 'body') {
            await waitForRead(pending, active);
            continue;
          }
          const next = pending
            ? await waitForRead(pending, active)
            : read.kind === 'list'
              ? await readCatalog(active, expires)
              : await readBody(read, active);
          assertFeed(active);
          if (!next) throw new SkillAuthorityError('scope_lost');
          if (reviewing || next.cut !== cut) continue;
          result =
            next.result.kind === 'catalog' ? adopt(next.result) : next.result;
          if (read.kind === 'list' && read.page && catalog) {
            page = JSON.stringify(
              catalog.result.entries.filter((entry) => entry.userInvocable),
            );
            result = { ...catalog.result, observation: catalog.id };
          }
          break;
        }
      } catch (error) {
        if (signal.aborted || lifetime.aborted) return;
        const reason = feedLost ? 'feed_lost' : skillReadFailure(error);
        if (reason === 'scope_lost' && !reviewing) retireCatalog();
        console.warn('[d-entry skill read] unavailable', {
          reason,
          kind: read.kind,
        });
        result = unavailable;
      }
      if (!signal.aborted && !lifetime.aborted) deliver(result);
    },
    close() {
      detach?.();
    },
  };
}
