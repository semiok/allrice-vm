import { withLinkedAbortSignal } from '@allrice/person-vm';
import { randomUUID } from 'node:crypto';
import { type DEntryIdentity, type RequestContext } from '@allrice/contracts';
import type {
  DEntryPrincipalControlScope,
  DEntryScopeIssue,
} from '@allrice/d-entry-principal/types';
import { awaitAccountAuthorityRead } from '../../d-entry/account-stream-authority.js';

import type { NativeDocument } from './types.js';

import type { AccountSessionReads } from './session-reads.js';

export function createAccountPrincipalScope(
  native: Pick<NativeDocument, 'owner' | 'revoked' | 'assertCurrent'>,
) {
  async function use<T>(
    context: RequestContext,
    facts:
      | Awaited<ReturnType<AccountSessionReads['pin']>>
      | { identity: DEntryIdentity },
    signal: AbortSignal,
    run: (
      scope: DEntryPrincipalControlScope,
      scopeId: string,
      signal: AbortSignal,
      holdForPublication: () => () => void,
    ) => Promise<T>,
    carrierChecked?: true,
  ) {
    if (carrierChecked) native.revoked.throwIfAborted();
    else
      await awaitAccountAuthorityRead(signal, (reading) =>
        native.assertCurrent(context, reading),
      );
    const issue: DEntryScopeIssue = {
      scopeId: randomUUID(),
      access: 'page',
      identity: facts.identity,
      ...('rootNativeSessionId' in facts && {
        root: {
          nativeSessionId: facts.rootNativeSessionId,
          rootOriginDigest: facts.rootOriginDigest,
          rootBindingRef: facts.rootBindingRef,
        },
      }),
    };
    signal.throwIfAborted();
    const activity = native.owner.acquirePrincipal(issue, signal, context);
    let held = false;
    const holdForPublication = () => {
      held = true;
      return () => {
        void activity.close().catch(() => {
          console.error('[d-entry skills] publication scope close failed');
        });
      };
    };
    try {
      const scope = await activity.run(signal);
      return await withLinkedAbortSignal([scope.revoked, signal], (active) =>
        run(scope, issue.scopeId, active, holdForPublication),
      );
    } finally {
      if (!held) await activity.close();
    }
  }
  return use;
}
