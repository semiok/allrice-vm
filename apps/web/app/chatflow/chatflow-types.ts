import type { DEntryTaskQueueState } from '@allrice/contracts';
import type { ModelFailureCategory } from '@allrice/contracts';
import type {
  McpFailureKind,
  EmployeeInstance,
  ChatMessageSource,
} from '@allrice/contracts';
import type {
  ChatFlowEventEnvelope,
  SaasCapabilityManifest,
  UserQuestionAnswerSubmission,
  ReviewContinuationInput,
  ChangesetActionInput,
  UserPreferences,
  EmployeeAccentColor,
  SessionReference,
  ReferenceSelection,
  ChatCitation,
  CompanyRunSnapshot,
  WorkMethod,
  BridgeReadinessCapability,
  BridgeReadinessState,
  BridgePreparationProgress,
  TaskSuggestionDisplay,
} from '@allrice/contracts';

import type { EmployeeProfileDetailsData } from './employee-profile-details';

export type Visibility = 'private' | 'workspace' | 'organization';

export interface Session {
  ownerId?: string;
  id: string;
  title: string;
  employeeAssignmentId: string;
  employeeInstanceId?: string;
  employeeVersionId: string;
  visibility: Visibility;
  updatedAt: string;
  archivedAt: string | null;
  pinnedAt?: string | null;
  employeeName?: string;
  employeeAccentColor?: EmployeeAccentColor;
  running?: boolean;
  teamSession?: boolean;
  awaitingFirstPrompt?: true;
  activeRunIds?: string[];
  pendingInteraction?: 'approval' | 'plan-review' | 'question';
  nativeTask?: { state: DEntryTaskQueueState; terminalTurn?: number };
  completed?: boolean;
  readingUnread?: boolean;
  completionOutcome?: 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  runningSubagentCount?: number;
}
export type SessionActivity = Pick<
  Session,
  'id' | 'running' | 'activeRunIds' | 'pendingInteraction'
>;

export interface EmployeeVersion {
  id: string;
  taskSuggestions?: TaskSuggestionDisplay[];
  manifest: {
    name: string;
    schemaVersion?: number;
    key?: string;
    isDefaultRice?: boolean;
    description?: string;
    appearance?: { accentColor?: EmployeeAccentColor };
    runtimePolicy?: {
      harness: 'codex' | 'dsh';
      provider?: string;
      model?: string;
    };
    provider?: { provider: string };
    capabilityBindings?: { toolNames: string[] };
  };
}

export interface Employee {
  id: string;
  instanceId?: string;
  instances?: EmployeeInstance[];
  employeeId: string;
  employeeKey?: string;
  isDefault: boolean;
  canRename?: boolean;
  canArchive?: boolean;
  workCount?: number;
  currentVersion: EmployeeVersion;
  versions: EmployeeVersion[];
}

export interface EmployeeProfile extends EmployeeProfileDetailsData {
  assignmentId: string;
  employeeId: string;
}

export interface Workspace {
  /** Authenticated viewer only; used to isolate local UI preferences. */
  viewerId?: string | null;
  loginSessionId?: string | null;
  preferences?: UserPreferences;
  employeeOrderRevision?: number;
  materialsScienceEnabled?: boolean;
  writable?: boolean;
  organizationId: string;
  workspaceId: string;
  employees: Employee[];
  employeeProfiles: EmployeeProfile[];
  sessions: Session[];
  sessionModels: Array<{
    sessionId: string;
    harness: 'dsh';
    provider: string;
    model: string;
    reasoningEffort: string;
  }>;
  canAdminister: boolean;
}

export interface Message {
  automationTaskIds?: string[];
  source?: ChatMessageSource;
  steering?: {
    runId: string | null;
    turnId: string;
    generation: number;
    status: 'pending' | 'adopted' | 'rejected' | 'unknown';
    sequence: number | null;
  };
  answerStatus?: 'pending' | 'adopted' | 'rejected' | 'unknown';
  applicationFailure?: McpFailureKind;
  workMethods?: WorkMethod[];
  id: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: {
    companyAssets?: CompanyRunSnapshot;
    referenceSelections?: ReferenceSelection[];
    citations?: ChatCitation[];
    sessionReferences?: SessionReference[];
    budgetWarning?:
      'MODEL_OUTPUT_BUDGET_EXCEEDED' | 'MODEL_TOTAL_TOKEN_BUDGET_EXCEEDED';
    modelFailureCategory?: ModelFailureCategory;
    text: string;
    interaction?:
      | {
          type: 'user_question_answer';
          answer: UserQuestionAnswerSubmission;
        }
      | { type: 'review_response'; review: ReviewContinuationInput }
      | { type: 'changeset_request'; action: ChangesetActionInput };
  };
  status: 'pending' | 'completed' | 'failed';
  errorCode?: string | null;
  runId: string | null;
  createdAt: string;
  attachments?: Attachment[];
}

export interface QueuedMessage {
  source?: ChatMessageSource;
  referenceSelections?: ReferenceSelection[];
  companyAssets?: CompanyRunSnapshot;
  sessionReferences?: SessionReference[];
  id: string;
  runId: string;
  text: string;
  attachments?: Attachment[];
  createdAt: string;
}

export interface History {
  queuedMessages?: QueuedMessage[];
  session: Session;
  messages: Message[];
  contextStatus: {
    percentage: number;
    pressureTokens: number;
    thresholdTokens: number;
    compactionDue: boolean;
  };
  nativeContextStatus: {
    source: 'dsh';
    usedTokens: number;
    contextWindowTokens: number;
    percentage: number;
    asOfSeq: number | null;
    observedAt: string | null;
  } | null;
}

export interface Attachment {
  id: string;
  fileName: string;
  mediaType: string;
  sizeBytes: number;
  previewUrl?: string;
  width?: number;
  height?: number;
}

export interface PendingAttachment extends Attachment {
  persistedId: string | null;
  status: 'draft' | 'uploading' | 'ready' | 'failed';
  visibility: Visibility;
  file?: File;
  error?: string;
}

export interface WorkspaceFile extends Attachment {
  visibility: Visibility;
  ownedByMe: boolean;
  category: 'uploads' | 'exports';
  deliverableVersion: number | null;
}

export interface BridgeDevice {
  id: string;
  name: string;
  platform: 'macos-arm64' | 'macos-x64';
  clientVersion?: string | null;
  preparation?: BridgePreparationProgress[];
  status: 'online' | 'offline' | 'revoked';
  lastSeenAt: string | null;
  readiness?: Array<{
    capability: BridgeReadinessCapability;
    state: BridgeReadinessState;
    reason: string;
    missing: string[];
    versions: Record<string, string>;
    observedAt: string | null;
  }>;
  folderGrants: Array<{
    id: string;
    label: string;
  }>;
}

export interface RunView {
  runId: string;
  status: 'connecting' | 'running' | 'completed' | 'failed' | 'canceled';
  cursor: string | null;
  reconnects: number;
  connectionError?: string;
  events: ChatFlowEventEnvelope[];
}

export interface RunTrace {
  status: 'loading' | 'loaded' | 'failed';
  events: ChatFlowEventEnvelope[];
}

export interface WorkspaceResponse {
  workspace: Workspace;
}

export interface CapabilityResponse {
  capabilities: SaasCapabilityManifest;
}

export type EmployeeSessionGroup = {
  employeeAssignmentId: string;
  employeeInstanceId?: string;
  employeeName: string;
  accentColor?: EmployeeAccentColor;
  count: number;
};
