import {
  readSubagentPluginGrant,
  SubagentPluginReadBusy,
} from '@allrice/database/subagent-plugin';
import {
  registerModelDispatchRetryBudget,
  type ModelDispatchRetryBudget,
} from '@allrice/model-gateway';
import { type BusinessTransaction } from '../production-dentry-business.js';
import { AccountAuthorityLeaseBusy } from './authority-read.js';

import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import { denied } from './account-model-evidence.js';

export function createAccountSubagentModelCheck() {
  let subagentGrantRetry: ModelDispatchRetryBudget | undefined;
  return async function assertSubagentGrant(
    tx: BusinessTransaction,
    teamEmployee: DEntryEmployeeSessionBinding,
    epoch: string,
    active: AbortSignal,
    locked: boolean,
  ) {
    active.throwIfAborted();
    // The transport may have slept since the last contended attempt.
    subagentGrantRetry?.assertCurrent();
    const grant = await readSubagentPluginGrant(tx, teamEmployee, locked).catch(
      (error: unknown) => {
        active.throwIfAborted();
        if (error instanceof SubagentPluginReadBusy) {
          if (!subagentGrantRetry) {
            const stop = new AbortController();
            const unavailable = Error(
              'D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE',
              { cause: error },
            );
            const expiresAt = performance.now() + 1_500;
            subagentGrantRetry = {
              signal: stop.signal,
              assertCurrent() {
                if (performance.now() >= expiresAt) throw unavailable;
              },
            };
            setTimeout(() => stop.abort(unavailable), 1_500).unref();
          }
          registerModelDispatchRetryBudget(subagentGrantRetry);
          subagentGrantRetry.assertCurrent();
          throw new AccountAuthorityLeaseBusy(subagentGrantRetry);
        }
        throw error;
      },
    );
    active.throwIfAborted();
    if (grant !== epoch) return denied();
    subagentGrantRetry?.assertCurrent();
  };
}
