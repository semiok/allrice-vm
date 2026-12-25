import { readNativeScheduleObservations } from '../../native-schedule-observation.js';
import { isFixedSessionSchedule } from '../../d-entry/schedule-snapshot.js';
import {
  accountNativeDraftCatalogSchema,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import { randomUUID } from 'node:crypto';
import {
  readContentPrincipal,
  observeDEntryChildBirth,
  readPersonVmWakeRoster,
  requireDEntryNativeIdentity,
  type DEntryAccountMetadataAdmission,
} from '@allrice/database';
import type { EmployeeSessionNativePort } from '../employee-session-authority.js';
import {
  createLinkedAbortSignal,
  type PersonVmManagedJob,
} from '@allrice/person-vm';
import { z } from 'zod';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import type { StageAAccountGuestControl } from '../account-runtime.js';
import type { NativeWebOwner } from '../owner.js';
import { waitForPromptFact } from '../prompt-observation.js';
import type { AccountHostNative } from './native.js';
import {
  denied,
  unavailable,
  type AccountHostInput,
  type Entry,
} from './state.js';
import { createAccountHostTaskRuntime } from './tasks.js';
import { nativeId } from './wire.js';
import { accountMetadataSchemas } from '../account-metadata.js';

const { receipt: accountMetadataReceipt } = accountMetadataSchemas(z);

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
    const observation = z
      .strictObject({
        nativeSessionId: nativeId,
        parentNativeSessionId: nativeId.nullable(),
        nativeWorkspaceId: nativeId.optional(),
        cwd: z.string().optional(),
        agentPreset: nativeId.optional(),
        liveAgentPreset: nativeId.nullish(),
        started: z.boolean(),
        subagent: z.boolean(),
        freshChildBirth: z.literal(true).optional(),
      })
      .transform((value) => ({
        ...value,
        nativeWorkspaceId: value.nativeWorkspaceId,
        cwd: value.cwd,
        agentPreset: value.agentPreset,
        liveAgentPreset: value.liveAgentPreset,
      }));
    const createReply = z.object({
      sessionId: nativeId,
      agentPreset: nativeId.optional(),
      freshBirth: z.literal(true).optional(),
      observation: observation.optional(),
      nativeDraft: accountNativeDraftCatalogSchema.optional(),
    });
    const sessions: EmployeeSessionNativePort = {
      runtimeArtifact: entry.runtimeArtifact,
      async ensurePreset(preset, signal = owner.revoked) {
        z.null().parse(await invoke('ensure-preset', { preset }, signal));
      },
      async create(args) {
        return createReply.parse(
          await invoke('create-session', args, owner.revoked),
        );
      },
      async createAuthorized(args, signal, authorizeSend) {
        return createReply.parse(
          await call(
            entry,
            'create-session',
            args,
            signal,
            owner,
            undefined,
            undefined,
            authorizeSend,
          ),
        );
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
        const observed = observation.parse(raw);
        if (observed.freshChildBirth)
          observeDEntryChildBirth(entry.runtimeArtifact, observed);
        return observed;
      },
      async selectBlankPreset(id, preset, signal = owner.revoked) {
        z.null().parse(
          await invoke('select-blank-preset', { id, preset }, signal),
        );
      },
    };
    const current = (active: AbortSignal) =>
      assertCarrier(entry, owner, active);
    const writeHistory = async (
      id: string,
      change: { title: string } | { archived: boolean; stopActivity: boolean },
      signal: AbortSignal,
      beforeWrite: DEntryAccountMetadataAdmission,
    ) => {
      const address = { id, operationId: randomUUID() };
      let attempted = false;
      const attached = async (active: AbortSignal) => {
        active.throwIfAborted();
        if (!attempted) await beforeWrite();
        if (entries.get(entry.host.personId) !== entry || entry.owner !== owner)
          throw unavailable();
        active.throwIfAborted();
      };
      const observe = (original: { id: string; operationId: string }) =>
        call(entry, 'metadata-receipt', original, signal, owner, attached).then(
          (raw) => accountMetadataReceipt.parse(raw),
        );
      const first = await call(
        entry,
        'metadata-write',
        { ...address, ...change, loginExpiresAt: beforeWrite.loginExpiresAt },
        signal,
        owner,
        attached,
        () => {
          attempted = true;
        },
      )
        .then((raw) => accountMetadataReceipt.parse(raw))
        .catch(async (error: unknown) => {
          if (!attempted || signal.aborted) throw error;
          // A 503 can arrive after Guest dispatch. Observe this operation's
          // receipt under the same Host generation, without reissuing the write.
          const observed = await observe(address).catch(() => undefined);
          if (observed?.state === 'written' || observed?.state === 'rejected')
            return observed;
          throw error;
        });
      const prior = first.state === 'unprojected';
      const completed = prior
        ? { id, operationId: first.operationId }
        : address;
      const receipt = prior ? await observe(completed) : first;
      if (receipt.state === 'written')
        return {
          ...receipt.value,
          ...(prior && { prior: true as const }),
          async acknowledge() {
            await call(
              entry,
              'metadata-ack',
              completed,
              signal,
              owner,
              attached,
            );
          },
        };
      if (receipt.state === 'rejected') {
        throw Object.assign(Error(receipt.error.message), receipt.error, {
          isDSHRemoteError: true as const,
        });
      }
      throw new RemoteError(
        'gateway/service-unavailable',
        'A native session metadata change has no confirmed receipt',
        { endpoint: 'allrice/metadata-write' },
      );
    };
    const enrollInFlight = new Map<
      string,
      {
        promise: Promise<string>;
        stop: AbortController;
        waiters: number;
        settled: boolean;
      }
    >();
    const authorizeEnrollment = (
      context: RequestContext,
      identity: DEntryIdentity,
      active: AbortSignal,
    ) =>
      input.store.withWriter(entry.host, async ({ tx }) => {
        await tx`set local lock_timeout='500ms'`;
        await tx`set local statement_timeout='1500ms'`;
        const principal = await readContentPrincipal(
          { ...context, workspaceId: identity.workspaceId },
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
        return profile;
      });
    const invokeEnroll = async (
      workspaceId: string,
      employeeInstanceId: string,
      active: AbortSignal,
    ) => {
      active.throwIfAborted();
      const flightKey = `${workspaceId}:${employeeInstanceId}`;
      let flight = enrollInFlight.get(flightKey);
      if (!flight || flight.settled || flight.stop.signal.aborted) {
        const stop = new AbortController();
        const shared = createLinkedAbortSignal([owner.revoked, stop.signal]);
        const owned: {
          promise: Promise<string>;
          stop: AbortController;
          waiters: number;
          settled: boolean;
        } = {
          promise: Promise.resolve(''),
          stop,
          waiters: 0,
          settled: false,
        };
        owned.promise = (async () => {
          try {
            return nativeId.parse(
              await invoke(
                'workspace-enroll',
                { employeeInstanceId, workspaceId },
                shared.signal,
              ),
            );
          } finally {
            owned.settled = true;
            if (enrollInFlight.get(flightKey) === owned)
              enrollInFlight.delete(flightKey);
            shared.dispose();
          }
        })();
        // Prevent unhandled rejection if every waiter detaches before rejection settles.
        void owned.promise.catch(() => {});
        enrollInFlight.set(flightKey, owned);
        flight = owned;
      }
      const owned = flight;
      owned.waiters += 1;
      let waiting = true;
      const detach = () => {
        if (!waiting) return;
        waiting = false;
        active.removeEventListener('abort', detach);
        if (--owned.waiters === 0 && !owned.settled) {
          if (enrollInFlight.get(flightKey) === owned)
            enrollInFlight.delete(flightKey);
          owned.stop.abort(active.reason);
        }
      };
      active.addEventListener('abort', detach, { once: true });
      try {
        const workspace = await waitForPromptFact(owned.promise, active);
        active.throwIfAborted();
        return workspace;
      } finally {
        detach();
      }
    };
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
      // Short authority tx commits and releases the Host writer lock before
      // awaiting the remote Guest workspace-enroll RPC.
      await authorizeEnrollment(context, identity, active);
      const workspace = await invokeEnroll(
        workspaceId,
        employeeInstanceId,
        active,
      );
      const profile = await authorizeEnrollment(context, identity, active);
      await current(active);
      const cached = entry.profiles.get(employeeInstanceId);
      if (!cached || profile.employeeRevision >= cached.employeeRevision)
        entry.profiles.set(employeeInstanceId, profile);
      return workspace;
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
        async rename(id, title, signal, beforeWrite) {
          const result = await writeHistory(id, { title }, signal, beforeWrite);
          if (!result.prior && !('title' in result)) throw unavailable();
          return result;
        },
        async readTitle(id, signal) {
          return (
            z
              .string()
              .nullable()
              .parse(await invoke('read-title', { id }, signal)) ?? undefined
          );
        },
        async archive(id, archived, stopActivity, signal, beforeWrite) {
          const result = await writeHistory(
            id,
            { archived, stopActivity },
            signal,
            beforeWrite,
          );
          if (!result.prior && !('archived' in result)) throw unavailable();
          return result;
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
        const team = await antActivity(entry, owner, signal);
        return {
          binding: entry.host,
          observedAt: new Date().toISOString(),
          state: complete ? 'known' : 'unknown',
          activeTurns: Number(work.has('turn') || work.has('goal')),
          activeJobs: Number(
            work.has('job') || work.has('schedule') || team.metadataPending,
          ),
          activeSubtasks: Number(work.has('subagent') || team.busy),
          pendingApprovals: 0,
        };
      },
      async assertScheduledReady(signal, expected) {
        const catalog = await owner.readScheduleCatalog(current, signal);
        if (!expected) return;
        const observed = await readNativeScheduleObservations(
          { catalog: async () => catalog },
          signal,
        );
        const active = new Map(
          observed.items.map((item) => [String(item.id), item]),
        );
        const delivered = new Map(
          catalog.map((item) => [String(item.id), item.lastDelivery]),
        );
        for (const item of expected) {
          if (active.get(item.id)?.fingerprint === item.fingerprint) continue;
          const receipt = delivered.get(item.id);
          if (
            receipt?.targetSessionId !== item.sessionId ||
            receipt.scheduledAt !== item.scheduledAt
          )
            throw unavailable();
        }
      },
      scheduleRetirement: {
        async active(signal) {
          const catalog = await owner.readScheduleCatalog(current, signal);
          return catalog
            .filter(({ status }) => status === 'active')
            .filter(isFixedSessionSchedule)
            .map(({ id, target: { sessionId } }) => ({
              id: String(id),
              sessionId: String(sessionId),
            }));
        },
        async delete(request, signal) {
          const result = await owner.runSchedule(
            'schedule/edit',
            {
              request: { id: request.id, action: 'delete' },
              boundSessionId: request.sessionId,
            },
            current,
            signal,
          );
          if (!result.ok) throw unavailable();
          const readBack = await owner.readScheduleCatalog(current, signal);
          if (
            readBack
              .filter(isFixedSessionSchedule)
              .some(
                ({ id, target: { sessionId }, status }) =>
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
