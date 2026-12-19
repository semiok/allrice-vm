import { executeNativeTool } from '../../test/native-tool-call.fixture.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { ToolCallId, createAssistantMessage } from '@deepseek-ai/dsh-llm';
import SessionStore from '@deepseek-ai/dsh-session-store';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import { createFixtureSession } from '../../test/native-session.fixture.js';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import * as NativeTools from '@deepseek-ai/dsh-tool-registry-native';
import { describe, expect, it, vi } from 'vitest';
import { loadAccountEmployeeToolModules } from '../native-web/account-capabilities/registry.js';
import { installAccountEmployeeTools } from '../native-web/account-employee-tool-guard.js';
// @ts-expect-error The sealed guest module is JavaScript.
import { observeNativeDeliveries } from '../../dsh/allrice-native-delivery-capture.mjs';

const UNIFORM_DELIVERY_ERROR =
  '交付未能保存到个人交付成果，文件仍在工作区。请重试交付。';

it.runIf(process.platform === 'linux')(
  'keeps native delivery bytes and acknowledgements inside the Linux file and live-owner boundaries',
  { tags: ['platform:linux'] },
  async () => {
    const harness = fileURLToPath(
      new URL(
        '../../dsh/allrice-native-delivery-capture.node.mjs',
        import.meta.url,
      ),
    );
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--test', '--test-reporter=tap', harness],
      {
        timeout: 10_000,
      },
    );
    expect(stdout).toContain('# pass 5');
    expect(stdout).toContain('# fail 0');
  },
);

describe('observeNativeDeliveries fail-closed present guard (P2-2)', () => {
  it('never falls back to next() or touches scope.fs when present preconditions, capacity cap, or boundary checks fail', async () => {
    const lifetime = new AbortController();
    const callbacks = new Map<string, (...args: unknown[]) => unknown>();
    let live = true;
    const session = { id: 'sess-root-1', seq: 1 };
    const agent = { session };
    const otherAgent = { session };
    const fsSpy = {
      lstat: vi.fn(async () => undefined),
      resolve: vi.fn(async (p: string) => p),
      stat: vi.fn(async () => undefined),
      processPath: vi.fn((p: string) => p),
    };
    const workRoot = '/work/employees/emp-a';
    const rootResolvers: Array<() => void> = [];
    let holdRoot = false;
    const scope = {
      fs: fsSpy,
      sessions: new Map([[session.id, session]]),
      workingDirectory: { ensure: vi.fn(async () => workRoot) },
      agents: new Map([[session.id, agent]]),
      on: (type: string, callback: (...args: unknown[]) => unknown) => {
        callbacks.set(type, callback);
      },
    };

    observeNativeDeliveries(scope, {
      root: async () => {
        if (holdRoot) {
          await new Promise<void>((resolve) => {
            rootResolvers.push(resolve);
          });
        }
        return workRoot;
      },
      lifetime: lifetime.signal,
      current: () => live,
      unwrap: (value: unknown) => value,
    });

    const observeCall = (
      step: number,
      assistantSeq: number,
      callId: string,
    ) => {
      const attemptId = `attempt-${step}`;
      callbacks.get('agent/assistant-stream')!({
        agent,
        frame: { type: 'start', step, turn: 1, attemptId },
      });
      callbacks.get('session/event')!(session, {
        type: 'assistant/message',
        seq: assistantSeq,
        data: {
          step,
          turn: 1,
          message: {
            content: [{ type: 'tool-call', name: 'present', id: callId }],
          },
        },
      });
      callbacks.get('agent/assistant-stream')!({
        agent,
        frame: {
          type: 'end',
          attemptId,
          outcome: {
            kind: 'committed',
            eventType: 'assistant/message',
            seq: assistantSeq,
          },
        },
      });
      callbacks.get('session/event')!(session, {
        type: 'tool/call',
        seq: assistantSeq + 1,
        data: { step, turn: 1, name: 'present', callId },
      });
    };

    const runExecute = callbacks.get('tools/execute') as (
      exec: Record<string, unknown>,
      next: () => Promise<unknown>,
    ) => Promise<unknown>;
    const nextSpy = vi.fn(async () => ({
      isError: false,
      value: { ok: true },
    }));

    // Non-present tools still pass through next().
    await expect(
      runExecute(
        {
          name: 'bash',
          token: Symbol(),
          callId: 'bash-1',
          signal: new AbortController().signal,
          agent,
        },
        nextSpy,
      ),
    ).resolves.toEqual({ isError: false, value: { ok: true } });
    expect(nextSpy).toHaveBeenCalledTimes(1);
    nextSpy.mockClear();

    // 1. Missing exec.agent.
    await expect(
      runExecute(
        {
          name: 'present',
          token: Symbol(),
          callId: 'missing-agent',
          arguments: { files: [{ path: '/etc/passwd' }] },
          signal: new AbortController().signal,
        },
        nextSpy,
      ),
    ).rejects.toThrow(UNIFORM_DELIVERY_ERROR);

    // 2. Unobserved callSequence.
    await expect(
      runExecute(
        {
          name: 'present',
          token: Symbol(),
          callId: 'unobserved-call',
          arguments: {
            files: [{ path: '/work/employees/emp-b/secret.pdf' }],
          },
          signal: new AbortController().signal,
          agent,
        },
        nextSpy,
      ),
    ).rejects.toThrow(UNIFORM_DELIVERY_ERROR);

    // 3. Delegated subagent (exec.parent !== undefined).
    observeCall(1, 2, 'subagent-call');
    await expect(
      runExecute(
        {
          name: 'present',
          token: Symbol(),
          callId: 'subagent-call',
          parent: 'parent-call-id',
          arguments: {
            files: [{ path: '/work/employees/emp-b/secret.pdf' }],
          },
          signal: new AbortController().signal,
          agent,
        },
        nextSpy,
      ),
    ).rejects.toThrow(UNIFORM_DELIVERY_ERROR);

    // 4. Mismatched agent for session.
    observeCall(2, 4, 'mismatched-agent');
    await expect(
      runExecute(
        {
          name: 'present',
          token: Symbol(),
          callId: 'mismatched-agent',
          arguments: {
            files: [{ path: '/work/employees/emp-b/secret.pdf' }],
          },
          signal: new AbortController().signal,
          agent: otherAgent,
        },
        nextSpy,
      ),
    ).rejects.toThrow(UNIFORM_DELIVERY_ERROR);

    // 5. Session not live (current() === false).
    observeCall(3, 6, 'not-live');
    live = false;
    await expect(
      runExecute(
        {
          name: 'present',
          token: Symbol(),
          callId: 'not-live',
          arguments: {
            files: [{ path: '/work/employees/emp-b/secret.pdf' }],
          },
          signal: new AbortController().signal,
          agent,
        },
        nextSpy,
      ),
    ).rejects.toThrow(UNIFORM_DELIVERY_ERROR);
    live = true;

    // 6. Capture boundary escape on valid root call -> identical uniform error, 0 fs/next calls.
    for (const [idx, escapedPath] of [
      '/work/employees/emp-b/secret.pdf',
      '../emp-b/secret.pdf',
      '.allrice/internal.md',
      '/etc/passwd',
    ].entries()) {
      const callId = `escape-${idx}`;
      observeCall(10 + idx, 20 + idx * 2, callId);
      await expect(
        runExecute(
          {
            name: 'present',
            token: Symbol(),
            callId,
            arguments: { files: [{ path: escapedPath }] },
            signal: new AbortController().signal,
            agent,
          },
          nextSpy,
        ),
      ).rejects.toThrow(UNIFORM_DELIVERY_ERROR);
    }

    // 7. Saturate all 4 executing slots -> 5th call fails closed with identical uniform error.
    holdRoot = true;
    const inFlight: Promise<unknown>[] = [];
    for (let i = 0; i < 4; i += 1) {
      const callId = `in-flight-${i}`;
      observeCall(30 + i, 60 + i * 2, callId);
      inFlight.push(
        runExecute(
          {
            name: 'present',
            token: Symbol(),
            callId,
            arguments: {
              files: [{ path: '/work/employees/emp-b/outside.pdf' }],
            },
            signal: new AbortController().signal,
            agent,
          },
          nextSpy,
        ).catch((err) => err),
      );
    }
    // Wait a tick for all 4 executing slots to reach root() barrier.
    await Promise.resolve();
    await Promise.resolve();
    expect(rootResolvers).toHaveLength(4);

    observeCall(35, 70, 'overflow-5th');
    await expect(
      runExecute(
        {
          name: 'present',
          token: Symbol(),
          callId: 'overflow-5th',
          arguments: {
            files: [{ path: '/work/employees/emp-b/secret.pdf' }],
          },
          signal: new AbortController().signal,
          agent,
        },
        nextSpy,
      ),
    ).rejects.toThrow(UNIFORM_DELIVERY_ERROR);

    holdRoot = false;
    for (const release of rootResolvers) release();
    const settled = await Promise.all(inFlight);
    for (const err of settled) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe(UNIFORM_DELIVERY_ERROR);
    }

    // Zero side-channel calls to dsh-tool-present or ctx.fs across EVERY blocked/failed path!
    expect(nextSpy).not.toHaveBeenCalled();
    expect(fsSpy.lstat).not.toHaveBeenCalled();
    expect(fsSpy.resolve).not.toHaveBeenCalled();
    expect(fsSpy.stat).not.toHaveBeenCalled();
    lifetime.abort();
  });

  it('blocks real dsh-tool-present ctx.fs probes with a uniform error across missing vs existing vs directory paths', async () => {
    const ctx = new Context();
    await ctx.plugin(SystemPrompt, {});
    await ctx.plugin(SessionData).await();
    await ctx.plugin(SessionProjectionRegistry).await();
    await ctx.plugin(ToolRuntime, {}).await();
    await ctx.plugin(NativeTools).await();

    const fsSpy = {
      lstat: vi.fn(async () => ({ type: 'file' })),
      resolve: vi.fn(async (p: string) => p),
      stat: vi.fn(async () => ({ type: 'file', version: 'v1' })),
      processPath: vi.fn((p: string) => p),
    };
    const workRoot = '/work/employees/emp-a';
    const session = {
      id: 'sess-real-present',
      seq: 1,
      header: {},
      append: vi.fn(),
    };
    const agent = { id: session.id, session } as unknown as Agent;

    ctx.provide(
      'agents',
      new Map([[session.id, agent]]) as unknown as Context['agents'],
    );
    ctx.provide(
      'sessions',
      new Map([[session.id, session]]) as unknown as never,
    );
    ctx.provide('workingDirectory', {
      ensure: async () => workRoot,
    } as unknown as Context['workingDirectory']);
    ctx.provide('fs', fsSpy as unknown as Context['fs']);
    const toolModules = await loadAccountEmployeeToolModules(
      import.meta.filename,
    );
    const presentPlugin = toolModules.tools.get(
      '@deepseek-ai/dsh-tool-present',
    );
    expect(presentPlugin).toBeDefined();
    await ctx.plugin(presentPlugin!, { maxFiles: 4 });

    const lifetime = new AbortController();
    observeNativeDeliveries(ctx, {
      root: workRoot,
      lifetime: lifetime.signal,
      current: () => true,
      unwrap: (value: unknown) => value,
    });

    try {
      const results = [];
      for (const probePath of [
        '/work/employees/emp-b/existing.pdf',
        '/work/employees/emp-b/missing.pdf',
        '/work/employees/emp-b/subdir',
      ]) {
        results.push(
          await executeNativeTool(ctx.tools, {
            agent,
            signal: new AbortController().signal,
            name: 'present',
            callId: ToolCallId(`probe-${probePath}`),
            arguments: { files: [{ path: probePath }] },
          }),
        );
      }

      // All three probes return identical error text with ZERO ctx.fs calls and ZERO session.append calls.
      for (const res of results) {
        expect(res.isError).toBe(true);
        expect(JSON.stringify(res.content)).toContain(UNIFORM_DELIVERY_ERROR);
      }
      expect(results[0]!.content).toEqual(results[1]!.content);
      expect(results[1]!.content).toEqual(results[2]!.content);
      expect(fsSpy.lstat).not.toHaveBeenCalled();
      expect(fsSpy.resolve).not.toHaveBeenCalled();
      expect(fsSpy.stat).not.toHaveBeenCalled();
      expect(session.append).not.toHaveBeenCalled();
    } finally {
      lifetime.abort();
      await ctx.fiber.dispose();
    }
  });

  it.runIf(process.platform === 'linux')(
    'completes real Linux Account Host present capture (ack, science reject, and revocation) through installAccountEmployeeTools + observeNativeDeliveries',
    { tags: ['platform:linux'] },
    async () => {
      const parent = await realpath(
        await mkdtemp('/tmp/allrice-account-present-'),
      );
      const reportPath = join(parent, 'report.md');
      await writeFile(
        reportPath,
        '# Report\nRef: https://doi.org/10.1063/1.4812323\n',
        'utf8',
      );
      const ctx = new Context();
      await ctx.plugin(SessionStore).await();
      await ctx.plugin(SessionData).await();
      await ctx.plugin(SessionProjectionRegistry).await();
      await ctx.plugin(AgentRegistry).await();
      await ctx.plugin(SystemPrompt, {}).await();
      await ctx.plugin(ToolRuntime, {}).await();
      await ctx.plugin(NativeTools).await();
      await ctx.plugin(SkillRegistry, {}).await();
      const lifetime = new AbortController();
      const employeeInstanceId = randomUUID();
      const nativeSessionId = randomUUID();
      const binding = {
        organizationId: randomUUID(),
        personId: randomUUID(),
        vmId: randomUUID(),
        threadId: randomUUID(),
        workspaceId: randomUUID(),
        employeeInstanceId,
        nativeWorkspaceId: randomUUID(),
        nativeSessionId,
        parentNativeSessionId: null,
        cwd: parent,
        preset: {
          employeeRevision: 1,
          employeeVersionId: randomUUID(),
          agentPreset: 'fixture-preset',
        },
      } satisfies DEntryEmployeeSessionBinding;
      const appended: Array<{ type: string; data: unknown }> = [];
      const session = await createFixtureSession(
        ctx,
        SessionId(nativeSessionId),
        { meta: { cwd: parent } },
      );
      session.append('turn/start', { turn: 1 });
      const agent = {
        id: session.id,
        options: {},
        ctx,
        session,
      } as unknown as Agent;
      ctx.effect(() => ctx.agents.enter(agent));
      ctx.on(
        'session/event',
        (subject, event: { type: string; data: unknown }) => {
          if (
            subject.id === session.id &&
            event.type === 'deliverables/presented'
          )
            appended.push(event);
        },
        { global: true },
      );

      ctx.provide('shellEnv', { collect: () => ({}) });
      ctx.provide('workingDirectory', {
        ensure: async () => parent,
      } as unknown as Context['workingDirectory']);
      ctx.provide('sandboxPolicy', {
        resolve: () => ({ mode: 'workspace-write' }),
      });
      ctx.provide('userQuestions', {
        ask: vi.fn(),
        askTimed: vi.fn(),
      } as unknown as Context['userQuestions']);
      ctx.provide('fs', {
        lstat: async (p: string) => {
          const s = await stat(p, { bigint: true }).catch(() => undefined);
          return s ? { type: s.isFile() ? 'file' : 'other' } : undefined;
        },
        resolve: async (p: string) => (p.startsWith('/') ? p : join(parent, p)),
        stat: async (p: string) => {
          const s = await stat(p, { bigint: true });
          return {
            type: s.isFile() ? 'file' : 'other',
            version: [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':'),
          };
        },
        processPath: (p: string) => p,
      } as unknown as Context['fs']);

      const sessionRevoked = new AbortController();
      const modules = await loadAccountEmployeeToolModules(
        import.meta.filename,
      );
      await ctx
        .plugin({
          inject: ['tools'],
          async apply(scope) {
            await installAccountEmployeeTools(scope, {
              modules,
              linux: { run: vi.fn() },
              writes: {
                register: vi.fn(async () => {}),
                finish: vi.fn(async () => {}),
              },
              plugins: [
                { name: '@deepseek-ai/dsh-tool-bash' },
                {
                  name: '@deepseek-ai/dsh-tool-todo',
                  config: { allowParallelInProgress: true },
                },
                { name: '@deepseek-ai/dsh-tool-schedule' },
                { name: '@deepseek-ai/dsh-tool-skill' },
                {
                  name: '@deepseek-ai/dsh-tool-present',
                  config: { maxFiles: 4 },
                },
              ],
              lifetime: lifetime.signal,
              readCurrent: async () => ({
                binding,
                revoked: sessionRevoked.signal,
              }),
            });
          },
        })
        .await();

      const receive = observeNativeDeliveries(ctx, {
        root: async () => parent,
        lifetime: lifetime.signal,
        current: () => true,
        unwrap: (value: unknown) => value,
      });

      const emitEvent = ctx.emit.bind(ctx) as (
        name: string,
        ...args: unknown[]
      ) => void;
      let previousStep: number | undefined;
      const emitCallObservation = (step: number, callId: string) => {
        if (previousStep !== undefined)
          session.append('step/end', { turn: 1, step: previousStep });
        previousStep = step;
        session.append('step/start', { turn: 1, step });
        const attemptId = `linux-attempt-${step}`;
        emitEvent('agent/assistant-stream', {
          agent,
          frame: { type: 'start', step, turn: 1, attemptId },
        });
        const call = {
          type: 'tool-call' as const,
          name: 'present',
          id: ToolCallId(callId),
          arguments: '{}',
        };
        const assistant = session.append(
          'assistant/message',
          {
            turn: 1,
            step,
            message: createAssistantMessage({
              content: [call],
              source: { provider: 'fixture', model: 'fixture' },
            }),
            stream: [],
          },
          { surfaceOp: 'append' },
        );
        emitEvent('agent/assistant-stream', {
          agent,
          frame: {
            type: 'end',
            attemptId,
            outcome: {
              kind: 'committed',
              eventType: 'assistant/message',
              seq: assistant.seq,
            },
          },
        });
        session.append('tool/call', {
          turn: 1,
          step,
          name: call.name,
          callId: call.id,
          arguments: call.arguments,
        });
      };

      try {
        // 1. Ack path: real /proc/self/fd file bytes read and acked.
        emitCallObservation(1, 'linux-present-ack');
        const ackCall = executeNativeTool(ctx.tools, {
          agent,
          signal: lifetime.signal,
          name: 'present',
          callId: ToolCallId('linux-present-ack'),
          arguments: { files: [{ path: reportPath }] },
        });
        let offers: Array<Record<string, unknown>> = [];
        await vi.waitFor(async () => {
          offers = (await receive({
            action: 'delivery-pending',
          }).json()) as Array<Record<string, unknown>>;
          expect(offers).toHaveLength(1);
        });
        const captured = (await receive({
          ...offers[0],
          action: 'delivery-read',
        }).json()) as { files: Array<{ path: string; base64: string }> };
        expect(captured.files[0]?.path).toBe(reportPath);
        expect(
          Buffer.from(captured.files[0]!.base64, 'base64').toString('utf8'),
        ).toContain('10.1063/1.4812323');
        expect(receive({ ...offers[0], action: 'delivery-ack' }).status).toBe(
          200,
        );
        const ackRes = await ackCall;
        expect(ackRes.isError).toBe(false);
        expect(appended).toHaveLength(1);

        // 2. Science L1 delivery-reject path.
        emitCallObservation(2, 'linux-present-reject');
        const rejectCall = executeNativeTool(ctx.tools, {
          agent,
          signal: lifetime.signal,
          name: 'present',
          callId: ToolCallId('linux-present-reject'),
          arguments: { files: [{ path: reportPath }] },
        });
        await vi.waitFor(async () => {
          offers = (await receive({
            action: 'delivery-pending',
          }).json()) as Array<Record<string, unknown>>;
          expect(offers).toHaveLength(1);
        });
        expect(
          receive({
            ...offers[0],
            action: 'delivery-reject',
            message: '[SCIENCE_CITATION_BLOCKED] Fabricated DOI',
          }).status,
        ).toBe(200);
        const rejectRes = await rejectCall;
        expect(rejectRes.isError).toBe(true);
        expect(JSON.stringify(rejectRes.content)).toContain(
          '[SCIENCE_CITATION_BLOCKED] Fabricated DOI',
        );
        expect(appended).toHaveLength(1);

        // 3. Revocation mid-delivery immediately drops offer & fails closed.
        emitCallObservation(3, 'linux-present-revoke');
        const revokeCall = executeNativeTool(ctx.tools, {
          agent,
          signal: lifetime.signal,
          name: 'present',
          callId: ToolCallId('linux-present-revoke'),
          arguments: { files: [{ path: reportPath }] },
        });
        await vi.waitFor(async () => {
          offers = (await receive({
            action: 'delivery-pending',
          }).json()) as Array<Record<string, unknown>>;
          expect(offers).toHaveLength(1);
        });
        sessionRevoked.abort(Error('revoked'));
        const revokeRes = await revokeCall;
        expect(revokeRes.isError).toBe(true);
        expect(JSON.stringify(revokeRes.content)).toContain(
          UNIFORM_DELIVERY_ERROR,
        );
        expect(await receive({ action: 'delivery-pending' }).json()).toEqual(
          [],
        );
        expect(appended).toHaveLength(1);
      } finally {
        lifetime.abort();
        await ctx.fiber.dispose();
        await rm(parent, { recursive: true, force: true });
      }
    },
  );
});
