import type { DEntryIdentity, RequestContext } from '@allrice/contracts';
import { sameDEntryIdentity } from '@allrice/contracts';
import {
  DataAccessError,
  requireDEntryNativeIdentity,
} from '@allrice/database';
import type { PersonVmBinding, PersonVmPort } from '@allrice/person-vm';
import { TYPERT_REMOTE as SCHEDULE_REMOTE } from '@deepseek-ai/dsh-schedule/remote';
import { createDEntryPrincipalChildren } from '../d-entry/principal-activity.js';
import type {
  DEntryPrincipalActivity,
  DEntryScopeIssue,
} from '@allrice/d-entry-principal/types';
import {
  DEntryNativeUnavailable,
  dEntryOwnerViewSchema,
  installDEntryNativeOwnerPort,
  sameDEntryVmBinding,
  type DEntryNativeOwnerPort,
  type ResolvedDEntryNativeOwner,
} from '../d-entry/native-owner.js';
import { notifyScheduleChange } from '../d-entry/schedule-changes.js';

type Endpoint = ResolvedDEntryNativeOwner['endpoint'];
/** The existing startup owner publishes this exact receipt, never a guest DTO. */
export type PublishedNativeCatalog = Readonly<{
  receipt: ResolvedDEntryNativeOwner['receipt'];
  endpoint: Endpoint;
  bindingRef: string;
  revoked: AbortSignal;
  readGuestBirthArtifact?: ResolvedDEntryNativeOwner['readGuestBirthArtifact'];
  owner: Readonly<{
    revoked: AbortSignal;
    profileVerificationOwner?: object;
    controlReady(): boolean;
    watchScheduleChanges?(
      identity: DEntryIdentity,
      notify: () => void,
    ): Promise<void>;
    readScheduleSnapshot?(
      employeeId: string,
      assertCurrent: (signal: AbortSignal) => Promise<void>,
      signal: AbortSignal,
    ): ReturnType<
      NonNullable<ResolvedDEntryNativeOwner['readScheduleSnapshot']>
    >;
    runSchedule?(
      endpoint: Parameters<
        NonNullable<ResolvedDEntryNativeOwner['runSchedule']>
      >[0],
      args: Record<string, unknown>,
      assertCurrent: (signal: AbortSignal) => Promise<void>,
      signal: AbortSignal,
    ): ReturnType<NonNullable<ResolvedDEntryNativeOwner['runSchedule']>>;
    readScheduleTask?(
      id: string,
      assertCurrent: (signal: AbortSignal) => Promise<void>,
      signal: AbortSignal,
    ): ReturnType<NonNullable<ResolvedDEntryNativeOwner['readScheduleTask']>>;
    acquirePrincipal(
      issue: DEntryScopeIssue,
      signal: AbortSignal,
      context?: RequestContext,
    ): DEntryPrincipalActivity;
    readImmutableGraphFor?(
      context: RequestContext,
      signal: AbortSignal,
    ): Promise<unknown>;
    readImmutableBundleFor?(
      context: RequestContext,
      reference: string,
      expectedBytes: number,
      signal: AbortSignal,
    ): Promise<Uint8Array>;
    readSessionsFor(
      context: RequestContext,
      signal: AbortSignal,
      readSettled?: () => void,
    ): ReturnType<ResolvedDEntryNativeOwner['readSessions']>;
  }>;
}>;
/** Required trusted producers. No start/prewarm, generic RPC or history port. */
export type NativeCatalogHost = Readonly<{
  vm: Pick<PersonVmPort, 'resolve' | 'assertCurrentBinding'>;
  catalog(
    binding: PersonVmBinding,
    employeeInstanceId: string,
  ): PublishedNativeCatalog | undefined;
}>;

const deny = (): never => {
  throw new DataAccessError('authorization_denied');
};
const employeeKeys = [
  'workspaceId',
  'employeeInstanceId',
  'employeeRevision',
  'employeeVersionId',
] as const;

/** Compose actual current authority with an already started Session catalog.
 * The caller still owns native lifetime and production Host construction. */
export function createDEntryNativeCatalogPort(input: {
  host: NativeCatalogHost;
  lifetime: AbortSignal;
}) {
  input.lifetime.throwIfAborted();
  if (!input.host) throw new DEntryNativeUnavailable();
  const stopped = new AbortController();
  const lifetime = AbortSignal.any([input.lifetime, stopped.signal]);
  const pending = new Set<Promise<unknown>>();
  const principalChildren = createDEntryPrincipalChildren(lifetime);
  let closing: Promise<void> | undefined;
  function own<T>(work: () => Promise<T>): Promise<T> {
    if (lifetime.aborted) return Promise.reject(lifetime.reason);
    const task = Promise.resolve().then(work);
    pending.add(task);
    void task.then(
      () => pending.delete(task),
      () => pending.delete(task),
    );
    return task;
  }
  const port: DEntryNativeOwnerPort = {
    resolveScheduleCatalogs(
      context,
      binding,
      local,
      identities,
      includeUnopened,
      caller,
    ) {
      return own(async () => {
        const active = AbortSignal.any([caller, lifetime]);
        await input.host.vm.assertCurrentBinding(context, binding, active);
        const find = (identity: DEntryIdentity) => {
          const found = input.host.catalog(
            binding,
            identity.employeeInstanceId,
          );
          if (!found) return;
          if (
            !sameDEntryVmBinding(binding, found.receipt.binding) ||
            !employeeKeys.every(
              (key) => found.endpoint[key] === identity[key],
            ) ||
            found.receipt.endpoints.filter(
              (endpoint) =>
                employeeKeys.every((key) => endpoint[key] === identity[key]) &&
                JSON.stringify(endpoint) === JSON.stringify(found.endpoint),
            ).length !== 1
          )
            return deny();
          return found;
        };
        const anchor = find(local);
        if (!anchor?.owner.controlReady()) throw new DEntryNativeUnavailable();
        const sources = new Map(
          identities.map((identity) => [
            identity.employeeInstanceId,
            { identity, entry: find(identity) },
          ]),
        );
        const used = new Set<PublishedNativeCatalog>();
        function guard(
          identity: DEntryIdentity,
          owner: PublishedNativeCatalog,
          signal: AbortSignal,
        ) {
          signal.throwIfAborted();
          owner.revoked.throwIfAborted();
          owner.owner.revoked.throwIfAborted();
          const live = find(identity);
          if (
            !live ||
            live.owner !== owner.owner ||
            live.receipt !== owner.receipt ||
            live.endpoint !== owner.endpoint ||
            live.bindingRef !== owner.bindingRef ||
            !live.owner.controlReady()
          )
            return deny();
        }
        return {
          read(identity) {
            return own(async () => {
              const source = sources.get(identity.employeeInstanceId);
              if (!source || !sameDEntryIdentity(identity, source.identity))
                return deny();
              const entry = source.entry;
              if (!entry) {
                if (!includeUnopened || !anchor.owner.readScheduleSnapshot)
                  throw new DEntryNativeUnavailable();
                const read = AbortSignal.any([
                  active,
                  anchor.revoked,
                  anchor.owner.revoked,
                ]);
                guard(local, anchor, read);
                return anchor.owner.readScheduleSnapshot(
                  identity.employeeInstanceId,
                  async (checking) => guard(local, anchor, checking),
                  read,
                );
              }
              if (!entry.owner.runSchedule) throw new DEntryNativeUnavailable();
              const read = AbortSignal.any([
                active,
                entry.revoked,
                entry.owner.revoked,
              ]);
              guard(identity, entry, read);
              void entry.owner
                .watchScheduleChanges?.(identity, () =>
                  notifyScheduleChange(binding, identity.employeeInstanceId),
                )
                .catch(() => {
                  if (!read.aborted)
                    console.error(
                      '[d-entry] native schedule notification unavailable',
                    );
                });
              const result = await entry.owner.runSchedule(
                'schedule/catalog',
                {},
                async (checking) => guard(identity, entry, checking),
                read,
              );
              if (!result.ok) throw new DEntryNativeUnavailable();
              used.add(entry);
              return SCHEDULE_REMOTE.methods['schedule/catalog'].result
                .create()
                .parse(result.value);
            });
          },
          async assertCurrent(signal) {
            const checking = AbortSignal.any([signal, active]);
            await input.host.vm.assertCurrentBinding(
              context,
              binding,
              checking,
            );
            guard(local, anchor, checking);
            for (const { identity, entry } of sources.values())
              if (entry && used.has(entry)) guard(identity, entry, checking);
          },
        };
      });
    },
    resolve(context, identity, caller) {
      return own(async () => {
        const selection = {
          workspaceId: identity.workspaceId,
          employeeInstanceId: identity.employeeInstanceId,
          ...(identity.threadId ? { threadId: identity.threadId } : {}),
        };
        const signal = AbortSignal.any([caller, lifetime]);
        let binding: PersonVmBinding | undefined;
        let published: PublishedNativeCatalog | undefined;
        async function current(who: RequestContext, active: AbortSignal) {
          active.throwIfAborted();
          const next = await requireDEntryNativeIdentity(who, selection);
          active.throwIfAborted();
          if (!sameDEntryIdentity(identity, next)) deny();
          if (!binding) binding = await input.host.vm.resolve(who, active);
          else await input.host.vm.assertCurrentBinding(who, binding, active);
          active.throwIfAborted();
          const found = input.host.catalog(
            binding,
            identity.employeeInstanceId,
          );
          if (!found) throw new DEntryNativeUnavailable();
          const view = dEntryOwnerViewSchema.parse({
            receipt: found.receipt,
            endpoint: found.endpoint,
            bindingRef: found.bindingRef,
            controlReady: found.owner.controlReady(),
          });
          const selected = view.receipt.endpoints.filter((endpoint) =>
            employeeKeys.every((key) => endpoint[key] === identity[key]),
          );
          // The receipt pins this owner. Unrelated roster changes leave its
          // process and receipt intact. requireDEntryNativeIdentity already
          // rechecks this employee, its assignment and writable workspace.
          if (
            !sameDEntryVmBinding(binding, view.receipt.binding) ||
            binding.personId !== identity.personId ||
            binding.organizationId !== identity.organizationId ||
            selected.length !== 1 ||
            JSON.stringify(selected[0]) !== JSON.stringify(view.endpoint) ||
            (published &&
              (published.receipt !== found.receipt ||
                published.endpoint !== found.endpoint ||
                published.owner !== found.owner ||
                published.bindingRef !== found.bindingRef))
          )
            deny();
          active.throwIfAborted();
          found.revoked.throwIfAborted();
          found.owner.revoked.throwIfAborted();
          published = found;
          return view;
        }
        const view = await current(context, signal);
        const owner = published!;
        const revoked = AbortSignal.any([
          lifetime,
          owner.revoked,
          owner.owner.revoked,
        ]);
        const readScheduleSnapshot = owner.owner.readScheduleSnapshot?.bind(
          owner.owner,
        );
        const runSchedule = owner.owner.runSchedule?.bind(owner.owner);
        const readScheduleTask = owner.owner.readScheduleTask?.bind(
          owner.owner,
        );
        const readGraph = owner.owner.readImmutableGraphFor?.bind(owner.owner);
        const readBundle = owner.owner.readImmutableBundleFor?.bind(
          owner.owner,
        );
        return Object.freeze({
          receipt: view.receipt,
          ...(readGraph &&
            readBundle && {
              fixedProfile: {
                revoked,
                verificationOwner: owner.owner.profileVerificationOwner,
                readImmutableGraph(reading: AbortSignal) {
                  return own(async () => {
                    const who = context;
                    const active = AbortSignal.any([reading, revoked]);
                    await current(who, active);
                    const graph = await readGraph(who, active);
                    await current(who, active);
                    return graph;
                  });
                },
                readImmutableBundle(
                  reference: string,
                  expectedBytes: number,
                  reading: AbortSignal,
                ) {
                  return own(async () => {
                    const who = context;
                    const active = AbortSignal.any([reading, revoked]);
                    await current(who, active);
                    const bytes = await readBundle(
                      who,
                      reference,
                      expectedBytes,
                      active,
                    );
                    await current(who, active);
                    return bytes;
                  });
                },
              },
            }),
          endpoint: view.endpoint,
          bindingRef: view.bindingRef,
          revoked,
          ...(owner.readGuestBirthArtifact && {
            readGuestBirthArtifact(reading: AbortSignal) {
              return own(async () => {
                const active = AbortSignal.any([reading, revoked]);
                await current(context, active);
                const birth = await owner.readGuestBirthArtifact!(active);
                await current(context, active);
                return birth;
              });
            },
          }),
          controlReady: () => !revoked.aborted && owner.owner.controlReady(),
          assertCurrent(who: RequestContext, checking: AbortSignal) {
            return own(async () => {
              await current(who, AbortSignal.any([checking, revoked]));
              context = who;
            });
          },
          ...(readScheduleSnapshot && {
            readScheduleSnapshot(employeeId: string, caller: AbortSignal) {
              const who = context;
              return own(async () => {
                const active = AbortSignal.any([caller, revoked]);
                await current(who, active);
                return readScheduleSnapshot(
                  employeeId,
                  async (checking) => {
                    await current(who, checking);
                  },
                  active,
                );
              });
            },
          }),
          ...(runSchedule && {
            runSchedule(
              endpoint: Parameters<
                NonNullable<ResolvedDEntryNativeOwner['runSchedule']>
              >[0],
              args: Record<string, unknown>,
              caller: AbortSignal,
            ) {
              const who = context;
              return own(async () => {
                const active = AbortSignal.any([caller, revoked]);
                await current(who, active);
                if (endpoint === 'schedule/catalog')
                  void owner.owner
                    .watchScheduleChanges?.(identity, () =>
                      notifyScheduleChange(
                        view.receipt.binding,
                        identity.employeeInstanceId,
                      ),
                    )
                    .catch(() => {
                      if (!revoked.aborted)
                        console.error(
                          '[d-entry] native schedule notification unavailable',
                        );
                    });
                const result = await runSchedule(
                  endpoint,
                  args,
                  async (active) => {
                    await current(who, active);
                  },
                  active,
                );
                if (result.ok && endpoint === 'schedule/edit')
                  notifyScheduleChange(
                    view.receipt.binding,
                    identity.employeeInstanceId,
                  );
                return result;
              });
            },
          }),
          ...(readScheduleTask && {
            readScheduleTask(id: string, caller: AbortSignal) {
              const who = context;
              return own(() =>
                readScheduleTask(
                  id,
                  async (active) => {
                    await current(who, active);
                  },
                  AbortSignal.any([caller, revoked]),
                ),
              );
            },
          }),
          acquirePrincipal(who, issue, caller) {
            if (!sameDEntryIdentity(issue.identity, identity)) deny();
            return principalChildren.acquire({
              signal: AbortSignal.any([caller, revoked]),
              async assertCurrent(active) {
                await current(who, active);
              },
              acquire: (active) =>
                owner.owner.acquirePrincipal(issue, active, who),
            });
          },
          readSessions(reading: AbortSignal, readSettled?: () => void) {
            return own(async () => {
              const who = context;
              const active = AbortSignal.any([reading, revoked]);
              try {
                await current(who, active);
              } catch (error) {
                readSettled?.();
                throw error;
              }
              const result = await owner.owner.readSessionsFor(
                who,
                active,
                readSettled,
              );
              await current(who, active);
              return result;
            });
          },
        }) satisfies ResolvedDEntryNativeOwner;
      });
    },
  };
  return {
    port,
    close() {
      if (closing) return closing;
      // Publish before abort callbacks can reenter this same wrapper.
      closing = Promise.resolve().then(async () => {
        const [principals] = await Promise.allSettled([
          principalChildren.close(),
          ...pending,
        ]);
        if (principals.status === 'rejected') throw principals.reason;
      });
      stopped.abort(new DEntryNativeUnavailable());
      return closing;
    },
  };
}

/** Production composition installs only after it has a real complete Host.
 * Absent Host construction leaves 271's original uninstalled default intact. */
export function installDEntryNativeCatalog(input: {
  host: NativeCatalogHost;
  lifetime: AbortSignal;
}) {
  const assembly = createDEntryNativeCatalogPort(input);
  let uninstall: () => void;
  try {
    uninstall = installDEntryNativeOwnerPort(assembly.port);
  } catch (error) {
    void assembly.close().catch(() => {});
    throw error;
  }
  const close = () => {
    uninstall();
    input.lifetime.removeEventListener('abort', abort);
    return assembly.close();
  };
  const abort = () => {
    void close().catch(() => {});
  };
  input.lifetime.addEventListener('abort', abort, { once: true });
  if (input.lifetime.aborted) abort();
  return { close };
}

/** Bind real current identity and the actual already-started native group.
 * Production still supplies its real VM/startup owners and lifetime. */
export function installAssignedDEntryNativeCatalog(input: {
  vm: NativeCatalogHost['vm'];
  startup: Pick<NativeCatalogHost, 'catalog'>;
  lifetime: AbortSignal;
}) {
  return installDEntryNativeCatalog({
    lifetime: input.lifetime,
    host: {
      vm: input.vm,
      catalog: (binding, employeeInstanceId) =>
        input.startup.catalog(binding, employeeInstanceId),
    },
  });
}
