import {
  DEntryProfileAddressSchema,
  DEntryProfileGraphSchema,
  DEntryProfileInjectionSchema,
  DEntryPageUnarySchema,
  DEntrySelectionInputSchema,
  DEntryThreadSelectionInputSchema,
  type DEntrySelectionInput,
  DEntrySessionChangeRequestSchema,
} from './d-entry.ts';
import { EmployeeAccentColorSchema } from './employee-colors.ts';
import { UuidSchema } from './common.ts';
import { AppearanceSchema } from './user-preferences.ts';
import { ImageMediaTypeSchema } from './storage.ts';
import { DEntryAccountWorkbenchRootSchema } from './d-entry-employee-session.ts';
import {
  DEntryDraftModelSchema,
  DEntryDraftSkillsSchema,
  DEntryTaskQueueStateSchema,
  DEntryTaskSteerRequestSchema,
} from './d-entry-task-queue.ts';
import { z } from 'zod';
import {
  dEntryDraftCatalogEndpoint,
  dEntryTeamAccessEndpoint,
} from './d-entry-endpoint-metadata.ts';

export const dEntryNewSessionTitle = '新建对话';

/** Shared by the account Host launch and released profile capture. General
 * workspace file operations are separate from conversation attachments. */
export const accountPreviewMaxBytes = 32 * 1024 * 1024;

export const accountNativeProfileRestrictions = Object.freeze([
  ...[
    'bash-sandbox',
    'workspace-changes',
    'file-reference-local',
    'session-reference',
    'office-kit',
    'mcp-resources',
    'web-search-deepseek',
    'web-deepseek-api',
    'web-fetch-http',
    'ui-settings-shell',
    'cordis-client-runner',
    'ui-cordis',
    'tool-subagent-control',
  ].map((id) => Object.freeze({ id, disabled: true })),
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
    materialsScienceEnabled: z.boolean().optional(),
    employeeOrderRevision: z.int().nonnegative().optional(),
    employees: z.array(
      z.object({
        id: UuidSchema,
        instanceId: UuidSchema,
        employeeId: UuidSchema,
        isDefault: z.boolean(),
        canRename: z.boolean().optional(),
        canArchive: z.boolean().optional(),
        workCount: z.int().nonnegative().optional(),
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

export const accountThreadStartupSchema = DEntryThreadSelectionInputSchema;

export const accountDraftStartupSchema = DEntrySelectionInputSchema.omit({
  threadId: true,
}).extend({ mode: z.literal('draft') });

/** Exact restores keep their original wire format. An employee-only startup
 * carries an admitted new-session intent before the native root is known. */
export const accountStartupSelectionSchema = z.union([
  accountThreadStartupSchema,
  accountDraftStartupSchema,
]);
export type AccountStartupSelection = z.infer<
  typeof accountStartupSelectionSchema
>;

// The Web HTTP server owns this request header. Proxy uses it after Next
// has normalized the incoming URL and stripped its Flight request metadata.
export const accountDocumentRoutingHeader = 'x-allrice-account-document-route';
export const accountEntrySessionHeader = 'x-allrice-entry-session-id';
export const loginLandingSessionParam = '__allrice_login';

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
  connectionId: DEntrySelectionInputSchema.shape.workspaceId,
  sequence: z.int().positive(),
});

const accountAddressId = DEntrySelectionInputSchema.shape.workspaceId;

export const accountSelectSchema = z.strictObject({
  accountId: accountAddressId,
  selection: DEntrySelectionInputSchema,
  operationId: DEntrySelectionInputSchema.shape.threadId,
  draft: z.literal(true).optional(),
  navigation: accountNavigationSchema.optional(),
});

// The Guest confirms the exact membership of a freshly allocated blank.
export const accountNativeDraftCatalogSchema = z.strictObject({
  session: z.strictObject({
    sessionId: z.string().min(1).max(256),
    updatedAt: z.number().nonnegative(),
    agentAvailable: z.literal(true),
    blank: z.literal(true),
    running: z.literal(false),
  }),
  workspace: z.strictObject({
    workspaceId: z.string().min(1).max(256),
    path: z.string(),
    title: z.string(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  }),
});
export type AccountNativeDraftCatalog = z.infer<
  typeof accountNativeDraftCatalogSchema
>;

export const accountSelectReceiptSchema = z
  .strictObject({
    threadId: UuidSchema,
    directory: accountDirectorySchema,
    nativeDraft: accountNativeDraftCatalogSchema.optional(),
  })
  .refine(
    ({ threadId, directory, nativeDraft }) =>
      !nativeDraft ||
      (directory.roots.some(
        (root) =>
          root.threadId === threadId &&
          root.nativeSessionId === nativeDraft.session.sessionId &&
          root.nativeWorkspaceId === nativeDraft.workspace.workspaceId,
      ) &&
        directory.workspace.sessions.some(
          (row) => row.id === threadId && row.awaitingFirstPrompt === true,
        )),
  );

export const accountPortalDeadlineHeader =
  'x-allrice-account-portal-expires-at';

export const accountSocketQuerySchema = z.strictObject({
  accountId: accountAddressId,
  organizationId: UuidSchema,
  workspaceId: DEntrySelectionInputSchema.shape.workspaceId,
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
  mediaType: ImageMediaTypeSchema.optional(),
});
export type AccountAttachmentQuery = z.infer<
  typeof accountAttachmentQuerySchema
>;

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

export const accountTeamAccessEndpoint = dEntryTeamAccessEndpoint;
export const accountTeamAccessSchema = z.strictObject({
  epoch: z.uuid().nullable(),
});
export type AccountTeamAccess = z.infer<typeof accountTeamAccessSchema>;

export const accountModelSelectionRevisionHeader =
  'x-allrice-model-selection-revision';

export const accountDraftModelCatalogEndpoint = dEntryDraftCatalogEndpoint;
export const accountDraftModelCatalogInput = z.strictObject({
  workspaceId: DEntrySelectionInputSchema.shape.workspaceId,
  employeeInstanceId: DEntrySelectionInputSchema.shape.employeeInstanceId,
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
  z.literal(accountTeamAccessEndpoint),
  z.literal(accountDraftModelCatalogEndpoint),
  DEntryPageUnarySchema,
]);

function setSetting<Path extends string, Value extends z.ZodType>(
  path: Path,
  value: Value,
) {
  return z.strictObject({
    op: z.literal('set'),
    path: z.tuple([z.literal(path)]),
    value,
  });
}

// The three roles and ranges are defined by the pinned DSH theme runtime.
const fontSizeSetting = z.union([
  setSetting('fontSize', z.int().min(10).max(22)),
  setSetting('codeFontSize', z.int().min(10).max(16)),
  setSetting('terminalFontSize', z.int().min(10).max(20)),
]);
const fontFamilies = z
  .string()
  .max(512)
  .refine(
    (value) =>
      value === '' ||
      value
        .split(', ')
        .every((name) =>
          /^(?:"[^"'\\<>\p{Cc},]+"|-?[a-z]+(?:-[a-z]+)*)$/iu.test(name),
        ),
  );
const themeSettingChange = z.union([
  setSetting('preference', AppearanceSchema),
  fontSizeSetting,
  setSetting('textFontFamily', fontFamilies),
  setSetting('codeFontFamily', fontFamilies),
  setSetting('terminalFontFamily', fontFamilies),
]);

export const accountPresentationMutationArgs = z.discriminatedUnion('ns', [
  z.strictObject({
    ns: z.literal('ui-theme'),
    ops: z.union([
      z.tuple([themeSettingChange]),
      // DSH's font-size shortcut can change the three roles in one write.
      z
        .array(fontSizeSetting)
        .min(2)
        .max(3)
        .refine(
          (ops) => new Set(ops.map(({ path }) => path[0])).size === ops.length,
        ),
    ]),
    expectedRevision: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    ns: z.literal('ui-chat'),
    ops: z.tuple([
      z.union([
        setSetting('performanceUsage', z.enum(['compact', 'detailed'])),
        setSetting(
          'transcriptView',
          z.enum(['compact', 'standard', 'detailed', 'verbose']),
        ),
        setSetting('collapseTiming', z.enum(['completion', 'next-input'])),
      ]),
    ]),
    expectedRevision: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    ns: z.literal('ui-conversation'),
    ops: z.tuple([setSetting('busyEnter', z.literal('queue'))]),
    expectedRevision: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    ns: z.literal('ui-settings'),
    ops: z.tuple([setSetting('enabled', z.boolean())]),
    expectedRevision: z.number().int().nonnegative().optional(),
  }),
]);

type ProfileGraph = z.infer<typeof DEntryProfileGraphSchema>;

const nativePresentationNamespaces: Readonly<Record<string, string>> = {
  '@deepseek-ai/dsh-client-ui-theme': 'ui-theme',
  '@deepseek-ai/dsh-client-ui-chat': 'ui-chat',
  '@deepseek-ai/dsh-client-ui-conversation': 'ui-conversation',
  '@deepseek-ai/dsh-client-ui-settings': 'ui-settings',
};

/** Retain every code, routing, and configuration value outside the admitted
 * presentation fields. Retained steer may be read; the Page only writes queue. */
export function dEntryProfileArtifactEntry(
  entry: ProfileGraph['entries'][number],
): ProfileGraph['entries'][number] {
  if (!entry.config || !Object.hasOwn(nativePresentationNamespaces, entry.id)) {
    return entry;
  }
  const { config, ...metadata } = entry;
  const ns = nativePresentationNamespaces[entry.id];
  const artifactConfig = Object.fromEntries(
    Object.entries(config).filter(
      ([field, value]) =>
        !(
          ns === 'ui-conversation' &&
          field === 'busyEnter' &&
          value === 'steer'
        ) &&
        !accountPresentationMutationArgs.safeParse({
          ns,
          ops: [{ op: 'set', path: [field], value }],
        }).success,
    ),
  );
  return Object.keys(artifactConfig).length
    ? { ...metadata, config: artifactConfig }
    : metadata;
}

export function dEntryProfileArtifactGraph({
  entries,
  release,
  batches,
}: ProfileGraph) {
  return { entries: entries.map(dEntryProfileArtifactEntry), release, batches };
}

export const accountPromptPendingSchema = z.strictObject({
  taskId: UuidSchema.optional(),
  requestId: z.string().min(1).max(256),
});

export const accountRpcSchema = z
  .strictObject({
    accountId: accountAddressId,
    endpoint: accountRpcEndpointSchema,
    teamThreadId: DEntrySelectionInputSchema.shape.threadId,
    promptReceipt: z.strictObject({ taskId: UuidSchema.optional() }).optional(),
    draftModel: DEntryDraftModelSchema.optional(),
    draftSkills: DEntryDraftSkillsSchema.optional(),
    envelope: z.string().max(accountPromptMaxEnvelopeBytes),
  })
  .refine(
    ({ endpoint, promptReceipt }) =>
      promptReceipt === undefined || endpoint === 'session/prompt',
  )
  .refine(
    ({ endpoint, promptReceipt, draftModel, draftSkills }) =>
      (draftModel === undefined && draftSkills === undefined) ||
      (endpoint === 'session/prompt' && !promptReceipt),
  )
  .refine(
    ({ endpoint, teamThreadId }) =>
      teamThreadId === undefined ||
      endpoint === 'session/events' ||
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
    accountId: accountAddressId,
  });

export const accountSteerQueuedSchema = DEntryTaskSteerRequestSchema.extend({
  accountId: accountAddressId,
  threadId: DEntryThreadSelectionInputSchema.shape.threadId,
});

export const accountBundleSchema = z.strictObject({
  accountId: accountAddressId,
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
  z.object({ type: z.literal('revoked') }),
]);

const accountAccessRevocationFrame = z.strictObject({
  type: z.literal('item'),
  streamId: z.string().min(1).max(256),
  value: z.strictObject({
    type: z.literal('remove'),
    resource: z.strictObject({
      kind: z.literal('session'),
      id: z.string().min(1).max(256),
    }),
  }),
});

/** Only source-free access revocations can share one publication across batches. */
export function isAccountAccessRevocationBatch(
  frames: readonly string[],
  streamId: string | undefined,
) {
  return (
    Boolean(streamId) &&
    frames.every((frame) => {
      try {
        const parsed = accountAccessRevocationFrame.safeParse(
          JSON.parse(frame),
        );
        return parsed.success && parsed.data.streamId === streamId;
      } catch {
        return false;
      }
    })
  );
}

const accountAccessUpsertFrame = accountAccessRevocationFrame.extend({
  value: z.strictObject({
    type: z.literal('upsert'),
    grant: z.strictObject({
      resource: accountAccessRevocationFrame.shape.value.shape.resource,
      actions: z.array(z.string()),
    }),
  }),
});

export function isAccountAccessRestorationBatch(
  frames: readonly string[],
  streamId: string | undefined,
  sources: readonly { nativeSessionId?: string; threadId?: string }[],
) {
  if (!streamId || !frames.length || frames.length !== sources.length)
    return false;
  const authorized = new Set<string>();
  for (const { nativeSessionId, threadId } of sources) {
    if (!nativeSessionId || !threadId) return false;
    authorized.add(nativeSessionId);
  }
  return (
    authorized.size === frames.length &&
    frames.every((frame) => {
      try {
        const parsed = accountAccessUpsertFrame.safeParse(JSON.parse(frame));
        return (
          parsed.success &&
          parsed.data.streamId === streamId &&
          authorized.delete(parsed.data.value.grant.resource.id)
        );
      } catch {
        return false;
      }
    })
  );
}

export type DEntryAccountBootstrap = z.infer<typeof accountBootstrapSchema>;
export const accountPreparationRequest = z.strictObject({
  selection: accountStartupSelectionSchema,
  retry: z.literal(true).optional(),
});
export const accountPreparationResult = z.strictObject({
  state: z.enum(['preparing', 'ready', 'failed']),
});
export const accountFirstEntryRequest = z.strictObject({
  workspaceId: DEntrySelectionInputSchema.shape.workspaceId,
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
