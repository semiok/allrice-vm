import {
  brandMediaPluginPublished,
  decodeEmployeeFileMention,
  type ContentPrincipal,
  type DEntryEmployeeSessionBinding,
  type DEntryIdentity,
  type RequestContext,
  type ModelSourceHistoryProof,
} from '@allrice/contracts';
import {
  assertBrandMediaAiTicket,
  authorizeAccountBrandMediaHistory,
  createApplicationBuiltinModuleAuthority,
  lockBrandMediaAiSettlement,
  readBrandMediaAiSourceDeadline,
  readAccountBrandMediaGrant,
} from '@allrice/database';
import type { NativeModelAttemptKind } from '../../native-web/owner.js';
import { type BusinessTransaction } from '../production-dentry-business.js';

import {
  denied,
  type AccountModelSelection,
} from './account-model-evidence.js';

const modules = createApplicationBuiltinModuleAuthority('worker');

export async function prepareBrandModelPolicy(input: {
  wanted: AccountModelSelection;
  source: unknown;
  context: RequestContext;
  session: DEntryEmployeeSessionBinding;
  identity: DEntryIdentity;
  taskId: string;
  signal: AbortSignal;
  human: boolean;
  special: boolean;
  kind: NativeModelAttemptKind;
  sources: ModelSourceHistoryProof[];
}) {
  const {
    wanted,
    source,
    context,
    session,
    identity,
    taskId,
    signal,
    human,
    special,
    kind,
    sources,
  } = input;
  const isolated = source !== undefined;
  if (
    !brandMediaPluginPublished ||
    !wanted.brandMediaGrant ||
    special ||
    !human ||
    kind === 'session-title' ||
    (isolated && kind !== 'assistant')
  )
    return denied();

  const quotedDeliverable = sources.some((pin) => {
    if (pin.kind !== 'quote') return false;
    try {
      const mention = decodeEmployeeFileMention(pin.encoded);
      if (!mention) return denied();
      return mention.pin.kind === 'deliverable';
    } catch {
      return denied();
    }
  });
  if (quotedDeliverable)
    await modules.require(
      { moduleId: 'deliverables', context, identity },
      signal,
    );

  return {
    isolated,
    nativeFlags: { brandMediaAi: isolated },
    locksOnRead: isolated,
    requiresCompleteModelRequest: true,
    async assertCurrent(
      tx: BusinessTransaction,
      active: AbortSignal,
      locked: boolean,
      readLockedPrincipal?: () => Promise<ContentPrincipal | null>,
    ) {
      signal.throwIfAborted();
      const assertOccurrence = isolated
        ? await assertBrandAiModel(
            tx,
            source,
            context,
            session,
            taskId,
            active,
            locked,
          )
        : undefined;
      const assertSources = await assertBrandModelGrants(
        tx,
        { brandMediaGrant: wanted.brandMediaGrant, brandMediaHistory: sources },
        context,
        session,
        active,
        locked,
        readLockedPrincipal,
      );
      if (!assertOccurrence && !assertSources) return;
      return () => {
        assertOccurrence?.();
        assertSources?.();
      };
    },
  };
}

async function assertBrandAiModel(
  tx: BusinessTransaction,
  ticket: unknown,
  context: RequestContext,
  session: DEntryEmployeeSessionBinding,
  taskId: string,
  signal: AbortSignal,
  locked: boolean,
) {
  if (locked) await lockBrandMediaAiSettlement(tx, taskId);
  const current = await assertBrandMediaAiTicket(
    tx,
    context,
    ticket,
    signal,
    session,
    taskId,
  );
  if (locked) return await readBrandMediaAiSourceDeadline(tx, current);
}

async function assertBrandModelGrants(
  tx: BusinessTransaction,
  wanted: {
    brandMediaGrant: string | undefined;
    brandMediaHistory: readonly ModelSourceHistoryProof[];
  },
  context: RequestContext,
  teamEmployee: DEntryEmployeeSessionBinding,
  active: AbortSignal,
  locked: boolean,
  readLockedPrincipal?: () => Promise<ContentPrincipal | null>,
) {
  let assertSourcesCurrent: (() => void) | undefined;
  if (wanted.brandMediaGrant) {
    const grant = await readAccountBrandMediaGrant(tx, teamEmployee, locked);
    if (grant !== wanted.brandMediaGrant) return denied();
    active.throwIfAborted();
  }
  if (wanted.brandMediaHistory.length) {
    const history = await authorizeAccountBrandMediaHistory(
      tx,
      context,
      teamEmployee,
      wanted.brandMediaHistory,
      locked,
      readLockedPrincipal,
    );
    if (history.allowed.length !== wanted.brandMediaHistory.length)
      return denied();
    assertSourcesCurrent = history.assertCurrent;
    active.throwIfAborted();
  }

  return assertSourcesCurrent;
}
