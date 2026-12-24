import {
  accountStartupTarget,
  type AccountStartupSelection,
  type DEntryAccountBootstrap,
  type DEntryAccountDirectory,
} from '@allrice/contracts';

export {
  accountBootstrapSchema,
  accountDirectorySchema,
  accountFrameSchema,
  accountSelectSchema,
} from '@allrice/contracts';

export {
  accountSelectReceiptSchema,
  accountSocketQuerySchema,
  accountBundleSchema,
} from '@allrice/contracts';

export { accountRpcSchema } from '@allrice/contracts';

export { accountStatusSchema } from '@allrice/contracts';

export { accountFramePrefix } from '@allrice/contracts';

export const accountSelectionDeniedHeader =
  'x-allrice-account-selection-denied';
export const accountEntrySessionHeader = 'x-allrice-entry-session-id';

export function accountDeniedDraftScope(
  response: Response,
  selection: AccountStartupSelection,
) {
  const scope = response.headers.get(accountSelectionDeniedHeader);
  if (scope === 'account') return undefined;
  if (scope === 'workspace') return { workspaceId: selection.workspaceId };
  if (scope === 'employee')
    return {
      workspaceId: selection.workspaceId,
      employeeInstanceId: selection.employeeInstanceId,
    };
  return accountStartupTarget(selection);
}

export type AccountBootstrap = DEntryAccountBootstrap;
export type AccountDirectory = DEntryAccountDirectory;
