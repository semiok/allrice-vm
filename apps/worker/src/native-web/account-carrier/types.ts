import { type DEntryAccountDirectory } from '@allrice/contracts';
import {
  DataAccessError,
  type DEntryAccountPublicationSource,
} from '@allrice/database';
import type { OpenAccountNativeCarrier } from '../../d-entry/account-workbench-owner.js';
import type { createProductionStageAAccountControl } from '../production-account-control.js';

export const denied = () => new DataAccessError('authorization_denied');

export type AccountRoot = DEntryAccountDirectory['roots'][number];

export function rootSource(root: AccountRoot): DEntryAccountPublicationSource {
  return {
    employeeInstanceId: root.employeeInstanceId,
    threadId: root.threadId,
    nativeSessionId: root.nativeSessionId,
    nativeWorkspaceId: root.nativeWorkspaceId,
  };
}

export type OpenNativeDocument = ReturnType<
  typeof createProductionStageAAccountControl
>['openNativeDocument'];
export type NativeDocument = Awaited<ReturnType<OpenNativeDocument>>;
export type CarrierInput = Parameters<OpenAccountNativeCarrier>[0];
