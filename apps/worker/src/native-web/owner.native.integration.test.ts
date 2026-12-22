import { spawn } from 'node:child_process';
import { scheduleFixtureRrule } from '../../test/native-tool-call.fixture.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import {
  closeServer,
  deferred,
  listen,
} from '../../../../packages/model-gateway/src/gateway.fixture.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { brandMediaTools } from '@allrice/contracts';
import { afterEach, expect, it, vi, type MockInstance } from 'vitest';
import { serverResponseSchema } from '@deepseek-ai/dsh-client-connection';
import * as Database from '@allrice/database';
import { TYPERT_REMOTE as ModelsRemote } from '@deepseek-ai/dsh-api-settings-controller/remote';
import { isFixedSessionSchedule } from '../d-entry/schedule-snapshot.js';
import { TYPERT_REMOTE as NATIVE_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { TYPERT_REMOTE as SUBAGENTS_REMOTE } from '@deepseek-ai/dsh-subagent/remote';
import type { SessionAddress } from '@deepseek-ai/dsh-api-session-controller/types';
import type { DEntryPrincipalIssue } from '@allrice/d-entry-principal/types';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { z } from 'zod';
import { SessionId } from '@deepseek-ai/dsh-session';
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import type {
  ImageAttachmentRef,
  ImageRequestTarget,
} from '@deepseek-ai/dsh-attachment';
import type WebSocket from 'ws';
import { hostFixture } from '../../../../packages/d-entry-principal/test/host-fixture.js';
import { bootstrapMicrosandbox } from '../../../../packages/person-vm/src/microsandbox-bootstrap.ts';
import { runCommand } from '../../../../packages/person-vm/src/process.ts';
import {
  nativeWebAuthArtifact,
  parseNativeWebAuth,
} from '../../../../packages/person-vm/src/native-web-auth.ts';
import * as PrincipalControl from '../d-entry/principal-control.js';
import { DEntryScheduleJoinUnknown } from '../d-entry/native-owner.js';
import { holdReleasedProfile } from '../d-entry/released-profile.js';
import {
  PersonVmError,
  type PersonVmBootstrapScope,
  type PersonVmManagedJob,
} from '@allrice/person-vm';
import * as NativeTransport from './transport.js';
import {
  NativeAccountWriteCarrierRetired,
  openNativeWebOwner,
} from './owner.js';
import { withAccountPromptScope } from './account-prompt-scope.js';
import { accountBrandMediaDescriptor } from './account-brand-media-descriptor.js';
import { renderEmployeeInstructions } from './employee-instructions.js';
import { setupNativeWebFixture } from './owner.native.fixture.js';
import { readGuestSearch } from '../person-vm/production-web-search.js';
import { vocationalTools } from '../person-vm/production-vocational-tools.js';
import * as SkillSource from './skill-source.js';
import {
  waitForPromptFact,
  type NativePromptObservation,
} from './prompt-observation.js';

// Actual published rc.2 entry, not a fixture protocol server. Its complete
// compatible-OS package tree must be provisioned separately and recorded.
const cli = process.env.ALLRICE_NATIVE_WEB_TEST_CLI;
const tag = 'manual:ALLRICE_NATIVE_WEB_TEST_CLI';
const roots: string[] = [],
  cleanup: (() => Promise<void>)[] = [];
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
afterEach(async () => {
  const joined = await Promise.allSettled(
    cleanup
      .splice(0)
      .reverse()
      .map((close) => close()),
  );
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  const failure = joined.find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
});
function setup(
  prepareScope?: (
    scope: PersonVmBootstrapScope,
    lifetime: AbortController,
  ) => void,
) {
  return setupNativeWebFixture(cli, roots, cleanup, prepareScope);
}

async function attachCliWaitRecovery(
  scope: PersonVmBootstrapScope,
  job: PersonVmManagedJob,
  afterCarrierLoss: () => void,
) {
  const stagingRoot = await mkdtemp(join(tmpdir(), 'native-wait-recovery-'));
  roots.push(stagingRoot);
  const launcher = '/work/fixture/launch.sh';
  const initializer = '/work/fixture/init.cjs';
  const fixtureJob = 'fixture-bootstrap-step';
  let waitCount = 0;
  const sandbox = await bootstrapMicrosandbox({
    scope,
    name: 'fixture-sandbox',
    stagingRoot,
    cleanupTimeoutMs: 5000,
    plan: {
      files: [
        { path: launcher, contents: '#!/bin/sh\nexec "$@"\n', mode: 0o700 },
        { path: initializer, contents: 'process.exit(0);\n', mode: 0o700 },
      ],
      initialize: { executable: 'node', args: [initializer] },
      launcher,
      env: {},
    },
    async command(args, signal, readNonzeroExit) {
      if (args[0] === 'cp') return '';
      if (args[0] === 'exec')
        return args.at(-1) === 'fixture-retained' ? job.jobId : fixtureJob;
      if (args[0] === 'wait' && args[3] === fixtureJob)
        return JSON.stringify({ code: 0, success: true, timed_out: false });
      expect(args.slice(1)).toEqual([
        'fixture-sandbox',
        '--job',
        job.jobId,
        '--format',
        'json',
      ]);
      if (args[0] === 'inspect')
        return JSON.stringify({
          version: 1,
          id: job.jobId,
          pid: 1,
          runtime_boot_id: 'fixture-boot',
          state: 'running',
          timed_out: false,
        });
      expect(args[0]).toBe('wait');
      const attempt = waitCount++;
      if (attempt === 0)
        return runCommand({
          executable: process.execPath,
          args: ['-e', 'setInterval(() => {}, 1000)'],
          env: {},
          signal,
        });
      if (attempt <= 2) {
        if (attempt === 1) afterCarrierLoss();
        return runCommand({
          executable: join(stagingRoot, 'unavailable-msb'),
          args,
          env: {},
          signal,
          readNonzeroExit,
        });
      }
      const { exitCode, timedOut } = await job.wait(signal);
      return runCommand({
        executable: process.execPath,
        args: [
          '-e',
          'const value = JSON.parse(process.argv[1]); process.stdout.write(JSON.stringify(value)); process.exitCode = Number(!value.success);',
          JSON.stringify({
            code: exitCode,
            success: exitCode === 0,
            timed_out: timedOut,
          }),
        ],
        env: {},
        signal,
        readNonzeroExit,
      });
    },
  });
  return sandbox.launch({ executable: 'fixture-retained', args: [] });
}

function promptIssue(
  f: Awaited<ReturnType<typeof setup>>,
  sessionId: string,
): DEntryPrincipalIssue {
  return {
    scopeId: randomUUID(),
    access: 'execute',
    identity: {
      ...f.principalProfile,
      organizationId: f.owner.binding.organizationId,
      personId: f.owner.binding.personId,
      threadId: randomUUID(),
    },
    root: {
      nativeSessionId: sessionId,
      rootOriginDigest: 'manual-test-native-create-only',
      rootBindingRef: 'manual-test-no-sql-permit',
    },
  };
}

async function openPromptScope(
  f: Awaited<ReturnType<typeof setup>>,
  sessionId: string,
  signal: AbortSignal,
) {
  const issue = promptIssue(f, sessionId);
  const activity = f.owner.acquirePrincipal(issue, signal, f.context);
  return { activity, issue, scope: await activity.run(signal) };
}

function observeSinglePrompt(signal: AbortSignal) {
  const observed = deferred<NativePromptObservation>();
  const beforePrompt: NonNullable<
    Parameters<typeof setupNativeWebFixture>[6]
  > = async (request) => {
    if (request.endpoint !== 'session/prompt')
      throw Error('Expected one scoped prompt');
    const observation = request.observe(signal);
    await observation.ready;
    observed.resolve(observation);
    return {
      undispatched: () => observation.close(),
      accepted() {},
      unknown() {},
    };
  };
  return { beforePrompt, observed: observed.promise };
}

it.skipIf(!cli)(
  'keeps an Account session reference from copying a different native session into the model request',
  { tags: [tag], timeout: 60_000 },
  async () => {
    const signal = AbortSignal.timeout(55_000);
    const capability = randomBytes(32).toString('base64url');
    const priorText = 'ACCOUNT_UNRELATED_HISTORY_' + randomUUID();
    const requestBodies: string[] = [];
    const failures: unknown[] = [];
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        expect(request.headers.authorization).toBe('Bearer ' + capability);
        if (request.url?.startsWith('/v1/reference')) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              reference: randomBytes(32).toString('base64url'),
            }),
          );
          return;
        }
        expect(request.url).toBe('/v1/stream');
        requestBodies.push(Buffer.concat(chunks).toString('utf8'));
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        response.end(
          [
            {
              type: 'text-delta',
              index: 0,
              text: 'Received the fixture prompt.',
            },
            { type: 'finish', reason: { kind: 'stop' } },
          ]
            .map((event) => JSON.stringify(event))
            .join('\n') + '\n',
        );
      })().catch((error) => {
        failures.push(error);
        response.destroy();
      });
    });
    const origin = await listen(server);
    cleanup.push(() => closeServer(server));
    const f = await setupNativeWebFixture(
      cli,
      roots,
      cleanup,
      undefined,
      { accountHost: true },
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
    async function send(content: string) {
      const root = await f.owner.createRootFor(f.context, {}, signal);
      if (!root.ok) throw Error('Native account root unavailable');
      const { sessionId } = root.value;
      const principal = await openPromptScope(f, sessionId, signal);
      const requestId = randomUUID();
      const observation = f.owner.observeAccountPrompt(
        {
          adapterId: f.owner.modelAdapterId!,
          sessionId,
          requestId,
          scopeId: principal.issue.scopeId,
        },
        f.owner.revoked,
      );
      try {
        await waitForPromptFact(observation.ready, signal);
        expect(
          await principal.scope.invoke(
            {
              endpoint: 'session/prompt',
              scopeId: principal.issue.scopeId,
              args: NATIVE_REMOTE.methods['session/prompt']
                .input({ strict: true })
                .create()
                .parse({
                  request: {
                    sessionId,
                    requestId,
                    content: [{ type: 'text', text: content }],
                    mode: 'queue',
                  },
                }),
            },
            signal,
          ),
        ).toMatchObject({ value: { accepted: true } });
        expect(await observation.readInsertedMessageId(signal)).toBeTruthy();
        await expect(
          waitForPromptFact(observation.settled, signal),
        ).resolves.toBe('ended');
        return sessionId;
      } finally {
        await observation.close();
        await principal.activity.close();
      }
    }
    const original = await send(priorText);
    expect(requestBodies.some((body) => body.includes(priorText))).toBe(true);
    requestBodies.length = 0;
    const uri =
      'dsh-session:' +
      Buffer.from(JSON.stringify(original)).toString('base64url');
    await send('Account session reference fixture ' + uri);
    const referenced = requestBodies.filter((body) => body.includes(uri));
    expect(failures).toEqual([]);
    expect(referenced.length).toBeGreaterThan(0);
    expect(referenced.join('\n')).not.toContain(priorText);
  },
);

it.skipIf(!cli)(
  'runs the managed web_search definition in a genuine rc.2 account Host',
  { tags: [tag], timeout: 45_000 },
  async () => {
    const signal = AbortSignal.timeout(40_000);
    const ready = deferred<Awaited<ReturnType<typeof setup>>>();
    const firstModelStarted = deferred();
    const releaseFirstModel = deferred();
    const completed = deferred();
    void completed.promise.catch(() => {});
    const capability = randomBytes(32).toString('base64url');
    const requestId = randomUUID();
    const callId = randomUUID();
    const query = 'IANA reserved example domains';
    const url = 'https://www.iana.org/domains/reserved';
    const references = new Map<string, number>();
    let attempts = 0;
    const observed = vi.fn();
    const server = createServer((request, response) => {
      void (async () => {
        const f = await ready.promise;
        expect(request.headers.authorization).toBe('Bearer ' + capability);
        if (request.url === '/v1/web/search') {
          const wanted = await readGuestSearch(request, signal);
          expect(wanted.query).toBe(query);
          const watch = await f.owner.observeNativeSearchCallFor(
            f.context,
            wanted,
            signal,
          );
          try {
            expect(watch.proof).toMatchObject({
              callId,
              sessionId: wanted.sessionId,
              rootSessionId: wanted.sessionId,
              claims: [{ requestId, sessionId: wanted.sessionId }],
              cursor: expect.any(Number),
            });
            expect(watch.proof.cursor).toBeGreaterThan(0);
            await expect(
              f.owner.observeNativeSearchCallFor(f.context, wanted, signal),
            ).rejects.toBeDefined();
            observed();
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(
              JSON.stringify({
                sources: [{ url, title: 'IANA domains' }],
                truncated: false,
              }),
            );
          } finally {
            await watch.close();
          }
          return;
        }
        const bytes: Buffer[] = [];
        for await (const chunk of request) bytes.push(Buffer.from(chunk));
        if (request.url?.startsWith('/v1/reference')) {
          const reference = randomBytes(32).toString('base64url');
          references.set(
            reference,
            request.url === '/v1/reference' ? ++attempts : 0,
          );
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ reference }));
          return;
        }
        expect(request.url).toBe('/v1/stream');
        const step = references.get(
          String(request.headers['x-allrice-model-call-reference']),
        );
        expect(step).toBeDefined();
        if (step === 1) {
          firstModelStarted.resolve();
          await waitForPromptFact(releaseFirstModel.promise, signal);
        }
        if (step === 2) {
          const payload = Buffer.concat(bytes).toString('utf8');
          expect(payload).toContain('"name":"web_search"');
          expect(payload).not.toContain('"name":"web_fetch"');
        }
        if (step === 3) {
          expect(Buffer.concat(bytes).toString('utf8')).toContain(url);
          completed.resolve();
        }
        const chunk =
          step === 2
            ? {
                type: 'tool-call-delta',
                index: 0,
                id: callId,
                name: 'web_search',
                argumentsDelta: JSON.stringify({ queries: [query] }),
              }
            : { type: 'text-delta', index: 0, text: 'IANA citation checked.' };
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        response.end(
          [
            chunk,
            {
              type: 'finish',
              reason: { kind: step === 2 ? 'tool-calls' : 'stop' },
            },
          ]
            .map((value) => JSON.stringify(value) + '\n')
            .join(''),
        );
      })().catch((error: unknown) => {
        completed.reject(error);
        response.destroy();
      });
    });
    const origin = await listen(server);
    cleanup.push(async () => {
      releaseFirstModel.resolve();
      await closeServer(server);
    });
    const f = await setupNativeWebFixture(
      cli,
      roots,
      cleanup,
      undefined,
      { accountHost: true },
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
        webSearchEnabled: true,
      },
    );
    ready.resolve(f);
    const root = await f.owner.createRootFor(f.context, {}, signal);
    if (!root.ok) throw Error('Native account root unavailable');
    const { sessionId } = root.value;
    async function enqueue(
      principal: Awaited<ReturnType<typeof openPromptScope>>,
      id: string,
      content: string,
    ) {
      expect(
        await principal.scope.invoke(
          {
            endpoint: 'session/prompt',
            scopeId: principal.issue.scopeId,
            args: NATIVE_REMOTE.methods['session/prompt']
              .input({ strict: true })
              .create()
              .parse({
                request: {
                  sessionId,
                  requestId: id,
                  content: [{ type: 'text', text: content }],
                  mode: 'queue',
                },
              }),
          },
          signal,
        ),
      ).toMatchObject({ value: { accepted: true } });
    }
    const first = await openPromptScope(f, sessionId, signal);
    await enqueue(
      first,
      randomUUID(),
      'Keep this turn active until I queue another prompt.',
    ).catch((error: unknown) => {
      throw Error('Search fixture could not send the initial turn', {
        cause: error,
      });
    });
    await waitForPromptFact(firstModelStarted.promise, signal);
    await first.activity.close();
    const second = await openPromptScope(f, sessionId, signal);
    // Match the accepted A4 task lifetime. Memory is disabled in this Host.
    const proof = f.owner.observeAccountPrompt(
      {
        adapterId: f.owner.modelAdapterId!,
        sessionId,
        requestId,
        scopeId: second.issue.scopeId,
      },
      f.owner.revoked,
    );
    let phase = 'start accepted prompt observation';
    try {
      await waitForPromptFact(proof.ready, signal);
      phase = 'queue the search prompt';
      await enqueue(
        second,
        requestId,
        'Search the web to confirm the IANA reserved example domains.',
      );
      phase = 'read accepted inbox insertion';
      expect(await proof.readInsertedMessageId(signal)).toBeTruthy();
      phase = 'close the accepted prompt scope';
      await second.activity.close();
      // The queued prompt cannot be claimed until this prior turn ends.
      releaseFirstModel.resolve();
      phase = 'read the search citation in the next model request';
      await waitForPromptFact(completed.promise, signal);
      expect(observed).toHaveBeenCalledOnce();
      phase = 'join the native prompt observation';
      await expect(waitForPromptFact(proof.settled, signal)).resolves.toBe(
        'ended',
      );
    } catch (error) {
      throw Error('Search fixture failed to ' + phase, { cause: error });
    } finally {
      releaseFirstModel.resolve();
      await proof.close();
    }
  },
);

it.skipIf(!cli)(
  'uses the account vocational registry and owner carrier for all seven rc.2 Skills and removes disabled tools',
  { tags: [tag], timeout: 90_000 },
  async () => {
    const signal = AbortSignal.timeout(85_000);
    const ready = deferred<Awaited<ReturnType<typeof setup>>>();
    type Transport = ReturnType<typeof NativeTransport.nativeWebTransport>;
    const captured: Transport[] = [];
    const createTransport = NativeTransport.nativeWebTransport;
    vi.spyOn(NativeTransport, 'nativeWebTransport').mockImplementation(
      (...args) => {
        const transport = createTransport(...args);
        captured.push(transport);
        return transport;
      },
    );
    const attachments = new Map([
      ['invoices.csv', 'invoice_id,amount,currency\nINV-01,25.50,CNY\n'],
      [
        'payments.csv',
        'payment_id,invoice_id,amount,currency\nPAY-01,INV-01,20.25,CNY\n',
      ],
      ['notes.pdf', '%PDF-1.4\nFixture attachment.\n'],
      ['app.py', 'print(42)\n'],
      ['pyproject.toml', '[project]\nname = "fixture"\nversion = "0.0.1"\n'],
      ['uv.lock', 'version = 1\n'],
      ['report.tsv', 'row\tvalue\n1\t42\n'],
      ['index.html', '<main>fixture</main>'],
      ['layout.css', 'main { display: block }'],
      ['view.tsx', 'export const View = () => <main />;'],
      ['Makefile', 'check:\n\ttrue\n'],
    ]);
    let expectFiles = false;
    let readFiles = false;
    const skillSource = {
      name: 'scientific-analysis',
      revision: 'sha256:' + '7'.repeat(64),
    };
    vi.spyOn(SkillSource, 'nativeWebSkillSource').mockReturnValue({
      read: async (request) =>
        request.kind === 'list'
          ? {
              kind: 'catalog',
              fence: 'sha256:' + '8'.repeat(64),
              entries: [
                {
                  ...skillSource,
                  description: 'Read the verified analysis workflow.',
                  userInvocable: true,
                  modelInvocable: true,
                },
              ],
            }
          : { kind: 'unavailable' },
      watch: async () => ({ close: () => true, throughCommit: async () => {} }),
    });

    const failure = deferred<never>();
    void failure.promise.catch(() => {});
    const capability = randomBytes(32).toString('base64url');
    const catalog = JSON.parse(
      await readFile(
        new URL(
          '../../../../skills/vocational/managed-catalog.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { skills: { name: string; requiredToolRefs: string[] }[] };
    const testArguments = new Map<string, unknown>([
      ['wechat.article.search', { query: 'open science' }],
      ['wechat.article.read', { url: 'https://mp.weixin.qq.com/s/example' }],
      ['browser.workspace', { command: 'profiles' }],
      ['browser.run', { url: 'https://example.org/' }],
      ['workspace.document.read', { objectId: randomUUID() }],
      [
        'workspace.skill.read',
        { skill: 'scientific-analysis', path: 'references/workflow.md' },
      ],
      ['python.execute', { script: 'print(2)' }],
      [
        'workspace.export.create',
        { format: 'text', fileName: 'report.txt', content: '2' },
      ],
      ['cloud.process.execute', { script: 'console.log(2)' }],
      [
        'workspace.reconciliation.export',
        { artifactId: randomUUID(), fileName: 'result.xlsx' },
      ],
      ['market.quote', { symbol: 'AAPL' }],
      ['market.history', { symbol: 'AAPL' }],
      [
        'workspace.project',
        { action: 'open', files: [{ path: 'README.md', text: 'isolated' }] },
      ],
    ]);
    expect(catalog.skills).toHaveLength(7);
    expect(
      new Set(
        catalog.skills.flatMap(({ requiredToolRefs }) => requiredToolRefs),
      ),
    ).toEqual(new Set(testArguments.keys()));
    type Offer = {
      name: string;
      ref: string;
      version: string;
      callId: string;
      args: unknown;
    };
    const wire = new Map<
      string,
      { assistant: boolean; offers: Offer[]; tools: string[] }
    >();
    const selected = { sessionId: '', refs: [] as string[], offered: false };
    const witnesses = new Map<string, string>();
    const arrived = new Set<string>();
    const server = createServer((request, response) => {
      void (async () => {
        const bytes: Buffer[] = [];
        for await (const chunk of request) bytes.push(Buffer.from(chunk));
        const payload = Buffer.concat(bytes).toString('utf8');
        const body = JSON.parse(payload);
        if (request.url === '/fixture-vocational-grants') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              tools: body.id === selected.sessionId ? selected.refs : [],
            }),
          );
          return;
        }
        expect(request.headers.authorization).toBe('Bearer ' + capability);
        if (request.url?.startsWith('/v1/reference')) {
          const assistant =
            request.url === '/v1/reference' &&
            body.sessionId === selected.sessionId;
          const expected = assistant
            ? vocationalTools.filter(({ ref }) => selected.refs.includes(ref))
            : [];
          const offers =
            expected.length && !selected.offered
              ? expected.map(({ name, ref, version }) => ({
                  name,
                  ref,
                  version,
                  callId: randomUUID(),
                  args: testArguments.get(ref),
                }))
              : [];
          if (offers.length) {
            selected.offered = true;
            const f = await ready.promise;
            const attempt = await f.owner.readNativeAttemptFor(
              f.context,
              { kind: 'session', sessionId: SessionId(body.sessionId) },
              signal,
            );
            expect(attempt?.recipient).toBe(body.recipient);
            expect(attempt?.observation?.vocationalToolVersions).toEqual(
              expect.arrayContaining(
                expected.map(({ name, version }) => ({ name, version })),
              ),
            );
            const [occurrence] = attempt!.prompts;
            if (expectFiles) {
              expect(attempt?.observation?.vocationalFiles).toBe(true);
              expect(attempt?.observation?.memoryToolVersions).toBeNull();
              const proof = {
                recipient: body.recipient,
                nativeAttemptId: attempt!.id,
                cursor: attempt!.cursor,
                turn: occurrence!.turn,
                occurrence: occurrence!,
                fileScope: 'all' as const,
              };
              await expect(
                f.owner.readVocationalFilesFor(
                  f.context,
                  {
                    ...proof,
                    occurrence: {
                      ...proof.occurrence,
                      messageId: randomUUID(),
                    },
                  },
                  signal,
                ),
              ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
              const files = await f.owner.readVocationalFilesFor(
                f.context,
                proof,
                signal,
              );
              expect(
                files.map(({ name, data }) => [
                  name,
                  Buffer.from(data, 'base64').toString('utf8'),
                ]),
              ).toEqual([...attachments]);
              const csvOnly = await f.owner.readVocationalFilesFor(
                f.context,
                { ...proof, fileScope: 'csv' },
                signal,
              );
              expect(csvOnly.map(({ name }) => name)).toEqual([
                'invoices.csv',
                'payments.csv',
              ]);
              readFiles = true;
            }

            const observer = await f.owner.accountMemoryPrompt(
              occurrence!,
              signal,
            );
            expect(observer).not.toBeNull();
            observer!.register(attempt!.id, async (fact, active, data) => {
              try {
                active.throwIfAborted();
                const offer = offers.find(
                  ({ callId }) => callId === fact.callId,
                )!;
                expect(offer).toBeDefined();
                expect(fact).toMatchObject({
                  name: offer.name,
                  executionSessionRef: selected.sessionId,
                  dispatch: { kind: 'sealed-handler', version: offer.version },
                });
                expect(fact.sequence).toBeGreaterThan(fact.assistantSequence);
                expect(data?.value).toEqual(offer.args);
                expect(witnesses.has(offer.callId)).toBe(false);
                witnesses.set(offer.callId, offer.ref);
                const result = {
                  outcome: 'result' as const,
                  text: 'voc-qa:' + offer.callId,
                };
                return offer.ref === 'workspace.skill.read'
                  ? { ...result, skillSource }
                  : result;
              } catch (error) {
                failure.reject(error);
                throw error;
              }
            });
          }
          const reference = randomBytes(32).toString('base64url');
          wire.set(reference, {
            assistant,
            offers,
            tools: expected.map(({ name }) => name).sort(),
          });
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ reference }));
          return;
        }
        expect(request.url).toBe('/v1/stream');
        const reference = String(
          request.headers['x-allrice-model-call-reference'],
        );
        const entry = wire.get(reference);
        wire.delete(reference);
        if (!entry) throw Error('Missing issued model reference');
        const toolNames = z.array(z.object({ name: z.string() }));
        const active = toolNames
          .parse(body.tools ?? [])
          .map(({ name }) => name);
        const retained = toolNames
          .parse(body.toolHistory?.tools ?? [])
          .map(({ name }) => name);
        if (entry.assistant) expect(active.length).toBeGreaterThan(0);
        expect(
          [...active, ...retained].filter((name) =>
            /^(?:cua|computer(?:_use)?)(?:_|$)/.test(name),
          ),
        ).toEqual([]);
        const tools = active
          .filter((name) => name.startsWith('mcp__allrice__vocational_'))
          .sort();
        expect(tools).toEqual(entry.tools);
        for (const id of witnesses.keys())
          if (payload.includes('voc-qa:' + id)) arrived.add(id);
        const { offers } = entry;
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        response.end(
          [
            ...(offers.length
              ? offers.map(({ callId, name, args }, index) => ({
                  type: 'tool-call-delta',
                  index,
                  id: callId,
                  name,
                  argumentsDelta: JSON.stringify(args),
                }))
              : [{ type: 'text-delta', index: 0, text: 'Done.' }]),
            {
              type: 'finish',
              reason: { kind: offers.length ? 'tool-calls' : 'stop' },
            },
          ]
            .map((frame) => JSON.stringify(frame) + '\n')
            .join(''),
        );
      })().catch((error: unknown) => {
        failure.reject(error);
        response.destroy();
      });
    });
    const origin = await listen(server);
    cleanup.push(() => closeServer(server));
    const f = await setupNativeWebFixture(
      cli,
      roots,
      cleanup,
      undefined,
      { accountHost: true },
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
        vocationalTools,
      },
    );
    ready.resolve(f);
    const root = await f.owner.createRootFor(f.context, {}, signal);
    if (!root.ok) throw Error('Native account root unavailable');
    selected.sessionId = root.value.sessionId;
    async function invoke(id: string, receipts: string[] = []) {
      const sessionId = selected.sessionId;
      const issue = promptIssue(f, sessionId);
      const dispatch = new AbortController();
      const active = AbortSignal.any([signal, dispatch.signal]);
      const receipt = await withAccountPromptScope(
        f.owner,
        issue,
        f.context,
        id,
        { memory: false, vocational: true },
        active,
        async (scope, proof) => {
          await scope.invoke(
            {
              endpoint: 'session/prompt',
              scopeId: issue.scopeId,
              args: NATIVE_REMOTE.methods['session/prompt']
                .input({ strict: true })
                .create()
                .parse({
                  request: {
                    sessionId,
                    requestId: id,
                    content: [
                      {
                        type: 'text',
                        text: 'Use the currently enabled vocational Skill.',
                      },
                      ...receipts.map((receiptId) => ({
                        type: 'file',
                        receiptId,
                      })),
                    ],
                    mode: 'queue',
                  },
                }),
            },
            active,
          );
          expect(await proof.readInsertedMessageId(active)).toBeTruthy();
          return { kind: 'accepted', settled: proof.settled };
        },
      );
      dispatch.abort();
      await expect(
        Promise.race([receipt.settled, failure.promise]),
      ).resolves.toBe('ended');
    }
    for (const { requiredToolRefs } of catalog.skills) {
      selected.refs = requiredToolRefs;
      selected.offered = false;
      const previous = witnesses.size;
      await invoke(randomUUID());
      expect(witnesses.size - previous).toBe(requiredToolRefs.length);
      expect([...witnesses].filter(([id]) => !arrived.has(id))).toEqual([]);
    }
    expect(new Set(witnesses.values())).toEqual(new Set(testArguments.keys()));
    const transport = captured.at(-1)!;
    const receipts = [];
    for (const [name, contents] of attachments) {
      const uploaded = await transport.uploadAccountAttachment(
        '3'.repeat(64),
        {
          name,
          sessionId: selected.sessionId,
          operationId: randomUUID(),
        },
        async function* () {
          yield Buffer.from(contents);
        },
        signal,
      );
      receipts.push(uploaded.value.receiptId);
    }
    const stagedImage = await transport.uploadAccountAttachment(
      '3'.repeat(64),
      {
        name: 'native-first.png',
        mediaType: 'image/png',
        sessionId: selected.sessionId,
        operationId: randomUUID(),
      },
      async function* () {
        yield Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
          'base64',
        );
      },
      signal,
    );
    expect(stagedImage.value).toMatchObject({
      image: { mediaType: 'image/png', width: 1, height: 1 },
    });
    receipts.push(stagedImage.value.receiptId);
    selected.refs = catalog.skills.find(
      ({ name }) => name === 'business-reconciliation',
    )!.requiredToolRefs;
    selected.offered = false;
    expectFiles = true;
    await invoke(randomUUID(), receipts);
    expect(readFiles).toBe(true);
    expectFiles = false;

    selected.refs = [];
    selected.offered = false;
    await invoke(randomUUID());
    expect(selected.offered).toBe(false);
    // Join the retained prompt principal while the Host and fixture transport
    // still run. Generic afterEach closes fixture resources in parallel.
    await f.owner.close();
  },
);

it
  .skipIf(!cli)
  .each([
    'completion',
    'cancellation',
    'lost finish',
    'lost schedule receipt',
    'unjoined previous writer',
    'legacy carrier without a receipt',
  ] as const)(
  'rechecks an adopted account model attempt on its original native carrier (%s)',
  { tags: [tag], timeout: 30_000 },
  async (outcome) => {
    const signal = AbortSignal.timeout(25_000);
    const capability = randomBytes(32).toString('base64url');
    const started = deferred<string>();
    const resume = latch();
    const wire = { follows: 0, proofs: 0 };
    const fallbackEvents: ('follow' | 'empty-proof')[] = [];
    let replaceProof: ((proof: string) => string) | undefined;
    let dropFinish = 0;
    let dropScheduleReceipt = false;
    let cancelScheduleBeforeOffer: AbortController | undefined;
    let holdScheduleUpdate = false;
    let scheduleUpdates = 0;
    let hideWriteCarrierReceipt = false;
    let createSchedule = outcome === 'lost schedule receipt';
    const assistantReferences = new Set<string>();
    const lostScheduleReceipt = Error('Schedule receipt was lost');
    const updateReturned = latch();
    const releaseUpdate = latch();
    const scheduleReturned = latch();
    const releaseSchedule = latch();
    const createTransport = NativeTransport.nativeWebTransport;
    vi.spyOn(NativeTransport, 'nativeWebTransport').mockImplementation(
      (...args) => {
        const transport = createTransport(...args);
        const open = transport.createWebSocket.bind(transport);
        const read = transport.readManagedModelProof.bind(transport);
        const unary = transport.readUnaryReply.bind(transport);
        vi.spyOn(transport, 'readUnaryReply').mockImplementation(
          async (...args) => {
            const action =
              args[0] === 'schedule/edit'
                ? JSON.parse(args[1]).request.action
                : undefined;
            if (action === 'update') scheduleUpdates++;
            const reply = await unary(...args);
            if (action === 'update' && holdScheduleUpdate) {
              updateReturned.resolve();
              await releaseUpdate.promise;
            }
            if (dropScheduleReceipt && action === 'delete') {
              expect(
                serverResponseSchema.parse(JSON.parse(reply)).result,
              ).toMatchObject({ ok: true, value: { deleted: true } });
              scheduleReturned.resolve();
              await releaseSchedule.promise;
              dropScheduleReceipt = false;
              throw lostScheduleReceipt;
            }
            return reply;
          },
        );
        vi.spyOn(transport, 'createWebSocket').mockImplementation((url) => {
          const socket = open(url);
          const send = socket.send.bind(socket);
          vi.spyOn(socket, 'send').mockImplementation((data) => {
            const frame = JSON.parse(data) as {
              type: string;
              endpoint?: string;
            };
            if (frame.type === 'open' && frame.endpoint === 'session/follow') {
              wire.follows++;
              fallbackEvents.push('follow');
            }
            send(data);
          });
          return socket;
        });
        vi.spyOn(transport, 'readManagedModelProof').mockImplementation(
          async (...args) => {
            const body = JSON.parse(args[0]) as {
              purpose?: string;
              action?: string;
            };
            if (hideWriteCarrierReceipt && body.action === 'open-write-carrier')
              return null;
            if (body.action === 'finish-first-write' && dropFinish > 0) {
              dropFinish -= 1;
              throw Error('First write finish was lost');
            }
            const proof = await read(...args);
            if (
              body.action === 'begin-schedule-write' &&
              proof === 'true' &&
              cancelScheduleBeforeOffer
            ) {
              cancelScheduleBeforeOffer.abort();
              expect(args[1].aborted).toBe(false);
            }
            if (body.purpose !== 'assistant' || body.action !== undefined)
              return proof;
            wire.proofs++;
            if (proof === null) fallbackEvents.push('empty-proof');
            const replace = replaceProof;
            replaceProof = undefined;
            return replace && proof ? replace(proof) : proof;
          },
        );
        return transport;
      },
    );
    const server = createServer((request, response) => {
      void (async () => {
        expect(request.headers.authorization).toBe('Bearer ' + capability);
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        if (request.url?.startsWith('/v1/reference')) {
          const reference = randomBytes(32).toString('base64url');
          if (request.url === '/v1/reference') {
            const submission = JSON.parse(
              Buffer.concat(chunks).toString('utf8'),
            ) as { recipient: string };
            started.resolve(submission.recipient);
            await resume.promise;
            assistantReferences.add(reference);
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ reference }));
          return;
        }
        expect(request.url).toBe('/v1/stream');
        const assistant = assistantReferences.delete(
          String(request.headers['x-allrice-model-call-reference']),
        );
        const schedule = createSchedule && assistant;
        if (schedule) createSchedule = false;
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        for (const frame of [
          schedule
            ? {
                type: 'tool-call-delta',
                index: 0,
                id: randomUUID(),
                name: 'schedule_create',
                argumentsDelta: JSON.stringify({
                  title: 'Original schedule for a lost receipt',
                  prompt: 'Synthetic reminder',
                  rrule: scheduleFixtureRrule(Date.now() + 600_000),
                  target: 'this_session',
                }),
              }
            : { type: 'text-delta', index: 0, text: 'Fixture reply.' },
          {
            type: 'finish',
            reason: { kind: schedule ? 'tool-calls' : 'stop' },
          },
        ])
          response.write(JSON.stringify(frame) + '\n');
        response.end();
      })().catch((error: unknown) => {
        started.reject(error);
        response.destroy();
      });
    });
    void started.promise.catch(() => {});
    const origin = await listen(server);
    cleanup.push(() => closeServer(server));
    const f = await setupNativeWebFixture(
      cli,
      roots,
      cleanup,
      undefined,
      { accountHost: true },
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
    if (!root.ok) throw Error('Native account root unavailable');
    const { sessionId } = root.value;
    const address: SessionAddress = { kind: 'session', sessionId };
    const principal = await openPromptScope(f, sessionId, signal);
    const requestId = randomUUID();
    const observer = f.owner.observeAccountPrompt(
      {
        adapterId: f.owner.modelAdapterId!,
        sessionId,
        requestId,
        scopeId: principal.issue.scopeId,
      },
      f.owner.revoked,
      false,
      true,
    );
    try {
      await waitForPromptFact(observer.ready, signal);
      await expect(
        principal.scope.invoke(
          {
            endpoint: 'session/prompt',
            scopeId: principal.issue.scopeId,
            args: NATIVE_REMOTE.methods['session/prompt']
              .input({ strict: true })
              .create()
              .parse({
                request: {
                  sessionId,
                  requestId,
                  content: [
                    { type: 'text', text: 'Check the original proof.' },
                  ],
                  mode: 'queue',
                },
              }),
          },
          signal,
        ),
      ).resolves.toMatchObject({ value: { accepted: true } });

      const recipient = await waitForPromptFact(started.promise, signal);
      const native = await f.owner.readNativeAttemptFor(
        f.context,
        address,
        signal,
      );
      expect(native).toMatchObject({
        recipient,
        observation: {
          proofState: 'adopted',
          human: { kind: 'ordinary-human-message' },
        },
      });
      if (!native) throw Error('Missing native opening frame');
      const originalWire = { ...wire };
      const pin = (
        body: (lease?: AbortSignal) => Promise<void>,
        proof = native,
      ) => f.owner.withNativeModelFirstWrite(address, proof, signal, body);
      const protectedWrite = vi.fn(async (lease?: AbortSignal) => {
        expect(lease?.aborted).toBe(false);
      });
      await expect(pin(protectedWrite, { ...native })).rejects.toMatchObject({
        code: 'AUTHORIZATION_DENIED',
      });
      dropFinish = 1;
      await pin(protectedWrite);
      expect(dropFinish).toBe(0);
      expect(protectedWrite).toHaveBeenCalledOnce();
      expect(wire).toEqual(originalWire);
      replaceProof = (raw) => {
        const retained = JSON.parse(raw) as { firstWriteFence?: true };
        delete retained.firstWriteFence;
        return JSON.stringify(retained);
      };
      const retained = await f.owner.readNativeAttemptFor(
        f.context,
        address,
        signal,
      );
      if (!retained) throw Error('Retained Guest lost its attempt');
      await pin(async (lease) => expect(lease).toBeUndefined(), retained);
      const beforeFresh = wire.follows;
      await expect(
        f.owner.readNativeAttemptFor(
          f.context,
          address,
          signal,
          'assistant',
          undefined,
          true,
        ),
      ).resolves.toEqual(native);
      expect(wire.follows).toBe(beforeFresh + 1);
      const before = { ...wire };
      const guard = vi.fn(async (active: AbortSignal) =>
        active.throwIfAborted(),
      );
      const prove = (context = f.context) =>
        f.owner.readNativeAttemptFor(
          context,
          address,
          signal,
          'assistant',
          guard,
        );
      await expect(prove()).resolves.toEqual(native);
      expect(wire).toEqual({
        follows: before.follows,
        proofs: before.proofs + 1,
      });
      expect(guard).toHaveBeenCalledTimes(2);

      replaceProof = (raw) =>
        JSON.stringify({ ...JSON.parse(raw), id: randomUUID() });
      await expect(prove()).resolves.toEqual(native);
      expect(wire).toEqual({
        follows: before.follows + 1,
        proofs: before.proofs + 3,
      });

      replaceProof = (raw) => {
        const proof = JSON.parse(raw) as { observation?: unknown };
        delete proof.observation;
        return JSON.stringify(proof);
      };
      await expect(prove()).resolves.toEqual(native);
      expect(wire).toEqual({
        follows: before.follows + 2,
        proofs: before.proofs + 5,
      });

      const revoked = Error('Fixture Host authority lost after proof');
      guard
        .mockImplementationOnce(async () => {})
        .mockRejectedValueOnce(revoked);
      await expect(prove()).rejects.toBe(revoked);
      expect(wire).toEqual({
        follows: before.follows + 2,
        proofs: before.proofs + 6,
      });

      const nextContext = { ...f.context, requestId: randomUUID() };
      await expect(prove(nextContext)).resolves.toEqual(native);
      expect(wire).toEqual({
        follows: before.follows + 3,
        proofs: before.proofs + 7,
      });

      if (
        outcome === 'lost finish' ||
        outcome === 'lost schedule receipt' ||
        outcome === 'unjoined previous writer' ||
        outcome === 'legacy carrier without a receipt'
      ) {
        if (outcome === 'lost finish') {
          dropFinish = 2;
          await expect(pin(protectedWrite)).rejects.toThrow(
            'First write finish was lost',
          );
        } else if (outcome === 'lost schedule receipt') {
          resume.resolve();
          await expect(
            waitForPromptFact(observer.settled, signal),
          ).resolves.toBe('ended');
          expect(createSchedule).toBe(false);
          const previous = await vi.waitFor(
            async () => {
              const catalog = await f.owner.readScheduleCatalog(
                async (active) => active.throwIfAborted(),
                signal,
              );
              const row = catalog.find(
                (row) =>
                  isFixedSessionSchedule(row) &&
                  row.target.sessionId === sessionId,
              );
              if (row?.kind !== 'after')
                throw Error(
                  `Missing original native reminder (${catalog.length} catalog rows)`,
                );
              return row;
            },
            { timeout: 5_000 },
          );
          const { id: schedule, updatedAt } = previous;
          const guard = () => f.owner.scheduleWriteGuard(sessionId, [schedule]);
          const updateArgs = {
            boundSessionId: sessionId,
            request: {
              id: schedule,
              action: 'update',
              expectedUpdatedAt: updatedAt ?? null,
              patch: { title: 'Updated native reminder' },
            },
          };
          const assertCurrent = async (active: AbortSignal) =>
            active.throwIfAborted();
          const canceled = new AbortController();
          cancelScheduleBeforeOffer = canceled;
          await expect(
            f.owner.runSchedule(
              'schedule/edit',
              updateArgs,
              assertCurrent,
              canceled.signal,
            ),
          ).rejects.toMatchObject({ name: 'AbortError' });
          cancelScheduleBeforeOffer = undefined;
          expect(scheduleUpdates).toBe(0);
          expect(f.owner.revoked.aborted).toBe(false);
          const previousGuard = guard();
          const rejected = new Error('Current schedule admission was revoked');
          await expect(
            f.owner.runSchedule(
              'schedule/edit',
              updateArgs,
              assertCurrent,
              signal,
              async () => {
                expect(guard()()).toBe(false);
                expect(previousGuard()).toBe(true);
                throw rejected;
              },
            ),
          ).rejects.toBe(rejected);
          expect(scheduleUpdates).toBe(0);
          expect(f.owner.revoked.aborted).toBe(false);
          expect(previousGuard()).toBe(true);
          const beforeUpdate = guard();
          expect(beforeUpdate()).toBe(true);
          holdScheduleUpdate = true;
          const updated = f.owner.runSchedule(
            'schedule/edit',
            updateArgs,
            assertCurrent,
            signal,
            async (checking, offer) => {
              checking.throwIfAborted();
              expect(guard()()).toBe(false);
              expect(beforeUpdate()).toBe(true);
              expect(scheduleUpdates).toBe(0);
              offer();
            },
          );
          let pendingUpdate!: () => boolean;
          try {
            await waitForPromptFact(
              Promise.race([updateReturned.promise, updated]),
              signal,
            );
            pendingUpdate = guard();
            expect(pendingUpdate()).toBe(false);
          } finally {
            releaseUpdate.resolve();
          }
          await expect(updated).resolves.toMatchObject({
            ok: true,
            value: { id: schedule, title: 'Updated native reminder' },
          });
          expect(beforeUpdate()).toBe(false);
          expect(pendingUpdate()).toBe(false);
          dropScheduleReceipt = true;
          const beforeWrite = guard();
          expect(beforeWrite()).toBe(true);
          const edited = f.owner.runSchedule(
            'schedule/edit',
            {
              boundSessionId: sessionId,
              request: { id: schedule, action: 'delete' },
            },
            async (active) => active.throwIfAborted(),
            signal,
          );
          try {
            await waitForPromptFact(
              Promise.race([scheduleReturned.promise, edited]),
              signal,
            );
            expect(beforeWrite()).toBe(false);
            expect(f.owner.scheduleWriteGuard(sessionId, [schedule])()).toBe(
              false,
            );
            expect(
              f.owner.scheduleWriteGuard(sessionId, [randomUUID()])(),
            ).toBe(true);
          } finally {
            releaseSchedule.resolve();
          }
          await expect(edited).rejects.toThrow(DEntryScheduleJoinUnknown);
          expect(dropScheduleReceipt).toBe(false);
        } else {
          hideWriteCarrierReceipt =
            outcome === 'legacy carrier without a receipt';
          const scope = {
            ...f.scope,
            async launch(
              ...[, , own]: Parameters<PersonVmBootstrapScope['launch']>
            ) {
              own?.(f.job);
              return f.job;
            },
            async readNativeWebAuth(request, active = signal) {
              const receipt = await readFile(
                nativeWebAuthArtifact(request).path,
                {
                  encoding: 'utf8',
                  signal: active,
                },
              );
              return parseNativeWebAuth(receipt, request);
            },
          } satisfies PersonVmBootstrapScope;
          await expect(
            pin(async () => {
              await expect(
                openNativeWebOwner({
                  scope,
                  launch: f.launch,
                  account: true,
                  retainedAccountJob: true,
                  context: f.context,
                  vm: { assertCurrentBinding: f.current },
                  lifetime: f.lifetime.signal,
                  cleanupTimeoutMs: 5_000,
                }),
              ).rejects.toBeInstanceOf(NativeAccountWriteCarrierRetired);
              expect(
                f.child.exitCode !== null || f.child.signalCode !== null,
              ).toBe(true);
            }),
          ).rejects.toBeInstanceOf(PersonVmError);
        }
        expect(f.owner.revoked.aborted).toBe(true);
        resume.resolve();
        await waitForPromptFact(
          new Promise<void>((resolve) => {
            const exited = f.owner.jobExited;
            if (exited.aborted) resolve();
            else
              exited.addEventListener('abort', () => resolve(), { once: true });
          }),
          signal,
        );
        const retired = f.owner.retireAfterJobExit(f.owner.binding);
        expect(retired).toBeDefined();
        await retired;
        return;
      }
      if (outcome === 'cancellation') {
        let settled = false;
        void observer.settled.then(
          () => {
            settled = true;
          },
          () => {},
        );
        await pin(async (lease) => {
          expect(lease?.aborted).toBe(false);
          await expect(
            principal.scope.invoke(
              {
                endpoint: 'session/cancel',
                scopeId: principal.issue.scopeId,
                args: NATIVE_REMOTE.methods['session/cancel']
                  .input({ strict: true })
                  .create()
                  .parse({ request: { sessionId } }),
              },
              signal,
            ),
          ).resolves.toMatchObject({ value: { accepted: true } });
          // The native cancellation is admitted, but the original attempt
          // cannot publish settlement until the first writer has joined.
          await expect(pin(protectedWrite)).rejects.toMatchObject({
            code: 'AUTHORIZATION_DENIED',
          });
          expect(settled).toBe(false);
        });
      }
      resume.resolve();
      await expect(waitForPromptFact(observer.settled, signal)).resolves.toBe(
        'ended',
      );
      const beforeFallback = fallbackEvents.length;
      await expect(prove(nextContext)).resolves.toBeNull();
      expect(fallbackEvents.slice(beforeFallback)).toEqual([
        'empty-proof',
        'follow',
      ]);
      expect(wire).toEqual({
        follows: before.follows + 4,
        proofs: before.proofs + 8,
      });
      await expect(prove(nextContext)).resolves.toBeNull();
      expect(wire).toEqual({
        follows: before.follows + 5,
        proofs: before.proofs + 8,
      });
      await expect(pin(protectedWrite)).rejects.toMatchObject({
        code: 'AUTHORIZATION_DENIED',
      });
      expect(protectedWrite).toHaveBeenCalledOnce();
      expect(wire).toEqual({
        follows: before.follows + 5,
        proofs: before.proofs + 8,
      });
    } finally {
      resume.resolve();
      releaseSchedule.resolve();
      if (f.owner.jobExited.aborted) {
        await Promise.allSettled([
          observer.close(),
          principal.activity.close(),
        ]);
      } else {
        await observer.close();
        await principal.activity.close();
      }
    }
  },
);

it.skipIf(!cli)(
  'forwards BrandMedia with managed search and the Goal profile, then revokes it in the same native session',
  { tags: [tag], timeout: 60_000 },
  async () => {
    const signal = AbortSignal.timeout(55_000);
    const capability = randomBytes(32).toString('base64url');
    const wire = brandMediaTools[0].dshWireName;
    const vocational = vocationalTools.find(
      ({ ref }) => ref === 'wechat.article.search',
    )!;
    const { skillName } = accountBrandMediaDescriptor;
    const grant = 'sha256:' + 'a'.repeat(64);
    const marker = 'synthetic-owned-brand-topic';
    const publicQuery = 'synthetic-public-search';
    const topic = { id: randomUUID(), revision: 1 };
    const history = [{ kind: 'topic', ...topic }];
    const revalidated = vi.fn();
    const guideTitle = '品牌自媒体使用说明';
    const answer = deferred();
    const ready = deferred<Awaited<ReturnType<typeof setupNativeWebFixture>>>();
    const references = new Map<
      string,
      { assistant: boolean; grant?: string }
    >();
    const reads = vi.fn();
    const grants = vi.fn();
    const searches = vi.fn();
    const vocationalDispatch = vi.fn();
    const forbiddenCallId = 'unannounced-vocational';
    let enabled = true;
    let step = 0;
    void answer.promise.catch(() => {});
    const server = createServer((request, response) => {
      void (async () => {
        if (request.url === '/v1/web/search') {
          expect(request.headers.authorization).toBe('Bearer ' + capability);
          const wanted = await readGuestSearch(request, signal);
          expect(wanted.query).toBe(publicQuery);
          const f = await ready.promise;
          const watch = await f.owner.observeNativeSearchCallFor(
            f.context,
            wanted,
            signal,
          );
          try {
            expect(watch.proof.brandMediaGrant).toBe(grant);
            searches();
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ sources: [], truncated: false }));
          } finally {
            await watch.close();
          }
          return;
        }
        const bytes: Buffer[] = [];
        for await (const chunk of request) bytes.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(bytes).toString('utf8'));
        function json(value: unknown) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(value));
        }
        if (request.url === '/fixture-vocational-grants') {
          json({ tools: [vocational.ref] });
          return;
        }
        if (request.url === '/v1/account-control') {
          expect(request.headers.authorization).toBe('Bearer ' + capability);
          if (body.command === 'read-brand-media-grant') {
            grants();
            json({ grant: enabled ? grant : null });
            return;
          }
          expect(body.command).toBe('brand-media');
          expect(enabled).toBe(true);
          if ('history' in body.args.read.input) {
            expect(body.args.read).toEqual({ grant, input: { history } });
            revalidated();
            json({ result: history });
            return;
          }
          expect(body.args.read).toMatchObject({
            grant,
            input: { view: 'topics' },
          });
          reads();
          json({
            result: {
              view: 'topics',
              items: [{ ...topic, title: marker }],
              nextCursor: null,
            },
          });
          return;
        }
        expect(request.headers.authorization).toBe('Bearer ' + capability);
        if (request.url?.startsWith('/v1/reference')) {
          const reference = randomBytes(32).toString('base64url');
          if (request.url === '/v1/reference' && step === 3) {
            const f = await ready.promise;
            const attempt = await f.owner.readNativeAttemptFor(
              f.context,
              { kind: 'session', sessionId: SessionId(body.sessionId) },
              signal,
            );
            expect(attempt?.recipient).toBe(body.recipient);
            const [occurrence] = attempt!.prompts;
            const observer = await f.owner.accountMemoryPrompt(
              occurrence!,
              signal,
            );
            expect(observer).not.toBeNull();
            observer!.register(attempt!.id, async () => {
              vocationalDispatch();
              return {
                outcome: 'result',
                text: 'unexpected vocational dispatch',
              };
            });
          }
          references.set(reference, {
            assistant: request.url === '/v1/reference',
            grant: body.brandMediaGrant,
          });
          json({ reference });
          return;
        }
        expect(request.url).toBe('/v1/stream');
        const reference = String(
          request.headers['x-allrice-model-call-reference'],
        );
        const issued = references.get(reference);
        if (!issued) throw Error('Missing synthetic reference receipt');
        const respond = (chunk: unknown, kind: 'stop' | 'tool-calls') => {
          response.writeHead(200, { 'content-type': 'application/x-ndjson' });
          response.end(
            [chunk, { type: 'finish', reason: { kind } }]
              .map((value) => JSON.stringify(value) + '\n')
              .join(''),
          );
        };
        if (!issued.assistant) {
          expect(issued.grant).toBeUndefined();
          respond(
            { type: 'text-delta', index: 0, text: 'Fixture title' },
            'stop',
          );
          return;
        }
        step++;
        expect(
          issued.grant,
          'assistant step ' +
            step +
            ' after ' +
            grants.mock.calls.length +
            ' grant reads',
        ).toBe(enabled ? grant : undefined);
        // Managed search is admitted after loading the guide, before any
        // protected record. A live topic source closes the transfer boundary.
        const searchTool = expect.arrayContaining([
          expect.objectContaining({ name: 'web_search' }),
        ]);
        if (enabled && step >= 4) expect(body.tools).not.toEqual(searchTool);
        else expect(body.tools).toEqual(searchTool);
        const vocationalTool = expect.objectContaining({
          name: vocational.name,
        });
        if (step === 1 || !enabled)
          expect(body.tools).toEqual(expect.arrayContaining([vocationalTool]));
        else
          expect(body.tools).not.toEqual(
            expect.arrayContaining([vocationalTool]),
          );
        const projected = JSON.stringify(body);
        const skills = body.messages.flatMap(
          ({
            source,
          }: {
            source?: { kind: string; entries?: { name: string }[] };
          }) =>
            source?.kind === 'skill-catalog'
              ? (source.entries ?? []).map(({ name }) => name)
              : [],
        );
        if (enabled) {
          expect(body.tools).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ name: wire }),
              expect.objectContaining({ name: 'skill' }),
            ]),
          );
          if (step === 2) expect(projected).toContain(guideTitle);
          if (step <= 3) expect(projected).not.toContain(marker);
          if (step === 4) expect(projected).toContain(marker);
        } else {
          expect(projected).not.toContain(wire);
          expect(projected).not.toContain(marker);
          expect(projected).not.toContain(guideTitle);
          expect(projected).not.toContain('allrice:brand-media');
          expect(skills).not.toContain(skillName);
        }
        // The rejected call stays in the native transcript. Its arguments
        // carry protected data and must not be replayed to the model.
        if (step === 5) expect(projected).not.toContain(forbiddenCallId);
        const tool = step <= 4;
        const chunk = tool
          ? {
              type: 'tool-call-delta',
              index: 0,
              id: step === 4 ? forbiddenCallId : 'call-0',
              name:
                step === 1
                  ? 'skill'
                  : step === 2
                    ? 'web_search'
                    : step === 3
                      ? wire
                      : vocational.name,
              argumentsDelta:
                step === 1
                  ? JSON.stringify({ name: skillName })
                  : step === 2
                    ? JSON.stringify({ queries: [publicQuery] })
                    : step === 3
                      ? '{"view":"topics"}'
                      : JSON.stringify({ query: marker }),
            }
          : { type: 'text-delta', index: 0, text: 'Fixture reply.' };
        respond(chunk, tool ? 'tool-calls' : 'stop');
        if (!enabled) answer.resolve();
      })().catch((error: unknown) => {
        answer.reject(error);
        response.destroy();
      });
    });
    const origin = await listen(server);
    cleanup.push(() => closeServer(server));
    const f = await setupNativeWebFixture(
      cli,
      roots,
      cleanup,
      undefined,
      {
        accountHost: true,
        accountBrandMedia: 'synthetic',
        accountGoalEnabled: true,
        startupTimeoutMs: 20_000,
      },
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
        webSearchEnabled: true,
        vocationalTools: [vocational],
      },
    );
    ready.resolve(f);
    const root = await f.owner.createRootFor(f.context, {}, signal);
    if (!root.ok) throw Error('Native account root unavailable');
    const { sessionId } = root.value;
    async function prompt(text: string) {
      const requestId = randomUUID();
      const principal = await openPromptScope(f, sessionId, signal);
      const proof = f.owner.observeAccountPrompt(
        {
          adapterId: f.owner.modelAdapterId!,
          sessionId,
          requestId,
          scopeId: principal.issue.scopeId,
        },
        f.owner.revoked,
        false,
        true,
      );
      try {
        await waitForPromptFact(proof.ready, signal);
        expect(
          await principal.scope.invoke(
            {
              endpoint: 'session/prompt',
              scopeId: principal.issue.scopeId,
              args: NATIVE_REMOTE.methods['session/prompt']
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
        ).toMatchObject({ value: { accepted: true } });
        await Promise.race([
          waitForPromptFact(proof.settled, signal),
          answer.promise,
        ]);
        await expect(waitForPromptFact(proof.settled, signal)).resolves.toBe(
          'ended',
        );
      } finally {
        await proof.close();
        await principal.activity.close();
      }
    }
    await prompt('看看品牌自媒体选题。');
    expect(step).toBe(5);
    expect(await f.toolOutcomes()).toContainEqual(
      expect.objectContaining({
        sessionId,
        callId: forbiddenCallId,
        isError: true,
      }),
    );
    expect(revalidated).toHaveBeenCalled();
    expect(reads).toHaveBeenCalledOnce();
    expect(searches).toHaveBeenCalledOnce();
    expect(vocationalDispatch).not.toHaveBeenCalled();
    enabled = false;
    await prompt('接下来整理今天的待办。');
    expect(step).toBe(6);
    expect(reads).toHaveBeenCalledOnce();
  },
);

it.skipIf(!cli)(
  'keeps the real rc.2 account control WebSocket and its PTY through delayed heartbeat replies',
  { tags: [tag], timeout: 60_000 },
  async () => {
    const firstDelayedPong = latch();
    const pendingPongs: (() => void)[] = [];
    let delayPongs = false;
    const create = NativeTransport.nativeWebTransport;
    vi.spyOn(NativeTransport, 'nativeWebTransport').mockImplementation(
      (...args) => {
        const transport = create(...args);
        return {
          ...transport,
          createWebSocket(url) {
            const wire = transport.createWebSocket(url);
            const socket = wire as unknown as WebSocket;
            const pong = socket.pong.bind(socket);
            vi.spyOn(socket, 'pong').mockImplementation((...args) => {
              if (!delayPongs) return pong(...args);
              pendingPongs.push(() => pong(...args));
              firstDelayedPong.resolve();
            });
            return wire;
          },
        };
      },
    );
    const f = await setupNativeWebFixture(cli, roots, cleanup, undefined, {
      accountHost: true,
    });
    const signal = AbortSignal.timeout(45_000);
    const { value } = await f.owner.createRootFor(f.context, {}, signal);
    const scopeId = randomUUID();
    const terminal = f.owner.acquirePrincipal(
      {
        scopeId,
        access: 'page',
        terminalOwner: true,
        identity: {
          ...f.principalProfile,
          organizationId: f.context.organizationId,
          personId: f.owner.binding.personId,
          threadId: null,
        },
      },
      signal,
      f.context,
    );
    cleanup.push(() => terminal.close());
    try {
      const page = await terminal.run(signal);
      const agentId = value.sessionId;
      const id = randomUUID();
      await expect(
        page.invokePage(
          {
            kind: 'page',
            scopeId,
            endpoint: 'terminal/create',
            args: { agentId, request: { id, cols: 80, rows: 24 } },
          },
          signal,
        ),
      ).resolves.toMatchObject({ value: { id, state: 'running' } });
      delayPongs = true;
      await waitForPromptFact(firstDelayedPong.promise, signal);
      // rc.2 terminates after two unanswered intervals. Time the delay
      // from a real Ping so it exceeds the old 10 s window in every phase.
      await delay(11_500, undefined, { signal });
      expect(f.owner.controlReady()).toBe(true);
      expect(f.owner.revoked.aborted).toBe(false);
      delayPongs = false;
      for (const send of pendingPongs.splice(0)) send();
      await expect(
        page.invokePage(
          {
            kind: 'page',
            scopeId,
            endpoint: 'terminal/list',
            args: { sessionId: agentId },
          },
          signal,
        ),
      ).resolves.toMatchObject({ value: [{ id, state: 'running' }] });
      expect(f.child.exitCode).toBeNull();
    } finally {
      delayPongs = false;
      pendingPongs.length = 0;
      await terminal.close();
    }
  },
);

it.skipIf(!cli)(
  'reattaches the exact running account Host after a lost carrier with an open PTY',
  { tags: [tag], timeout: 30000 },
  async () => {
    const disconnect: (() => void)[] = [];
    const create = NativeTransport.nativeWebTransport;
    vi.spyOn(NativeTransport, 'nativeWebTransport').mockImplementation(
      (...args) => {
        const transport = create(...args);
        return {
          ...transport,
          createWebSocket(url) {
            const socket = transport.createWebSocket(url);
            disconnect.push(() => (socket as unknown as WebSocket).terminate());
            return socket;
          },
        };
      },
    );
    const f = await setupNativeWebFixture(cli, roots, cleanup, undefined, {
      accountHost: true,
      terminalIdleTimeoutMs: 4_000,
    });
    const signal = AbortSignal.timeout(15000);
    const created = await f.owner.createRootFor(f.context, {}, signal);
    const sessionId = created.value.sessionId;
    const original = await f.owner.readSessions(signal);
    const issue = {
      scopeId: randomUUID(),
      access: 'page' as const,
      terminalOwner: true as const,
      identity: {
        ...f.principalProfile,
        organizationId: f.context.organizationId,
        personId: f.owner.binding.personId,
        threadId: null,
      },
    };
    const terminal = f.owner.acquirePrincipal(issue, signal, f.context);
    const page = await terminal.run(signal);
    const terminalId = randomUUID();
    await expect(
      page.invokePage(
        {
          kind: 'page',
          scopeId: issue.scopeId,
          endpoint: 'terminal/create',
          args: {
            agentId: sessionId,
            request: { id: terminalId, cols: 80, rows: 24 },
          },
        },
        signal,
      ),
    ).resolves.toMatchObject({ value: { id: terminalId, state: 'running' } });
    const scope = {
      ...f.scope,
      async launch(...[, , own]: Parameters<PersonVmBootstrapScope['launch']>) {
        own?.(f.job);
        return f.job;
      },
      async readNativeWebAuth(request, active = signal) {
        // Startup tracing is a one-time fixture barrier. Retained owners
        // consume the real immutable receipt the original child published.
        const receipt = await readFile(nativeWebAuthArtifact(request).path, {
          encoding: 'utf8',
          signal: active,
        });
        return parseNativeWebAuth(receipt, request);
      },
    } satisfies PersonVmBootstrapScope;
    let owner = f.owner;
    for (let generation = 0; generation < 2; generation++) {
      expect(disconnect.length).toBeGreaterThan(0);
      const revoked = once(owner.revoked, 'abort', { signal });
      disconnect.splice(0).forEach((close) => close());
      await revoked;
      if (generation === 0) {
        await expect(
          owner.releaseLostAccountCarrier({
            ...owner.binding,
            instanceId: randomUUID(),
          }),
        ).rejects.toMatchObject({ code: 'LEASE_LOST' });
      }
      await expect
        .poll(
          async () => {
            try {
              await owner.releaseLostAccountCarrier(owner.binding);
              return 'reconciled';
            } catch (error) {
              if (
                !(error instanceof PersonVmError) ||
                error.code !== 'RUNTIME_NOT_READY'
              )
                throw error;
              return 'waiting for terminal join';
            }
          },
          { timeout: 8_000 },
        )
        .toBe('reconciled');
      expect(f.child.exitCode).toBeNull();
      expect(f.kills()).toBe(0);

      const next = await openNativeWebOwner({
        scope,
        launch: f.launch,
        account: true,
        retainedAccountJob: true,
        context: f.context,
        vm: { assertCurrentBinding: f.current },
        lifetime: f.lifetime.signal,
        cleanupTimeoutMs: 5000,
      });
      cleanup.push(() => next.close());
      expect(next.controlReady()).toBe(true);
      expect(await next.readSessions(signal)).toEqual(original);
      owner = next;
    }
    expect(f.child.exitCode).toBeNull();
    expect(f.kills()).toBe(0);
  },
);

it.skipIf(!cli)(
  'keeps the real RC.4 session controller at Ready under account profile restrictions',
  { tags: [tag], timeout: 30000 },
  async () => {
    const f = await setupNativeWebFixture(cli, roots, cleanup, undefined, {
      accountHost: true,
    });
    const signal = AbortSignal.timeout(15000);
    expect(f.owner.controlReady()).toBe(true);
    expect(await f.owner.readModelCatalogFor(f.context, signal)).toMatchObject({
      ok: true,
      value: {
        default: { provider: 'openai-codex', model: 'fixture-codex' },
        groups: expect.arrayContaining([
          {
            id: 'openai-codex',
            name: expect.any(String),
            models: expect.arrayContaining([
              expect.objectContaining({ id: 'fixture-codex' }),
              expect.objectContaining({ id: 'fixture-alternative' }),
            ]),
          },
        ]),
      },
    });
    const graph = z
      .object({ entries: z.array(z.object({ id: z.string() })) })
      .parse(await f.owner.readImmutableGraphFor(f.context, signal));
    const plugins = graph.entries.map(({ id }) => id);
    expect(plugins).not.toContain(
      '@deepseek-ai/dsh-client-ui-settings-session-log',
    );
    expect(
      plugins.filter((id) =>
        /(?:^|[/:-])(?:cua|computer-use|app-cast|frame-forwarding|action-cards|plugin-recommendations|creation-recommendations|entry-customization|plugin-package-inventory-deepseek)(?:$|[-/:])/.test(
          id,
        ),
      ),
    ).toEqual([]);
    const root = await f.owner.createRootFor(f.context, {}, signal);
    const sessions = await f.owner.readSessions(signal);
    if (!sessions.ok) throw Error('Account profile did not expose sessions');
    expect(sessions.value.items).toEqual([
      expect.objectContaining({ sessionId: root.value.sessionId }),
    ]);
  },
);

it.skipIf(!cli).each(['ordinary', 'continuation'] as const)(
  'loads a managed Skill through the native account tool after %s admission',
  { tags: [tag], timeout: 60000 },
  async (mode) => {
    const signal = AbortSignal.timeout(50000);
    const evidence = deferred();
    const releaseModel = deferred();
    void evidence.promise.catch(() => {});
    const name = 'fixture-vocational-skill';
    const revision = 'sha256:' + '7'.repeat(64);
    const content = 'Use the verified primary filing before quoting a figure.';
    const read = vi.fn<
      NonNullable<ReturnType<typeof SkillSource.nativeWebSkillSource>>['read']
    >(async (request) => {
      if (request.kind === 'list')
        return {
          kind: 'catalog',
          fence: 'sha256:' + '8'.repeat(64),
          entries: [
            {
              name,
              revision,
              description: 'Read a primary filing.',
              userInvocable: true,
              modelInvocable: true,
            },
          ],
        };
      return request.name === name && request.revision === revision
        ? { kind: 'body', content }
        : { kind: 'unavailable' };
    });
    vi.spyOn(SkillSource, 'nativeWebSkillSource').mockReturnValue({
      read,
      watch: async () => ({ close: () => true, throughCommit: async () => {} }),
    });
    let assistants = 0;
    let seedFailure = mode === 'continuation';
    const server = createServer((request, response) => {
      void (async () => {
        const bytes: Buffer[] = [];
        for await (const chunk of request) bytes.push(Buffer.from(chunk));
        const payload = JSON.parse(Buffer.concat(bytes).toString('utf8'));
        if (request.url?.startsWith('/v1/reference')) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ reference: 'r'.repeat(43) }));
          return;
        }
        expect(request.url).toBe('/v1/stream');
        const assistant = payload.purpose !== 'session-title';
        if (assistant && seedFailure) {
          response.writeHead(200, { 'content-type': 'application/x-ndjson' });
          response.end(
            JSON.stringify({
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  code: 'STREAM_CLOSED',
                  message: 'Fixture interrupted the model stream',
                },
              },
            }) + '\n',
          );
          return;
        }
        const first = assistant && ++assistants === 1;
        if (first)
          expect(payload.tools).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ name: 'skill' }),
            ]),
          );
        if (assistant && !first) {
          expect(JSON.stringify(payload.messages)).toContain(content);
          evidence.resolve();
          await releaseModel.promise;
        }
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        response.end(
          [
            first
              ? {
                  type: 'tool-call-delta',
                  index: 0,
                  id: randomUUID(),
                  name: 'skill',
                  argumentsDelta: JSON.stringify({ name }),
                }
              : {
                  type: 'text-delta',
                  index: 0,
                  text: 'Primary filing checked.',
                },
            { type: 'finish', reason: { kind: first ? 'tool-calls' : 'stop' } },
          ]
            .map((chunk) => JSON.stringify(chunk) + '\n')
            .join(''),
        );
      })().catch((error: unknown) => {
        evidence.reject(error);
        response.destroy();
      });
    });
    const origin = await listen(server);
    cleanup.push(async () => {
      releaseModel.resolve();
      await closeServer(server);
    });
    const model = 'account-skill-fixture';
    const f = await setupNativeWebFixture(
      cli,
      roots,
      cleanup,
      undefined,
      { accountHost: true, nativeMemoryEnabled: true },
      {
        origin,
        capability: 'q'.repeat(43),
        provider: 'openai-codex',
        model,
        modelInfo: { provider: 'openai-codex', id: model, name: model },
      },
    );
    const {
      value: { sessionId },
    } = await f.owner.createRootFor(f.context, {}, signal);
    async function offer(continuation = false) {
      const { activity, issue, scope } = await openPromptScope(
        f,
        sessionId,
        signal,
      );
      cleanup.push(() => activity.close());
      const requestId = randomUUID();
      const observer = f.owner.observeAccountPrompt(
        {
          adapterId: f.owner.modelAdapterId!,
          sessionId,
          requestId,
          scopeId: issue.scopeId,
          ...(continuation && { continuation: true as const }),
        },
        signal,
        !continuation,
      );
      await observer.ready;
      const args = NATIVE_REMOTE.methods['session/prompt']
        .input({ strict: true })
        .create()
        .parse({
          request: {
            sessionId,
            requestId,
            mode: 'queue',
            content: continuation
              ? []
              : [{ type: 'text', text: 'Check the primary filing.' }],
          },
        });
      const invoke = () =>
        scope.invoke(
          { endpoint: 'session/prompt', scopeId: issue.scopeId, args },
          signal,
        );
      expect(await invoke()).toMatchObject({
        endpoint: 'session/prompt',
        value: { accepted: true },
      });
      return { activity, observer, invoke };
    }
    if (seedFailure) {
      const seed = await offer();
      await expect(
        waitForPromptFact(seed.observer.settled, signal),
      ).resolves.toBe('ended');
      await seed.activity.close();
      seedFailure = false;
    }
    const { activity, observer, invoke } = await offer(mode === 'continuation');
    await waitForPromptFact(evidence.promise, signal);
    try {
      if (mode === 'continuation') {
        expect(await observer.readInsertedMessageId(signal)).toEqual(
          expect.any(String),
        );
        expect(await invoke()).toMatchObject({ value: { accepted: true } });
        expect(assistants).toBe(2);
      }
      await activity.close();
    } finally {
      releaseModel.resolve();
    }
    await expect(waitForPromptFact(observer.settled, signal)).resolves.toBe(
      'ended',
    );
    expect(read).toHaveBeenCalledWith(
      { kind: 'body', name, revision, offset: 0 },
      expect.any(AbortSignal),
    );
  },
);

it
  .skipIf(!cli)
  .each([
    'remember',
    'update',
    'file',
    'parallel',
    'after-result',
    'tool-only',
  ] as const)(
  'fences the sealed account memory tool to its exact native occurrence (%s)',
  { tags: [tag], timeout: 45000 },
  async (mode) => {
    const fileReference = mode === 'file';
    const toolOnly = mode === 'tool-only';
    const afterResult = mode === 'after-result' || toolOnly;
    const denied = fileReference || toolOnly;
    const memoryAttempt = afterResult ? 2 : 1;
    const signal = AbortSignal.timeout(35000);
    const source = deferred<{
      f: Awaited<ReturnType<typeof setup>>;
      sessionId: string;
    }>();
    const ack = deferred();
    let writes = 0;
    const outcome = deferred();
    const attempts = new Map<string, number>();
    const capability = 'm'.repeat(43);
    const memoryCallId = randomUUID();
    const skillCallId = randomUUID();
    const withSkill = mode === 'parallel' || afterResult;
    const route = { provider: 'openai-codex', model: 'account-memory-fixture' };
    const candidate = {
      ...(mode === 'update'
        ? { action: 'update', number: 1 }
        : { action: 'remember' }),
      memoryClass: 'work_note',
      summary: toolOnly ? '品牌自媒体使用说明' : '周报先写结论',
      details: toolOnly ? null : '周报先写结论，并标注负责人。',
    };
    const result = JSON.stringify({
      status: 'applied',
      operationKey: randomUUID(),
      current: true,
    });
    let count = 0;
    const server = createServer((request, response) => {
      void (async () => {
        expect(request.headers.authorization).toBe('Bearer ' + capability);
        const input: Buffer[] = [];
        for await (const chunk of request) input.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(input).toString());
        if (request.url === '/v1/account-control') {
          expect(body).toMatchObject({
            command: 'read-brand-media-grant',
            args: { id: expect.any(String) },
          });
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ grant: 'sha256:' + 'a'.repeat(64) }));
          return;
        }
        if (request.url?.startsWith('/v1/reference')) {
          const reference = randomBytes(32).toString('base64url');
          if (request.url === '/v1/reference') {
            await ack.promise;
            const { f, sessionId } = await source.promise;
            const native = await f.owner.readNativeAttemptFor(
              f.context,
              { kind: 'session', sessionId: SessionId(sessionId) },
              signal,
            );
            expect(native?.observation).toMatchObject({
              proofState: 'adopted',
              memoryToolVersions: {
                memory_read: 'allrice-native-employee-memory-v3',
                memory_remember: 'allrice-native-employee-memory-v4',
              },
            });
            expect(native?.recipient).toBe(body.recipient);
            if (!native) throw Error('Missing native model attempt');
            const occurrence = native.prompts[0]!;
            if (++count === 1) {
              await expect(
                f.owner.accountMemoryPrompt(
                  { ...occurrence, scopeId: randomUUID() },
                  signal,
                ),
              ).resolves.toBeNull();
              await expect(
                f.owner.accountMemoryPrompt(
                  { ...occurrence, messageId: 'another-message' },
                  signal,
                ),
              ).rejects.toBeDefined();
            }
            if (count === memoryAttempt) {
              const observer = await f.owner.accountMemoryPrompt(
                occurrence,
                signal,
              );
              if (!observer)
                throw Error('The exact prompt observer was retired on ACK');
              observer.register(
                native.id,
                async (fact, active, argumentsFromTool) => {
                  active.throwIfAborted();
                  expect(fact.name).toBe('mcp__allrice__memory_remember');
                  if ('teamReturn' in fact)
                    throw Error('Expected a direct memory observation');
                  expect(fact.human.occurrence).toEqual(occurrence);
                  expect(argumentsFromTool?.value).toMatchObject(candidate);
                  if (toolOnly) {
                    expect(fact.memoryFact).toBeUndefined();
                    return {
                      outcome: 'rejected',
                      code: 'MEMORY_SOURCE_DENIED',
                      text: '仅可使用当前唯一已采用的真人纯文本。',
                    };
                  }
                  expect(fact.memoryFact).toMatchObject({
                    actionDigest: expect.stringMatching(
                      /^sha256:[0-9a-f]{64}$/,
                    ),
                  });
                  writes++;
                  return { outcome: 'result', text: result };
                },
              );
            }
            attempts.set(reference, count);
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ reference }));
          return;
        }
        expect(request.url).toBe('/v1/stream');
        const attempt = attempts.get(
          String(request.headers['x-allrice-model-call-reference']),
        );
        if (attempt === 1) {
          // The unverified catalog is advisory for the native human witness
          // and is removed before provider dispatch.
          expect(JSON.stringify(body.messages)).not.toContain('fixture-skill');
          expect(body.messages).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                source: expect.objectContaining({ kind: 'model-selection' }),
              }),
            ]),
          );
        }
        if (afterResult && attempt === memoryAttempt)
          expect(JSON.stringify(body)).toContain('品牌自媒体使用说明');
        if (attempt === memoryAttempt + 1) {
          expect(JSON.stringify(body)).toContain(
            denied
              ? '仅可使用当前唯一已采用的真人纯文本'
              : JSON.stringify(result),
          );
          outcome.resolve();
        }
        const skill = withSkill && attempt === 1;
        const memory = attempt === memoryAttempt;
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        response.end(
          [
            ...(skill
              ? [
                  {
                    type: 'tool-call-delta',
                    index: 0,
                    id: skillCallId,
                    name: 'skill',
                    argumentsDelta: JSON.stringify({
                      name: accountBrandMediaDescriptor.skillName,
                    }),
                  },
                ]
              : []),
            ...(memory
              ? [
                  {
                    type: 'tool-call-delta',
                    index: skill ? 1 : 0,
                    id: memoryCallId,
                    name: 'mcp__allrice__memory_remember',
                    argumentsDelta: JSON.stringify(candidate),
                  },
                ]
              : []),
            ...(!skill && !memory
              ? [{ type: 'text-delta', index: 0, text: '已收到。' }]
              : []),
            {
              type: 'finish',
              reason: { kind: skill || memory ? 'tool-calls' : 'stop' },
            },
          ]
            .map((value) => JSON.stringify(value) + '\n')
            .join(''),
        );
      })().catch((error: unknown) => {
        outcome.reject(error);
        response.destroy();
      });
    });
    const origin = await listen(server);
    cleanup.push(() => closeServer(server));
    const f = await setupNativeWebFixture(
      cli,
      roots,
      cleanup,
      undefined,
      {
        accountHost: true,
        nativeMemoryEnabled: true,
        nativeMemoryAdvisories: true,
        accountBrandMedia: 'synthetic',
      },
      {
        ...route,
        origin,
        capability,
        modelInfo: {
          provider: route.provider,
          id: route.model,
          name: route.model,
        },
      },
    );
    const root = await f.owner.createRootFor(f.context, {}, signal);
    const sessionId = root.value.sessionId;
    source.resolve({ f, sessionId });
    const { activity, issue, scope } = await openPromptScope(
      f,
      sessionId,
      signal,
    );
    cleanup.push(() => activity.close());
    const requestId = randomUUID();
    const observer = f.owner.observeAccountPrompt(
      {
        adapterId: f.owner.modelAdapterId!,
        sessionId,
        requestId,
        scopeId: issue.scopeId,
      },
      signal,
      true,
    );
    await observer.ready;
    const completed = Promise.all([outcome.promise, observer.settled]);
    void completed.catch(() => {});
    expect(
      await scope.invoke(
        {
          endpoint: 'session/prompt',
          scopeId: issue.scopeId,
          args: NATIVE_REMOTE.methods['session/prompt']
            .input({ strict: true })
            .create()
            .parse({
              request: {
                sessionId,
                requestId,
                mode: 'queue',
                content: [
                  {
                    type: 'text',
                    text: fileReference
                      ? '记住，[allrice-file:v1:file]'
                      : toolOnly
                        ? '现在开始写周报。'
                        : `记住，${candidate.details}`,
                  },
                ],
              },
            }),
        },
        signal,
      ),
    ).toMatchObject({ endpoint: 'session/prompt', value: { accepted: true } });
    expect(await observer.readInsertedMessageId(signal)).toBeTruthy();
    await activity.close();
    ack.resolve();
    await expect(waitForPromptFact(completed, signal)).resolves.toEqual([
      undefined,
      'ended',
    ]);
    expect(writes).toBe(denied ? 0 : 1);
    expect(await f.toolOutcomes()).toEqual([
      ...(withSkill
        ? [{ sessionId, callId: skillCallId, isError: false }]
        : []),
      {
        sessionId,
        callId: memoryCallId,
        isError: denied,
        ...(denied && { code: 'MEMORY_SOURCE_DENIED' }),
      },
    ]);
  },
);

it.skipIf(!cli)(
  'links outer and native blank sessions to the same real rc.2 workspace before workspace/follow',
  { tags: [tag], timeout: 30000 },
  async () => {
    const f = await setup();
    const signal = AbortSignal.timeout(15000);
    const outer = await f.owner.createRootFor(f.context, {}, signal);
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
    const page = await activity.run(signal);
    const invoke = (endpoint: string, request: Record<string, string>) =>
      page.invokePage(
        { kind: 'page', scopeId, endpoint, args: { request } },
        signal,
      );
    const create = async () =>
      NATIVE_REMOTE.methods['session/create'].result
        .create()
        .parse((await invoke('session/create', {})).value).sessionId;
    const baseline = async () => {
      const stream = page.streamPage(
        { kind: 'page', scopeId, endpoint: 'workspace/follow', args: {} },
        signal,
      );
      const feed = stream[Symbol.asyncIterator]();
      try {
        const first = await feed.next();
        expect(first.done).toBe(false);
        return z
          .object({
            type: z.literal('baseline'),
            value: z.object({
              archivedSessionIds: z.array(z.string()),
              items: z.array(
                z.object({
                  workspaceId: z.string(),
                  sessionIds: z.array(z.string()),
                }),
              ),
            }),
          })
          .parse(first.value?.value).value;
      } finally {
        await feed.return?.();
      }
    };
    try {
      const native = await create();
      expect(native).not.toBe(outer.value.sessionId);
      const [original] = (await baseline()).items;
      expect(original?.sessionIds).toEqual(
        expect.arrayContaining([outer.value.sessionId, native]),
      );
      await invoke('workspace/delete', { workspaceId: original!.workspaceId });
      const afterScoped = await create();
      const [replacement] = (await baseline()).items;
      expect(replacement?.workspaceId).not.toBe(original?.workspaceId);
      expect(replacement?.sessionIds).toContain(afterScoped);

      await invoke('workspace/delete', {
        workspaceId: replacement!.workspaceId,
      });
      const afterOuter = await f.owner.createRootFor(f.context, {}, signal);
      const [next] = (await baseline()).items;
      expect(next?.workspaceId).not.toBe(replacement?.workspaceId);
      expect(next?.sessionIds).toContain(afterOuter.value.sessionId);
      const target = afterOuter.value.sessionId;
      const archived = await invoke('workspace/archiveSession', {
        sessionId: target,
      });
      expect(archived.value).toMatchObject({ archivedSessionIds: [target] });
      expect((await baseline()).archivedSessionIds).toEqual([target]);
      const restored = await invoke('workspace/unarchiveSession', {
        sessionId: target,
      });
      expect(restored.value).toMatchObject({ archivedSessionIds: [] });
      expect((await baseline()).archivedSessionIds).toEqual([]);
    } finally {
      await activity.close();
    }
  },
);

it
  .skipIf(!cli)
  .each([
    'terminal close',
    'login withdrawal',
    'native unattended cleanup',
  ] as const)(
  'counts a real rc.2 PTY after its page closes until the native join: %s',
  { tags: [tag], timeout: 30000 },
  async (termination) => {
    const f =
      termination === 'native unattended cleanup'
        ? await setupNativeWebFixture(cli, roots, cleanup, undefined, {
            terminalIdleTimeoutMs: 4_000,
          })
        : await setup();
    const signal = AbortSignal.timeout(15000);
    const create = await f.owner.createRootFor(f.context, {}, signal);
    const agentId = create.value.sessionId;
    const issue = {
      scopeId: randomUUID(),
      access: 'page' as const,
      identity: {
        ...f.principalProfile,
        organizationId: f.owner.binding.organizationId,
        personId: f.owner.binding.personId,
        threadId: null,
      },
    };
    const login = new AbortController();
    const keeper = f.owner.acquirePrincipal(
      { ...issue, terminalOwner: true },
      login.signal,
      f.context,
    );
    const held = await keeper.run(login.signal);
    const id = randomUUID();
    const createTerminal = () =>
      held.invokePage(
        {
          kind: 'page',
          scopeId: issue.scopeId,
          endpoint: 'terminal/create',
          args: { agentId, request: { id, cols: 80, rows: 24 } },
        },
        signal,
      );
    await expect(createTerminal()).resolves.toMatchObject({
      value: { id, state: 'running' },
    });
    async function list() {
      const readerId = randomUUID();
      const reader = f.owner.acquirePrincipal(
        { ...issue, scopeId: readerId },
        signal,
        f.context,
      );
      try {
        const page = await reader.run(signal);
        return await page.invokePage(
          {
            kind: 'page',
            scopeId: readerId,
            endpoint: 'terminal/list',
            args: { sessionId: agentId },
          },
          signal,
        );
      } finally {
        await reader.close();
      }
    }
    const readActivity = () =>
      f.owner.readNativeActivity(async () => {}, signal);
    let otherLogin: ReturnType<typeof f.owner.acquirePrincipal> | undefined;
    try {
      expect((await list()).value).toMatchObject([{ id, state: 'running' }]);
      // Listing joins its page scope. The login-owned shell survived it.
      await expect(readActivity()).resolves.toEqual({
        work: new Set(['job']),
        complete: false,
      });
      if (termination === 'terminal close') {
        await held.invokePage(
          {
            kind: 'page',
            scopeId: issue.scopeId,
            endpoint: 'terminal/close',
            args: { agentId, id },
          },
          signal,
        );
        await expect(createTerminal()).rejects.toHaveProperty(
          'code',
          'terminal/unavailable',
        );
      } else if (termination === 'login withdrawal') {
        const otherScopeId = randomUUID();
        otherLogin = f.owner.acquirePrincipal(
          { ...issue, scopeId: otherScopeId, terminalOwner: true },
          signal,
          f.context,
        );
        const other = await otherLogin.run(signal);
        await expect(
          other.invokePage(
            {
              kind: 'page',
              scopeId: otherScopeId,
              endpoint: 'terminal/create',
              args: { agentId, request: { id, cols: 80, rows: 24 } },
            },
            signal,
          ),
        ).rejects.toHaveProperty('code', 'gateway/arguments-invalid');
        login.abort();
        await keeper.close();
      } else {
        // There is no explicit close RPC and the login remains open. The
        // native controller must join and remove the actual PTY itself.
        await expect
          .poll(async () => (await list()).value, { timeout: 10_000 })
          .toEqual([]);
      }
      expect((await list()).value).toEqual([]);
      expect((await readActivity()).work.has('job')).toBe(false);
      expect(f.owner.controlReady()).toBe(true);
    } finally {
      login.abort();
      await Promise.all([keeper.close(), otherLogin?.close()]);
    }
  },
);

it.skipIf(!cli)(
  '真实rc.2产物交换API Cookie→认证list/control baseline；scope结束不杀长期job，close实际join',
  { tags: [tag], timeout: 30000 },
  async () => {
    const f = await setup();
    expect(f.owner.controlReady()).toBe(true);
    const signal = new AbortController().signal;
    await expect(
      f.owner.verifyStartingEditor({ ...f.scope }, signal, async () => {}),
    ).rejects.toMatchObject({ code: 'LEASE_LOST' });
    await f.owner.verifyStartingEditor(
      f.scope,
      signal,
      async (source, readModels, active) => {
        const held = await holdReleasedProfile(
          f.seal.directory,
          source,
          active,
          f.seal.manifestSha256,
        );
        expect(held.graph.entries.length).toBeGreaterThan(0);
        expect((await readModels()).ok).toBe(true);
      },
    );
    expect(f.current).not.toHaveBeenCalled();
    f.startup.abort();
    await expect(
      f.owner.verifyStartingEditor(f.scope, signal, async () => {}),
    ).rejects.toBe(f.startup.signal.reason);
    const created = await f.owner.createRootFor(f.context, {}, signal);
    expect(created.ok).toBe(true);
    const sessions = await f.owner.readSessions(signal);
    expect(sessions.ok).toBe(true);
    expect(f.current).toHaveBeenCalledTimes(5);
    expect(f.child.exitCode).toBe(null);
    await Promise.all([f.owner.close(), f.owner.close()]);
    expect(f.owner.controlReady()).toBe(false);
    expect(f.kills()).toBe(1);
    expect(f.child.exitCode !== null || f.child.signalCode !== null).toBe(true);
  },
);

it.skipIf(!cli)(
  'observes the actual rc.2 scoped prompt, native idempotent receipt, and exact queued remove',
  { tags: [tag], timeout: 30000 },
  async () => {
    const firstModel = deferred(),
      releaseModel = deferred();
    const observing = new AbortController();
    const accepted = new Map<string, Promise<boolean>[]>();
    const observations = new Map<string, NativePromptObservation[]>();
    let promptLogin: string | undefined;
    let assistantReferences = 0;
    const server = createServer((request, response) => {
      void (async () => {
        const bytes: Buffer[] = [];
        for await (const chunk of request) bytes.push(Buffer.from(chunk));
        if (request.url?.startsWith('/v1/reference')) {
          if (request.url === '/v1/reference') assistantReferences++;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ reference: 'r'.repeat(43) }));
          return;
        }
        expect(request.url).toBe('/v1/stream');
        const payload = JSON.parse(Buffer.concat(bytes).toString('utf8'));
        if (payload.purpose !== 'session-title') {
          firstModel.resolve();
          await releaseModel.promise;
        }
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        response.end(
          JSON.stringify({ type: 'finish', reason: { kind: 'stop' } }) + '\n',
        );
      })().catch((error: unknown) => {
        firstModel.reject(error);
        response.destroy();
      });
    });
    const origin = await listen(server);
    cleanup.push(async () => {
      observing.abort();
      releaseModel.resolve();
      await closeServer(server);
    });
    const f = await setupNativeWebFixture(
      cli,
      roots,
      cleanup,
      undefined,
      undefined,
      {
        origin,
        capability: 'q'.repeat(43),
        provider: 'openai-codex',
        model: 'fixture-codex',
        modelInfo: {
          provider: 'openai-codex',
          id: 'fixture-codex',
          name: 'fixture-codex',
          inputModalities: ['text'],
        },
      },
      async (request) => {
        if (request.endpoint === 'session/updateQueue') {
          if (request.context.sessionId !== promptLogin)
            throw new PersonVmError('VM_ACTIVE');
          return;
        }
        promptLogin ??= request.context.sessionId;
        const { requestId, observe } = request;
        const observation = observe(observing.signal);
        const group = observations.get(requestId) ?? [];
        group.push(observation);
        observations.set(requestId, group);
        await observation.ready;
        return {
          undispatched: () => observation.close(),
          accepted() {
            const replies = accepted.get(requestId) ?? [];
            replies.push(observation.confirmedReplay());
            accepted.set(requestId, replies);
          },
          unknown() {},
        };
      },
    );
    const signal = AbortSignal.timeout(15000);
    const created = await f.owner.createRootFor(f.context, {}, signal);
    if (!created.ok) throw Error('Native root unavailable');
    const sessionId = created.value.sessionId;
    const { activity, issue, scope } = await openPromptScope(
      f,
      sessionId,
      signal,
    );
    const prompt = (requestId: string, text: string) =>
      scope.invoke(
        {
          endpoint: 'session/prompt',
          scopeId: issue.scopeId,
          args: NATIVE_REMOTE.methods['session/prompt']
            .input({ strict: true })
            .create()
            .parse({
              request: {
                sessionId,
                requestId,
                mode: 'queue',
                content: [{ type: 'text', text }],
              },
            }),
        },
        signal,
      );
    try {
      const firstId = randomUUID(),
        queuedId = randomUUID();
      const receipt = { endpoint: 'session/prompt', value: { accepted: true } };
      expect(await prompt(firstId, 'Native active turn')).toEqual(receipt);
      await waitForPromptFact(firstModel.promise, signal);
      await observations.get(firstId)![0]!.assertClaimed(signal);

      expect(await prompt(queuedId, 'Native pending occurrence')).toEqual(
        receipt,
      );
      expect(
        await prompt(queuedId, 'Native replay of that occurrence'),
      ).toEqual(receipt);
      expect(await Promise.all(accepted.get(queuedId)!)).toEqual([false, true]);
      await observations.get(queuedId)![1]!.close();
      const view = await scope.invoke(
        {
          endpoint: 'session/projections',
          scopeId: issue.scopeId,
          args: { request: { sessionId } },
        },
        signal,
      );
      if (view.endpoint !== 'session/projections' || !view.value)
        throw Error('Native inbox projection unavailable');
      const pending = view.value.values.inbox?.['next-turn'];
      expect(pending).toHaveLength(1);
      const item = pending?.[0];
      if (
        !item ||
        typeof item !== 'object' ||
        !('id' in item) ||
        typeof item.id !== 'string'
      )
        throw Error('Native inbox item ID unavailable');
      const updateQueue = (
        target: typeof scope,
        scopeId: string,
        action: unknown,
      ) =>
        target.invoke(
          {
            endpoint: 'session/updateQueue',
            scopeId,
            args: NATIVE_REMOTE.methods['session/updateQueue']
              .input({ strict: true })
              .create()
              .parse({
                request: {
                  sessionId,
                  itemId: item.id,
                  action,
                },
              }),
          },
          signal,
        );
      const otherIssue = { ...issue, scopeId: randomUUID() };
      const other = f.owner.acquirePrincipal(otherIssue, signal, {
        ...f.context,
        sessionId: randomUUID(),
      });
      try {
        const otherScope = await other.run(signal);
        for (const action of [
          {
            kind: 'edit',
            content: [{ type: 'text', text: 'Different login' }],
          },
          { kind: 'remove' },
          { kind: 'steer' },
        ]) {
          await expect(
            updateQueue(otherScope, otherIssue.scopeId, action),
          ).rejects.toHaveProperty('code', 'VM_ACTIVE');
        }
        const unchanged = await scope.invoke(
          {
            endpoint: 'session/projections',
            scopeId: issue.scopeId,
            args: { request: { sessionId } },
          },
          signal,
        );
        expect(unchanged).toMatchObject({
          value: { values: { inbox: { 'next-turn': [item] } } },
        });
      } finally {
        await other.close();
      }
      expect(
        await updateQueue(scope, issue.scopeId, { kind: 'remove' }),
      ).toEqual({ endpoint: 'session/updateQueue', value: { accepted: true } });
      await expect(
        waitForPromptFact(observations.get(queuedId)![0]!.settled, signal),
      ).resolves.toBe('discarded');
      await expect(prompt(randomUUID(), ' \n ')).rejects.toHaveProperty(
        'code',
        'gateway/bad-request',
      );
      releaseModel.resolve();
      await expect(
        waitForPromptFact(observations.get(firstId)![0]!.settled, signal),
      ).resolves.toBe('ended');
      expect(assistantReferences).toBe(1);
    } finally {
      observing.abort();
      releaseModel.resolve();
      await activity.close();
    }
  },
);

it.skipIf(!cli)(
  'proves a continuable child, idle parent wakeups, and repeated-ID child queue operations',
  { tags: [tag], timeout: 30000 },
  async () => {
    const rootReady = deferred<{
      id: string;
      scopeId: string;
      owner: Awaited<ReturnType<typeof setup>>['owner'];
      context: Awaited<ReturnType<typeof setup>>['context'];
    }>();
    const rootEnded = deferred();
    const relayEnded = deferred();
    const finished = deferred();
    for (const ready of [rootReady, rootEnded, relayEnded, finished])
      void ready.promise.catch(() => {});
    const signal = AbortSignal.timeout(25000);
    const { beforePrompt, observed } = observeSinglePrompt(signal);
    const childObservers: NativePromptObservation[] = [];
    const queueActions = vi.fn();
    const repeatedQueued = deferred();
    const releaseChildTurn = deferred();
    const capability = 'a'.repeat(43);
    const requestId = randomUUID();
    const childRequestId = randomUUID();
    const childScopeId = randomUUID();
    let childSessionId: string | undefined;
    const childWitness = deferred<string>();
    void childWitness.promise.catch(() => {});
    const attempts = new Map<string, number>();
    const refs = new Map<
      string,
      { session: string; ordinal: number; title: boolean }
    >();
    const turns: number[] = [];
    const server = createServer((request, response) => {
      void (async () => {
        const { id: root, scopeId, owner, context } = await rootReady.promise;
        const bytes: Buffer[] = [];
        for await (const chunk of request) bytes.push(Buffer.from(chunk));
        expect(request.headers.authorization).toBe('Bearer ' + capability);
        const payload = JSON.parse(Buffer.concat(bytes).toString('utf8'));
        const title = request.url === '/v1/reference/session-title';
        if (request.url === '/v1/reference' || title) {
          const session = String(payload.sessionId);
          const isRoot = session === root;
          const address: SessionAddress = isRoot
            ? { kind: 'session', sessionId: SessionId(root) }
            : {
                kind: 'subagent',
                parentSessionId: SessionId(root),
                childSessionId: SessionId(session),
                mode: 'continuable',
              };
          const ordinal = title ? 0 : (attempts.get(session) ?? 0) + 1;
          if (!title) attempts.set(session, ordinal);
          if (!isRoot) await (ordinal === 1 ? rootEnded : relayEnded).promise;
          if (!isRoot && !title) childSessionId = session;
          const browserFollowUp = !isRoot && !title && ordinal === 3;
          if (browserFollowUp) await repeatedQueued.promise;
          const proof = await owner.readNativeAttemptFor(
            context,
            address,
            signal,
            title ? 'session-title' : 'assistant',
          );
          expect(proof).toMatchObject({
            recipient: payload.recipient,
            rootSessionId: root,
            promptIds: [browserFollowUp ? childRequestId : requestId],
            prompts: [
              {
                sessionId: browserFollowUp ? session : root,
                ...(browserFollowUp && { parentSessionId: root }),
                scopeId: browserFollowUp ? childScopeId : scopeId,
                requestId: browserFollowUp ? childRequestId : requestId,
                messageId: expect.any(String),
                turn: browserFollowUp ? proof?.turn : 1,
              },
            ],
            delegated: !isRoot || ordinal >= 3,
          });
          const witness = proof!.prompts[0]!;
          await (
            browserFollowUp ? childObservers[0]! : await observed
          ).assertClaimed(signal, witness);
          if (browserFollowUp) {
            expect(proof!.inheritedPromptIndexes).toEqual([]);
            childWitness.resolve(witness.messageId);
          }
          if (isRoot && !title) {
            expect(
              await owner.readNativeRootWakeFor(context, root, signal),
            ).toEqual(
              ordinal >= 3
                ? {
                    kind: 'delegated',
                    turn: proof!.turn!,
                    prompts: proof!.prompts,
                  }
                : { kind: 'clear' },
            );
            turns.push(proof!.turn!);
            if (ordinal >= 2) {
              expect(ordinal).toBeLessThanOrEqual(4);
              const joined =
                ordinal === 2
                  ? rootEnded
                  : ordinal === 3
                    ? relayEnded
                    : finished;
              void owner
                .waitNativeTurnEnd(context, address, proof!.turn!, signal)
                .then((end) => {
                  expect(end.reason).toBe('completed');
                  joined.resolve();
                })
                .catch(joined.reject);
            }
          }
          const reference = randomBytes(32).toString('base64url');
          refs.set(reference, { session, ordinal, title });
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ reference }));
          return;
        }
        expect(request.url).toBe('/v1/stream');
        const entry = refs.get(
          String(request.headers['x-allrice-model-call-reference']),
        );
        if (!entry)
          throw Error('The native adapter did not redeem its reference');
        const { session, ordinal, title: isTitle } = entry;
        if (session !== root && ordinal === 3) await releaseChildTurn.promise;
        const tool = isTitle
          ? null
          : session === root && ordinal === 1
            ? {
                name: 'subagent',
                args: {
                  description: 'Read a small catalog',
                  prompt: 'Report when the catalog is ready.',
                },
              }
            : session !== root && ordinal === 1
              ? {
                  name: 'send_message',
                  args: { agent_id: root, message: 'The catalog is ready.' },
                }
              : null;
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        response.end(
          [
            tool
              ? {
                  type: 'tool-call-delta',
                  index: 0,
                  id: randomUUID(),
                  name: tool.name,
                  argumentsDelta: JSON.stringify(tool.args),
                }
              : { type: 'text-delta', index: 0, text: 'Catalog checked.' },
            { type: 'finish', reason: { kind: tool ? 'tool-calls' : 'stop' } },
          ]
            .map((chunk) => JSON.stringify(chunk) + '\n')
            .join(''),
        );
      })().catch((error: unknown) => {
        response.destroy();
        rootEnded.reject(error);
        relayEnded.reject(error);
        finished.reject(error);
        childWitness.reject(error);
      });
    });
    const origin = await listen(server);
    cleanup.push(async () => {
      repeatedQueued.resolve();
      releaseChildTurn.resolve();
      await closeServer(server);
    });
    const f = await setupNativeWebFixture(
      cli,
      roots,
      cleanup,
      undefined,
      undefined,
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
      async (request, active) => {
        if (request.endpoint === 'session/updateQueue') {
          queueActions(request.child, request.itemId, request.action);
          return;
        }
        if (request.endpoint !== 'subagents/prompt')
          return beforePrompt(request, active);
        const observation = request.observe(signal);
        childObservers.push(observation);
        await observation.ready;
        return {
          undispatched: () => observation.close(),
          accepted() {},
          unknown() {},
        };
      },
    );
    const { owner, context } = f;
    const created = await owner.createRootFor(context, {}, signal);
    if (!created.ok) throw Error('Native root unavailable');
    const sessionId = created.value.sessionId;
    const { activity, issue, scope } = await openPromptScope(
      f,
      sessionId,
      signal,
    );
    rootReady.resolve({
      id: sessionId,
      scopeId: issue.scopeId,
      owner,
      context,
    });
    expect(
      await scope.invoke(
        {
          endpoint: 'session/prompt',
          scopeId: issue.scopeId,
          args: NATIVE_REMOTE.methods['session/prompt']
            .input({ strict: true })
            .create()
            .parse({
              request: {
                sessionId,
                requestId,
                content: [
                  {
                    type: 'text',
                    text: 'Have a background agent check the catalog and tell me when it reports back.',
                  },
                ],
                mode: 'queue',
              },
            }),
        },
        signal,
      ),
    ).toEqual({
      endpoint: 'session/prompt',
      value: { accepted: true },
    });
    await finished.promise;
    expect(
      await owner.readNativeRootWakeFor(context, sessionId, signal),
    ).toEqual({
      kind: 'clear',
    });
    expect(turns).toEqual([1, 1, 2, 3]);
    expect([...attempts.values()].sort()).toEqual([2, 4]);
    await activity.close();

    if (!childSessionId) throw Error('Native continuable child unavailable');
    const findRoot = vi
      .spyOn(Database, 'getDEntryPageNativeRoot')
      .mockImplementation(
        async (_context, _identity, _vmId, nativeSessionId) =>
          nativeSessionId === sessionId
            ? {
                identity: issue.identity,
                rootNativeSessionId: sessionId,
                rootBindingRef: issue.root.rootBindingRef,
                rootOriginDigest: issue.root.rootOriginDigest,
                vmId: owner.binding.vmId,
              }
            : undefined,
      );
    const pageActivity = owner.acquirePrincipal(
      {
        scopeId: childScopeId,
        identity: { ...issue.identity, threadId: null },
        access: 'page',
      },
      signal,
      context,
    );
    const page = await pageActivity.run(signal);
    const call = (parentSessionId: string) =>
      page.invokePage(
        {
          kind: 'page',
          endpoint: 'subagents/prompt',
          scopeId: childScopeId,
          args: {
            request: {
              requestId: childRequestId,
              childSessionId: childSessionId!,
              parentSessionId,
              mode: 'continuable',
              delivery: 'queue',
              content: [
                { type: 'text', text: 'Follow up on the completed catalog.' },
              ],
            },
          },
        },
        signal,
      );
    await expect(call('no-current-parent')).rejects.toHaveProperty(
      'code',
      'AUTHORIZATION_DENIED',
    );
    expect(findRoot).not.toHaveBeenCalled();
    const first = await call(sessionId);
    const pending = await call(sessionId);
    const receipt =
      SUBAGENTS_REMOTE.methods['subagents/prompt'].result.create();
    const pendingId = receipt.parse(pending.value).messageId;
    expect(pendingId).not.toBe(receipt.parse(first.value).messageId);
    expect(childObservers).toHaveLength(2);
    repeatedQueued.resolve();
    expect(first.value).toEqual({
      messageId: await waitForPromptFact(childWitness.promise, signal),
    });
    expect(findRoot).toHaveBeenCalledWith(
      context,
      page.opened.principal.identity,
      owner.binding.vmId,
      sessionId,
    );
    expect(
      await page.invokePage(
        {
          kind: 'page',
          endpoint: 'session/updateQueue',
          scopeId: childScopeId,
          args: {
            request: {
              sessionId: childSessionId,
              itemId: pendingId,
              action: { kind: 'remove' },
            },
          },
        },
        signal,
      ),
    ).toMatchObject({ value: { accepted: true } });
    expect(queueActions).toHaveBeenCalledWith(
      { sessionId: childSessionId, parentSessionId: sessionId },
      pendingId,
      'remove',
    );
    expect(childObservers).toHaveLength(2);
    await expect(
      waitForPromptFact(childObservers[1]!.settled, signal),
    ).resolves.toBe('discarded');
    releaseChildTurn.resolve();
    await expect(
      waitForPromptFact(childObservers[0]!.settled, signal),
    ).resolves.toBe('ended');
    await pageActivity.close();
  },
);

it.skipIf(!cli)(
  'registers the sealed Host model in the actual rc.2 profile and attests the same adapter in authenticated control',
  { tags: [tag], timeout: 30000 },
  async () => {
    const route = {
      origin: 'http://127.0.0.1:1',
      capability: 'a'.repeat(43),
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
      modelInfo: {
        provider: 'openai-codex',
        id: 'gpt-6.2-sol',
        name: 'GPT-6.2 Sol',
        reasoning: {
          efforts: [{ id: ReasoningEffortId('high'), name: 'High' }],
          defaultEffort: ReasoningEffortId('high'),
        },
      },
    };
    const f = await setupNativeWebFixture(
      cli,
      roots,
      cleanup,
      undefined,
      undefined,
      route,
    );
    expect(f.owner.modelAdapterId).toMatch(/^[a-f0-9]{64}$/);
    await f.owner.verifyStartingEditor(
      f.scope,
      new AbortController().signal,
      async (_profile, readModels, _active, installed) => {
        const catalog = await readModels();
        expect(installed).toBe(f.owner.modelAdapterId);
        expect(catalog.value.default).toEqual({
          provider: route.provider,
          model: route.model,
        });
        const provider = catalog.value.groups.find(
          ({ id }) => id === route.provider,
        );
        expect(provider?.models).toEqual([
          {
            id: route.model,
            name: route.modelInfo.name,
            reasoning: route.modelInfo.reasoning,
          },
        ]);
        expect(catalog.value.routableProviders).toContain(route.provider);
        expect(catalog.value.failures).not.toContainEqual(
          expect.objectContaining({ id: route.provider }),
        );
      },
    );
  },
);

it.skipIf(!cli)(
  'continues a retained native conversation using revised employee instructions and Host model',
  { tags: [tag], timeout: 30000 },
  async () => {
    const capability = 'a'.repeat(43);
    const assistantModels: string[] = [];
    const assistantInputs: {
      reasoningEffort: string;
      messages: unknown[];
      system?: string;
      tools?: { name: string }[];
    }[] = [];
    const profile = {
      name: '测试员工甲',
      description: '',
      role: '资料整理',
      mission: '核对资料',
      workStyle: '先确认目标',
      expressionStyle: 'structured' as const,
    };
    const server = createServer((request, response) => {
      void (async () => {
        const bytes: Buffer[] = [];
        for await (const chunk of request) bytes.push(Buffer.from(chunk));
        expect(request.headers.authorization).toBe('Bearer ' + capability);
        const body = JSON.parse(Buffer.concat(bytes).toString('utf8'));
        if (request.url?.startsWith('/v1/reference')) {
          if (request.url === '/v1/reference') assistantModels.push(body.model);
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ reference: 'b'.repeat(43) }));
          return;
        }
        expect(request.url).toBe('/v1/stream');
        if (body.purpose !== 'session-title') assistantInputs.push(body);
        const text = 'Synthetic reply';
        const events = [
          { type: 'text-delta', index: 0, text },
          { type: 'finish', reason: { kind: 'stop' } },
        ];
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        response.end(
          events.map((event) => JSON.stringify(event) + '\n').join(''),
        );
      })().catch((error: unknown) => {
        response.destroy(error as Error);
      });
    });
    const origin = await listen(server);
    cleanup.push(() => closeServer(server));
    function route(model: string, effort: string) {
      const level = ReasoningEffortId(effort);
      return {
        origin,
        capability,
        provider: 'openai-codex',
        model,
        modelInfo: {
          provider: 'openai-codex',
          id: model,
          name: model,
          inputModalities: ['text', 'image'] as const,
          context: { contextWindow: 272000 },
          reasoning: {
            efforts: [
              { id: ReasoningEffortId('low'), name: 'Low' },
              { id: ReasoningEffortId('high'), name: 'High' },
            ],
            defaultEffort: level,
          },
        },
      };
    }
    const create = NativeTransport.nativeWebTransport;
    let transport: ReturnType<typeof create> | undefined;
    vi.spyOn(NativeTransport, 'nativeWebTransport').mockImplementation(
      (...args) => {
        transport = create(...args);
        return transport;
      },
    );
    const f = await setupNativeWebFixture(
      cli,
      roots,
      cleanup,
      undefined,
      { employeeInstructions: renderEmployeeInstructions(profile) },
      route('gpt-5.6-sol', 'low'),
    );
    const signal = AbortSignal.timeout(20_000);
    const root = await f.owner.createRootFor(f.context, {}, signal);
    if (!root.ok) throw Error('Native session not created');
    const sessionId = root.value.sessionId;
    async function rpc(method: string, args: object) {
      if (!transport) throw Error('Native fixture transport missing');
      const response = await transport.fetch('api/' + method, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: randomUUID(),
          method,
          payload: { args },
        }),
      });
      return serverResponseSchema.parse(await response.json()).result;
    }
    async function prompt(owner: typeof f.owner, turn: number) {
      const png =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
      expect(
        await rpc('session/prompt', {
          request: {
            sessionId,
            requestId: randomUUID(),
            content: [
              { type: 'text', text: 'Synthetic turn ' + turn },
              ...(turn === 2
                ? [{ type: 'image', mediaType: 'image/png', data: png }]
                : []),
            ],
            mode: 'queue',
          },
        }),
      ).toMatchObject({
        ok: true,
        value: { accepted: true },
      });
      await expect(
        owner.waitNativeTurnEnd(
          f.context,
          { kind: 'session', sessionId: SessionId(sessionId) },
          turn,
          signal,
        ),
      ).resolves.toMatchObject({ reason: 'completed' });
    }
    await prompt(f.owner, 1);
    await expect(
      f.owner.readNativeActivity(async () => {}, signal),
    ).resolves.toEqual({ complete: true, work: new Set() });
    await f.owner.joinStaleProfilePrincipals();
    await f.owner.close();
    const next = await f.restartRetained(
      {
        ...route('gpt-6.2-sol', 'high'),
        historicalModels: [route('gpt-5.6-sol', 'low').modelInfo],
      },
      {
        employeeRevision: f.principalProfile.employeeRevision + 1,
        employeeInstructions: renderEmployeeInstructions({
          ...profile,
          name: '更名后的测试员工甲',
          mission: '整理交付',
          workStyle: '先核实交付标准 {{保留字面}}',
          expressionStyle: 'concise',
        }),
      },
    );
    await prompt(next.owner, 2);
    expect(JSON.stringify(assistantInputs[0]!.messages)).toContain(
      '测试员工甲',
    );
    expect(JSON.stringify(assistantInputs[0]!.messages)).toContain(
      '先确认目标',
    );
    expect(JSON.stringify(assistantInputs[1]!.messages)).toContain(
      '更名后的测试员工甲',
    );
    expect(JSON.stringify(assistantInputs[1]!.messages)).toContain(
      '先核实交付标准 {{保留字面}}',
    );
    expect(JSON.stringify(assistantInputs[1]!.messages)).toContain('整理交付');
    for (const { system, messages, tools } of assistantInputs) {
      const modelContext = JSON.stringify({ system, messages });
      expect(modelContext).toContain('你是 AllRice 平台上的数字员工');
      expect(modelContext).toContain('自然介绍自己的 AllRice 员工姓名和职责');
      expect(modelContext).toContain(
        '不得自称 DeepSeek、DeepSeek Harness、DeepSeek API、ChatGPT',
      );
      expect(modelContext).not.toContain(
        'AI agent powered by DeepSeek Harness',
      );
      expect(modelContext).not.toContain('You are a coding agent');
      expect(modelContext).not.toContain('You are ChatGPT');
      expect(modelContext).not.toContain('DeepSeek Harness Web GUI');
      expect(modelContext).not.toContain(
        'DeepSeek Harness implementation checkout',
      );
      expect(tools?.length).toBeGreaterThan(0);
    }
    expect(assistantInputs[1]!.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: [{ type: 'text', text: 'Synthetic turn 1' }],
        }),
        expect.objectContaining({
          role: 'user',
          content: expect.arrayContaining([
            expect.objectContaining({
              type: 'image',
              attachment: expect.anything(),
            }),
          ]),
        }),
      ]),
    );
    expect(
      await rpc('session/selectModel', {
        request: {
          sessionId,
          provider: 'openai-codex',
          model: 'gpt-6.2-sol',
          reasoningEffort: 'low',
        },
      }),
    ).toMatchObject({
      ok: true,
      value: { selected: { reasoningEffort: 'low' } },
    });
    await prompt(next.owner, 3);
    expect(assistantModels).toEqual([
      'gpt-5.6-sol',
      'gpt-6.2-sol',
      'gpt-6.2-sol',
    ]);
    expect(
      assistantInputs.map(({ reasoningEffort }) => reasoningEffort),
    ).toEqual(['low', 'high', 'low']);
  },
);

it.skipIf(!cli)(
  'reads live rc.2 attempt proofs and derives an admitted prompt image on the sealed native owner',
  { tags: [tag], timeout: 30000 },
  async () => {
    const primary = deferred(),
      title = deferred();
    void primary.promise.catch(() => {});
    void title.promise.catch(() => {});
    const facts = {
      assistant: { sessionId: '', attemptId: '', redeemed: false },
      'session-title': { sessionId: '', attemptId: '', redeemed: false },
    };
    const recipients = new Map<string, string>();
    const nativePrompt = randomUUID();
    let turnEnd: Promise<{ sequence: number; reason: string }> | undefined;
    const readAttempt =
      deferred<
        (session: string, kind: keyof typeof facts) => Promise<string>
      >();
    const readImage =
      deferred<(sessionId: string, ref: ImageAttachmentRef) => Promise<void>>();
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
    const capability = 'a'.repeat(43);
    const references = {
      assistant: 'b'.repeat(43),
      'session-title': 'c'.repeat(43),
    };
    const server = createServer((request, response) => {
      void (async () => {
        const bytes: Buffer[] = [];
        for await (const chunk of request) bytes.push(Buffer.from(chunk));
        if (request.headers.authorization !== 'Bearer ' + capability)
          throw Error('Wrong fixture capability');
        if (
          request.url === '/v1/reference' ||
          request.url === '/v1/reference/session-title'
        ) {
          const kind =
            request.url === '/v1/reference' ? 'assistant' : 'session-title';
          const selection = JSON.parse(Buffer.concat(bytes).toString('utf8'));
          if (
            selection.provider !== 'openai-codex' ||
            selection.model !== 'fixture-codex'
          )
            throw Error('Wrong native model selection');
          expect(selection.adapterId).toMatch(/^[a-f0-9]{64}$/);
          expect(selection.recipient).toMatch(/^[A-Za-z0-9_-]{43}$/);
          recipients.set(kind, selection.recipient);
          facts[kind].sessionId = selection.sessionId;
          facts[kind].attemptId = await (
            await readAttempt.promise
          )(selection.sessionId, kind);
          if (!facts[kind].attemptId) throw Error('No current attempt present');
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ reference: references[kind] }));
          return;
        }
        const payload = JSON.parse(Buffer.concat(bytes).toString('utf8'));
        const kind =
          payload.purpose === 'session-title' ? 'session-title' : 'assistant';
        if (
          request.url !== '/v1/stream' ||
          request.headers['x-allrice-model-call-reference'] !== references[kind]
        )
          throw Error('Native adapter did not redeem its reference');
        expect(request.headers['x-allrice-model-call-recipient']).toBe(
          recipients.get(kind),
        );
        if (kind === 'assistant') {
          const message = payload.messages.find(
            (entry: { role: string }) => entry.role === 'user',
          );
          const image = message.content.find(
            (part: { type: string }) => part.type === 'image',
          );
          if (!image?.attachment)
            throw Error('No durable image in native model input');
          await (
            await readImage.promise
          )(facts[kind].sessionId, image.attachment);
        }
        facts[kind].redeemed = true;
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        response.end(
          JSON.stringify({ type: 'finish', reason: { kind: 'stop' } }) + '\n',
        );
        (kind === 'assistant' ? primary : title).resolve();
      })().catch((error: unknown) => {
        response.destroy();
        primary.reject(error);
        title.reject(error);
      });
    });
    const browserlessOrigin = await listen(server);
    cleanup.push(() => closeServer(server));
    const signal = AbortSignal.timeout(25000);
    const { beforePrompt, observed } = observeSinglePrompt(signal);
    const f = await setupNativeWebFixture(
      cli,
      roots,
      cleanup,
      undefined,
      undefined,
      {
        origin: browserlessOrigin,
        capability,
        provider: 'openai-codex',
        model: 'fixture-codex',
        modelInfo: {
          provider: 'openai-codex',
          id: 'fixture-codex',
          name: 'fixture-codex',
          inputModalities: ['text', 'image'],
        },
      },
      beforePrompt,
    );
    const created = await f.owner.createRootFor(f.context, {}, signal);
    if (!created.ok) throw Error('Native root unavailable');
    const sessionId = created.value.sessionId;
    const { activity, issue, scope } = await openPromptScope(
      f,
      sessionId,
      signal,
    );
    let journalRead:
      Parameters<typeof f.owner.readPersistedRunTerminalFor>[0] | undefined;
    const guard = async (active: AbortSignal) => active.throwIfAborted();
    readAttempt.resolve(async (requested, kind) => {
      const attempt = await f.owner.readNativeAttemptFor(
        f.context,
        { kind: 'session', sessionId: SessionId(requested) },
        signal,
        kind,
      );
      if (!attempt)
        throw Error(
          'DSH model attempt did not exist on the authenticated owner',
        );
      expect(attempt.recipient).toBe(recipients.get(kind));
      expect(attempt.prompts).toEqual([
        {
          sessionId,
          scopeId: issue.scopeId,
          requestId: nativePrompt,
          messageId: expect.any(String),
          turn: 1,
        },
      ]);
      await (await observed).assertClaimed(signal, attempt.prompts[0]!);
      if (kind === 'assistant') {
        expect(attempt.promptIds).toContain(nativePrompt);
        expect(attempt.turn).toBeGreaterThan(0);
        journalRead = {
          sessionId: requested,
          nativeRequestId: nativePrompt,
          purpose: kind,
          cursor: attempt.cursor,
          turn: attempt.turn,
        };
        expect(
          await f.owner.readPersistedRunTerminalFor(journalRead, guard, signal),
        ).toBeNull();
        turnEnd = f.owner.waitNativeTurnEnd(
          f.context,
          { kind: 'session', sessionId: SessionId(requested) },
          attempt.turn!,
          signal,
        );
        void turnEnd.catch(() => {});
      }
      return attempt.id;
    });
    readImage.resolve(async (requested, ref) => {
      const read = (
        reference: ImageAttachmentRef,
        target: ImageRequestTarget | null,
      ) =>
        f.owner.readManagedModelImageFor(
          f.context,
          {
            sessionId: requested,
            kind: 'assistant',
            id: facts.assistant.attemptId,
          },
          reference,
          target,
          signal,
        );
      await expect(
        read({ ...ref, width: ref.width + 1 }, null),
      ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
      const original = await read(ref, null);
      expect(original.data.byteLength).toBe(ref.bytes);
      const variant = await read(ref, {
        width: 1,
        height: 1,
        maxImageBytes: 4096,
        imageTargetBytes: 2048,
      });
      expect(variant).toMatchObject({
        attachment: ref,
        width: 1,
        height: 1,
        variantId: expect.any(String),
      });
      expect(variant.data.byteLength).toBeGreaterThan(0);
    });
    const method = NATIVE_REMOTE.methods['session/prompt'];
    const args = method
      .input({ strict: true })
      .create()
      .parse({
        request: {
          sessionId,
          requestId: nativePrompt,
          content: [
            { type: 'text', text: 'Synthetic lifecycle test' },
            { type: 'image', mediaType: 'image/png', data: png },
          ],
          mode: 'queue',
        },
      });
    expect(
      await scope.invoke(
        { endpoint: 'session/prompt', scopeId: issue.scopeId, args },
        signal,
      ),
    ).toEqual({
      endpoint: 'session/prompt',
      value: { accepted: true },
    });
    await Promise.all([primary.promise, title.promise]);
    expect(turnEnd).toBeDefined();
    const appended = await turnEnd;
    expect(appended).toMatchObject({
      sequence: expect.any(Number),
      reason: 'completed',
    });
    expect(journalRead).toBeDefined();
    await expect
      .poll(
        () => f.owner.readPersistedRunTerminalFor(journalRead!, guard, signal),
        { timeout: 5000 },
      )
      .toMatchObject({
        ...appended,
        sessionId,
        turn: journalRead!.turn,
        occurredAt: expect.any(String),
      });
    for (const fact of Object.values(facts))
      expect(fact).toEqual({
        redeemed: true,
        sessionId,
        attemptId: expect.any(String),
      });
    expect(facts.assistant.attemptId).not.toBe(
      facts['session-title'].attemptId,
    );
    await activity.close();
  },
);

it.skipIf(!cli)(
  '真实rc.2旧exact kill失败memo不能冒join；确认child停止后实际host退役可重新收束',
  { tags: [tag], timeout: 30000 },
  async () => {
    const f = await setup();
    const cancel = vi
      .spyOn(f.job, 'cancelAndWait')
      .mockRejectedValueOnce(new PersonVmError('PROVIDER_FAILED'));
    await expect(f.owner.close()).rejects.toMatchObject({
      code: 'CLEANUP_INCOMPLETE',
    });
    expect(f.child.exitCode).toBe(null);
    await expect(
      f.owner.retireAfterNativeStop(
        { ...f.owner.binding, instanceId: randomUUID() },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'LEASE_LOST' });
    expect(f.child.exitCode).toBe(null);
    f.child.kill('SIGKILL');
    await f.exited; // This leaf's actual Host process, not a VM stop/status proof.
    await f.owner.retireAfterNativeStop(
      f.owner.binding,
      new AbortController().signal,
    );
    await f.owner.close();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(f.owner.controlReady()).toBe(false);
  },
);
it.skipIf(!cli)(
  '真实rc.2停止后退役仍join阻塞read与HTTP/WS；host join失败保留，显式重新核实才成功',
  { tags: [tag], timeout: 30000 },
  async () => {
    const io = latch(),
      entered = latch(),
      release = latch(),
      create = NativeTransport.nativeWebTransport;
    let unconfirmed = false;
    vi.spyOn(NativeTransport, 'nativeWebTransport').mockImplementation(
      (...args) => {
        const transport = create(...args);
        return {
          ...transport,
          close: async () => {
            await transport.close();
            io.resolve();
            if (unconfirmed)
              throw Error('synthetic host join acknowledgement failure');
          },
        };
      },
    );
    const f = await setup();
    cleanup.push(async () => {
      release.resolve();
      unconfirmed = false;
    });
    f.current.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const reading = f.owner
      .readSessions(new AbortController().signal)
      .catch((error: unknown) => error);
    await entered.promise;
    unconfirmed = true;
    f.child.kill('SIGKILL');
    await f.exited;
    let settled = false;
    const retiring = f.owner
      .retireAfterNativeStop(f.owner.binding, new AbortController().signal)
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await io.promise;
    await new Promise<void>((done) => setImmediate(done));
    expect(settled).toBe(false);
    release.resolve();
    expect(await reading).toBeInstanceOf(Error);
    expect(await retiring).toMatchObject({ code: 'CLEANUP_INCOMPLETE' });
    await expect(
      f.owner.readSessions(new AbortController().signal),
    ).rejects.toBeDefined();
    unconfirmed = false;
    await f.owner.retireAfterNativeStop(
      f.owner.binding,
      new AbortController().signal,
    );
    await f.owner.close();
    expect(f.kills()).toBe(0); // Confirmed-stop path never queries an already-dead guest job.
  },
);

it.skipIf(!cli)(
  '真实retire先进入：wait abort重入lifetime/close不另发cancel，完整read与I/O实际join前不成功',
  { tags: [tag], timeout: 30000 },
  async () => {
    const entered = latch(),
      release = latch();
    const nativeExit = latch(),
      socketClose = latch(),
      deliverExit = latch();
    const transportClosing = latch(),
      actualTransportJoined = latch(),
      deliverTransportJoin = latch();
    let transportJoined = false;
    const queued: (() => void)[] = [];
    let holdingSocketEvents = true;
    const deliverSocketEvents = () => {
      holdingSocketEvents = false;
      for (const deliver of queued.splice(0)) deliver();
    };
    const makeTransport = NativeTransport.nativeWebTransport;
    vi.spyOn(NativeTransport, 'nativeWebTransport').mockImplementation(
      (...args) => {
        const transport = makeTransport(...args);
        return {
          ...transport,
          close() {
            const joined = transport.close();
            transportClosing.resolve();
            return joined.then(async () => {
              transportJoined = true;
              actualTransportJoined.resolve();
              await deliverTransportJoin.promise;
            });
          },
          createWebSocket(url) {
            const wire = transport.createWebSocket(url);
            const socket = wire as unknown as WebSocket;
            const emit = socket.emit.bind(socket);
            vi.spyOn(socket, 'emit').mockImplementation((event, ...args) => {
              if (
                !holdingSocketEvents ||
                (event !== 'close' && event !== 'error')
              )
                return emit(event, ...args);
              queued.push(() => emit(event, ...args));
              if (event === 'close') socketClose.resolve();
              return true;
            });
            return wire;
          },
        };
      },
    );
    cleanup.push(async () => {
      deliverExit.resolve();
      deliverSocketEvents();
      deliverTransportJoin.resolve();
      release.resolve();
    });
    const f = await setup((scope) => {
      const launch = scope.launch.bind(scope);
      scope.launch = async (command) => {
        const job = await launch(command);
        const wait = job.wait.bind(job);
        vi.spyOn(job, 'wait').mockImplementation(async (active) => {
          const exit = await wait(active);
          nativeExit.resolve();
          await deliverExit.promise;
          return exit;
        });
        return job;
      };
    });
    f.current.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const reading = f.owner
      .readSessions(new AbortController().signal)
      .catch((error: unknown) => error);
    await entered.promise;
    const cancel = vi.spyOn(f.job, 'cancelAndWait');
    let closed = false,
      retired = false,
      reentrant: Promise<unknown> | undefined;
    f.waitSignal().addEventListener(
      'abort',
      () => {
        f.lifetime.abort();
        reentrant = f.owner.close().finally(() => {
          closed = true;
        });
        void reentrant.catch(() => {});
      },
      { once: true },
    );
    f.child.kill('SIGKILL');
    // Hold only loss delivery. The PID, actual job wait and socket all ended
    // before invoking the trusted stop hook; neither notification has won.
    await Promise.all([f.exited, nativeExit.promise, socketClose.promise]);
    expect(f.waitSignal().aborted).toBe(false);
    const retiring = f.owner
      .retireAfterNativeStop(f.owner.binding, new AbortController().signal)
      .finally(() => {
        retired = true;
      });
    void retiring.catch(() => {});
    cleanup.push(async () => {
      await Promise.allSettled([reading, retiring, reentrant]);
    });
    expect(reentrant).toBeDefined(); // Synchronous reentry from the actual host join.
    expect(cancel).not.toHaveBeenCalled();
    expect(closed).toBe(false);
    expect(retired).toBe(false);
    expect(f.owner.controlReady()).toBe(false);
    deliverExit.resolve();
    await transportClosing.promise;
    // The real close owns the I/O join before the queued terminal can notify
    // the transport. Let the read finish with the socket join still pending.
    release.resolve();
    expect(await reading).toBeInstanceOf(Error);
    await new Promise<void>((done) => setImmediate(done));
    expect(transportJoined).toBe(false);
    expect(closed).toBe(false);
    expect(retired).toBe(false);
    deliverSocketEvents();
    await actualTransportJoined.promise;
    // The real socket and independent read have joined. Only the result
    // returned from this transport close call is held for the owner.
    await new Promise<void>((done) => setImmediate(done));
    expect(retired, 'retire must await the transport close result').toBe(false);
    expect(
      closed,
      'reentrant close must await the transport close result',
    ).toBe(false);
    deliverTransportJoin.resolve();
    await Promise.all([retiring, reentrant]);
    expect(transportJoined).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    expect(f.kills()).toBe(0);
  },
);
it.skipIf(!cli)(
  '真实close先进入：retire必须join旧cancel的实际host子进程，guest已停不能提前覆盖',
  { tags: [tag], timeout: 30000 },
  async () => {
    const f = await setup(),
      entered = latch();
    // A bounded, secret-free host I/O fixture, not an msb/guest executor.
    const io = spawn(
      process.execPath,
      ['-e', "process.stdout.write('ready');process.stdin.resume()"],
      {
        env: { PATH: dirname(process.execPath) },
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    const ioClosed = once(io, 'close');
    void ioClosed.catch(() => {});
    cleanup.push(async () => {
      io.stdin.end();
      if (io.exitCode === null && io.signalCode === null) io.kill('SIGKILL');
      await ioClosed;
    });
    await Promise.race([
      once(io.stdout, 'data'),
      ioClosed.then(() => {
        throw Error('host I/O fixture exited before its handshake');
      }),
    ]);
    const cancel = f.job.cancelAndWait;
    vi.spyOn(f.job, 'cancelAndWait').mockImplementation(async (signal) => {
      const exit = await cancel(signal); // Actual rc.2 Host child close.
      entered.resolve();
      await ioClosed; // Actual host operation still owns a live child/stdio.
      return exit;
    });
    let closed = false,
      retired = false;
    const closing = f.owner.close().finally(() => {
      closed = true;
    });
    expect(f.owner.controlReady()).toBe(false);
    void closing.catch(() => {});
    await Promise.race([
      entered.promise,
      closing.then(() => {
        throw Error('close settled before the host cancellation I/O joined');
      }),
    ]);
    const retiring = f.owner
      .retireAfterNativeStop(f.owner.binding, new AbortController().signal)
      .finally(() => {
        retired = true;
      });
    void retiring.catch(() => {});
    f.lifetime.abort();
    const concurrent = f.owner.close();
    void concurrent.catch(() => {});
    cleanup.push(async () => {
      await Promise.allSettled([closing, retiring, concurrent]);
    });
    await new Promise<void>((done) => setImmediate(done));
    expect(closed).toBe(false);
    expect(retired).toBe(false);
    expect(io.exitCode).toBe(null);
    expect(f.child.exitCode !== null || f.child.signalCode !== null).toBe(true);
    expect(f.kills()).toBe(1);
    io.stdin.end();
    expect(await ioClosed).toEqual([0, null]);
    await Promise.all([closing, retiring, concurrent]);
    expect(f.kills()).toBe(1);
    await f.owner.close();
    expect(f.kills()).toBe(1);
  },
);

for (const method of [
  'readSessions',
  'readSessionsFor',
  'readModelCatalogFor',
] as const)
  for (const check of [1, 2])
    it.skipIf(!cli)(
      `真实${method}第${check}次现权检查阻塞时close等待完整operation，禁止新读`,
      { tags: [tag], timeout: 30000 },
      async () => {
        const ioClosed = latch();
        const createTransport = NativeTransport.nativeWebTransport;
        let fetches = 0;
        // Observe real public transport.close completion; no fake protocol/readiness.
        vi.spyOn(NativeTransport, 'nativeWebTransport').mockImplementation(
          (...args) => {
            const transport = createTransport(...args);
            return {
              ...transport,
              fetch: (...call) => {
                fetches++;
                return transport.fetch(...call);
              },
              close: async () => {
                await transport.close();
                ioClosed.resolve();
              },
            };
          },
        );
        const f = await setup(),
          entered = latch(),
          release = latch();
        const read = (signal: AbortSignal) =>
          method === 'readSessions'
            ? f.owner.readSessions(signal)
            : f.owner[method](f.context, signal);
        cleanup.push(async () => {
          release.resolve();
        });
        if (check === 2) f.current.mockResolvedValueOnce(undefined);
        f.current.mockImplementationOnce(async () => {
          entered.resolve();
          await release.promise; // Deliberately join even after its signal is aborted.
        });
        const reading = read(new AbortController().signal).then(
          () => {
            throw Error('closed reader must not return data');
          },
          (error: unknown) => error,
        );
        await entered.promise;
        const atGuard = fetches;
        let settled = false;
        const closed = f.owner.close().then(() => {
          settled = true;
        });
        await Promise.all([ioClosed.promise, f.exited]); // Real network and exact child join.
        await new Promise<void>((done) => setImmediate(done)); // Drain their settled continuations.
        expect(settled).toBe(false);
        await expect(read(new AbortController().signal)).rejects.toBeDefined();
        expect(f.current).toHaveBeenCalledTimes(check);
        expect(fetches).toBe(atGuard);
        release.resolve();
        expect(await reading).toBeDefined();
        await closed;
        expect(f.current).toHaveBeenCalledTimes(check);
        expect(fetches).toBe(atGuard);
        expect(f.kills()).toBe(1);
      },
    );
it.skipIf(!cli)(
  '真实 native job 已退出时以原 wait 收口，关闭 owner 不再发 kill',
  { tags: [tag], timeout: 30000 },
  async () => {
    const f = await setup();
    const revoked = once(f.owner.revoked, 'abort');
    f.child.kill('SIGKILL');
    await revoked;
    await f.exited;
    await new Promise<void>((done) => setImmediate(done));
    expect(f.owner.controlReady()).toBe(false);
    await expect(
      f.owner.readSessions(new AbortController().signal),
    ).rejects.toBeDefined();
    await f.owner.close();
    expect(f.kills()).toBe(0);
  },
);

function observeFetches() {
  const create = NativeTransport.nativeWebTransport;
  let calls = 0;
  vi.spyOn(NativeTransport, 'nativeWebTransport').mockImplementation(
    (...args) => {
      const transport = create(...args);
      return {
        ...transport,
        fetch: (...request) => {
          calls++;
          return transport.fetch(...request);
        },
        readUnaryReply: (...request) => {
          if (request[0] === 'session/list') calls++;
          return transport.readUnaryReply(...request);
        },
      };
    },
  );
  return () => calls;
}
it.skipIf(!cli)(
  '新当前RC前置拒绝零native I/O且不撤共享owner；随后有效RC可用，方法可脱离接收者调用',
  { tags: [tag], timeout: 30000 },
  async () => {
    const fetches = observeFetches(),
      f = await setup();
    const expired = {
      ...f.context,
      requestId: randomUUID(),
      sessionId: randomUUID(),
    };
    const current = {
      ...f.context,
      requestId: randomUUID(),
      sessionId: randomUUID(),
    };
    const denied = new PersonVmError('AUTHORIZATION_DENIED');
    f.current.mockImplementation(async (context) => {
      if (context.sessionId === expired.sessionId) throw denied;
    });
    const before = fetches(),
      read = f.owner.readSessionsFor;
    await expect(read(expired, new AbortController().signal)).rejects.toBe(
      denied,
    );
    expect(fetches()).toBe(before);
    expect(f.owner.revoked.aborted).toBe(false);
    expect(f.owner.controlReady()).toBe(true);
    expect(f.kills()).toBe(0);
    f.current.mockClear();
    expect((await read(current, new AbortController().signal)).ok).toBe(true);
    expect(fetches()).toBe(before + 1);
    expect(f.current.mock.calls.map(([context]) => context)).toEqual([
      current,
      current,
    ]);
    expect(f.child.exitCode).toBeNull();
  },
);
it.skipIf(!cli)(
  '新当前RC读中撤权：实际list完成后复核拒绝丢结果并真实settle，不误撤共享owner',
  { tags: [tag], timeout: 30000 },
  async () => {
    const fetches = observeFetches(),
      f = await setup(),
      entered = latch(),
      joined = latch();
    const current = {
      ...f.context,
      requestId: randomUUID(),
      sessionId: randomUUID(),
    };
    const denied = new PersonVmError('AUTHORIZATION_DENIED');
    f.current
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async () => {
        entered.resolve();
        await joined.promise;
        throw denied;
      });
    cleanup.push(async () => {
      joined.resolve();
    });
    const before = fetches();
    let ended = false;
    const readSettled = vi.fn();
    const reading = f.owner
      .readSessionsFor(current, new AbortController().signal, readSettled)
      .catch((error: unknown) => error)
      .finally(() => {
        ended = true;
      });
    await entered.promise;
    expect(fetches()).toBe(before + 1); // Post-guard failure is not zero I/O.
    expect(ended).toBe(false);
    expect(readSettled).toHaveBeenCalledOnce();
    expect(f.owner.controlReady()).toBe(true);
    joined.resolve();
    expect(await reading).toBe(denied);
    expect(f.owner.revoked.aborted).toBe(false);
    expect(f.kills()).toBe(0);
    expect(
      (
        await f.owner.readSessionsFor(
          { ...current, sessionId: randomUUID() },
          new AbortController().signal,
        )
      ).ok,
    ).toBe(true);
  },
);
it.skipIf(!cli)(
  '新当前RC单次取消等待已发guard真实结束；不废共享owner，随后有效请求仍可读',
  { tags: [tag], timeout: 30000 },
  async () => {
    const fetches = observeFetches(),
      f = await setup(),
      entered = latch(),
      joined = latch(),
      caller = new AbortController();
    const cancelled = Error('only this request cancelled');
    cleanup.push(async () => {
      joined.resolve();
    });
    f.current.mockImplementationOnce(async (_context, _binding, signal) => {
      entered.resolve();
      await joined.promise;
      signal.throwIfAborted();
    });
    const before = fetches();
    let ended = false;
    const reading = f.owner
      .readSessionsFor(f.context, caller.signal)
      .catch((error: unknown) => error)
      .finally(() => {
        ended = true;
      });
    await entered.promise;
    caller.abort(cancelled);
    await new Promise<void>((done) => setImmediate(done));
    expect(ended).toBe(false);
    expect(f.owner.revoked.aborted).toBe(false);
    joined.resolve();
    expect(await reading).toBe(cancelled);
    expect(fetches()).toBe(before);
    expect(
      (await f.owner.readSessionsFor(f.context, new AbortController().signal))
        .ok,
    ).toBe(true);
    expect(f.kills()).toBe(0);
  },
);
it
  .skipIf(!cli)
  .each([
    'crash',
    'close',
    'invalid observation',
    'carrier loss',
    'retry recovered wait',
  ] as const)(
  'joins the startup waiter before switching a ready real native owner to observation: %s',
  { tags: [tag], timeout: 30000 },
  async (reason) => {
    const watching = deferred<AbortSignal>();
    const resumeExactWait = deferred<AbortSignal>();
    const waitingAfterLoss = deferred<void>();
    const invalidObservation = deferred<void>();
    const waitSignals: AbortSignal[] = [];
    const disconnect: (() => void)[] = [];
    const dropCarrier =
      reason === 'carrier loss' || reason === 'retry recovered wait';
    if (dropCarrier) {
      const create = NativeTransport.nativeWebTransport;
      vi.spyOn(NativeTransport, 'nativeWebTransport').mockImplementation(
        (...args) => {
          const transport = create(...args);
          return {
            ...transport,
            createWebSocket(input) {
              const socket = transport.createWebSocket(input);
              disconnect.push(() => socket.close());
              return socket;
            },
          };
        },
      );
    }
    const f = await setup((scope) => {
      const launch = scope.launch.bind(scope);
      scope.launch = async (...args) => {
        const job = await launch(...args);
        const cliRecovery =
          reason === 'retry recovered wait'
            ? await attachCliWaitRecovery(scope, job, waitingAfterLoss.resolve)
            : undefined;
        return {
          ...job,
          async wait(active) {
            const starting = waitSignals.length === 0;
            waitSignals.push(active);
            if (!starting && (!cliRecovery || waitSignals.length > 2))
              resumeExactWait.resolve(active);
            try {
              return await (cliRecovery ?? job).wait(active);
            } finally {
              if (starting) expect(active.aborted).toBe(true);
            }
          },
          async observeExit(active, connectionLost) {
            expect(waitSignals).toHaveLength(1);
            expect(waitSignals[0]?.aborted).toBe(true);
            watching.resolve(active);
            if (reason === 'invalid observation') {
              await invalidObservation.promise;
              throw new Error('invalid job state from the observer');
            }
            if (cliRecovery)
              return cliRecovery.observeExit!(active, connectionLost);
            if (!connectionLost.aborted)
              await once(connectionLost, 'abort', { signal: active });
            waitingAfterLoss.resolve();
            return job.wait(active);
          },
        };
      };
    });
    const observing = await watching.promise;
    expect(f.owner.controlReady()).toBe(true);
    expect(observing.aborted).toBe(false);
    expect(f.owner.jobExited.aborted).toBe(false);
    if (reason !== 'close') {
      const delivered = once(f.owner.jobExited, 'abort');
      if (dropCarrier) {
        expect(disconnect.length).toBeGreaterThan(0);
        disconnect.forEach((close) => close());
        await waitingAfterLoss.promise;
        expect(f.owner.revoked.aborted).toBe(true);
        expect(f.owner.controlReady()).toBe(false);
        expect(f.owner.jobExited.aborted).toBe(false);
        expect(f.owner.retireAfterJobExit(f.owner.binding)).toBeUndefined();
        expect(f.child.exitCode).toBeNull();
        expect(f.kills()).toBe(0);
        await expect(
          f.owner.readSessionsFor(f.context, new AbortController().signal),
        ).rejects.toBeDefined();
      }
      if (reason === 'retry recovered wait') {
        expect(await resumeExactWait.promise).toBe(observing);
        expect(waitSignals).toHaveLength(3);
        expect(f.owner.jobExited.aborted).toBe(false);
      }
      if (reason === 'invalid observation') {
        invalidObservation.resolve();
        expect(await resumeExactWait.promise).toBe(observing);
        expect(f.owner.revoked.aborted).toBe(true);
        expect(f.owner.controlReady()).toBe(false);
        expect(f.owner.jobExited.aborted).toBe(false);
      }
      f.child.kill('SIGKILL');
      await delivered;
      const retired = f.owner.retireAfterJobExit(f.owner.binding);
      expect(retired).toBeDefined();
      await retired;
      expect(f.kills()).toBe(0);
    } else {
      await f.owner.close();
      expect(observing.aborted).toBe(true);
      expect(f.child.signalCode).toBe('SIGKILL');
      expect(f.kills()).toBe(1);
    }
  },
);

it.skipIf(!cli)(
  '真实transport失联仍撤共享owner但不冒guest终止；新请求拒绝，显式close才join原job',
  { tags: [tag], timeout: 30000 },
  async () => {
    const create = NativeTransport.nativeWebTransport,
      disconnect: (() => void)[] = [];
    vi.spyOn(NativeTransport, 'nativeWebTransport').mockImplementation(
      (...args) => {
        const transport = create(...args);
        return {
          ...transport,
          createWebSocket(input) {
            const socket = transport.createWebSocket(input);
            disconnect.push(() => socket.close());
            return socket;
          },
        };
      },
    );
    const f = await setup(),
      revoked = once(f.owner.revoked, 'abort');
    disconnect.forEach((close) => close());
    await revoked;
    expect(f.owner.controlReady()).toBe(false);
    expect(f.owner.jobExited.aborted).toBe(false);
    expect(f.owner.retireAfterJobExit(f.owner.binding)).toBeUndefined();
    expect(f.waitSignal().aborted).toBe(false);
    expect(f.child.exitCode).toBeNull();
    expect(f.kills()).toBe(0);
    await expect(
      f.owner.readSessionsFor(f.context, new AbortController().signal),
    ).rejects.toBeDefined();
    await f.owner.close();
    expect(f.kills()).toBe(1);
  },
);
it
  .skipIf(!cli)
  .each([
    'history scope',
    'unused terminal grant',
    'unconfirmed owned PTY',
  ] as const)(
  'separates exact managed Web-job exit from remote resource closure after transport loss (%s)',
  { tags: [tag], timeout: 30000 },
  async (resource) => {
    const create = NativeTransport.nativeWebTransport;
    const disconnect: (() => void)[] = [];
    vi.spyOn(NativeTransport, 'nativeWebTransport').mockImplementation(
      (...args) => {
        const transport = create(...args);
        return {
          ...transport,
          createWebSocket(input) {
            const socket = transport.createWebSocket(input);
            disconnect.push(() => socket.close());
            return socket;
          },
        };
      },
    );
    const f = await setup();
    const active = new AbortController().signal;
    const native = await f.owner.createRootFor(f.context, {}, active);
    if (!native.ok) throw Error('The fixture root could not be created');
    const issue = {
      scopeId: randomUUID(),
      identity: {
        ...f.principalProfile,
        organizationId: f.owner.binding.organizationId,
        personId: f.owner.binding.personId,
        threadId: randomUUID(),
      },
      root: {
        nativeSessionId: native.value.sessionId,
        rootOriginDigest: 'fixture-root-origin',
        rootBindingRef: 'fixture-root-binding',
      },
    };
    const ownsTerminal = resource === 'unconfirmed owned PTY';
    const activity = f.owner.acquirePrincipal(
      resource === 'history scope'
        ? { ...issue, access: 'history' }
        : {
            scopeId: issue.scopeId,
            identity: { ...issue.identity, threadId: null },
            access: 'page',
            terminalOwner: true,
          },
      active,
      f.context,
    );
    const scope = await activity.run(active);
    if (ownsTerminal) {
      const id = randomUUID();
      await expect(
        scope.invokePage(
          {
            kind: 'page',
            scopeId: issue.scopeId,
            endpoint: 'terminal/create',
            args: {
              agentId: native.value.sessionId,
              request: { id, cols: 80, rows: 24 },
            },
          },
          active,
        ),
      ).resolves.toMatchObject({ value: { id, state: 'running' } });
    }
    const revoked = once(f.owner.revoked, 'abort');
    disconnect.forEach((close) => close());
    await revoked;
    expect(f.owner.jobExited.aborted).toBe(false);
    expect(f.owner.retireAfterJobExit(f.owner.binding)).toBeUndefined();
    expect(f.waitSignal().aborted).toBe(false);
    expect(() =>
      f.owner.retireAfterJobExit({
        ...f.owner.binding,
        leaseEpoch: f.owner.binding.leaseEpoch + 1,
      }),
    ).toThrow('LEASE_LOST');
    const exactExit = once(f.owner.jobExited, 'abort');
    f.child.kill('SIGKILL');
    await f.exited;
    await exactExit;
    await expect(f.owner.close()).rejects.toMatchObject({
      code: 'CLEANUP_INCOMPLETE',
    });
    const joined = f.owner.retireAfterJobExit(f.owner.binding);
    if (ownsTerminal) {
      expect(joined).toBeUndefined();
      // The test supplies the trusted stop hook separately from the job wait.
      await f.owner.retireAfterNativeStop(f.owner.binding, active);
    } else {
      expect(joined).toBeDefined();
      await joined;
    }
    expect(f.kills()).toBe(0);
    expect(f.owner.controlReady()).toBe(false);
    expect(scope.revoked.aborted).toBe(true);
  },
);
it.skipIf(!cli)(
  '真实lifetime取消仍撤共享owner并join job，新当前RC不能恢复已失效控制',
  { tags: [tag], timeout: 30000 },
  async () => {
    const f = await setup();
    f.lifetime.abort();
    expect(f.owner.revoked.aborted).toBe(true);
    await f.owner.close();
    await f.exited;
    expect(f.owner.controlReady()).toBe(false);
    expect(f.kills()).toBe(1);
    await expect(
      f.owner.readSessionsFor(f.context, new AbortController().signal),
    ).rejects.toBeDefined();
  },
);

it.skipIf(!cli)(
  '已join的单次取消不废owner；真实现权失效撤旧epoch，仍由显式close确认guest终止',
  { tags: [tag], timeout: 30000 },
  async () => {
    const f = await setup();
    await expect(
      f.owner.readSessions(AbortSignal.abort()),
    ).rejects.toBeDefined();
    expect(f.owner.controlReady()).toBe(true);
    f.current.mockRejectedValueOnce(new PersonVmError('LEASE_LOST'));
    await expect(
      f.owner.readSessions(new AbortController().signal),
    ).rejects.toMatchObject({ code: 'LEASE_LOST' });
    expect(f.owner.revoked.aborted).toBe(true);
    expect(f.kills()).toBe(0);
    await f.owner.close();
    expect(f.kills()).toBe(1);
  },
);

it.skipIf(!cli)(
  '真实running raw modelCatalog使用零业务参数和原生结果；不赋予startup/send就绪',
  { tags: [tag], timeout: 30000 },
  async () => {
    const f = await setup();
    const result = await f.owner.readModelCatalogFor(
      f.context,
      new AbortController().signal,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw Error('actual native model catalog was unavailable');
    expect(
      ModelsRemote.methods['models/catalog'].result
        .create()
        .parse(result.value),
    ).toEqual(result.value);
    expect(f.owner).not.toHaveProperty('editorReady');
    expect(f.owner).not.toHaveProperty('canSend');
    await f.owner.close();
    await expect(
      f.owner.readModelCatalogFor(f.context, new AbortController().signal),
    ).rejects.toBeDefined();
  },
);

it.skipIf(!cli).each([1, 2])(
  '真实raw catalog第%s个current拒绝仅影响本请求，原错误保留且共享owner可继续',
  { tags: [tag], timeout: 30000 },
  async (check) => {
    const fetches = observeFetches(),
      f = await setup();
    const denied = new PersonVmError('AUTHORIZATION_DENIED');
    if (check === 2) f.current.mockResolvedValueOnce(undefined);
    f.current.mockRejectedValueOnce(denied);
    const before = fetches();
    await expect(
      f.owner.readModelCatalogFor(f.context, new AbortController().signal),
    ).rejects.toBe(denied);
    expect(fetches()).toBe(before + check - 1);
    expect(f.owner.revoked.aborted).toBe(false);
    expect(f.owner.controlReady()).toBe(true);
    expect(f.kills()).toBe(0);
    expect(
      (
        await f.owner.readModelCatalogFor(
          { ...f.context, sessionId: randomUUID() },
          new AbortController().signal,
        )
      ).ok,
    ).toBe(true);
  },
);

it.skipIf(!cli).each(['caller-cancel', 'owner-close'] as const)(
  '真实raw零参Promise尚未返回时%s不代替join；只在原reply真实结清后拒绝结果',
  { tags: [tag], timeout: 30000 },
  async (mode) => {
    const create = NativeTransport.nativeWebTransport,
      entered = latch(),
      release = latch();
    let first = true;
    let actual:
      { body: unknown; signal: AbortSignal | null | undefined } | undefined;
    vi.spyOn(NativeTransport, 'nativeWebTransport').mockImplementation(
      (...args) => {
        const transport = create(...args);
        return {
          ...transport,
          async fetch(...request) {
            const response = await transport.fetch(...request);
            if (
              first &&
              new URL(request[0], args[0]).pathname === '/api/models/catalog'
            ) {
              first = false;
              if (typeof request[1].body !== 'string')
                throw Error('actual native JSON request missing');
              actual = {
                body: JSON.parse(request[1].body),
                signal: request[1].signal,
              };
              entered.resolve();
              await release.promise; // Hold the original public carrier Promise, never replace its response.
            }
            return response;
          },
        };
      },
    );
    const f = await setup(),
      caller = new AbortController();
    cleanup.push(async () => {
      release.resolve();
    });
    let settled = false;
    const reading = f.owner
      .readModelCatalogFor(f.context, caller.signal)
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await entered.promise;
    if (!actual) throw Error('actual raw request was not observed');
    expect(actual.body).toEqual({
      type: 'client-request',
      rpcId: expect.any(String),
      method: 'models/catalog',
      payload: { args: {} },
    });
    const cancelled = Error('fixture-only single raw read cancelled');
    const closing =
      mode === 'owner-close' ? f.owner.close() : Promise.resolve();
    void closing.catch(() => {});
    if (mode === 'caller-cancel') caller.abort(cancelled);
    await new Promise<void>((done) => setImmediate(done));
    expect(settled).toBe(false);
    // The zero-argument native descriptor has only its mount lifetime, no caller cancellation slot.
    expect(actual.signal?.aborted).toBe(false);
    if (mode === 'caller-cancel') {
      expect(f.owner.revoked.aborted).toBe(false);
      expect(f.owner.controlReady()).toBe(true);
    } else expect(f.owner.revoked.aborted).toBe(true);
    release.resolve();
    const outcome = await reading;
    if (mode === 'caller-cancel') expect(outcome).toBe(cancelled);
    else expect(outcome).toBeInstanceOf(Error);
    await closing;
    if (mode === 'caller-cancel') {
      expect(
        (
          await f.owner.readModelCatalogFor(
            f.context,
            new AbortController().signal,
          )
        ).ok,
      ).toBe(true);
      expect(f.kills()).toBe(0);
    } else expect(f.kills()).toBe(1);
  },
);

it.skipIf(!cli).each(['normal', 'lost-then-exact-stop'] as const)(
  '真实guest封存principal安装、同API Peer两页及技术ready；%s按各自ACK/unknown/退役出口join',
  { tags: [tag], timeout: 30000 },
  async (mode) => {
    const create = NativeTransport.nativeWebTransport;
    let selected:
      ReturnType<typeof NativeTransport.nativeWebTransport> | undefined;
    vi.spyOn(NativeTransport, 'nativeWebTransport').mockImplementation(
      (...args) => {
        selected = create(...args);
        return selected;
      },
    );
    const f = await setup(),
      transport = selected;
    if (!transport) throw Error('actual authenticated owner transport missing');
    // Only this manual test creates a native Session through the original owner Peer.
    // The pin strings below are explicitly test-owned provenance, not SQL or production authorization.
    const args = NATIVE_REMOTE.methods['session/create']
      .input({ strict: true })
      .create()
      .parse({ request: {} });
    const response = await transport.fetch('api/session/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method: 'session/create',
        payload: { args },
      }),
    });
    const envelope = serverResponseSchema.parse(await response.json());
    if (!envelope.result.ok)
      throw Error('actual native session/create refused the manual fixture');
    const created = NATIVE_REMOTE.methods['session/create'].result
      .create()
      .parse(envelope.result.value);
    const issue: DEntryPrincipalIssue = {
      scopeId: randomUUID(),
      access: 'history',
      identity: {
        ...f.principalProfile,
        organizationId: f.owner.binding.organizationId,
        personId: f.owner.binding.personId,
        threadId: randomUUID(),
      },
      root: {
        nativeSessionId: created.sessionId,
        rootOriginDigest: 'manual-test-native-create-only',
        rootBindingRef: 'manual-test-no-sql-permit',
      },
    };
    const first = f.owner.acquirePrincipal(issue, new AbortController().signal);
    const secondIssue = { ...issue, scopeId: randomUUID() };
    const second = f.owner.acquirePrincipal(
      secondIssue,
      new AbortController().signal,
    );
    const firstScope = await first.run(new AbortController().signal);
    const secondScope = await second.run(new AbortController().signal);
    expect(firstScope.opened.baseline.owner).toBe(false);
    expect(firstScope.opened.principal.kind).toBe('allrice-d-entry');
    expect(secondScope.opened.baseline.owner).toBe(false);
    const eventsSource = firstScope.stream(
      { kind: 'events', scopeId: issue.scopeId, payload: { args: {} } },
      new AbortController().signal,
    );
    const events = eventsSource[Symbol.asyncIterator]();
    expect(await events.next()).toMatchObject({
      value: {
        type: 'item',
        value: { type: 'ready', clientId: expect.any(String) },
      },
    });
    await first.close(); // Real close/closed/end and local join; it never cancels the shared job.
    await events.return?.(); // Join this test's paused consumer too.
    expect(firstScope.revoked.aborted).toBe(true);
    expect(secondScope.revoked.aborted).toBe(false);
    expect(f.kills()).toBe(0);
    expect(
      await secondScope.invoke(
        {
          scopeId: secondIssue.scopeId,
          endpoint: 'session/events',
          args: {
            request: {
              address: { kind: 'session', sessionId: created.sessionId },
              throughSeq: 0,
            },
          },
        },
        new AbortController().signal,
      ),
    ).toMatchObject({ endpoint: 'session/events' });
    if (mode === 'normal') {
      const entered = latch();
      f.current.mockImplementationOnce(async (_context, _binding, checking) => {
        entered.resolve();
        await new Promise<void>((_resolve, reject) => {
          const abort = () => reject(checking.reason);
          checking.addEventListener('abort', abort, { once: true });
          if (checking.aborted) {
            checking.removeEventListener('abort', abort);
            abort();
          }
        });
      });
      const reading = f.owner.readSessions(new AbortController().signal);
      void reading.catch(() => {});
      await entered.promise;
      // Normal stale abort rejects a real in-flight binding guard. It must not
      // enter lost and kill the carrier before the other page's close ACK.
      const closing = f.owner.close();
      expect(f.owner.revoked.reason).toMatchObject({ code: 'LEASE_LOST' });
      expect(secondScope.revoked.reason).toBe(f.owner.revoked.reason);
      await expect(reading).rejects.toBeDefined();
      await closing;
    } else {
      f.child.kill('SIGKILL');
      await f.exited;
      await new Promise<void>((done) => setImmediate(done));
      await expect(f.owner.close()).rejects.toMatchObject({
        code: 'CLEANUP_INCOMPLETE',
      });
      // Actual child exit is the fixture's trusted exact-stop fact; it is not an ACK.
      await f.owner.retireAfterNativeStop(
        f.owner.binding,
        new AbortController().signal,
      );
      await f.owner.close();
    }
    expect(secondScope.revoked.aborted).toBe(true);
    expect(f.kills()).toBe(mode === 'normal' ? 1 : 0);
  },
);

it.skipIf(!cli)(
  'R3最后baseline后setup current实际悬挂时，normal close不能在真guard join前完成',
  { tags: [tag], timeout: 30000 },
  async () => {
    const entered = latch(),
      release = latch();
    let abort: (() => void) | undefined;
    let cancel: MockInstance<PersonVmManagedJob['cancelAndWait']> | undefined;
    let checks = 0,
      settled = false;
    const opening = setup((scope, lifetime) => {
      abort = () => lifetime.abort();
      const current = scope.assertCurrent.bind(scope),
        launch = scope.launch.bind(scope);
      vi.spyOn(scope, 'assertCurrent').mockImplementation(async () => {
        await current();
        if (++checks === 3) {
          entered.resolve();
          await release.promise;
        }
      });
      vi.spyOn(scope, 'launch').mockImplementation(async (...args) => {
        const job = await launch(...args);
        cancel = vi.spyOn(job, 'cancelAndWait');
        return job;
      });
    })
      .then(
        () => {
          throw Error('a late successful owner must never be published');
        },
        (error: unknown) => error,
      )
      .finally(() => {
        settled = true;
      });
    cleanup.push(async () => {
      release.resolve();
      await opening;
    });
    await entered.promise;
    if (!abort || !cancel) throw Error('actual setup guard/job not reached');
    abort();
    await new Promise<void>((done) => setImmediate(done));
    expect(checks).toBe(3);
    expect(settled).toBe(false);
    expect(cancel).toHaveBeenCalledTimes(1);
    const cancelled = cancel.mock.results[0];
    if (!cancelled || cancelled.type !== 'return')
      throw Error('actual native cancellation did not start');
    await cancelled.value; // Actual Host/job has joined, but its last guard is still pending.
    expect(settled).toBe(false);
    release.resolve();
    expect(await opening).toMatchObject({ code: 'PROVIDER_FAILED' });
    expect(cancel).toHaveBeenCalledTimes(1);
  },
);

it.skipIf(!cli)(
  'owner close保留真实control的native错误链及并存cleanup原因，等待实际job收尾并复用失败memo',
  { tags: [tag], timeout: 30000 },
  async () => {
    // This boundary test routes the real control to the public S1 fixture so its
    // native catalog can deterministically fail. Other manual cases cover the
    // actual same-Host/Peer installation; the owner job and its cleanup stay real.
    const native = await hostFixture(),
      create = PrincipalControl.createDEntryPrincipalControl,
      cancelEntered = latch(),
      cancelRelease = latch(),
      cleanupFailure = Error('actual joined job cleanup diagnostic');
    vi.spyOn(
      PrincipalControl,
      'createDEntryPrincipalControl',
    ).mockImplementation((_root, input) => create(native.node, input));
    let cancel: MockInstance<PersonVmManagedJob['cancelAndWait']> | undefined;
    const pendingCloses: Promise<unknown>[] = [];
    let nativeClosed = false,
      holdCancel = false;
    cleanup.push(async () => {
      cancelRelease.resolve();
      await Promise.allSettled(pendingCloses);
      if (!nativeClosed) await native.close();
    });
    const f = await setup((scope) => {
      const launch = scope.launch.bind(scope);
      vi.spyOn(scope, 'launch').mockImplementation(async (...args) => {
        const job = await launch(...args),
          actual = job.cancelAndWait.bind(job);
        cancel = vi
          .spyOn(job, 'cancelAndWait')
          .mockImplementation(async (...request) => {
            const result = await actual(...request);
            if (!holdCancel) return result;
            cancelEntered.resolve();
            await cancelRelease.promise;
            throw cleanupFailure;
          });
        return job;
      });
    });
    cleanup.push(async () => {
      cancelRelease.resolve();
      await Promise.allSettled(pendingCloses);
    });
    const activity = f.owner.acquirePrincipal(
      native.selected,
      new AbortController().signal,
    );
    const scope = await activity.run(new AbortController().signal);
    const failure = new RemoteError(
      'subagent/catalog-diagnostic',
      'owner boundary native setup failure',
      {
        parentSessionId: SessionId('root'),
        childSessionId: SessionId('child'),
        reason: 'unavailable',
      },
    );
    native.catalog.beforeFollow = async () => {
      throw failure;
    };
    const follow = scope.stream(
      {
        scopeId: native.selected.scopeId,
        endpoint: 'session/follow',
        args: {
          request: {
            address: { kind: 'session', sessionId: SessionId('root') },
          },
        },
      },
      new AbortController().signal,
    );
    const stream = follow[Symbol.asyncIterator]();
    await expect(stream.next()).rejects.toMatchObject({
      code: failure.code,
      message: failure.message,
      details: failure.details,
    });
    let settled = false;
    holdCancel = true;
    const closing = f.owner
      .close()
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    pendingCloses.push(closing);
    try {
      await cancelEntered.promise;
      await f.exited;
      await new Promise<void>((done) => setImmediate(done));
      expect(settled).toBe(false);
      expect(f.kills()).toBe(1);
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      cancelRelease.resolve();
    }
    const outcome = await closing;
    f.expectCloseFailure(outcome);
    expect(outcome).toMatchObject({
      code: 'CLEANUP_INCOMPLETE',
      cause: expect.any(AggregateError),
    });
    const reasons: unknown[] = [];
    function collect(error: unknown) {
      if (reasons.includes(error)) return;
      reasons.push(error);
      if (error instanceof AggregateError) error.errors.forEach(collect);
      if (error instanceof Error && error.cause) collect(error.cause);
    }
    collect(outcome);
    expect(reasons).toContainEqual(
      expect.objectContaining({
        code: failure.code,
        message: failure.message,
        details: failure.details,
      }),
    );
    expect(reasons).toContain(cleanupFailure);
    await expect(f.owner.close()).rejects.toBe(outcome);
    expect(cancel).toHaveBeenCalledTimes(1);
    await native.close();
    nativeClosed = true;
  },
);
