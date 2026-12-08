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
declare global {
  interface Window {
    __panelDataFixture: PanelDataFixture;
  }
}
