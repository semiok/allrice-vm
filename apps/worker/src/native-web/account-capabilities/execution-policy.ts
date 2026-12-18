import type { Context } from '@deepseek-ai/cordis';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolSchema } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type {} from '@deepseek-ai/dsh-goal';
import type {} from '@deepseek-ai/dsh-subagent';
import { accountEmployeeToolUnavailable as unavailable } from './native-proof.js';

export type ReadCurrent = (
  agent: Agent,
  signal: AbortSignal,
) => Promise<{ binding: DEntryEmployeeSessionBinding; revoked: AbortSignal }>;

const renewAfterMs = 1_000;
export const authorityLeaseMs = 2_000;

export async function superviseToolAuthority(
  assertCurrent: () => Promise<void>,
  checkedAt: number,
  signal: AbortSignal,
  retiring: AbortController,
  updateExpiry?: (expiresAt: number) => void,
) {
  try {
    while (!signal.aborted) {
      // Count from the start of the previous read. A slow response cannot
      // extend the lease, and a hung renewal still stops the execution.
      const expiresAt = checkedAt + authorityLeaseMs;
      updateExpiry?.(expiresAt);
      if (performance.now() >= expiresAt) throw Error(unavailable);
      const expiry = setTimeout(
        () => retiring.abort(Error(unavailable)),
        Math.max(0, expiresAt - performance.now()),
      ).unref();
      try {
        await delay(
          Math.max(0, checkedAt + renewAfterMs - performance.now()),
          undefined,
          { signal, ref: false },
        );
        checkedAt = performance.now();
        if (checkedAt >= expiresAt) throw Error(unavailable);
        await assertCurrent();
        if (performance.now() >= expiresAt) throw Error(unavailable);
      } finally {
        clearTimeout(expiry);
      }
    }
  } catch (cause) {
    if (!signal.aborted) retiring.abort(Error(unavailable, { cause }));
  }
}

/** Only the sealed account plugin can admit definitions. Check object identity
 * at both native guard and dispatch, and abort a call if a layer shadows its
 * definition while an around-dispatch policy is yielding. */
export function matchesSchema(schema: ToolSchema, definition: ToolSchema) {
  return (
    schema.name === definition.name &&
    schema.description === definition.description &&
    (schema.deferLoading === true) === (definition.deferLoading === true) &&
    isDeepStrictEqual(schema.parameters, definition.parameters)
  );
}

export function installPresentDelivery(ctx: Context) {
  type PendingPresentPostExecute = {
    agent: Agent;
    joined: AbortController;
    supervision: Promise<void> | undefined;
    retiring: AbortController;
    unwatch: () => void;
    detachAbort: () => void;
  };
  const pendingPresentPostExecute = new Map<
    ToolExecution['token'],
    PendingPresentPostExecute
  >();
  const retiringPresentSupervisions = new Set<Promise<void>>();
  let disposed = false;
  const finishPresentPostExecute = (token: ToolExecution['token']) => {
    const handoff = pendingPresentPostExecute.get(token);
    if (!handoff) return Promise.resolve();
    pendingPresentPostExecute.delete(token);
    // Synchronously detach and abort retiring/joined before awaiting supervision
    // so parked delivery offers fail closed immediately on dispose/abort/result.
    handoff.detachAbort();
    handoff.retiring.abort();
    handoff.joined.abort();
    handoff.unwatch();
    const join = Promise.resolve(handoff.supervision).finally(() => {
      retiringPresentSupervisions.delete(join);
    });
    retiringPresentSupervisions.add(join);
    return join;
  };
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    if (exec.name !== 'present') return next();
    const handoff = pendingPresentPostExecute.get(exec.token);
    if (!handoff) return next();
    try {
      return await next();
    } finally {
      await finishPresentPostExecute(exec.token);
      await handoff.supervision;
    }
  });
  ctx.on('tools/result', (exec) => {
    if (exec.name !== 'present') return;
    void finishPresentPostExecute(exec.token);
  });
  ctx.on(
    'agent/disposed',
    ({ agent }) => {
      for (const [token, handoff] of [...pendingPresentPostExecute]) {
        if (handoff.agent === agent) void finishPresentPostExecute(token);
      }
    },
    { global: true },
  );
  ctx.effect(() => async () => {
    disposed = true;
    await Promise.all([
      ...[...pendingPresentPostExecute.keys()].map(finishPresentPostExecute),
      ...retiringPresentSupervisions,
    ]);
  });

  return {
    get disposed() {
      return disposed;
    },
    track(token: ToolExecution['token'], handoff: PendingPresentPostExecute) {
      pendingPresentPostExecute.set(token, handoff);
    },
    finish: finishPresentPostExecute,
  };
}
