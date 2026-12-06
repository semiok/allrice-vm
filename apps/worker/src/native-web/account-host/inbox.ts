import {
  readContentPrincipal,
  readPersonVmWakeRoster,
  requireDEntryNativeIdentity,
} from '@allrice/database';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import {
  createLinkedAbortSignal,
  PostgresPersonVmStore,
  type PersonVmManagedJob,
} from '@allrice/person-vm';
import { z } from 'zod';
import type { StageAAccountGuestControl } from '../account-runtime.js';
import type { NativeWebOwner } from '../owner.js';
import type { AccountHostNative } from './native.js';
import {
  denied,
  unavailable,
  type AccountHostInput,
  type Entry,
} from './state.js';
import { createAccountHostTaskRuntime } from './tasks.js';
import { nativeId } from './wire.js';

export function createAccountHostInbox(
  input: AccountHostInput,
  entries: ReadonlyMap<string, Entry>,
  native: AccountHostNative,
) {
  const { assertCarrier, call, antActivity } = native;
  const taskRuntime = createAccountHostTaskRuntime(input, entries, native);

  function guestControl(
    entry: Entry,
    job: PersonVmManagedJob,
    owner: NativeWebOwner,
  ) {
    const invoke = (command: string, args: object, signal: AbortSignal) =>
      call(entry, command, args, signal, owner);
    const sessions: DEntryEmployeeSessionNativePort = {
      async ensurePreset(preset, signal = owner.revoked) {
        z.null().parse(await invoke('ensure-preset', { preset }, signal));
      },
      async create(args) {
        return z
          .object({ sessionId: nativeId, agentPreset: nativeId.optional() })
          .parse(await invoke('create-session', args, owner.revoked));
      },
      async inspect(id, workspaceId, signal, assertCurrent, liveModel) {
        const raw = await call(
          entry,
          'inspect-session',
          { id, workspaceId, ...(liveModel && { liveModel }) },
          signal,
          owner,
          assertCurrent,
        );
        const value = z
          .strictObject({
            nativeSessionId: nativeId,
            parentNativeSessionId: nativeId.nullable(),
            nativeWorkspaceId: nativeId.optional(),
            cwd: z.string().optional(),
            agentPreset: nativeId.optional(),
            liveAgentPreset: nativeId.nullish(),
            started: z.boolean(),
            subagent: z.boolean(),
          })
          .parse(raw);
        return {
          ...value,
          nativeWorkspaceId: value.nativeWorkspaceId,
          cwd: value.cwd,
          agentPreset: value.agentPreset,
          liveAgentPreset: value.liveAgentPreset,
        };
      },
      async selectBlankPreset(id, preset, signal = owner.revoked) {
        z.null().parse(
          await invoke('select-blank-preset', { id, preset }, signal),
        );
      },
    };
    const current = (active: AbortSignal) =>
      assertCarrier(entry, owner, active);
    const enrollEmployee: NonNullable<
      StageAAccountGuestControl['enrollEmployee']
    > = async (context, identity, signal) => {
      if (
        !context.sessionId ||
        context.actor.type !== 'user' ||
        context.actor.id !== entry.host.personId ||
        identity.personId !== entry.host.personId ||
        context.organizationId !== entry.host.organizationId ||
        identity.organizationId !== entry.host.organizationId ||
        (context.workspaceId !== null &&
          context.workspaceId !== identity.workspaceId)
      )
        throw denied();
      using enrollment = createLinkedAbortSignal([signal, owner.revoked], {
        timeoutMs: 3_000,
      });
      const active = enrollment.signal;
      const { employeeInstanceId, workspaceId } = identity;
      const enrolled = await input.store.withWriter(
        entry.host,
        async ({ tx }) => {
          await tx`set local lock_timeout='500ms'`;
          await tx`set local statement_timeout='1500ms'`;
          const principal = await readContentPrincipal(
            { ...context, workspaceId },
            tx,
            true,
          );
          const roster =
            principal?.writable &&
            (await readPersonVmWakeRoster(
              tx,
              entry.host,
              [identity],
              'dispatch',
            ));
          const profile = roster ? roster.entries[0] : undefined;
          if (!profile) throw denied();
          active.throwIfAborted();
          const workspace = nativeId.parse(
            await PostgresPersonVmStore.withDedicatedReads(() =>
              invoke(
                'workspace-enroll',
                { employeeInstanceId, workspaceId },
                active,
              ),
            ),
          );
          active.throwIfAborted();
          return { workspace, profile };
        },
      );
      await current(active);
      entry.profiles.set(employeeInstanceId, enrolled.profile);
      return enrolled.workspace;
    };
    const guest: StageAAccountGuestControl = {
      host: entry.host,
      jobId: job.jobId,
      revoked: owner.revoked,
      async startTaskObserver(signal) {
        await current(signal);
        taskRuntime(entry, guest, owner).revoked.throwIfAborted();
      },
      sessions,
      history: {
        async rename(id, title, signal) {
          z.null().parse(await invoke('rename', { id, title }, signal));
        },
        async readTitle(id, signal) {
          return (
            z
              .string()
              .nullable()
              .parse(await invoke('read-title', { id }, signal)) ?? undefined
          );
        },
        async archive(id, archived, stopActivity, signal) {
          z.null().parse(
            await invoke('archive', { id, archived, stopActivity }, signal),
          );
        },
        async readArchived(id, signal) {
          return z
            .boolean()
            .parse(await invoke('read-archived', { id }, signal));
        },
      },
      async employeeWorkspace(id, signal) {
        return nativeId
          .nullable()
          .parse(await invoke('workspace', { id }, signal));
      },
      enrollEmployee,
      async editor(context, editor, signal) {
        const employee = await requireDEntryNativeIdentity(context, {
          workspaceId: editor.employee.workspaceId,
          employeeInstanceId: editor.employee.employeeInstanceId,
          threadId: editor.threadId,
        });
        await current(signal);
        await enrollEmployee(context, employee, signal);
        const ready = owner.controlReady();
        return { authenticated: ready, editorReady: ready, canSend: ready };
      },
      async activity(signal) {
        const { complete, work } = await owner.readNativeActivity(
          current,
          signal,
        );
        return {
          binding: entry.host,
          observedAt: new Date().toISOString(),
          state: complete ? 'known' : 'unknown',
          activeTurns: Number(work.has('turn') || work.has('goal')),
          activeJobs: Number(work.has('job') || work.has('schedule')),
          activeSubtasks: Number(
            work.has('subagent') ||
              (await antActivity(entry, owner, signal)).busy,
          ),
          pendingApprovals: 0,
        };
      },
      async assertScheduledReady(signal) {
        await owner.readScheduleCatalog(current, signal);
      },
      scheduleRetirement: {
        async active(signal) {
          const catalog = await owner.readScheduleCatalog(current, signal);
          return catalog
            .filter(({ status }) => status === 'active')
            .map(({ id, sessionId }) => ({
              id: String(id),
              sessionId: String(sessionId),
            }));
        },
        async delete(request, signal) {
          const result = await owner.runSchedule(
            'schedule/delete',
            { request },
            current,
            signal,
          );
          if (!result.ok) throw unavailable();
          const readBack = await owner.readScheduleCatalog(current, signal);
          if (
            readBack.some(
              ({ id, sessionId, status }) =>
                id === request.id &&
                sessionId === request.sessionId &&
                status === 'active',
            )
          )
            throw unavailable();
        },
      },
    };
    return guest;
  }

  return { guestControl, taskRuntime };
}

export type AccountHostInbox = ReturnType<typeof createAccountHostInbox>;
