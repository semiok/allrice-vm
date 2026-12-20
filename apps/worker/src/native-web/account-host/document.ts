import { readDEntryTeamAccess } from '@allrice/database/team-task-plugin';
import type {
  AccountAttachmentQuery,
  DEntryGoalMutation,
  DEntryAccountHostKey,
  RequestContext,
  StorageObject,
} from '@allrice/contracts';
import {
  assertDEntryA2WriteOpen,
  assertDEntryAccountHostReader,
  authorizeDEntryAccountPreviewTransaction,
  getDatabase,
  readDEntryEmployeeSessionOrigin,
  withDEntryAccountReadPublication,
  withDEntryBusinessAuthority,
  type DEntryAccountPublicationSource,
} from '@allrice/database';
import { LocalStorageAdapter } from '@allrice/storage';
import { createDEntryEmployeeSessionGate } from '@allrice/d-entry-principal/policy';
import { createLinkedAbortSignal } from '@allrice/person-vm';
import type { BusinessTransaction } from '../../person-vm/production-dentry-business.js';
import type { StageAAccountControlPort } from '../account-runtime.js';
import { awaitAccountVmShortRead } from '../../person-vm/model-authorization/authority-read.js';
import {
  accountDelegatedPreviewAddress,
  accountPreviewPath,
  readAccountDelegatedPreview,
  assertAccountPreviewBaseFile,
  type AccountPreviewRequest,
} from '../account-workspace-preview.js';
import type { AccountAttachmentBody } from '../attachment-diagnostics.js';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import {
  accountDirectoryReply,
  accountDirectoryPath,
} from '../account-workspace-sidebar.js';
import {
  readAccountDelegationStatuses,
  type AccountDelegationStatusRead,
} from './delegation.js';
import type { AccountHostInbox } from './inbox.js';
import type { AccountHostNative } from './native.js';
import { currentOrigin } from './sessions.js';
import {
  denied,
  unavailable,
  type AccountHostInput,
  type AccountHostUploads,
  type Entry,
} from './state.js';

export function readAccountTeamAccess(
  host: DEntryAccountHostKey,
  jobId: string,
  context: RequestContext,
  nativeSessionId: string,
  signal: AbortSignal,
) {
  return withDEntryBusinessAuthority(
    {
      host,
      address: { ...host, nativeSessionId },
      source: { kind: 'human', context },
    },
    signal,
    async ({ origin }, tx, active) => {
      if (origin.session.parentNativeSessionId !== null) throw denied();
      await assertDEntryA2WriteOpen(tx, origin.session);
      const { epoch } = await readDEntryTeamAccess(tx, origin.session);
      active.throwIfAborted();
      return { epoch };
    },
    (query) =>
      withDEntryAccountReadPublication(
        getDatabase(),
        signal,
        async (tx, read) => {
          await assertDEntryAccountHostReader(tx, host, jobId, read.signal);
          const result = await query(tx);
          read.check();
          return result;
        },
      ),
  );
}

export function createAccountHostDocument(
  input: AccountHostInput,
  {
    entries,
    uploads,
  }: { entries: ReadonlyMap<string, Entry>; uploads: AccountHostUploads },
  native: AccountHostNative,
  { taskRuntime }: Pick<AccountHostInbox, 'taskRuntime'>,
  control: StageAAccountControlPort,
) {
  const {
    assertCarrier,
    withAccountSessionAuthority,
    goalRuntime,
    call,
    assertExact,
  } = native;

  return async function openNativeDocument(args: {
    host: DEntryAccountHostKey;
    jobId: string;
    context: RequestContext;
    workspaceId: string;
    signal: AbortSignal;
  }) {
    const entry = entries.get(args.host.personId);
    using openingLink = entry
      ? createLinkedAbortSignal([args.signal, entry.stop.signal])
      : undefined;
    const opening = openingLink?.signal ?? args.signal;
    const guest =
      control.attached?.(args.host, args.jobId) ??
      (await awaitAccountVmShortRead(opening, () =>
        control.get(args.host, args.jobId, opening, { shortRead: true }),
      ));
    if (!entry?.owner || !guest?.revoked) throw unavailable();
    const owner = entry.owner;
    const assertContext = (context: RequestContext) => {
      if (
        context.actor.type !== 'user' ||
        context.actor.id !== entry.host.personId ||
        context.organizationId !== entry.host.organizationId ||
        context.sessionId !== args.context.sessionId ||
        context.workspaceId !== args.workspaceId
      )
        throw denied();
    };
    const assertCurrent = async (
      context: RequestContext,
      signal: AbortSignal,
      transaction?: BusinessTransaction,
    ) => {
      assertContext(context);
      using checkingLink = createLinkedAbortSignal([
        owner.revoked,
        entry.stop.signal,
        signal,
      ]);
      const checking = checkingLink.signal;
      await assertCarrier(entry, owner, checking, {
        shortRead: true,
        transaction,
      });
      checking.throwIfAborted();
    };
    const authorizePreview = async (
      context: RequestContext,
      rootSessionId: string,
      request: AccountPreviewRequest,
      signal: AbortSignal,
    ): Promise<
      ReturnType<typeof accountPreviewPath> & {
        sources?: DEntryAccountPublicationSource[];
        delegated?: {
          object: StorageObject;
          address: NonNullable<
            ReturnType<typeof accountDelegatedPreviewAddress>
          >;
        };
      }
    > => {
      assertContext(context);
      using checkingLink = createLinkedAbortSignal([
        owner.revoked,
        entry.stop.signal,
        signal,
      ]);
      const checking = checkingLink.signal;
      if (entries.get(entry.host.personId) !== entry || entry.owner !== owner)
        throw unavailable();
      return withDEntryAccountReadPublication(
        getDatabase(),
        checking,
        async (tx, read) => {
          await assertDEntryAccountHostReader(
            tx,
            entry.host,
            args.jobId,
            read.signal,
          );
          const origin = await readDEntryEmployeeSessionOrigin(
            {
              organizationId: entry.host.organizationId,
              personId: entry.host.personId,
              vmId: entry.host.vmId,
              nativeSessionId: rootSessionId,
            },
            tx,
          );
          if (
            !origin ||
            origin.binding.parentNativeSessionId !== null ||
            origin.binding.workspaceId !== args.workspaceId
          )
            throw denied();
          const { binding: session } = origin;
          const address = accountDelegatedPreviewAddress(
            request.path,
            request.baseFile,
          );
          const path = address
            ? { absolute: request.path, relative: '' }
            : accountPreviewPath(session.cwd, request.path, request.baseFile);
          const employeeId = address
            ? session.employeeInstanceId
            : path.relative.split('/')[0]!;
          const employeeIds =
            employeeId === session.employeeInstanceId
              ? [session.employeeInstanceId]
              : [session.employeeInstanceId, employeeId].sort();
          const { sources, object } =
            await authorizeDEntryAccountPreviewTransaction(
              tx,
              {
                organizationId: session.organizationId,
                workspaceId: session.workspaceId,
                personId: session.personId,
                loginSessionId: context.sessionId!,
                rootEmployeeInstanceId: session.employeeInstanceId,
                rootThreadId: session.threadId,
                rootNativeSessionId: session.nativeSessionId,
                employeeIds,
                ...(address && {
                  delegatedArtifact: {
                    vmId: session.vmId,
                    referenceId: address.id,
                    format: address.format,
                  },
                }),
              },
              read.signal,
            );
          if (address && !object) throw denied();
          return {
            ...path,
            sources,
            ...(object && address && { delegated: { object, address } }),
          };
        },
      );
    };
    await awaitAccountVmShortRead(opening, () =>
      assertCurrent(args.context, opening),
    );
    const goalBinding = async (
      context: RequestContext,
      id: string,
      signal: AbortSignal,
    ) => {
      await assertCurrent(context, signal);
      const origin = await currentOrigin(entry, id);
      if (
        !origin ||
        origin.binding.parentNativeSessionId !== null ||
        origin.binding.workspaceId !== args.workspaceId
      )
        throw denied();
      await createDEntryEmployeeSessionGate(guest.sessions).assertPreset(
        origin.binding,
        signal,
      );
      await withAccountSessionAuthority(
        entry,
        context,
        id,
        signal,
        async () => undefined,
      );
      await assertCurrent(context, signal);
      return origin.binding;
    };
    return {
      authorizePreview,
      ...(entry.goalAvailable &&
        input.configuration.nativeGoalEnabled && {
          goal: {
            async mutate(
              context: RequestContext,
              id: string,
              requestId: string,
              mutation: DEntryGoalMutation,
              signal: AbortSignal,
              line?: string,
              approve?: (value: JsonValue) => void,
            ) {
              const binding = await goalBinding(context, id, signal);
              return goalRuntime(entry, owner).mutate(
                context,
                binding,
                requestId,
                mutation,
                signal,
                line,
                approve,
              );
            },
            async pause(
              context: RequestContext,
              id: string,
              expected: { id: string; revision: number },
              signal: AbortSignal,
              line?: string,
              selection?: AbortSignal,
            ) {
              const binding = await goalBinding(context, id, signal);
              return goalRuntime(entry, owner).pause(
                context,
                binding,
                expected,
                signal,
                line,
                selection,
              );
            },
            async clear(
              context: RequestContext,
              id: string,
              expected: { id: string; revision: number },
              line: string,
              signal: AbortSignal,
              selection: AbortSignal,
            ) {
              const binding = await goalBinding(context, id, signal);
              const result = await goalRuntime(entry, owner).clear(
                binding,
                expected,
                line,
                signal,
                (active, verify) =>
                  withAccountSessionAuthority(
                    entry,
                    context,
                    id,
                    active,
                    async ({ origin }, tx, locked) => {
                      await assertDEntryA2WriteOpen(tx, origin.session);
                      await verify(tx);
                      locked.throwIfAborted();
                    },
                  ),
                selection,
              );
              await goalBinding(context, id, signal);
              return result;
            },
            async command(
              context: RequestContext,
              id: string,
              line: string,
              signal: AbortSignal,
              phase: 'plan' | 'readonly',
            ) {
              await goalBinding(context, id, signal);
              const result = await call(
                entry,
                phase === 'plan'
                  ? 'goal-command-plan'
                  : 'goal-command-readonly',
                { id, line },
                signal,
                owner,
              );
              await goalBinding(context, id, signal);
              return result;
            },
            async get(
              context: RequestContext,
              id: string,
              signal: AbortSignal,
            ) {
              await goalBinding(context, id, signal);
              const result = await call(
                entry,
                'goal-read',
                { id },
                signal,
                owner,
              );
              await goalBinding(context, id, signal);
              return result;
            },
          },
        }),
      host: entry.host,
      jobId: args.jobId,
      binding: entry.host,
      owner,
      adapter: entry.adapter,
      revoked: guest.revoked,
      sessions: guest.sessions,
      ...(guest.history && { history: guest.history }),
      employeeWorkspace: guest.employeeWorkspace,
      async readTeamAccess(
        context: RequestContext,
        rootSessionId: string,
        signal: AbortSignal,
      ) {
        await assertCurrent(context, signal);
        return readAccountTeamAccess(
          entry.host,
          args.jobId,
          context,
          rootSessionId,
          signal,
        );
      },
      async listWorkspaceDirectory(
        context: RequestContext,
        rootSessionId: string,
        path: string,
        signal: AbortSignal,
      ) {
        await assertCurrent(context, signal);
        const authorizePath = () =>
          withAccountSessionAuthority(
            entry,
            context,
            rootSessionId,
            signal,
            async ({ origin }, tx) => {
              await assertDEntryA2WriteOpen(tx, origin.session);
              return accountDirectoryPath(origin.session.cwd, path);
            },
          );
        const relative = await authorizePath();
        const listing = accountDirectoryReply.parse(
          await call(
            entry,
            'list-workspace-files',
            { id: rootSessionId, path: relative },
            signal,
            owner,
          ),
        );
        if (
          ('path' in listing && listing.path !== relative) ||
          (await authorizePath()) !== relative
        )
          throw denied();
        await assertCurrent(context, signal);
        return listing;
      },
      async readWorkspacePreview(
        context: RequestContext,
        rootSessionId: string,
        request: AccountPreviewRequest,
        signal: AbortSignal,
        options?: {
          verifyAfterRead?: boolean;
          onAuthorized?: (
            sources: readonly DEntryAccountPublicationSource[],
          ) => void;
        },
      ) {
        const path = await authorizePreview(
          context,
          rootSessionId,
          request,
          signal,
        );
        if (path.sources) options?.onAuthorized?.(path.sources);
        if (path.delegated) {
          const { address, object } = path.delegated;
          const storage = new LocalStorageAdapter(
            process.env.ALLRICE_STORAGE_ROOT ?? '.local/storage',
          );
          const data = await readAccountDelegatedPreview(
            request,
            address,
            object,
            storage,
            signal,
          );
          if (options?.verifyAfterRead !== false) {
            const after = await authorizePreview(
              context,
              rootSessionId,
              request,
              signal,
            );
            if (after.delegated?.object.checksum !== object.checksum)
              throw denied();
          }
          return { absolutePath: path.absolute, data };
        }
        const read = (
          relative: string,
          mode: AccountPreviewRequest['mode'],
          offset: number,
          length: number,
        ) =>
          owner.readAccountPreview(
            entry.secret,
            JSON.stringify({
              generation: entry.host.generation,
              id: rootSessionId,
              path: relative,
              mode,
              offset,
              length,
            }),
            (active) =>
              assertExact(entry, active, false, undefined, { shortRead: true }),
            signal,
          );
        if (path.baseRelative)
          assertAccountPreviewBaseFile(
            await read(path.baseRelative, 'stat', 0, 1),
            request.baseFile ?? path.baseRelative,
          );
        const data = await read(
          path.relative,
          request.mode,
          request.offset,
          request.length,
        );
        if (
          options?.verifyAfterRead !== false &&
          (await authorizePreview(context, rootSessionId, request, signal))
            .absolute !== path.absolute
        )
          throw denied();
        return data === null ? null : { absolutePath: path.absolute, data };
      },
      async assertAttachmentAccess(
        context: RequestContext,
        rootSessionId: string,
        signal: AbortSignal,
      ) {
        await assertCurrent(context, signal);
        await withAccountSessionAuthority(
          entry,
          context,
          rootSessionId,
          signal,
          async ({ origin }, tx) => {
            await assertDEntryA2WriteOpen(tx, origin.session);
          },
        );
        await assertCurrent(context, signal);
      },
      async uploadAttachment(
        context: RequestContext,
        request: AccountAttachmentQuery,
        body: AccountAttachmentBody,
        signal: AbortSignal,
      ) {
        await assertCurrent(context, signal);
        // The account HTTP route mints this ID after ignoring caller
        // headers. The same ID follows the Guest's exact A2 write receipt.
        const operationId = context.requestId;
        using transfer = createLinkedAbortSignal([signal, owner.revoked]);
        const grant: NonNullable<ReturnType<typeof uploads.get>> = {
          entry,
          context,
          sessionId: request.sessionId,
          lifetime: transfer.signal,
          settling: false,
        };
        uploads.set(operationId, grant);
        try {
          const receipt = await owner.uploadAccountAttachment(
            entry.secret,
            { ...request, operationId },
            body,
            (active) => assertCarrier(entry, owner, active),
            transfer.signal,
          );
          if (!grant.begin || !grant.published || !grant.finished)
            throw unavailable();
          return receipt;
        } finally {
          grant.settling = true;
          // Keep the grant until registration commits or fails. A receipt
          // can race the original caller losing its HTTP connection.
          if (grant.begin) await Promise.allSettled([grant.begin]);
          else uploads.delete(operationId);
        }
      },
      async delegationStatus(
        context: RequestContext,
        request: AccountDelegationStatusRead,
        signal: AbortSignal,
      ) {
        assertContext(context);
        using linked = createLinkedAbortSignal([
          signal,
          entry.stop.signal,
          owner.revoked,
        ]);
        const assertLive = async (active: AbortSignal) => {
          active.throwIfAborted();
          if (
            entries.get(entry.host.personId) !== entry ||
            entry.owner !== owner ||
            entry.job?.jobId !== args.jobId
          )
            throw denied();
        };
        await assertLive(linked.signal);
        const result = await readAccountDelegationStatuses(
          entry.host,
          context,
          request,
          linked.signal,
          {
            cache: (entry.delegationResults ??= new Map()),
            readResults: (wanted, active) =>
              call(
                entry,
                'read-delegation-results',
                wanted,
                active,
                owner,
                assertLive,
              ),
            readResult: (wanted, active) =>
              call(
                entry,
                'read-delegation-result',
                wanted,
                active,
                owner,
                assertLive,
              ),
          },
        );
        await assertLive(linked.signal);
        return result;
      },
      task: taskRuntime(entry, guest, owner),
      assertCurrent,
    };
  };
}
