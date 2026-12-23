import { sameDEntryIdentity, type RequestContext } from '@allrice/contracts';
import {
  readCurrentPersonalSkillCatalog,
  type PersonalSkillCatalogVerification,
  getDatabase,
  readActiveOfficialToolSkills,
  readOfficialSkillBody,
  requireDEntryNativeIdentity,
  mergeNativeSkillEntries,
  nativePersonalSkillEntries,
  projectNativePlatformSkills,
  readNativePlatformSkillRows,
  subscribeDEntrySkillChanges,
  withQueuedDatabaseRead,
  withDatabaseShortRead,
} from '@allrice/database';
import {
  type DEntryScopeIssue,
  type PrincipalSkillRead,
  type PrincipalSkillResult,
  type PrincipalSkillSummary,
} from '@allrice/d-entry-principal/types';
import type { PersonVmBinding } from '@allrice/person-vm';
import { readMaterialsSciencePackSkills } from '../science/industry-pack-skills.js';
import {
  readSkillDispatchFence,
  readSkillDispatchSnapshot,
  SkillAuthorityError,
} from './skill-dispatch-fence.js';

const unavailable = { kind: 'unavailable' } as const;
type Skill = PrincipalSkillSummary & {
  materialPack?: true;
  content?: string | (() => Promise<string>);
};

// These caches contain only release assets. Employee authorization is always
// read from PostgreSQL and never stored with the verified bytes.
const officialBodies = new Map<string, Promise<string>>();

export interface NativeWebVmAuthority {
  assertCurrentBinding(
    context: RequestContext,
    binding: PersonVmBinding,
    signal: AbortSignal,
    options?: { shortRead: true },
  ): Promise<void>;
}

export function nativeWebSkillSource(
  original: RequestContext,
  issue: DEntryScopeIssue,
  binding: PersonVmBinding,
  vm: NativeWebVmAuthority,
  account?: true,
) {
  const { identity } = issue;
  const context = { ...original, workspaceId: identity.workspaceId };
  if (
    issue.access === 'history' ||
    !context.sessionId ||
    context.actor.type !== 'user' ||
    context.actor.id !== identity.personId ||
    context.organizationId !== identity.organizationId ||
    binding.organizationId !== identity.organizationId ||
    binding.personId !== identity.personId ||
    (original.workspaceId !== null &&
      original.workspaceId !== identity.workspaceId)
  )
    return;

  const selection = {
    workspaceId: identity.workspaceId,
    employeeInstanceId: identity.employeeInstanceId,
    ...(identity.threadId && { threadId: identity.threadId }),
  };
  const verifiedPersonal: PersonalSkillCatalogVerification = new Map();
  const read = async (
    read: PrincipalSkillRead,
    signal: AbortSignal,
  ): Promise<PrincipalSkillResult> => {
    const name = read.kind === 'body' ? read.name : undefined;
    if (account && name !== undefined)
      await vm.assertCurrentBinding(context, binding, signal, {
        shortRead: true,
      });
    else await vm.assertCurrentBinding(context, binding, signal);
    signal.throwIfAborted();
    const audits: (() => Promise<void>)[] = [];
    const snapshot = await withDatabaseShortRead(
      signal,
      async (tx, signal) => {
        signal.throwIfAborted();
        const current = await requireDEntryNativeIdentity(context, selection, {
          tx,
          deferDenialAudit: (record) => audits.push(record),
        });
        if (!sameDEntryIdentity(current, identity))
          throw new SkillAuthorityError('scope_lost');
        const { fence, packEnabled } = await readSkillDispatchSnapshot(
          identity,
          signal,
          tx,
        );
        const official = account
          ? await readActiveOfficialToolSkills(
              context,
              identity.employeeInstanceId,
              signal,
              tx,
              { name, identityVerified: true },
            )
          : undefined;
        const platform = await readNativePlatformSkillRows(tx, identity, name);
        const personal = await readCurrentPersonalSkillCatalog(
          tx,
          identity,
          signal,
          name,
          verifiedPersonal,
        );
        signal.throwIfAborted();
        return { fence, packEnabled, official, platform, personal };
      },
      getDatabase(),
      { repeatableRead: true },
    ).finally(async () => {
      for (const record of audits) await record();
    });

    const industry =
      account && snapshot.packEnabled
        ? await readMaterialsSciencePackSkills(signal)
        : [];
    const industryNames = new Set(industry.map(({ name }) => name));
    const { official } = snapshot;
    const platform = await projectNativePlatformSkills(
      snapshot.platform,
      signal,
      name,
    );
    const officialEntries: Skill[] = [];
    for (const { source, revision } of official?.skills ?? []) {
      officialEntries.push({
        name: source.name,
        description: source.shortDescription,
        userInvocable: true,
        modelInvocable: true,
        revision,
        ...(name !== undefined && {
          content: () => {
            const key = JSON.stringify(source);
            let body = officialBodies.get(key);
            if (!body) {
              body = readOfficialSkillBody(source, official!.read).catch(
                (error) => {
                  officialBodies.delete(key);
                  throw error;
                },
              );
              officialBodies.set(key, body);
            }
            return body;
          },
        }),
      });
    }
    const entries = mergeNativeSkillEntries<Skill>(
      platform,
      nativePersonalSkillEntries(snapshot.personal, !!account),
      officialEntries,
      industry
        .filter((entry) => name === undefined || entry.name === name)
        .map((entry) => ({ ...entry, materialPack: true })),
      official?.managedNames,
      industryNames,
    );
    const exact =
      read.kind === 'body'
        ? entries.find(
            (entry) => entry.name === name && entry.revision === read.revision,
          )
        : undefined;
    const content =
      typeof exact?.content === 'function'
        ? await exact.content()
        : exact?.content;
    // Asset reads can outlive a VM lease. Refresh that lease before comparing
    // the final SQL revision so a change during the refresh cannot disclose.
    await vm.assertCurrentBinding(context, binding, signal);
    const current = await withQueuedDatabaseRead(signal, () =>
      readSkillDispatchFence(
        identity,
        signal,
        getDatabase(),
        undefined,
        context.sessionId,
      ),
    );
    signal.throwIfAborted();
    if (current !== snapshot.fence)
      throw new SkillAuthorityError('revision_changed');
    if (read.kind === 'body')
      return content === undefined ? unavailable : { kind: 'body', content };
    return {
      kind: 'catalog',
      ...(read.history && { fence: snapshot.fence }),
      entries: entries.map(
        ({
          name,
          description,
          revision,
          userInvocable,
          modelInvocable,
          whenToUse,
          materialPack,
        }) => ({
          name,
          description,
          revision,
          userInvocable,
          modelInvocable,
          ...(whenToUse && { whenToUse }),
          ...(materialPack && { materialPack }),
        }),
      ),
    };
  };

  return {
    read,
    watch(
      signal: AbortSignal,
      changed: () => void,
      lost: (error: unknown) => void,
      setup?: AbortSignal,
    ) {
      return subscribeDEntrySkillChanges(
        identity,
        context.sessionId!,
        signal,
        changed,
        lost,
        setup,
      );
    },
  };
}
