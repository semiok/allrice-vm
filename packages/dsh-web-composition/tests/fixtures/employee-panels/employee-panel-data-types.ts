import type { WorkbenchDeliverable } from '../../../../contracts/src/index';
import type { EmployeePanelDataMethod } from '../../../../../apps/web/lib/chatflow/employee-panel-data';

export type PanelDataState =
  | 'list'
  | 'empty'
  | 'loading'
  | 'error'
  | 'denied'
  | 'unbound'
  | 'longname'
  | 'download-error';
export type PanelDataCall = {
  method: EmployeePanelDataMethod;
  input: unknown;
  aborted: boolean;
};

export interface PanelDataFixture {
  setState(value: PanelDataState): void;
  setKind(value: 'files' | 'materials'): void;
  mutateOriginal(): void;
  refusePreview(status: number, code?: string): void;
  withdrawOnMaterialRead(method: 'previewMaterial' | 'downloadMaterial'): void;
  losePublicationReply(): void;
  rejectNextPublication(status?: number): void;
  setReferenceExcerpt(value: string): void;
  setReferenceReadOnly(value: boolean): void;
  holdReferencePreparation(): void;
  finishReferencePreparation(): void;
  holdPreview(
    method:
      | 'listDeliverables'
      | 'previewDeliverable'
      | 'previewMaterial'
      | 'queryMaterials',
  ): void;
  finishPreview(): void;
  setLegacyPanel(enabled: boolean): void;
  openPublicationScope(hosted: boolean): void;
  hasMaterialPreview(): boolean;
  denyPublicationScope(): void;
  holdPublication(): void;
  finishPublication(): void;
  finishReceipt(): void;
  holdReceipt(): void;
  selectReceiptScope(employee: string, thread: string): void;
  selectReceiptViewer(viewer: string): void;
  evidence(): {
    calls: PanelDataCall[];
    used: unknown[];
    files: WorkbenchDeliverable[];
    copies: [string, string][];
    writes: [string, { sourceId: string; revisionId: string }][];
  };
}
export type ConvergenceMode =
  | 'publication'
  | 'snapshot'
  | 'idle'
  | 'files'
  | 'preview'
  | 'materials'
  | 'denied-both';

interface ConvergenceController {
  setMode(mode: ConvergenceMode): void;
  setActive(active: boolean): void;
  holdList(hold: boolean): void;
  holdDeepLink(hold: boolean): void;
  resolveHeldDeepLink(): void;
  rejectDeepLinkStatus(status: number | null): void;
  rejectDownloadStatus(status: number | null): void;
  holdMaterialPreview(hold: boolean): void;
  rejectHeldMaterialPreview(status: number): void;
  holdMaterialsList(hold: boolean): void;
  revision(): number;
  hold(action: 'download' | 'quote'): void;
  pending(action: 'download' | 'quote' | 'deep' | 'preview'): boolean;
  resolve(action: 'download' | 'quote'): void;
  previewFailure(status: number | null): void;
  delivered(): number;
  loginLost(): boolean;
  denyWorkspace(): void;
  seedDeliverableDetail(): Promise<void>;
  seedDeliverableList(): Promise<void>;
  hasDeliverableListCache(category: 'all' | 'artifact'): boolean;
  hasDeliverableDetailCache(): boolean;
  hasMaterialsListCache(): boolean;
  openedCount(): number;
  authStatuses(): number[];
  clientCallCount(): number;
  resetDoc(): void;
}

declare global {
  interface Window {
    __nativeDeliveryCache: {
      warm(): Promise<void>;
      snapshot(): {
        revision: number;
        pending: boolean;
        cached: boolean;
        aborted: boolean;
      };
    };
    __panelDataFixture: PanelDataFixture;
    __convergenceFixture: ConvergenceController;
  }
}
