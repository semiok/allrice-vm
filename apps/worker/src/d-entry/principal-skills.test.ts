import { addAbortListener } from 'node:events';
import type {
  PrincipalScopeCommand,
  PrincipalSkillResult,
} from '@allrice/d-entry-principal/types';
import { PersonVmError } from '@allrice/person-vm';
import { expect, it, vi } from 'vitest';
import { deferredPromptFact } from '../native-web/prompt-observation.js';
import { SkillAuthorityError } from '../native-web/skill-dispatch-fence.js';
import {
  observePrincipalSkills,
  type PrincipalSkillSource,
} from './principal-skills.js';

const catalog = {
  kind: 'catalog',
  fence: 'catalog-fence',
  entries: [
    {
      name: 'office',
      revision: 'revision',
      description: 'Office documents',
      modelInvocable: true,
      userInvocable: true,
    },
  ],
} satisfies PrincipalSkillResult;
const body = { kind: 'body', name: 'office', revision: 'revision' } as const;
const unavailable = { kind: 'unavailable' } as const;

function fixture() {
  const lifetime = new AbortController();
  const read = vi.fn<PrincipalSkillSource['read']>().mockResolvedValue(catalog);
  const throughCommit = vi.fn(async () => {});
  let change!: () => void;
  let lose!: (error: unknown) => void;
  const watch = vi.fn<PrincipalSkillSource['watch']>(
    async (_signal, changed, lost) => {
      change = changed;
      lose = lost;
      return { close() {}, throughCommit };
    },
  );
  const source: PrincipalSkillSource = { read, watch };
  const frames: PrincipalScopeCommand[] = [];
  const pageChanged = vi.fn();
  const operations: Promise<void>[] = [];
  const observation = observePrincipalSkills(
    source,
    lifetime.signal,
    (command) => frames.push(command),
    pageChanged,
    (operation) => operations.push(operation),
  );
  const deliver = (
    request: Parameters<typeof observation.deliver>[0],
    signal = lifetime.signal,
  ) => {
    const served = vi.fn();
    return observation
      .deliver(request, signal, served)
      .then(() => served.mock.lastCall?.[0]);
  };
  return {
    read,
    watch,
    pin: observation.pinPublication,
    frames,
    throughCommit,
    pageChanged,
    deliver,
    change: () => change(),
    lose: () => lose(Error('feed lost')),
    async close() {
      lifetime.abort();
      observation.close();
      await Promise.allSettled(operations);
    },
  };
}

it('joins concurrent history and page requests at one commit cut and thaws an equal catalog', async () => {
  const h = fixture();
  const first = deferredPromptFact<PrincipalSkillResult>();
  const refresh = deferredPromptFact<PrincipalSkillResult>();
  try {
    h.read.mockReturnValueOnce(first.promise);
    const requested = Array.from({ length: 10 }, (_, index) =>
      h.deliver(
        index % 2
          ? { kind: 'list', history: true }
          : { kind: 'list', page: true },
      ),
    );
    await vi.waitFor(() => expect(h.read).toHaveBeenCalledOnce());
    expect(h.throughCommit).not.toHaveBeenCalled();
    first.resolve(catalog);
    const results = await Promise.all(requested);
    expect(results).toEqual(
      Array.from({ length: 10 }, (_, index) =>
        index % 2 ? catalog : { ...catalog, observation: expect.any(String) },
      ),
    );
    expect(results[0]?.observation).toEqual(results[2]?.observation);
    expect(h.throughCommit).toHaveBeenCalledOnce();
    h.read.mockReturnValueOnce(refresh.promise);
    h.change();
    expect(h.frames).toEqual([{ type: 'skills-pending' }]);
    const pending = h.deliver({ kind: 'list', history: true });
    await vi.waitFor(() => expect(h.read).toHaveBeenCalledTimes(2));
    refresh.resolve(structuredClone(catalog));
    await expect(pending).resolves.toBe(catalog);
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.frames).toEqual([
      { type: 'skills-pending' },
      { type: 'skills-stable' },
    ]);
    expect(h.pageChanged).not.toHaveBeenCalled();
  } finally {
    first.resolve(catalog);
    refresh.resolve(catalog);
    await h.close();
  }
});

it.each(['skill', 'login', 'VM generation', 'feed_lost'] as const)(
  'blocks a body already in flight when %s authority is lost',
  async (cause) => {
    const h = fixture();
    const held = deferredPromptFact<PrincipalSkillResult>();
    try {
      await h.deliver({ kind: 'list', page: true });
      h.read.mockReturnValueOnce(held.promise);
      const pending = h.deliver(body);
      await vi.waitFor(() => expect(h.read).toHaveBeenCalledTimes(2));
      if (cause === 'feed_lost') {
        h.lose();
        expect(h.frames).toEqual([{ type: 'skills-changed' }]);
        expect(h.pageChanged).toHaveBeenCalledOnce();
      } else {
        if (cause === 'skill') {
          h.read.mockImplementation(async (request) =>
            request.kind === 'list' ? { ...catalog, entries: [] } : unavailable,
          );
        } else {
          h.read.mockRejectedValue(
            cause === 'login'
              ? new SkillAuthorityError('scope_lost')
              : new PersonVmError('LEASE_LOST'),
          );
        }
        h.change();
        expect(h.frames).toEqual([{ type: 'skills-pending' }]);
        expect(h.pageChanged).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(h.pageChanged).toHaveBeenCalledOnce());
        expect(h.frames).toContainEqual({ type: 'skills-changed' });
      }
      held.resolve({ kind: 'body', content: 'private guide' });
      await expect(pending).resolves.toEqual(unavailable);
      await expect(h.deliver(body)).resolves.toEqual(unavailable);
    } finally {
      held.resolve(unavailable);
      await h.close();
    }
  },
);

it('rechecks a transient read within the shared deadline', async () => {
  const h = fixture();
  try {
    h.read.mockRejectedValueOnce(
      Object.assign(Error('lock busy'), { code: '55P03' }),
    );
    const a = h.deliver({ kind: 'list', history: true });
    const b = h.deliver({ kind: 'list', page: true });
    await expect(Promise.all([a, b])).resolves.toEqual([
      catalog,
      { ...catalog, observation: expect.any(String) },
    ]);
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.read.mock.calls[0]![1]).toBe(h.read.mock.calls[1]![1]);
    expect(h.frames).toEqual([]);
  } finally {
    await h.close();
  }
});

it.each(['unchanged', 'withdrawal', 'feed loss'] as const)(
  'rechecks a native page observation after %s before publishing it',
  async (cause) => {
    const h = fixture();
    const refresh = deferredPromptFact<PrincipalSkillResult>();
    try {
      const result = await h.deliver({ kind: 'list', page: true });
      const guard = h.pin({ id: result.observation, fence: result.fence });
      guard.assertCurrent();
      if (cause === 'feed loss') {
        h.lose();
        await expect(
          guard.verify(new AbortController().signal),
        ).rejects.toHaveProperty('reason', 'feed_lost');
        expect(() => guard.assertCurrent()).toThrow();
        return;
      }
      h.read.mockReturnValueOnce(refresh.promise);
      h.change();
      expect(() => guard.assertCurrent()).toThrow();
      const verifying = guard.verify(new AbortController().signal);
      if (cause === 'unchanged') {
        refresh.resolve(structuredClone(catalog));
        await expect(verifying).resolves.toBeUndefined();
        guard.assertCurrent();
      } else {
        const rejected = expect(verifying).rejects.toHaveProperty(
          'reason',
          'catalog_changed',
        );
        refresh.resolve({ ...catalog, entries: [] });
        await rejected;
        expect(() => guard.assertCurrent()).toThrow();
      }
    } finally {
      refresh.resolve(catalog);
      await h.close();
    }
  },
);

it('bounds watcher setup, detaches a cancelled reader, and retries a later catalog', async () => {
  const h = fixture();
  const started = deferredPromptFact<void>();
  const cancelled = new AbortController();
  const lateSetup = vi.fn();
  try {
    h.watch.mockImplementationOnce((_life, _change, _lost, setup) => {
      started.resolve();
      return new Promise<never>((_, reject) => {
        addAbortListener(setup, () => {
          lateSetup();
          reject(setup.reason);
        });
      });
    });
    const page = h.deliver({ kind: 'list', page: true });
    const history = h.deliver(
      { kind: 'list', history: true },
      cancelled.signal,
    );
    await started.promise;
    cancelled.abort(Error('request cancelled'));
    await expect(history).resolves.toBeUndefined();
    expect(lateSetup).not.toHaveBeenCalled();
    expect(h.read).not.toHaveBeenCalled();

    await expect(page).resolves.toEqual(unavailable);
    expect(lateSetup).toHaveBeenCalledOnce();
    await expect(h.deliver({ kind: 'list', history: true })).resolves.toBe(
      catalog,
    );
    expect(h.watch).toHaveBeenCalledTimes(2);
  } finally {
    await h.close();
  }
}, 8_000);
