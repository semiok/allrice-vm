import {
  decodeEmployeeFileMention,
  type ContentPrincipal,
  type RequestContext,
} from '@allrice/contracts';
import {
  assertBrandMediaAiTicket,
  authorizeAccountBrandMediaHistory,
  lockBrandMediaAiSettlement,
  readBrandMediaAiSourceDeadline,
  createApplicationBuiltinModuleAuthority,
  readAccountBrandMediaGrant,
} from '@allrice/database';
import type { NativeModelAttemptKind } from '../../native-web/owner.js';
import { type BusinessTransaction } from '../production-dentry-business.js';

import {
  brandMediaPluginPublished,
  type DEntryEmployeeSessionBinding,
  type DEntryIdentity,
} from '@allrice/contracts';
import {
  denied,
  type AccountModelSelection,
} from './account-model-evidence.js';

const modules = createApplicationBuiltinModuleAuthority('worker');

export async function prepareBrandModelHistory(input: {
  wanted: AccountModelSelection;
  brandMediaAi: unknown;
  context: RequestContext;
  identity: DEntryIdentity;
  signal: AbortSignal;
  human: boolean;
  special: boolean;
  kind: NativeModelAttemptKind;
}) {
  const {
    wanted,
    brandMediaAi,
    context,
    identity,
    signal: active,
    human,
    special,
    kind,
  } = input;
  if (!brandMediaPluginPublished) return denied();
  const brandMediaHistoryScope =
    wanted.brandMediaGrant &&
    human &&
    !special &&
    !brandMediaAi &&
    kind === 'assistant';
  if (wanted.brandMediaHistory && !brandMediaHistoryScope) return denied();
  const mentions = new Set(
    wanted.brandMediaHistory?.flatMap((proof) => {
      if (proof.kind === 'link') return ['material'];
      if (proof.kind !== 'quote') return [];
      try {
        const mention = decodeEmployeeFileMention(proof.encoded);
        if (mention) return [mention.pin.kind];
      } catch {
        return denied();
      }
      return denied();
    }),
  );
  if (mentions.has('material'))
    await modules.require(
      { moduleId: 'enterprise-materials', context, identity },
      active,
    );
  if (mentions.has('deliverable'))
    await modules.require(
      { moduleId: 'deliverables', context, identity },
      active,
    );
  if (
    brandMediaAi &&
    (!wanted.brandMediaGrant || special || kind !== 'assistant')
  ) {
    console.warn('[person-vm] BrandMedia AI model authorization denied', {
      purpose: kind,
      hasBrandMediaGrant: Boolean(wanted.brandMediaGrant),
    });
    return denied();
  }
}

export async function assertBrandAiModel(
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

export async function assertBrandModelGrants(
  tx: BusinessTransaction,
  wanted: Pick<AccountModelSelection, 'brandMediaGrant' | 'brandMediaHistory'>,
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
  if (wanted.brandMediaHistory) {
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
