import {
  DEntryProfileAddressSchema,
  DEntryProfileGraphSchema,
  DEntryProfileInjectionSchema,
  DEntryPageUnarySchema,
  DEntrySelectionInputSchema,
  type DEntrySelectionInput,
  DEntrySessionChangeRequestSchema,
} from './d-entry.ts';
import { EmployeeAccentColorSchema } from './employee-colors.ts';
import { UuidSchema } from './common.ts';
import { DEntryAccountWorkbenchRootSchema } from './d-entry-employee-session.ts';
import {
  DEntryDraftModelSchema,
  DEntryTaskQueueStateSchema,
  DEntryTaskSteerRequestSchema,
} from './d-entry-task-queue.ts';
import { z } from 'zod';

export const dEntryNewSessionTitle = '新建对话';

/** Shared by the account Host launch and released profile capture. General
 * workspace file operations are separate from conversation attachments. */
export const accountPreviewMaxBytes = 32 * 1024 * 1024;

export const accountNativeProfileRestrictions = Object.freeze([
  ...[
    'bash-sandbox',
    'workspace-changes',
    'file-reference-local',
    'office-to-pdf',
    'mcp-resources',
    'ui-settings-shell',
    'cordis-client-runner',
    'ui-cordis',
    'tool-subagent-control',
    'tool-subagent-list-agents',
  ].map((id) => Object.freeze({ id, disabled: true })),
  {
    insert: [
      { id: 'agent-team', name: '@deepseek-ai/dsh-experimental-agent-team' },
      {
        id: 'ui-agent-team',
        name: '@deepseek-ai/dsh-experimental-client-ui-agent-team',
      },
    ],
  },
]);

const employeeVersion = z.object({
  id: UuidSchema,
  manifest: z.object({
    name: z.string(),
    description: z.string().optional(),
    appearance: z
      .object({ accentColor: EmployeeAccentColorSchema.optional() })
      .optional(),
  }),
});

/** AllRice projection from the current account Host. Native IDs are outputs.
 * revision advances within one account document, including across reconnects. */
export const accountDirectorySchema = z.strictObject({
  revision: z.int().nonnegative(),
  workspace: z.strictObject({
    organizationId: UuidSchema,
    workspaceId: UuidSchema,
    viewerId: UuidSchema,
    writable: z.boolean().optional(),
    employees: z.array(
      z.object({
        id: UuidSchema,
        instanceId: UuidSchema,
        employeeId: UuidSchema,
        isDefault: z.boolean(),
        currentVersion: employeeVersion,
        versions: z.array(employeeVersion),
      }),
    ),
    sessions: z.array(
      z.object({
        id: UuidSchema,
        ownerId: UuidSchema,
        title: z.string(),
        employeeAssignmentId: UuidSchema,
        employeeInstanceId: UuidSchema.optional(),
        employeeVersionId: UuidSchema,
        visibility: z.literal('private'),
        updatedAt: z.string(),
        archivedAt: z.null(),
        pinnedAt: z.string().nullable().optional(),
        running: z.boolean().optional(),
        nativeTask: z
          .object({
            state: DEntryTaskQueueStateSchema,
            terminalTurn: z.int().nonnegative().optional(),
          })
          .optional(),
        teamSession: z.boolean().optional(),
        awaitingFirstPrompt: z.literal(true).optional(),
      }),
    ),
  }),
  roots: z.array(DEntryAccountWorkbenchRootSchema),
  nextCursor: z.string().min(1).nullable().optional(),
  // Same-revision refresh of already authorized roots. It does not advance pagination.
  taskStatusFor: z.array(z.string().min(1).max(512)).min(1).max(200).optional(),
});

export const accountThreadStartupSchema = DEntrySelectionInputSchema.extend({
  threadId: UuidSchema,
});

export const accountDraftStartupSchema = DEntrySelectionInputSchema.omit({
  threadId: true,
}).extend({ mode: z.literal('draft') });

/** Exact restores keep their original wire format. An employee-only startup
 * is admitted only as an explicit local draft. */
export const accountStartupSelectionSchema = z.union([
  accountThreadStartupSchema,
  accountDraftStartupSchema,
]);
export type AccountStartupSelection = z.infer<
  typeof accountStartupSelectionSchema
>;

export function accountStartupTarget(
  selection: AccountStartupSelection,
): DEntrySelectionInput {
  const { workspaceId, employeeInstanceId } = selection;
  return 'threadId' in selection
    ? { workspaceId, employeeInstanceId, threadId: selection.threadId }
    : { workspaceId, employeeInstanceId };
}

export const accountBootstrapSchema = z.strictObject({
  accountId: UuidSchema,
  vmId: UuidSchema,
  initial: accountStartupSelectionSchema,
  profile: DEntryProfileAddressSchema.pick({ manifestSha256: true }).extend({
    graph: DEntryProfileGraphSchema,
    injections: z.array(DEntryProfileInjectionSchema).min(1),
  }),
  directory: accountDirectorySchema,
});

/** An opt-in UI orders navigation across both the selection and plugin routes.
 * The Worker authenticates the login and owns the physical connection ID. */
export const accountNavigationSchema = z.strictObject({
  connectionId: UuidSchema,
  sequence: z.int().positive(),
});

export const accountSelectSchema = z.strictObject({
  accountId: UuidSchema,
  selection: DEntrySelectionInputSchema,
  operationId: UuidSchema.optional(),
  draft: z.literal(true).optional(),
  navigation: accountNavigationSchema.optional(),
});

export const accountSelectReceiptSchema = z.strictObject({
  threadId: UuidSchema,
  directory: accountDirectorySchema,
});

export const accountPortalDeadlineHeader =
  'x-allrice-account-portal-expires-at';

export const accountSocketQuerySchema = z.strictObject({
  accountId: UuidSchema,
  organizationId: UuidSchema,
  workspaceId: UuidSchema,
});

/** Web relay to Worker control frame after a verified browser Pong. */
export const accountBrowserPresencePing = 'allrice-account-browser-present';
export const accountBrowserPresenceMs = 60_000;
export const accountBrowserPresenceCheckMs = 5_000;

export const accountAttachmentUploadPath = 'api/session/uploadFileBinary';
export const accountAttachmentBinary = 'application/octet-stream';
export const accountAttachmentRequestIdHeader =
  'x-allrice-attachment-request-id';
export const accountAttachmentMaxBytes = 50 * 1024 * 1024;
export const accountAttachmentQuerySchema = z.strictObject({
  sessionId: z.string().min(1).max(256),
  name: z.string().max(255).optional(),
});

const accountUnaryMaxEnvelopeBytes = 1024 * 1024;
export const accountPromptImageBytes = 5 * 1024 * 1024;
// rc.2 puts raster images inline in this unary prompt envelope.
export const accountPromptMaxEnvelopeBytes = 8 * 1024 * 1024;

const inlineImagePrompt = z
  .object({
    type: z.literal('client-request'),
    method: z.literal('session/prompt'),
    payload: z
      .object({
        args: z
          .object({
            request: z
              .object({
                content: z.array(z.object({ type: z.string() }).passthrough()),
              })
              .passthrough(),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

export const accountAntCollabStateSchema = z.strictObject({
  enabled: z.boolean(),
  revision: z.int().nonnegative(),
  grantEpoch: z.uuid(),
});
export type AccountAntCollabState = z.infer<typeof accountAntCollabStateSchema>;

export const accountAntCollabRootProofSchema = z.base64url().length(43);
export const accountAntCollabViewStateSchema =
  accountAntCollabStateSchema.extend({
    rootProof: accountAntCollabRootProofSchema,
  });
export type AccountAntCollabViewState = z.infer<
  typeof accountAntCollabViewStateSchema
>;

export const accountAntCollabEndpointSchema = z.enum([
  'allrice-ant-collab/read',
  'allrice-ant-collab/set',
]);

export const accountModelSelectionRevisionHeader =
  'x-allrice-model-selection-revision';

export const accountDraftModelCatalogEndpoint = 'allrice-draft/model-catalog';
export const accountDraftModelCatalogInput = z.strictObject({
  workspaceId: UuidSchema,
  employeeInstanceId: UuidSchema,
  employeeVersionId: UuidSchema,
});
const accountDraftModel = z.strictObject({
  label: z.string().min(1),
  provider: z.enum(['openai-codex', 'openai']),
  model: z.string().min(1),
  reasoningEffort: z.string().min(1),
});
export const accountDraftModelCatalogResult = z.strictObject({
  options: z.array(accountDraftModel),
  current: accountDraftModel.nullable(),
});
export type AccountDraftModelCatalogInput = z.infer<
  typeof accountDraftModelCatalogInput
>;
export type AccountDraftModelCatalog = z.infer<
  typeof accountDraftModelCatalogResult
>;

export const accountRpcEndpointSchema = z.union([
  accountAntCollabEndpointSchema,
  z.literal(accountDraftModelCatalogEndpoint),
  DEntryPageUnarySchema,
]);

export const accountPromptPendingSchema = z.strictObject({
  taskId: UuidSchema.optional(),
  requestId: z.string().min(1).max(256),
});

export const accountRpcSchema = z
  .strictObject({
    accountId: UuidSchema,
    endpoint: accountRpcEndpointSchema,
    teamThreadId: UuidSchema.optional(),
    promptReceipt: z.strictObject({ taskId: UuidSchema.optional() }).optional(),
    draftTeam: accountAntCollabStateSchema.optional(),
    draftModel: DEntryDraftModelSchema.optional(),
    envelope: z.string().max(accountPromptMaxEnvelopeBytes),
  })
  .refine(
    ({ endpoint, promptReceipt }) =>
      promptReceipt === undefined || endpoint === 'session/prompt',
  )
  .refine(
    ({ endpoint, promptReceipt, draftTeam, draftModel }) =>
      (draftTeam === undefined && draftModel === undefined) ||
      (endpoint === 'session/prompt' && !promptReceipt),
  )
  .refine(
    ({ endpoint, teamThreadId }) =>
      teamThreadId === undefined ||
      endpoint === 'session/page' ||
      endpoint === 'session/attachment' ||
      endpoint === 'session/cancel',
  )
  .refine(({ endpoint, envelope }) => {
    const utf8 = new TextEncoder();
    const bytes = utf8.encode(envelope).byteLength;
    if (bytes <= accountUnaryMaxEnvelopeBytes) return true;
    if (endpoint !== 'session/prompt' || bytes > accountPromptMaxEnvelopeBytes)
      return false;
    let request: unknown;
    try {
      request = JSON.parse(envelope);
    } catch {
      return false;
    }
    const checked = inlineImagePrompt.safeParse(request);
    if (!checked.success) return false;
    let imageEncoding = 0;
    for (const part of checked.data.payload.args.request.content) {
      if (part.type !== 'image') continue;
      if (typeof part.data !== 'string') return false;
      // Leave room for wire metadata, but keep the original budget on
      // everything other than the native data field.
      imageEncoding += part.data.length;
    }
    return (
      imageEncoding > 0 &&
      imageEncoding <= Math.ceil((accountPromptImageBytes * 4) / 3) + 40 &&
      bytes - imageEncoding <= accountUnaryMaxEnvelopeBytes
    );
  });

export const accountStatusSchema = accountSocketQuerySchema
  .omit({
    organizationId: true,
  })
  .extend({ cursor: z.string().min(1).optional() });

export const accountSessionChangeSchema =
  DEntrySessionChangeRequestSchema.extend({
    accountId: UuidSchema,
  });

export const accountSteerQueuedSchema = DEntryTaskSteerRequestSchema;

export const accountBundleSchema = z.strictObject({
  accountId: UuidSchema,
  reference: z.string().startsWith('plugins/').max(16384),
  revision: z.string().min(1).max(160),
});

export const accountMuxSeatStream = 'allrice-account-mux-seats-v1';
export const accountMuxStreamLimit = 64;

/** In-band account projection on the single authenticated native WS. The
 * browser consumes these frames before passing rc.2 frames to DSH. */
export const accountFramePrefix = 'allrice-account-v1 ';
export const accountFrameSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('directory'),
    directory: accountDirectorySchema,
    brandMediaConnectionId: UuidSchema.optional(),
    hostGeneration: UuidSchema.optional(),
  }),
  z.strictObject({ type: z.literal('revoked') }),
]);

export type DEntryAccountBootstrap = z.infer<typeof accountBootstrapSchema>;
export const accountPreparationRequest = z.strictObject({
  selection: accountStartupSelectionSchema,
  retry: z.literal(true).optional(),
});
export const accountPreparationResult = z.strictObject({
  state: z.enum(['preparing', 'ready', 'failed']),
});
export const accountFirstEntryRequest = z.strictObject({
  workspaceId: UuidSchema,
  phase: z.enum(['prepare', 'create']),
  retry: z.literal(true).optional(),
  proofId: UuidSchema.optional(),
});
export const accountFirstEntryResult = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.enum(['preparing', 'existing', 'failed']),
  }),
  z.strictObject({
    state: z.literal('ready'),
    proofId: UuidSchema,
  }),
  z.strictObject({
    state: z.literal('created'),
    selection: accountDraftStartupSchema,
  }),
]);
export type DEntryAccountDirectory = z.infer<typeof accountDirectorySchema>;
