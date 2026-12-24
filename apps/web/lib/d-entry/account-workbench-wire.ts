import {
  accountEntryDraftScopeHeader,
  accountEntryDraftScopeSchema,
  accountSelectionDeniedHeader,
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

export { accountSelectionDeniedHeader } from '@allrice/contracts';

export function readAccountEntryDraftScope(response: Response) {
  const value = response.headers.get(accountEntryDraftScopeHeader);
  if (!value) return;
  try {
    return accountEntryDraftScopeSchema.safeParse(JSON.parse(value)).data;
  } catch {
    return;
  }
}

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
