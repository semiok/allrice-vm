// Live panel props. presentation.tsx is a byte-pinned historical replay input.
import type { EmployeePanelsSnapshot } from '../../../src/employee-panels-port';
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client';
import {
  panelsEmployee,
  panelsViewer,
  panelsWorkspace,
  uid,
  type PanelsState,
} from './data';
import './presentation.css';

export const syntheticMainKey =
  'synthetic-employee-capability-main' as MainPanelId;

/** Pure synthetic props composition. Original component props remain the type
 * authority; this fixture does not reproduce ChatflowClient or BFF controllers. */
export function syntheticPanelSnapshot(
  scopeKey: string,
  state: PanelsState,
  event: (name: string) => void,
): EmployeePanelsSnapshot {
  const common = {
    ownerKey: scopeKey,
    workspaceId: panelsWorkspace,
    viewerId: panelsViewer,
    sessionId: uid(7),
    headers: {},
  };
  return {
    scopeKey,
    filesUnread: 5,
    materials: {
      ...common,
      onUpload: () => event('synthetic-upload-intent'),
      onManage: () => event('synthetic-material-management-intent'),
    },
    files: {
      ...common,
      refreshKey: state,
      currentEmployee: { id: panelsEmployee, name: 'Rice' },
      employees: [{ id: panelsEmployee, name: 'Rice' }],
      onOpen: () => event('synthetic-file-open-intent'),
      onRead: () => event('synthetic-files-read'),
      onPublish: () => event('synthetic-publication-intent'),
    },
  };
}
