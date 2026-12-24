import {
  accountEntryDraftScopeHeader,
  accountEntryDraftScopeSchema,
  accountSelectionDeniedHeader,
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

export function readAccountStartupDenial(
  response: Response,
  selection: {
    workspaceId: string;
    employeeInstanceId?: string;
    threadId?: string;
  },
) {
  const proof = readAccountEntryDraftScope(response);
  if (proof) return proof;
  const scope = response.headers.get(accountSelectionDeniedHeader);
  if (scope === 'account') return scope;
  if (scope === 'workspace') return { workspaceId: selection.workspaceId };
  if (
    selection.employeeInstanceId &&
    (scope === 'employee' || (scope === 'thread' && selection.threadId))
  )
    return {
      workspaceId: selection.workspaceId,
      employeeInstanceId: selection.employeeInstanceId,
      ...(scope === 'thread' && { threadId: selection.threadId }),
    };
}

export type AccountBootstrap = DEntryAccountBootstrap;
export type AccountDirectory = DEntryAccountDirectory;
