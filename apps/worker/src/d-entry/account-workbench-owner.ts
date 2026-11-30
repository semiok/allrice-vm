import { randomUUID } from 'node:crypto';
import {
  sameDEntryAccountHost,
  type DEntryAccountBootstrap,
  type DEntryAccountHostKey,
  type DEntrySelectionInput,
  type RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  openDEntryAccountThread,
  readDEntryAccountDirectory,
  requireDEntryNativeIdentity,
} from '@allrice/database';
import type { createStageAAccountPersonVm } from '../native-web/account-runtime.js';
import type { createAccountTaskRuntime } from '../native-web/account-task-runtime.js';
import type {
  DEntryAccountDocument,
  DEntryAccountWorkbenchOwner,
} from './account-workbench-http.js';
import { DEntryNativeUnavailable } from './native-owner.js';

type NativeCarrier = Pick<DEntryAccountDocument, 'bundle' | 'mux' | 'rpc'> &
  Readonly<{
    host: DEntryAccountHostKey;
    jobId: string;
    profile: DEntryAccountBootstrap['profile'];
    revoked: AbortSignal;
    assertCurrent(context: RequestContext, signal: AbortSignal): Promise<void>;
    task: Pick<ReturnType<typeof createAccountTaskRuntime>, 'prompt'>;
    close(): Promise<void>;
  }>;

/** Supplies a sealed profile and scoped native operations for a resolved Host.
 * The physical job ID and exact A3 key originate in account-runtime. */
export type OpenAccountNativeCarrier = (input: {
  host: DEntryAccountHostKey;
  jobId: string;
  context: RequestContext;
  workspaceId: string;
  signal: AbortSignal;
}) => Promise<NativeCarrier>;

const denied = () => new DataAccessError('authorization_denied');

/** Real business-side producer of the A6 documents. The injected carrier must
 * come from the joined authenticated Guest and A4/A5, never the old page mux. */
export function createStageAAccountWorkbenchOwner(input: {
  runtime: ReturnType<typeof createStageAAccountPersonVm>;
  openCarrier: OpenAccountNativeCarrier;
  lifetime: AbortSignal;
}) {
  const closing = new AbortController();
  const lifetime = AbortSignal.any([input.lifetime, closing.signal]);
  const documents = new Map<string, DEntryAccountDocument>();
  const joined = new Set<Promise<void>>();
  const { runtime } = input;

  const owner: DEntryAccountWorkbenchOwner = {
    async bootstrap(context, selection, signal) {
      const caller = AbortSignal.any([signal, lifetime]);
      caller.throwIfAborted();
      const initial = await openDEntryAccountThread(
        context,
        selection,
        undefined,
        caller,
      );
      const identity = await requireDEntryNativeIdentity(context, initial);
      // No employee-selected DSH launch. The existing VM authority starts
      // physical compute and the A3 runtime establishes one account job.
      await runtime.service.start(context, caller);
      const binding = await runtime.service.resolve(context, caller);
      const control = await runtime.runningControl(binding, caller);
      const carrier = await input.openCarrier({
        host: control.host,
        jobId: control.jobId,
        context,
        workspaceId: selection.workspaceId,
        signal: caller,
      });
      const documentStop = new AbortController();
      const revoked = AbortSignal.any([
        lifetime,
        documentStop.signal,
        carrier.revoked,
      ]);
      const accountId = randomUUID();
      const scope = {
        accountId,
        organizationId: identity.organizationId,
        workspaceId: identity.workspaceId,
      };
      let pendingClose: Promise<void> | undefined;
      function dispose() {
        documents.delete(accountId);
        if (!pendingClose) {
          pendingClose = Promise.resolve().then(() => carrier.close());
          joined.add(pendingClose);
          const closed = pendingClose;
          // Preserve a failed close as evidence for the owner shutdown.
          void closed.then(
            () => joined.delete(closed),
            () => {},
          );
        }
        return pendingClose;
      }
      const revoke = () => {
        void dispose().catch(() => {});
      };
      revoked.addEventListener('abort', revoke, { once: true });

      async function assertCurrent(next: RequestContext, signal: AbortSignal) {
        const active = AbortSignal.any([signal, revoked]);
        active.throwIfAborted();
        if (
          next.actor.type !== 'user' ||
          next.actor.id !== identity.personId ||
          next.sessionId !== context.sessionId ||
          next.organizationId !== scope.organizationId ||
          next.workspaceId !== scope.workspaceId
        )
          throw denied();
        await runtime.service.assertCurrentBinding(next, binding, active);
        const current = await runtime.runningControl(binding, active);
        if (
          !sameDEntryAccountHost(current.host, control.host) ||
          current.jobId !== control.jobId
        )
          throw denied();
        await carrier.assertCurrent(next, active);
        active.throwIfAborted();
      }

      let revision = 0;
      let selectionOrder = 0;
      let activeSelection: DEntrySelectionInput = initial;
      async function directory(next: RequestContext, signal: AbortSignal) {
        const mark = ++revision;
        await assertCurrent(next, signal);
        const result = await readDEntryAccountDirectory(
          next,
          activeSelection,
          binding.vmId,
          signal,
        );
        await assertCurrent(next, signal);
        return { revision: mark, ...result };
      }

      try {
        if (
          !sameDEntryAccountHost(carrier.host, control.host) ||
          carrier.jobId !== control.jobId
        )
          throw denied();
        await assertCurrent(context, caller);
        await runtime.openWorkbenchRoot(context, binding, identity, caller);
        const snapshot = await directory(context, caller);
        const document: DEntryAccountDocument = {
          scope,
          personId: identity.personId,
          loginSessionId: context.sessionId,
          vmId: binding.vmId,
          revoked,
          assertCurrent,
          directory,
          async select(next, { selection, operationId }, signal) {
            const order = ++selectionOrder;
            await assertCurrent(next, signal);
            const chosen = await openDEntryAccountThread(
              next,
              selection,
              operationId,
              signal,
            );
            const identity = await requireDEntryNativeIdentity(next, chosen);
            await runtime.openWorkbenchRoot(next, binding, identity, signal);
            await assertCurrent(next, signal);
            // Read by the newly authorized selection. Avoid returning a root
            // for a later, concurrent change of focus.
            const snapshot = await readDEntryAccountDirectory(
              next,
              chosen,
              binding.vmId,
              signal,
            );
            await assertCurrent(next, signal);
            if (order !== selectionOrder) throw denied();
            activeSelection = chosen;
            return {
              threadId: chosen.threadId,
              directory: { revision: ++revision, ...snapshot },
            };
          },
          rpc(next, request, active) {
            if (request.endpoint === 'session/prompt')
              return carrier.task.prompt(next, request.envelope, active);
            return carrier.rpc(next, request, active);
          },
          bundle: (request, active) => carrier.bundle(request, active),
          mux: (request) => carrier.mux(request),
        };
        caller.throwIfAborted();
        revoked.throwIfAborted();
        documents.set(accountId, document);
        return {
          accountId,
          vmId: binding.vmId,
          initial,
          profile: carrier.profile,
          directory: snapshot,
        };
      } catch (error) {
        documentStop.abort();
        await dispose();
        throw error;
      }
    },
    lookup(id) {
      if (lifetime.aborted) throw new DEntryNativeUnavailable();
      return documents.get(id);
    },
  };

  return Object.assign(owner, {
    async close() {
      closing.abort();
      await Promise.all([...joined]);
    },
  });
}
