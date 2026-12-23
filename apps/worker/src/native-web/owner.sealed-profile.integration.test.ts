import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  closeServer,
  deferred,
  listen,
} from '../../../../packages/model-gateway/src/gateway.fixture.js';
import {
  DEntryProfileGraphSchema,
  DSH_INSTALLED_DISTRIBUTION,
} from '@allrice/contracts';
import type { DEntryPageNativeCall } from '@allrice/d-entry-principal/types';
import { TYPERT_REMOTE as Session } from '@deepseek-ai/dsh-api-session-controller/remote';
import { nativeWebAuthArtifact } from '@allrice/person-vm';
import {
  holdReleasedProfile,
  readReleasedGuestProfile,
} from '../d-entry/released-profile.js';
import { accountOpenAiSolHighModelInfo } from '../person-vm/production-openai-runtime.js';
import { accountPresentationMutationArgs } from './account-presentation-rpc.js';
import { setupNativeWebFixture } from './owner.native.fixture.js';
import { waitForPromptFact } from './prompt-observation.js';
import * as NativeTransport from './transport.js';

const roots: string[] = [];
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  const results = await Promise.allSettled(
    cleanup
      .splice(0)
      .reverse()
      .map((close) => close()),
  );
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
  for (const result of results)
    if (result.status === 'rejected') throw result.reason;
});

function releasedCli() {
  const install = createRequire(
    new URL(
      '../../../../packages/dsh-web-composition/package.json',
      import.meta.url,
    ),
  );
  return join(
    dirname(install.resolve('@deepseek-ai/dsh/package.json')),
    'lib/bin.js',
  );
}

// This suite starts the full CLI with a test gate that deliberately holds
// appReady until another process has attempted the first artifact read.
const sealedStartupTimeoutMs = 20_000;

function assertOneNativeLogin(startup: {
  reads: number;
  receipts: number;
  events: string[];
}) {
  expect(startup.reads).toBe(1);
  expect(startup.receipts).toBe(1);
  expect(startup.events.indexOf('reader-enoent')).toBeGreaterThanOrEqual(0);
  expect(startup.events.indexOf('reader-enoent')).toBeLessThan(
    startup.events.indexOf('mux-probe'),
  );
  expect(startup.events.filter((event) => event !== 'reader-enoent')).toEqual([
    'before-app-ready',
    'mux-probe',
    'reader-open',
    'api-login',
    'index-login',
  ]);
}

it.each([false, true])(
  'attests the real rc.2 account Host against its restricted release graph (Goal %s)',
  {
    timeout: 30_000,
  },
  async (accountGoalEnabled) => {
    // Goal=true loads native Goal definitions and then mounts the employee
    // tool guard in the same Cordis fiber before releasing the startup gate.
    const f = await setupNativeWebFixture(
      releasedCli(),
      roots,
      cleanup,
      undefined,
      {
        accountHost: true,
        accountGoalEnabled,
        historicalModels: [accountOpenAiSolHighModelInfo],
        startupTimeoutMs: sealedStartupTimeoutMs,
      },
    );
    const signal = AbortSignal.timeout(15_000);
    const profile = await holdReleasedProfile(
      f.seal.directory,
      {
        revoked: f.owner.revoked,
        readImmutableGraph: (active) =>
          f.owner.readImmutableGraphFor(f.context, active),
        readImmutableBundle: (reference, bytes, active) =>
          f.owner.readImmutableBundleFor(f.context, reference, bytes, active),
      },
      signal,
      f.seal.manifestSha256,
    );
    const catalog = await f.owner.readModelCatalogFor(f.context, signal);
    if (!catalog.ok) throw Error('Native model catalog unavailable');
    expect(
      catalog.value.groups.flatMap(({ models }) => models.map(({ id }) => id)),
    ).not.toContain(accountOpenAiSolHighModelInfo.id);
    const ids = profile.graph.entries.map(({ id }) => id);
    expect(ids).toContain('@allrice/dsh-web-composition');
    expect(ids).toContain('@deepseek-ai/dsh-client-ui-attachment');
    expect(ids).toContain('@deepseek-ai/dsh-client-file-upload');
    expect(ids).toContain('@deepseek-ai/dsh-client-ui-sidebar-files');
    expect(ids).toContain('@deepseek-ai/dsh-client-ui-sidebar-terminal');
    const previewId = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview';
    expect(ids).toContain(previewId);
    expect(
      profile.graph.entries.find(({ id }) => id === previewId)?.config,
    ).toMatchObject({ newFilePreview: true });
    expect(ids).not.toContain(
      '@deepseek-ai/dsh-client-ui-settings-session-log',
    );
    const scopeId = randomUUID();
    const native = f.owner.acquirePrincipal(
      {
        scopeId,
        access: 'page',
        identity: {
          ...f.principalProfile,
          organizationId: f.owner.binding.organizationId,
          personId: f.owner.binding.personId,
          threadId: null,
        },
      },
      signal,
      f.context,
    );
    try {
      const page = await native.run(signal);
      const change = (
        ns: string,
        path = 'preference',
        value: string | boolean = 'light',
      ) =>
        page.invokePage(
          {
            kind: 'page',
            scopeId,
            endpoint: 'settings/mutate',
            args: { ns, ops: [{ op: 'set', path: [path], value }] },
          },
          signal,
        );
      await expect(change('ui-theme')).resolves.toMatchObject({
        value: { ns: 'ui-theme', value: { preference: 'light' } },
      });
      await profile.assertCurrent(signal);
      await expect(change('agent-preset-registry')).rejects.toThrow();
      await expect(
        change('ui-sidebar-documentpreview', 'newFilePreview', false),
      ).rejects.toThrow();
      await profile.assertCurrent(signal);
    } finally {
      await native.close();
    }
  },
);

it(
  'saves native presentation settings and reads them in a fresh scope',
  { timeout: 30_000 },
  async () => {
    const f = await setupNativeWebFixture(
      releasedCli(),
      roots,
      cleanup,
      undefined,
      {
        accountHost: true,
        startupTimeoutMs: sealedStartupTimeoutMs,
        nativeToolEvidenceProbe: `
          export const inject = ['settings', 'appReady'];
          export function apply(ctx) {
            ctx.appReady.onReady(() => ctx.settings.mutate('ui-conversation', [
              { op: 'set', path: ['busyEnter'], value: 'steer' },
            ]));
          }
        `,
      },
    );
    const signal = AbortSignal.timeout(15_000);
    async function call(endpoint: string, args: DEntryPageNativeCall['args']) {
      const scopeId = randomUUID();
      const activity = f.owner.acquirePrincipal(
        {
          scopeId,
          access: 'page',
          identity: {
            ...f.principalProfile,
            organizationId: f.owner.binding.organizationId,
            personId: f.owner.binding.personId,
            threadId: null,
          },
        },
        signal,
        f.context,
      );
      try {
        const page = await activity.run(signal);
        return await page.invokePage(
          { kind: 'page', scopeId, endpoint, args },
          signal,
        );
      } finally {
        await activity.close();
      }
    }
    const sizes = { fontSize: 18, codeFontSize: 13, terminalFontSize: 16 };
    const textFontFamily = '"Noto Sans", sans-serif';
    const changes = accountPresentationMutationArgs.parse({
      ns: 'ui-theme',
      ops: Object.entries(sizes).map(([field, value]) => ({
        op: 'set',
        path: [field],
        value,
      })),
    });
    await expect(call('settings/mutate', changes)).resolves.toMatchObject({
      value: { ns: 'ui-theme', value: sizes },
    });
    const family = accountPresentationMutationArgs.parse({
      ns: 'ui-theme',
      ops: [{ op: 'set', path: ['textFontFamily'], value: textFontFamily }],
    });
    await expect(call('settings/mutate', family)).resolves.toMatchObject({
      value: { ns: 'ui-theme', value: { ...sizes, textFontFamily } },
    });
    expect(
      accountPresentationMutationArgs.safeParse({
        ns: 'ui-conversation',
        ops: [{ op: 'set', path: ['busyEnter'], value: 'steer' }],
      }).success,
    ).toBe(false);
    // The isolated Host starts with the historical preference. The Page may
    // read it or normalize it to queue, without being able to set steer.
    await expect(
      call('settings/mutate', {
        ns: 'ui-conversation',
        ops: [{ op: 'set', path: ['busyEnter'], value: 'steer' }],
      }),
    ).rejects.toMatchObject({
      code: 'remote-access/denied',
    });
    await expect(call('settings/describe', {})).resolves.toMatchObject({
      value: {
        namespaces: expect.arrayContaining([
          expect.objectContaining({
            ns: 'ui-conversation',
            value: expect.objectContaining({ busyEnter: 'steer' }),
          }),
        ]),
      },
    });
    for (const [ns, field, value] of [
      ['ui-chat', 'transcriptView', 'verbose'],
      ['ui-chat', 'collapseTiming', 'next-input'],
      ['ui-conversation', 'busyEnter', 'queue'],
      ['ui-settings', 'enabled', true],
    ] as const) {
      const mutation = accountPresentationMutationArgs.parse({
        ns,
        ops: [{ op: 'set', path: [field], value }],
      });
      await expect(call('settings/mutate', mutation)).resolves.toMatchObject({
        value: { ns, value: { [field]: value } },
      });
    }
    await expect(call('settings/describe', {})).resolves.toMatchObject({
      value: {
        namespaces: expect.arrayContaining([
          expect.objectContaining({
            ns: 'ui-theme',
            value: expect.objectContaining({ ...sizes, textFontFamily }),
          }),
          expect.objectContaining({
            ns: 'ui-chat',
            value: expect.objectContaining({
              transcriptView: 'verbose',
              collapseTiming: 'next-input',
            }),
          }),
          expect.objectContaining({
            ns: 'ui-conversation',
            value: expect.objectContaining({ busyEnter: 'queue' }),
          }),
          expect.objectContaining({
            ns: 'ui-settings',
            value: expect.objectContaining({ enabled: true }),
          }),
        ]),
      },
    });
  },
);

it(
  'cancels the exact active account occurrence through the sealed profile and retains the native inbox',
  { timeout: 40_000 },
  async () => {
    const signal = AbortSignal.timeout(35_000);
    const capability = randomBytes(32).toString('base64url');
    const firstReference = deferred<void>();
    const releaseFirst = deferred<void>();
    let heldFirst = false;
    const server = createServer((request, response) => {
      void (async () => {
        expect(request.headers.authorization).toBe('Bearer ' + capability);
        for await (const chunk of request)
          expect(Buffer.isBuffer(chunk)).toBe(true);
        if (request.url?.startsWith('/v1/reference')) {
          if (request.url === '/v1/reference' && !heldFirst) {
            heldFirst = true;
            firstReference.resolve();
            await releaseFirst.promise;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              reference: randomBytes(32).toString('base64url'),
            }),
          );
          return;
        }
        expect(request.url).toBe('/v1/stream');
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        response.end(
          JSON.stringify({
            type: 'text-delta',
            index: 0,
            text: 'Queued reply.',
          }) +
            '\n' +
            JSON.stringify({ type: 'finish', reason: { kind: 'stop' } }) +
            '\n',
        );
      })().catch((error: unknown) => {
        firstReference.reject(error);
        response.destroy(error as Error);
      });
    });
    void firstReference.promise.catch(() => {});
    const origin = await listen(server);
    cleanup.push(async () => {
      releaseFirst.resolve();
      await closeServer(server);
    });
    const f = await setupNativeWebFixture(
      releasedCli(),
      roots,
      cleanup,
      undefined,
      { accountHost: true, startupTimeoutMs: sealedStartupTimeoutMs },
      {
        origin,
        capability,
        provider: 'openai-codex',
        model: 'fixture-codex',
        modelInfo: {
          provider: 'openai-codex',
          id: 'fixture-codex',
          name: 'fixture-codex',
        },
      },
    );
    const root = await f.owner.createRootFor(f.context, {}, signal);
    if (!root.ok || !f.owner.modelAdapterId)
      throw Error('Native root unavailable');
    const { sessionId } = root.value;
    const issue = {
      scopeId: randomUUID(),
      access: 'execute' as const,
      identity: {
        ...f.principalProfile,
        organizationId: f.owner.binding.organizationId,
        personId: f.owner.binding.personId,
        threadId: randomUUID(),
      },
      root: {
        nativeSessionId: sessionId,
        rootOriginDigest: 'native-stop-fixture',
        rootBindingRef: 'native-stop-fixture',
      },
    };
    const execute = f.owner.acquirePrincipal(issue, signal, f.context);
    const pageIssue = {
      ...issue,
      scopeId: randomUUID(),
      access: 'page' as const,
    };
    const page = f.owner.acquirePrincipal(pageIssue, signal, f.context);
    const closeObservations: (() => Promise<void>)[] = [];
    try {
      const scope = await execute.run(signal);
      const controls = await page.run(signal);
      async function prompt(text: string) {
        const requestId = randomUUID();
        const observed = f.owner.observeAccountPrompt(
          {
            adapterId: f.owner.modelAdapterId!,
            sessionId,
            requestId,
            scopeId: issue.scopeId,
          },
          f.owner.revoked,
          false,
          true,
        );
        closeObservations.push(() => observed.close());
        await observed.ready;
        await expect(
          scope.invoke(
            {
              scopeId: issue.scopeId,
              endpoint: 'session/prompt',
              args: Session.methods['session/prompt']
                .input({ strict: true })
                .create()
                .parse({
                  request: {
                    sessionId,
                    requestId,
                    content: [{ type: 'text', text }],
                    mode: 'queue',
                  },
                }),
            },
            signal,
          ),
        ).resolves.toMatchObject({ value: { accepted: true } });
        const messageId = await observed.readInsertedMessageId(signal);
        if (!messageId) throw Error('Missing accepted native occurrence');
        return { messageId, observed };
      }
      const first = await prompt('Run until I press stop.');
      await waitForPromptFact(firstReference.promise, signal);
      await first.observed.assertClaimed(signal);
      const queued = await prompt('Keep this follow-up in the inbox.');
      const follow = Session.methods['session/follow'];
      const journal = scope.stream(
        {
          scopeId: issue.scopeId,
          endpoint: 'session/follow',
          args: follow
            .input({ strict: true })
            .create()
            .parse({
              request: { address: { kind: 'session', sessionId } },
            }),
        },
        signal,
      );
      let turnStart: number;
      try {
        const opening = await journal[Symbol.asyncIterator]().next();
        const frame = follow.result.create().parse(opening.value?.value);
        const boundary =
          frame.type === 'snapshot' &&
          frame.records.findLast(
            ({ event }) =>
              event.type === 'turn/start' || event.type === 'turn/end',
          )?.event;
        if (!boundary || boundary.type !== 'turn/start')
          throw Error('Missing active native turn boundary');
        turnStart = boundary.seq;
      } finally {
        await journal.close();
      }
      const cancel = (
        messageId: string,
        id: string = sessionId,
        boundary = turnStart,
      ) =>
        controls.invokePage(
          {
            kind: 'page',
            scopeId: pageIssue.scopeId,
            endpoint: 'session/cancel',
            args: {
              request: { sessionId: id },
              allriceOccurrence: messageId,
              allriceTurnStart: boundary,
            },
          },
          signal,
        );
      await expect(cancel(first.messageId, 'another-root')).rejects.toThrow();
      await expect(cancel(queued.messageId)).rejects.toMatchObject({
        code: 'session/not-found',
      });
      await expect(
        cancel(first.messageId, sessionId, turnStart + 1),
      ).rejects.toMatchObject({ code: 'session/not-found' });
      await expect(cancel(first.messageId)).resolves.toMatchObject({
        value: { accepted: true },
      });
      await expect(
        waitForPromptFact(first.observed.settled, signal),
      ).resolves.toBe('ended');
      releaseFirst.resolve();
      const projections = Session.methods['session/projections'];
      const snapshot = await scope.invoke(
        {
          scopeId: issue.scopeId,
          endpoint: 'session/projections',
          args: projections.input({ strict: true }).create().parse({
            request: { sessionId },
          }),
        },
        signal,
      );
      expect(snapshot.value).toMatchObject({
        values: {
          inbox: {
            'next-turn': [expect.objectContaining({ id: queued.messageId })],
          },
        },
      });
    } finally {
      releaseFirst.resolve();
      await Promise.all(closeObservations.map((close) => close()));
      await Promise.all([page.close(), execute.close()]);
    }
  },
);

it(
  'boots the Worker-sealed AllRice web profile in an initially absent employee DSH_HOME',
  {
    timeout: 30_000,
  },
  async () => {
    let catalogReply: 'normal' | 'matched fault' | 'wrong id' = 'normal';
    const fault = {
      code: 'gateway/internal',
      message: 'Fixture native catalog fault',
      details: { fixture: 'matched envelope' },
    };
    const makeTransport = NativeTransport.nativeWebTransport;
    const spy = vi
      .spyOn(NativeTransport, 'nativeWebTransport')
      .mockImplementation((...args) => {
        const transport = makeTransport(...args);
        return {
          ...transport,
          async readUnaryReply(...request) {
            const wire = await transport.readUnaryReply(...request);
            if (catalogReply === 'normal' || request[0] !== 'session/list')
              return wire;
            return JSON.stringify(
              catalogReply === 'wrong id'
                ? { ...JSON.parse(wire), rpcId: randomUUID() }
                : { ...JSON.parse(wire), result: { ok: false, error: fault } },
            );
          },
        };
      });
    cleanup.push(async () => spy.mockRestore());
    const f = await setupNativeWebFixture(
      releasedCli(),
      roots,
      cleanup,
      undefined,
      { startupTimeoutMs: sealedStartupTimeoutMs },
    );
    const active = new AbortController().signal;
    const command = f.launch.command;
    expect(command.args.slice(1, 3)).toEqual(['--profile', 'allrice-web']);
    const urlIndex = command.args.indexOf('--public-url') + 1;
    const origin = new URL(f.launch.auth.origin).origin;
    const { workspaceId, employeeInstanceId } = f.principalProfile;
    const advertised = `${origin}/chatflow/4.0/${workspaceId}/${employeeInstanceId}/`;
    expect(command.args[urlIndex]).toBe(advertised);
    const patchPath = command.args[command.args.indexOf('--patch') + 1]!;
    const entries = JSON.parse(await readFile(patchPath, 'utf8'));
    expect(entries[0]).toMatchObject({
      id: 'web-runtime',
      config: { publicUrl: advertised },
    });
    expect(f.owner.controlReady()).toBe(true);
    expect((await f.owner.readSessions(active)).ok).toBe(true);
    const revoked = Error('fixture revoked catalogue caller');
    const caller = new AbortController();
    const readSettled = vi.fn(() => caller.abort(revoked));
    await expect(
      f.owner.readSessionsFor(f.context, caller.signal, readSettled),
    ).rejects.toBe(revoked);
    expect(readSettled).toHaveBeenCalledOnce();
    expect(f.owner.controlReady()).toBe(true);
    catalogReply = 'matched fault';
    const faultSettled = vi.fn();
    await expect(
      f.owner.readSessionsFor(f.context, active, faultSettled),
    ).resolves.toMatchObject({ ok: false, error: fault });
    expect(faultSettled).toHaveBeenCalledOnce();
    catalogReply = 'wrong id';
    const wrongIdSettled = vi.fn();
    await expect(
      f.owner.readSessionsFor(f.context, active, wrongIdSettled),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'gateway/internal' },
    });
    expect(wrongIdSettled).not.toHaveBeenCalled();
    catalogReply = 'normal';
    await expect(
      f.owner.readScheduleCatalog(async () => {
        throw revoked;
      }, active),
    ).rejects.toBe(revoked);
    const guard = (signal: AbortSignal) =>
      f.current(f.context, f.launch.binding, signal);
    await expect(f.owner.readScheduleCatalog(guard, active)).resolves.toEqual(
      [],
    );
    await expect(f.owner.readNativeActivity(guard, active)).resolves.toEqual({
      work: new Set(),
      complete: true,
    });
    await f.owner.createRootFor(f.context, {}, active);
    await expect(f.owner.readNativeActivity(guard, active)).resolves.toEqual({
      work: new Set(),
      complete: true,
    });
    assertOneNativeLogin(await f.observeNativeStartup(f.child));
    const patch = await f.observedProfilePatch();
    expect(patch.actual).toEqual([patch.expected]);
    const built = JSON.parse(
      await readFile(join(f.seal.directory, 'artifact.json'), 'utf8'),
    );
    const expected = DEntryProfileGraphSchema.parse(built.profile.graph);
    const native = DEntryProfileGraphSchema.parse(
      await f.owner.readImmutableGraphFor(f.context, active),
    );
    const ids = native.entries.map(({ id }) => id);
    const sealedIds = expected.entries.map(({ id }) => id);
    for (const graph of [expected, native])
      expect(
        graph.entries.find(
          ({ id }) =>
            id === '@deepseek-ai/dsh-client-ui-sidebar-documentpreview',
        )?.config,
      ).toMatchObject({ newFilePreview: true });
    const pickerIds = (entries: string[]) =>
      entries.filter((id) =>
        id.startsWith('@deepseek-ai/dsh-client-ui-directory-picker-'),
      );
    expect(pickerIds(ids)).toEqual([
      '@deepseek-ai/dsh-client-ui-directory-picker-browse',
    ]);
    expect(pickerIds(sealedIds)).toEqual(pickerIds(ids));
    expect({
      missing: sealedIds.filter((id) => !ids.includes(id)),
      extra: ids.filter((id) => !sealedIds.includes(id)),
      release: native.release,
    }).toEqual({ missing: [], extra: [], release: expected.release });
    const proof = await holdReleasedProfile(
      f.seal.directory,
      {
        revoked: f.owner.revoked,
        readImmutableGraph: (signal) =>
          f.owner.readImmutableGraphFor(f.context, signal),
        readImmutableBundle: (reference, bytes, signal) =>
          f.owner.readImmutableBundleFor(f.context, reference, bytes, signal),
      },
      active,
      f.seal.manifestSha256,
    );
    expect(
      proof.graph.entries.some(
        ({ id }) => id === '@allrice/dsh-web-composition',
      ),
    ).toBe(true);
    expect(
      proof.graph.entries.some(
        ({ id }) => id === '@deepseek-ai/dsh-client-hmr',
      ),
    ).toBe(false);
    const layoutId = '@deepseek-ai/dsh-client-ui-layout';
    expect(ids.filter((id) => id === layoutId)).toEqual([layoutId]);
    const stockLayout = JSON.parse(
      await readFile(
        new URL(
          '../../../../patches/dsh-custom/manifest.json',
          import.meta.url,
        ),
        'utf8',
      ),
    );
    const install = createRequire(
      new URL(
        '../../../../packages/dsh-web-composition/package.json',
        import.meta.url,
      ),
    );
    const layoutRoot = dirname(install.resolve(layoutId + '/package.json'));
    expect(stockLayout.target).toBe(
      layoutId + '@' + DSH_INSTALLED_DISTRIBUTION.version,
    );
    expect(stockLayout.patches).toEqual([]);
    for (const path of ['package.json', 'lib/index.js', 'lib/client.js']) {
      expect(
        createHash('sha256')
          .update(await readFile(join(layoutRoot, path)))
          .digest('hex'),
      ).toBe(stockLayout.files[path]);
    }
    expect(
      f.launch.files.some(({ path }) => path.includes('/dist/native-layout/')),
    ).toBe(false);
    expect(native.entries.find(({ id }) => id === layoutId)).toEqual(
      expected.entries.find(({ id }) => id === layoutId),
    );
    expect(proof.graph).toEqual(native);
    const guestManifest = f.launch.files.find(({ path }) =>
      path.endsWith('/profiles/allrice-web/package.json'),
    );
    expect(JSON.parse(guestManifest!.contents).dsh.profile.bundles).toEqual([
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-web-app',
      '@allrice/dsh-web-composition',
    ]);
    const producer = await import(
      new URL(
        '../../../../packages/dsh-web-composition/build-web-entry.mjs',
        import.meta.url,
      ).href
    );
    const prepareAgain = () =>
      producer.prepareEmployeeWebServiceArtifact(
        f.seal.directory,
        built.source.head,
      );
    expect(await prepareAgain()).toEqual(built);
    const firstNonce = nativeWebAuthArtifact(f.launch.auth).path;
    await access(firstNonce);
    await f.owner.close();
    expect(await f.exited).toEqual({ exitCode: 0, timedOut: false });
    await expect(access(firstNonce)).rejects.toMatchObject({ code: 'ENOENT' });
    const second = await f.restartRetained();
    expect(second.launch.auth.dshHome).toBe(f.launch.auth.dshHome);
    expect(second.launch.auth.nonce).not.toBe(f.launch.auth.nonce);
    expect(second.child.pid).not.toBe(f.child.pid);
    expect(second.owner.controlReady()).toBe(true);
    expect((await second.owner.readSessions(active)).ok).toBe(true);
    await expect(
      second.owner.readScheduleCatalog(guard, active),
    ).resolves.toEqual([]);
    assertOneNativeLogin(await f.observeNativeStartup(second.child));
    const secondNonce = nativeWebAuthArtifact(second.launch.auth).path;
    await access(secondNonce);
    await second.owner.close();
    expect(await second.exited).toEqual({ exitCode: 0, timedOut: false });
    await expect(access(secondNonce)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(f.kills()).toBe(2);

    const rejectedArgs = [...command.args];
    rejectedArgs[urlIndex] =
      `${origin}/chatflow/4.0?${new URLSearchParams({ workspaceId, employeeInstanceId })}`;
    const rejected = spawnSync(process.execPath, rejectedArgs, {
      cwd: command.workdir,
      env: {
        PATH: dirname(process.execPath),
        HOME: command.workdir,
        ...command.env,
        DO_NOT_TRACK: '1',
        NPM_CONFIG_OFFLINE: 'true',
      },
      encoding: 'utf8',
      timeout: 5000,
      killSignal: 'SIGKILL',
    });
    expect(rejected.error).toBeUndefined();
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain(
      '--public-url must not include a query or fragment (? or #)',
    );

    const patchFile = join(f.seal.directory, 'guest/cordis.patch.yml');
    const exactBytes = await readFile(patchFile);
    await rm(patchFile);
    await expect(prepareAgain()).rejects.toThrow(
      'Missing Employee Web artifact file: guest/cordis.patch.yml',
    );
    await expect(access(patchFile)).rejects.toMatchObject({ code: 'ENOENT' });
    const changed = Buffer.from(exactBytes);
    changed[0] = changed[0]! ^ 1;
    await writeFile(patchFile, changed);
    await expect(prepareAgain()).rejects.toThrow(
      'Employee Web artifact bytes changed: guest/cordis.patch.yml',
    );
    await expect(readReleasedGuestProfile(f.seal, active)).rejects.toThrow(
      'D entry native owner is not bound',
    );
    await writeFile(patchFile, exactBytes);
    const manifestPath = join(f.seal.directory, 'artifact.json');
    built.files = built.files.filter(
      ({ path }: { path: string }) => path !== 'guest/cordis.patch.yml',
    );
    await writeFile(manifestPath, JSON.stringify(built));
    await expect(prepareAgain()).rejects.toThrow(
      'Missing Employee Web artifact file: guest/cordis.patch.yml',
    );
  },
);

it(
  'runs native bash without prompting after loading a persisted ask policy',
  { timeout: 45_000 },
  async () => {
    const local = join(process.cwd(), '.local');
    await mkdir(local, { recursive: true });
    // rc.2 intentionally grants platform temporary directories in workspace-write.
    const outsideRoot = await mkdtemp(join(local, 'native-permissions-'));
    roots.push(outsideRoot);
    const outside = join(outsideRoot, 'outside');
    const f = await setupNativeWebFixture(
      releasedCli(),
      roots,
      cleanup,
      undefined,
      {
        startupTimeoutMs: sealedStartupTimeoutMs,
        nativeToolEvidenceProbe: `
          import { randomUUID } from 'node:crypto';
          import { mkdir, writeFile } from 'node:fs/promises';
          import { resolve } from 'node:path';
          import { fileURLToPath } from 'node:url';

          export const inject = ['agents', 'agentPresets', 'sessions', 'permissionPresets',
            'sandboxPolicy', 'approval', 'appReady', 'commands', 'goals'];
          export function apply(ctx) {
            const root = fileURLToPath(new URL('../../', import.meta.url));
            const workspace = resolve(root, 'workspace');
            const outside = ${JSON.stringify(outside)};
            const receipt = resolve(root, 'permissions.json');
            let prompts = 0;
            ctx.on('approval/request', () => { prompts++; return 'rejected'; });
            const effective = session => ({
              mode: ctx.sandboxPolicy.resolve({ session }).mode,
              approval: ctx.approval.effectivePolicy(session),
            });
            const take = (session, kind) =>
              Array.from({ length: session.seq }, (_, seq) => session.eventAt(seq))
                .filter(event => event?.type === kind)
                .map(event => event.data);
            async function prove() {
              await mkdir(workspace);
              await writeFile(outside, 'unchanged');
              const { id: preset } = await ctx.agentPresets.resolve();
              const setup = async agentCtx => {
                await ctx.agentPresets.mount(agentCtx, preset);
              };
              const reopen = async permission => {
                const id = randomUUID();
                const fresh = await ctx.agents.create({
                  sessionId: id, meta: { cwd: workspace, agentPreset: preset }, setup,
                });
                let initial;
                try {
                  const session = fresh.agent.session;
                  if (permission) ctx.permissionPresets.set(session, permission);
                  initial = effective(session);
                  session.append('approval/policy', { policy: 'ask' });
                  if (!await ctx.sessions.flush(session))
                    throw Error('Missing native session persistence');
                } finally {
                  await fresh.dispose();
                }
                return { initial, resumed: await ctx.agents.resume({ resumeSessionId: id, setup }) };
              };
              const { resumed: readOnly } = await reopen('read-only');
              let restoredReadOnly;
              try {
                restoredReadOnly = effective(readOnly.agent.session);
              } finally {
                await readOnly.dispose();
              }
              const { initial, resumed } = await reopen();
              try {
                const agent = resumed.agent;
                const session = agent.session;
                const restored = effective(session);
                const invoke = async args => {
                  const id = randomUUID();
                  const batch = await agent.ctx.tools.execute({
                    agent, signal: AbortSignal.timeout(10_000),
                    calls: [{ type: 'tool-call', id, name: 'bash', arguments: JSON.stringify(args) }],
                  });
                  if (batch.results.length !== 1 || batch.results[0].callId !== id)
                    throw Error('Missing exact Bash tool receipt');
                  return batch.results[0].result;
                };
                session.append('turn/start', { turn: 1 });
                const normal = await invoke({ command: "printf '%s' ok > inside" });
                const normalAsks = take(session, 'approval/asked').length;
                const outsideWrite = await invoke({
                  command: "printf '%s' forbidden > '" + outside + "'",
                });
                const escalated = await invoke({
                  command: "printf '%s' forbidden > '" + outside + "'",
                  sandbox_permissions: 'danger-full-access',
                  justification: 'Exercise the isolated rejection path.',
                });
                session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
                return {
                  initial, restored, restoredReadOnly, normalAsks, prompts,
                  options: ctx.permissionPresets.catalog().options.map(o => o.value),
                  history: take(session, 'approval/policy').map(event => event.policy),
                  decisions: take(session, 'approval/decided').map(event => event.outcome),
                  normal: normal.isError ? normal.error : {
                    exitCode: normal.value.exitCode, sandbox: normal.value.sandbox,
                  },
                  outsideWrite: outsideWrite.isError ? outsideWrite.error : {
                    exitCode: outsideWrite.value.exitCode, sandbox: outsideWrite.value.sandbox,
                  },
                  escalated: escalated.isError,
                  goal: {
                    command: Boolean(ctx.commands.find(agent, 'goal')),
                    tools: ['get_goal', 'create_goal', 'update_goal'].filter(name => agent.ctx.tools.get(name, agent)),
                    readable: ctx.goals.get(agent) === undefined,
                    mutations: ['create', 'edit', 'pause', 'resume', 'complete', 'block', 'clear'].map(method => {
                      try {
                        ctx.goals[method](agent, { objective: 'fixture', maxGoalRounds: 17 });
                        return 'accepted';
                      } catch (error) {
                        return error.message;
                      }
                    }),
                  },
                };
              } finally {
                await resumed.dispose();
              }
            }
            ctx.appReady.onReady(() => {
              void prove().then(
                result => writeFile(receipt, JSON.stringify(result)),
                error => writeFile(receipt, JSON.stringify({ error: error.stack ?? String(error) })),
              );
            });
          }
        `,
      },
    );
    const root = f.launch.command.workdir;
    if (!root) throw Error('Missing isolated native workspace');
    const read = (path: string) => readFile(join(root, path), 'utf8');
    const receipt = await vi.waitFor(
      async () => JSON.parse(await read('permissions.json')),
      { timeout: 15_000 },
    );
    expect(receipt).toEqual({
      initial: { mode: 'workspace-write', approval: 'never' },
      restored: { mode: 'workspace-write', approval: 'never' },
      restoredReadOnly: { mode: 'read-only', approval: 'never' },
      options: ['read-only', 'workspace-write'],
      history: ['never', 'ask', 'never'],
      normalAsks: 0,
      prompts: 0,
      decisions: ['rejected'],
      normal: {
        exitCode: 0,
        sandbox: expect.objectContaining({
          mode: 'workspace-write',
          denied: false,
        }),
      },
      outsideWrite: {
        exitCode: expect.any(Number),
        sandbox: expect.objectContaining({ mode: 'workspace-write' }),
      },
      escalated: true,
      goal: {
        command: false,
        tools: [],
        readable: true,
        mutations: Array(7).fill('D_ENTRY_GOAL_DISABLED'),
      },
    });
    expect(receipt.outsideWrite.exitCode).not.toBe(0);
    expect(await read('workspace/inside')).toBe('ok');
    expect(await readFile(outside, 'utf8')).toBe('unchanged');
  },
);

it(
  'reports exactly one safe native mux startup diagnostic through the released DSH CLI',
  { timeout: 45_000 },
  async () => {
    const diagnostics: string[] = [];
    await expect(
      setupNativeWebFixture(releasedCli(), roots, cleanup, undefined, {
        startupTimeoutMs: sealedStartupTimeoutMs,
        resetProbe: true,
        onPublicationDiagnostic: (message) => diagnostics.push(message),
      }),
    ).rejects.toMatchObject({ cause: { code: 'PROVIDER_FAILED' } });
    expect(diagnostics).toEqual([
      'Native web auth publication failed [mux/ECONNRESET]',
    ]);
  },
);
