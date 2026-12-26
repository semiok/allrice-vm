import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type * as LinuxAccount from '@allrice/person-vm/linux-account-guest';
import type {
  Context,
  getPropertyDescriptor as NativeGetPropertyDescriptor,
} from '@deepseek-ai/cordis';
import type { remoteErrorOf as NativeRemoteErrorOf } from '@deepseek-ai/dsh-typert-protocol';
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry';
import type { WorkspaceController } from '@deepseek-ai/dsh-api-workspace-controller';
import type {} from '@deepseek-ai/dsh-session-title';
import type {} from '@allrice/d-entry-principal/host';
import type {
  AccountMetadataReceipt,
  AccountMetadataWrite,
} from './account-metadata.js';
import {
  createAccountEmployeeWorkspaces,
  type AccountWorkspaceIdentity,
} from './account-employee-workspaces.js';
import {
  createNativeEmployeeSessionPort,
  installNativeEmployeeExecutionAuthority,
} from './employee-session-native.js';

type DispatchBinding = Parameters<
  typeof installNativeEmployeeExecutionAuthority
>[1]['finishesDispatchBinding'];

type MetadataNative = {
  getPropertyDescriptor: typeof NativeGetPropertyDescriptor;
  remoteErrorOf: typeof NativeRemoteErrorOf;
};

type MetadataAuthority = { signal: AbortSignal; loginExpiresAt?: number };
function assertMetadataAuthority({
  signal,
  loginExpiresAt,
}: MetadataAuthority) {
  signal.throwIfAborted();
  if (loginExpiresAt !== undefined && Date.now() >= loginExpiresAt)
    throw new DOMException('Account login expired', 'TimeoutError');
}

/** Private Host control. Browser traffic never receives this handle. */
export function accountGuestHistory(
  ctx: Context,
  { getPropertyDescriptor, remoteErrorOf }: MetadataNative,
) {
  const workspace: WorkspaceController = ctx.workspaceController;
  const stop = new AbortController();
  const titles = ctx.get('sessionTitle');
  const titleWrites = new AsyncLocalStorage<
    MetadataAuthority & { id: SessionId }
  >();
  const originalTitle =
    titles && Object.getOwnPropertyDescriptor(titles, 'rename');
  const rename =
    titles &&
    (getPropertyDescriptor(titles, 'rename')?.value as
      typeof titles.rename | undefined);
  const guardedTitle: NonNullable<typeof rename> = function (
    this: typeof titles,
    session,
    title,
  ) {
    const active = titleWrites.getStore();
    if (active?.id === session.id) assertMetadataAuthority(active);
    return rename!.call(this, session, title);
  };
  if (rename)
    Object.defineProperty(titles, 'rename', {
      configurable: true,
      writable: true,
      value: guardedTitle,
    });
  const pending = new Map<string, Promise<AccountMetadataReceipt>>();
  const unprojected = new Map<string, string>();
  const receipts = new Map<
    string,
    { id: string; result: Promise<AccountMetadataReceipt> }
  >();
  ctx.effect(() => async () => {
    stop.abort();
    await Promise.allSettled(pending.values());
    if (
      titles &&
      Object.getOwnPropertyDescriptor(titles, 'rename')?.value === guardedTitle
    ) {
      if (originalTitle) Object.defineProperty(titles, 'rename', originalTitle);
      else Reflect.deleteProperty(titles, 'rename');
    }
  });

  async function write(
    { id, loginExpiresAt, ...change }: AccountMetadataWrite,
    active: AbortSignal,
  ): Promise<AccountMetadataReceipt> {
    const sessionId = id as SessionId;
    const authority = { signal: active, loginExpiresAt };
    try {
      assertMetadataAuthority(authority);
      if ('title' in change) {
        // DSH rename resolves its Agent asynchronously. Check the caller
        // at the title writer after that read, using the native rename RPC.
        const current = ctx.get('sessionTitle');
        if (
          !current ||
          Object.getOwnPropertyDescriptor(current, 'rename')?.value !==
            guardedTitle
        )
          throw Error('Native session title authority unavailable');
        const value = await titleWrites.run(
          { ...authority, id: sessionId },
          () =>
            ctx.sessionController.rename({ sessionId, title: change.title }),
        );
        return { state: 'written', value };
      }
      const principal = ctx.get('allricePrincipal');
      if (!principal)
        throw Error('Native session archive authority unavailable');
      const reply = await principal.withArchiveAuthority(
        sessionId,
        active,
        loginExpiresAt,
        () =>
          change.archived
            ? workspace.archiveSession({
                sessionId,
                ...(change.stopActivity && { stopActivity: true }),
              })
            : workspace.unarchiveSession({ sessionId }),
      );
      return {
        state: 'written',
        value: { archived: reply.archivedSessionIds.includes(sessionId) },
      };
    } catch (error) {
      const failure = remoteErrorOf(error);
      return {
        state: 'rejected',
        error: failure
          ? {
              code: failure.code,
              message: failure.message,
              details: { ...failure.details },
            }
          : {
              code: 'gateway/service-unavailable',
              message: 'Native session metadata change unavailable',
              details: { endpoint: 'allrice/metadata-write' },
            },
      };
    }
  }

  return {
    async writeMetadata(request: AccountMetadataWrite, signal: AbortSignal) {
      const { id, operationId } = request;
      if (receipts.has(operationId) || pending.has(id))
        return { state: 'busy' } as const;
      const previous = unprojected.get(id);
      if (previous)
        return { state: 'unprojected', operationId: previous } as const;
      if (receipts.size >= 256) {
        for (const [key, receipt] of receipts) {
          if (
            pending.get(receipt.id) === receipt.result ||
            unprojected.get(receipt.id) === key
          )
            continue;
          receipts.delete(key);
          break;
        }
        if (receipts.size >= 256) return { state: 'busy' } as const;
      }
      const result = write(request, AbortSignal.any([signal, stop.signal]));
      pending.set(id, result);
      receipts.set(operationId, { id, result });
      try {
        const outcome = await result;
        if (outcome.state === 'written') unprojected.set(id, operationId);
        return outcome;
      } finally {
        pending.delete(id);
      }
    },
    async metadataReceipt(id: string, operationId: string) {
      const receipt = receipts.get(operationId);
      return receipt?.id === id
        ? receipt.result
        : ({ state: 'missing' } as const);
    },
    acknowledgeMetadata(id: string, operationId: string) {
      if (unprojected.get(id) === operationId) unprojected.delete(id);
    },
    metadataPending() {
      // The existing quiet/upgrade probes must keep this Guest alive until
      // every committed mutation has a confirmed business projection.
      return pending.size > 0 || unprojected.size > 0;
    },
    async readTitle(id: string, signal: AbortSignal) {
      const result = await ctx.sessionController.projections(
        { sessionId: id as SessionId },
        signal,
      );
      return result?.kind === 'sequenced' &&
        typeof result.values.title === 'string'
        ? result.values.title
        : undefined;
    },
    async readArchived(id: string, signal: AbortSignal) {
      signal.throwIfAborted();
      return ctx.workspaceRegistry.archivedSessionIds.includes(id as SessionId);
    },
  };
}

/** Install on the account Cordis scope before exposing any native traffic.
 * The private authority supplies committed A1 facts, never UI workspace IDs. */
export async function createStageAAccountGuest(
  ctx: Context,
  input: Parameters<typeof LinuxAccount.createLinuxAccountGuest>[0] & {
    linux: typeof LinuxAccount;
    metadataNative: MetadataNative;
    plugins: PresetDefinition['plugins'];
    /** Roster selected by the Host and provisioned on the same physical boot. */
    employees: readonly AccountWorkspaceIdentity[];
    finishesDispatchBinding?: DispatchBinding;
    registerChild(
      parentId: string,
      childId: string,
      signal: AbortSignal,
    ): Promise<DEntryEmployeeSessionBinding>;
  },
) {
  const {
    createLinuxAccountGuest,
    linuxAccountEmployeeLayout,
    provisionLinuxAccountGuest,
  } = input.linux;
  const closing = new AbortController();
  const lifetime = AbortSignal.any([input.lifetime, closing.signal]);
  const sessions = createNativeEmployeeSessionPort(ctx, input.plugins);
  const linux = createLinuxAccountGuest({ ...input, lifetime });
  const closeAdmission = installNativeEmployeeExecutionAuthority(ctx, {
    lifetime,
    registerChild: input.registerChild,
    finishesDispatchBinding: input.finishesDispatchBinding,
    async readCurrent(id, signal) {
      const result = await input.authority.readSession(id, signal);
      if (!result || result.revoked.aborted) return null;
      const binding = result.binding;
      return binding.nativeSessionId === id &&
        binding.personId === input.binding.personId &&
        binding.organizationId === input.binding.organizationId &&
        binding.vmId === input.binding.vmId
        ? binding
        : null;
    },
  });
  const workspaces = createAccountEmployeeWorkspaces({
    lifetime,
    layout: linuxAccountEmployeeLayout,
    provision: (employees, signal) =>
      provisionLinuxAccountGuest(employees, signal, input.seal.namespace),
    register: (path) => ctx.workspaceRegistry.create(path),
    read: () => ctx.workspaceRegistry.list(),
  });
  ctx.effect(() => async () => {
    closing.abort();
    closeAdmission();
    try {
      await workspaces.close();
    } finally {
      await linux.close();
    }
  });
  for (const employee of input.employees)
    await workspaces.enroll(employee, lifetime);
  ctx.provide('allriceAccountWorkspaceScope', {
    permits: workspaces.permits,
  });
  lifetime.throwIfAborted();
  return {
    sessions,
    linux,
    history: accountGuestHistory(ctx, input.metadataNative),
    employeeWorkspace: workspaces.employeeWorkspace,
    enrollEmployee: workspaces.enroll,
  };
}
