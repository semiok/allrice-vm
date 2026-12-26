import type { ComponentProps } from 'react';
import type {
  DEntryPromptReceipt,
  EmployeeAccentColor,
  WorkbenchDeliverable,
} from '@allrice/contracts';
import type { SessionIdOf } from '@deepseek-ai/dsh-client-ui-slots';
import type { EnterpriseMaterialsPanel } from '../../../apps/web/app/chatflow/enterprise-materials-panel';
import type { WorkbenchFilesPanel } from '../../../apps/web/app/chatflow/workbench-files-panel';

import type { ReferencePublicationScope } from '../../../apps/web/app/chatflow/reference-publication-dialog';

type Materials = ComponentProps<typeof EnterpriseMaterialsPanel>;
type Files = ComponentProps<typeof WorkbenchFilesPanel>;

/** Existing server-authorized selection/revision; never a filesystem path. */
export type EmployeePanelsReference =
  Parameters<Materials['onUse']>[0] | Parameters<Files['onUse']>[0];

/** UI props only. Business schemas, requests, permissions and writes retain
 * their original owners. The capability owner composes the real sections. */
export interface EmployeePanelsSnapshot {
  readonly loginSessionId?: string;
  /** Changes when the authenticated UI target or authority revision changes.
   * This is a lifecycle key, never an authorization assertion. */
  readonly scopeKey: string;
  /** Stable across presentation-only snapshots of this admitted root. */
  readonly dataAuthority?: AbortSignal;
  readonly onBrowserOpenReceipt?: (receipt: DEntryPromptReceipt) => void;
  /** Existing files-unread semantics. null means unknown, not successful zero. */
  readonly filesUnread: number | null;
  /** Presentation updates may arrive while the authenticated data owner is held. */
  readonly filesUnreadSource?: {
    getSnapshot(): number | null;
    subscribe(listener: () => void): () => void;
  };
  readonly publicationManagement?: ReferencePublicationScope;
  readonly employeeColors?: Record<string, EmployeeAccentColor | undefined>;
  readonly materials: Omit<Materials, 'active' | 'onUse'>;
  readonly files: Omit<Files, 'active' | 'onUse'>;
  readonly filePreview?: {
    readonly objectId: string;
    readonly resolvedPreviewFile?: {
      fileName: string;
      mediaType: string;
      sizeBytes?: number;
    };
    readonly resolvedPreviewRevision?: number;
    readonly initialDeliverable?: WorkbenchDeliverable;
    readonly initialDeliverableDenialRevision?: number;
    onAccessDenied?(): void;
    close(): void;
  };
}

export interface EmployeePanelsPort {
  /** Stable snapshot identity until the owner publishes a change. null means
   * unavailable; there is no fixture/default empty-success snapshot. */
  getSnapshot(sessionId: SessionIdOf): EmployeePanelsSnapshot | null;
  subscribe(sessionId: SessionIdOf, listener: () => void): () => void;
  /** Actual scoped native-reference insertion bridge. true means the native
   * input accepted this precise selection; false/throw is failure. The owner
   * supplies current Session/span guards and submit-time reference resolution.
   * This callback does not grant resource access or prove model consumption. */
  useReference?: (request: {
    sessionId: SessionIdOf;
    scopeKey: string;
    reference: EmployeePanelsReference;
    signal: AbortSignal;
  }) => boolean;
}

export interface EmployeePanelsBinding {
  readonly port: EmployeePanelsPort;
  readonly signal: AbortSignal;
  /** Document-level feature switch. The sidebar API still enforces authority. */
  readonly sidebarBrowserEnabled?: boolean;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    allriceEmployeePanels: EmployeePanelsBinding;
  }
}
