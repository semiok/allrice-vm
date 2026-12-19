import { createFixtureSession } from '../../test/native-session.fixture.js';
import { executeNativeTool } from '../../test/native-tool-call.fixture.js';
import type * as Contracts from '@allrice/contracts';
import type { createGuestTurnContext } from './account-capabilities/turn-context.js';
import {
  lockAccountTeamDelegationSender,
  readAccountDelegationStatuses,
} from './account-host/delegation.js';
import {
  readAccountTaskModelSelection,
  recordAccountTaskModelSelection,
} from './account-model-selection.js';
import {
  lockTeamTaskEmployee,
  readTeamTaskEmployeeVersion,
  readTeamTaskPluginGrant,
  readDEntryTeamAccess,
  readDEntryTeamEpoch,
  TeamTaskPluginConflict,
  withTeamTaskEmployeeMutation,
  withTeamTaskEmployeeReadback,
} from '@allrice/database/team-task-plugin';
import { changeTeamTaskPlugin } from '../../../../packages/database/src/team-task-plugin.fixture.ts';
import { createEmployeeAdministrationFixture } from '../../../../packages/database/src/employee-administration.fixture.ts';
import { changeAdminTenantEmployee } from '../../../../packages/database/src/tenant-employees.ts';
import {
  changeSubagentPlugin,
  readSubagentPlugin,
} from '@allrice/database/subagent-plugin';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { EventEmitter, once } from 'node:events';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  type ClientRequest,
  createServer,
  IncomingMessage,
  ServerResponse,
} from 'node:http';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { Socket, type AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { performance as nodePerformance } from 'node:perf_hooks';
import { addAbortSignal, Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer, type ClientOptions } from 'ws';
import { z } from 'zod';
import type {
  BrandMediaAiInput,
  BrandMediaAiOutput,
  DEntryEmployeeSessionBinding,
  DEntryGoalCloseReceipt,
  DEntryGoalMutationReceipt,
  DEntryGoalRoundReceipt,
  ExecutionContext,
} from '@allrice/contracts';
import {
  accountTeamAccessEndpoint,
  BrandMediaAiTicketSchema,
  D_ENTRY_DEFAULT_ACTIVE_TASK_LIMIT,
  DSH_INSTALLED_DISTRIBUTION,
  brandMediaAiTool,
  brandMediaRelease,
  DEntryGoalMutationSchema,
  DEntryGoalScopeSchema,
  dEntryAdmittedTeamIntentKey,
  employeeSkillAuthorRef,
  employeeSkillAuthorTool,
  encodeEmployeeFileMention,
  encodeReferenceShortId,
  MATERIALS_SCIENCE_PACK_ID,
  MATERIALS_SCIENCE_PACK_VERSION,
  MATERIALS_SCIENCE_PACK_RELEASE_DIGEST,
  projectDEntryModelHistory,
  type DEntryModelDisclosure,
  type DEntryModelFollowCursor,
  vocationalManagedTools,
} from '@allrice/contracts';
import {
  addEmployeeInstanceModule,
  assertBrandMediaAiTicket,
  assertDEntryAccountHostWriter,
  authenticateSession,
  closeDEntryAuthorityFeeds,
  commandBrandMediaUser,
  readAccountBrandMediaGrant,
  readAccountBrandMediaTool,
  authorizeAccountBrandMediaHistory,
  readBrandMedia,
  readBrandMediaAiRuns,
  readArtifact,
  listWorkbenchArtifacts,
  readWorkbenchFile,
  listWorkspaceFiles,
  cancelBrandMediaAiRun,
  brandMediaAiThread,
  changeReferencePublication,
  createChatSession,
  createDEntryAccountHostStore,
  DEntryDraftPromptConflict,
  createDEntryCutoverGateStore,
  findExistingDEntryAccountThread,
  inspectDEntryNativeSessions,
  inspectUnconfirmedDEntryRoots,
  listChatSessions,
  listDEntryNativeRunCandidates,
  lockDEntryAccountModelSelection,
  openDEntryAccountThread,
  requireDEntryAccountStartupIdentity,
  readPersonAutomationRoster,
  pinDEntryEmployeeSession,
  publishDEntryNativeRunTerminal,
  publishReference,
  readDEntryAccountDirectory,
  readDEntryDelegationRoots,
  readDEntryDelegationTeam,
  readDEntryBacklogWakeBatch,
  readDEntryTeamReturns,
  readDEntryAccountModelPool,
  requireEmployeePanelsAccess,
  setMeIndustryPackEmployees,
  readPlatformModelSettings,
  readDEntrySessionArchivePage,
  manageOfficialVocationalSkill,
  requireDEntryAccountSessionChangeRoot,
  recordDEntryBusinessRunOrigin,
  withDEntryBusinessAuthority,
  createDEntryTaskQueue,
  createEmployeeInstance,
  createSession,
  DataAccessError,
  DEntryA2WriteFrozenError,
  DEntryAccountHostLeaseBusy,
  DEntryDelegationIssuerRevoked,
  dEntryGoalRunId,
  dEntryReleasePolicyKey,
  dEntryDelegationDeliveryIds,
  ensureGeneralEmployeeInstance,
  finishDEntryA2Write,
  recordDEntryA2Write,
  revokeSession,
  saveDEntryAccountModelSelection,
  subscribeDEntryTaskWakeups,
  withDEntryAccountModelPoolDispatch,
  withDEntryAccountFirstModelDispatch,
  writeDEntryAccountSessionMetadata,
  type DEntryTaskClaim,
  type DEntryTaskNativeAcceptance,
  type DEntryGoalActivation,
  type DEntryTaskHostAuthority,
  type DEntryTaskExecutionTransition,
} from '@allrice/database';
import {
  accountRootModelRoutingProof,
  createModelGateway,
  createNativeModelCallReferences,
  createOwnedModelTransport,
  createPostgresModelGatewayStore,
  GatewayLlmAdapter,
  ModelGatewayError,
  type ModelCallBinding,
} from '@allrice/model-gateway';
import { AccountAuthorityLeaseBusy } from '../person-vm/model-authorization/authority-read.js';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry, {
  assembleContextFor,
  type Agent,
} from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import AgentDefaultModel from '@deepseek-ai/dsh-agent-default-model';
import { SessionController } from '@deepseek-ai/dsh-api-session-controller';
import type { createSessionControlStream as createNativeSessionControlStream } from '@deepseek-ai/dsh-api-session-controller/client';
import { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace';
import * as PrincipalHost from '@allrice/d-entry-principal/host';
import { GoalId } from '@deepseek-ai/dsh-goal';
import { TYPERT_REMOTE as NativeSession } from '@deepseek-ai/dsh-api-session-controller/remote';
import type {
  SessionControlFrame,
  SessionFollowFrame,
  SessionRequestId,
} from '@deepseek-ai/dsh-api-session-controller/types';
import LlmRuntime, {
  HarnessError,
  LlmAdapter,
  LlmError,
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
  type UserMessage,
} from '@deepseek-ai/dsh-llm';
import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm';
import { CompactionId } from '@deepseek-ai/dsh-compaction';
import ToolResultPruner, {
  PRUNE_MARKER,
} from '@deepseek-ai/dsh-compaction-tool-result-pruner';
import * as jsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection';
import Subagents, {
  SubagentRunId,
  type SubagentResult,
} from '@deepseek-ai/dsh-subagent';
import UserQuestions from '@deepseek-ai/dsh-user-questions';
import SessionQuery from '@deepseek-ai/dsh-session-query';
import SqliteSessionQueryEngine from '@deepseek-ai/dsh-session-query-sqlite';
import * as RepeatToolReminder from '@deepseek-ai/dsh-repeat-tool-reminder';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import {
  createEveryScheduleRecord,
  renderRecurringReminderBatchFraming,
  ScheduleId,
  type ScheduleCatalogEntry,
} from '@deepseek-ai/dsh-schedule';
import {
  appendPluginRecord,
  pluginRecordOf,
  SessionStore,
} from '@deepseek-ai/dsh-session-store';
import {
  SessionId,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime, {
  defineTool,
  type ToolDispatchExecution,
} from '@deepseek-ai/dsh-tools';
import TypertRegistry from '@deepseek-ai/dsh-typert-registry';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  type TestContext,
  vi,
} from 'vitest';

const brandFixture = vi.hoisted(() => ({ published: false }));
vi.mock('@allrice/contracts', async (original) => ({
  ...(await original<typeof Contracts>()),
  get brandMediaPluginPublished() {
    return brandFixture.published;
  },
}));
import * as database from '../../../../packages/database/src/core/client.ts';
import * as modelSelection from '../../../../packages/database/src/d-entry-account-model-selection.ts';
import { lockDEntryModelDisclosure } from '../../../../packages/database/src/d-entry-team-history.ts';
import { readDEntryMaterialHistory } from '../../../../packages/database/src/d-entry-material-history.ts';
import * as buildIdentity from '../../../../packages/database/src/service-build-identity.ts';
import { insertEmployeeMemoryPair } from '../../../../packages/database/src/workspace/employee-memory-mutation.ts';
import {
  assertToolBrokerSourceFile,
  getToolBrokerFile,
  listDeliverableVersions,
  listToolBrokerFiles,
} from '../../../../packages/database/src/execution/tool-broker.ts';
import { readOfficialSkillSources } from '../../../../packages/database/src/platform-content/vocational-skill-sources.ts';
import { readSkillDispatchFence } from './skill-dispatch-fence.js';
import {
  closeServer,
  deferred as gatewayDeferred,
  FixtureAdmission,
  gatewayFixture,
  listen,
  modelBinding,
} from '../../../../packages/model-gateway/src/gateway.fixture.ts';
import {
  createAccountSubagentAuthority,
  installAccountEmployeeToolGuard,
} from './account-employee-tool-guard.js';
import { accountCapabilityCorrection } from './account-tool-failure-budget.js';
import {
  projectSkillHistory,
  readSkillHistory,
  returnFileHistoryPrefix,
  skillContentDigest,
  skillHistoryRecord,
  skillHistorySource,
  type SkillInputAdmission,
} from './account-capabilities/skill-history.js';
import { installSkillLoadGuard } from './account-capabilities/skill-load.js';
import { installModelDisclosureHistory } from './account-capabilities/model-disclosure.js';
import { accountDisclosurePolicy } from './account-capabilities/turn-facts.js';
import {
  accountHistoryRecord,
  accountTeamResultMeta,
  observeAccountTeamHistory,
} from './account-capabilities/team-history.js';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { LocalStorageAdapter } from '@allrice/storage';
import { createRuntimeFixtureDatabase } from '../../../../packages/database/src/runtime.fixture.ts';
import { createAccountGoalGuestFixture } from '../../test/account-goal-guest.fixture.js';
import {
  createProductionAccountModel,
  type AccountNativeModelGuest,
  type ProductionAccountModelOwner,
} from '../person-vm/production-account-model.js';
import { createProductionPersonVmAuthority } from '../person-vm/production-authority.js';
import { createProductionEgressAuthority } from '../person-vm/production-egress-authority.js';
import { createProductionNativeModelExecution } from '../person-vm/production-native-model-execution.js';
import * as releasedProfile from '../d-entry/released-profile.js';
import {
  createProductionAccountCarrier,
  projectAccountCatalog,
} from './production-account-carrier.js';
import {
  accountPublicationHeader,
  bindDEntryAccountHttpPublication,
  publishDEntryAccountOutput,
  publishDEntryAccountSocketOutput,
  accountPublicationClaimPrefix,
  accountPublicationPeerHeader,
  type DEntryAccountPublication,
  type DEntryAccountPublicationSource,
} from '../../../../packages/database/src/d-entry-account-publication.ts';
import { createProductionAccountModelDispatch } from '../person-vm/production-sources.js';
import { withAccountModelDispatchTransaction } from '../person-vm/production-dentry-business.js';
import type { ReadModelRouteSnapshot } from '../person-vm/model-authorization/codex-subscription.js';
import {
  createProductionNativeMemorySource,
  selectNativeMemoryConfiguration,
} from '../person-vm/production-native-memory.js';
import {
  prepareVocationalAdmission,
  vocationalTools,
} from '../person-vm/production-vocational-tools.js';
import { dEntryNativeRunJournalSelection } from '../person-vm/retained-native-run-reader.js';
import { searchWhileAuthorized } from '../person-vm/production-web-search.js';
import {
  createDEntryAccountWorkbenchHandlers,
  type DEntryAccountDocument,
} from '../d-entry/account-workbench-http.js';
import { startAccountBrandMedia } from '../d-entry/account-brand-media-start.js';
import { readAccountTeamAccess } from './account-host/document.js';
import {
  lockAccountSchedule,
  lockAccountSchedules,
} from './production-account-schedules.js';
import { readStageAAccountGuestFiles } from './account-guest-artifacts.js';
import type * as ProductionGuest from './account-guest-control.js';
import {
  discardRetainedAccountInput,
  nativeDelegationReceipt,
  nativeInboxFacts,
  readNativeDelegationJournal,
} from './account-guest-control.js';
import {
  installAccountEmployeeDispatchProof,
  nativeDispatchInboxOutcome,
  readAccountNativeInbox,
} from './account-capabilities/native-proof.js';
import { readPendingAccountRecovery } from './account-pending-recovery.js';
import { installAccountToolFailureBudget } from './account-tool-failure-budget.js';
import type * as AccountTerminalProvider from './account-terminal-provider.js';
import type { createAccountVocationalTools } from './account-capabilities/registry.js';
import { DEntryDelegationToolName } from './account-delegation-wire.js';
import {
  brandMediaImageBeforeSend,
  openBrandMediaImageMeter,
  reconcileAdoptedBrandMediaImage,
} from './account-brand-media-image-meter.js';
import {
  readAccountGuestSession,
  readCurrentAccountGuestSessionOrigin,
} from './production-account-control.js';
import type { NativeInboxLookup } from './account-guest-control.js';
import { createAccountGoalRuntime } from './account-goal-runtime.js';
import {
  assertAccountTeamReturn,
  assertHistoricalAccountTeamReturn,
  lockAccountTeamHistory,
  lockCurrentTeamEmployees,
  prepareAccountTeamReturn,
  prepareAccountTeamReturnPreference,
  readAccountTeamReturnModelText,
  teamReturnInstruction,
  type ReadTeamReturnPreference,
} from './account-team-return-authority.js';
import { openBrandMediaControlFixture } from '../../test/account-brand-media-control.fixture.js';
import { openBrandMediaNativeFixture } from '../../test/account-brand-media-native.fixture.js';
import { enqueueBrandMediaFixture } from '../../test/account-brand-media-ai.fixture.js';
import { openBrandMediaImageFixture } from '../../test/account-brand-media-image.fixture.js';
import {
  publishBrandMediaReference,
  saveLegacyBrandMediaReference,
} from '../../test/account-brand-media-reference.fixture.js';
import { createAccountTaskObserver } from './account-task-observer.js';
import { setupNativeWebFixture } from './owner.native.fixture.js';
import type { NativeWebOwner } from './owner.js';
import {
  createAccountTaskRuntime,
  retryableAccountQueueConnection,
} from './account-task-runtime.js';
import { readNativeProfileActivity } from './activity.js';
import {
  waitForPromptFact,
  type NativeRequestObservation,
} from './prompt-observation.js';
import {
  readAccountGuestTeamGrant,
  runAccountTeamDelegation,
  withAccountTeamDelegationAuthority,
} from './production-account-control.js';
import {
  createPostgresShortReadPool,
  PersonVmError,
  PostgresPersonVmStore,
} from '@allrice/person-vm';
import { createAccountHostNative } from './account-host/native.js';
import { createAccountHostCapabilityHandler } from './account-host/capabilities.js';
import {
  readAccountGuestSubagentGrant,
  readAccountGuestVocational,
  readActiveDelegationState,
} from './account-host/sessions.js';
import {
  noteAccountTeamHistoryRevoked,
  streamAccountToolGrants,
} from './account-host/team-lease.js';
import {
  hostFixture as principalFixture,
  summary as principalSessionSummary,
} from '../../../../packages/d-entry-principal/test/host-fixture.js';
import { createDEntryPrincipalControl } from '../d-entry/principal-control.js';
import type { AccountHostInput, Entry } from './account-host/state.js';
import {
  createAccountHostTaskRuntime,
  readAccountMemberDelegationGrant,
} from './account-host/tasks.js';
import {
  createAccountHostSupervisor,
  type DEntryAccountHostProcessPort,
} from './account-host-supervisor.js';
import {
  inboxFacts,
  reverseRequest,
  type AccountHostReverseCommand,
} from './account-host/wire.js';
import {
  readAccountTurnContext,
  trackAccountTurnClaim,
} from './account-host/turn-context.js';
import type { NativeWebModelAdapter } from './launch.js';
import { createAccountUpgradeReaders } from '../person-vm/host-lifecycle/account-upgrade-read.js';
import { readAccountUpgradeBatch } from '../person-vm/host-lifecycle/account-upgrade-drain.js';
import {
  createEmployeeSessionAuthority,
  type EmployeeInboxTransaction,
  type EmployeeSessionNativePort,
  NativePromptReprepare,
} from './employee-session-authority.js';
import {
  accountTaskDatabaseUnavailable,
  assertEmployeeInboxClaim,
  createEmployeeTaskDispatcher,
  JoinedAccountInboxOffer,
  retryAccountPromptPreparation,
  type DEntryTaskNativeInbox,
} from './employee-task-queue.js';
import {
  accountSkipRequested,
  assertAccountRecoveryArm,
  createAccountRecoveryAuthority,
  readAccountRecoveryDecision,
  readAccountRecoveryPrompt,
  settleRequestedAccountSkip,
} from './production-account-recovery.js';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' ? describe : describe.skip;
const signal = new AbortController().signal;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const offerNativeCreation: NonNullable<
  EmployeeSessionNativePort['createAuthorized']
> = async function (
  this: EmployeeSessionNativePort,
  args,
  active,
  authorizeSend,
) {
  let response:
    ReturnType<DEntryEmployeeSessionNativePort['create']> | undefined;
  await authorizeSend(() => {
    active.throwIfAborted();
    response = this.create(args);
  });
  if (!response) throw Error('Fixture lost the authorized native create');
  return response;
};

type TransactionSql = Parameters<
  Parameters<DEntryTaskHostAuthority['withEvidenceWriter']>[1]
>[0];

function witness(task: DEntryTaskClaim) {
  return {
    executionId: task.id,
    attemptId: task.attempt!.attemptId,
    receiptId: randomUUID(),
  };
}

function acceptance(task: DEntryTaskClaim) {
  return {
    ...witness(task),
    kind: 'accepted' as const,
    messageId: task.attempt!.attemptId,
    cursor: 7,
  };
}

function scheduleModelMessage(
  binding: DEntryEmployeeSessionBinding,
  cursor: number,
  batch: number,
) {
  const at = '2026-11-30T17:45:00.000Z';
  const messageId = MessageId(randomUUID());
  const catalog = Array.from(
    { length: batch },
    () =>
      ({
        ...createEveryScheduleRecord(
          ScheduleId(randomUUID()),
          'Reminder',
          60,
          Date.parse(at),
          'Scheduled fixture',
        ),
        sessionId: SessionId(binding.nativeSessionId),
        status: 'active',
        lastDelivery: { messageId, scheduledAt: at, deliveredAt: at },
      }) satisfies ScheduleCatalogEntry,
  );
  const scheduleIds = catalog.map(({ id }) => id);
  const digest = createHash('sha256')
    .update(
      renderRecurringReminderBatchFraming(
        catalog.map((record) => ({ record, occurrenceAt: at })),
      ),
    )
    .digest('hex');
  return {
    catalog,
    receipt: { receiptId: digest, messageId, cursor, scheduleIds },
    native: { messageId, scheduleIds, digest },
  };
}

suite('A4 account queue and A1 dispatch against PostgreSQL', () => {
  let isolated: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  let fixtureProofs: ReturnType<typeof createPostgresShortReadPool> | undefined;
  let turnReadStatements: string[] | undefined;
  const selections: { organizationId: string; personId: string }[] = [];

  beforeAll(async () => {
    vi.stubEnv('ALLRICE_DSH_NATIVE_ARTIFACT_ID', 'sha256:' + 'a'.repeat(64));
    isolated = await createRuntimeFixtureDatabase({
      ownSchemaOnly: true,
      ownDatabase: true,
    });
    if (!isolated.databaseUrl)
      throw Error('A4 needs its own advisory lock namespace');
    // The account observer and admission share the retained proof reader in
    // production. Keep those reads separate from the fixture's writer pool.
    const proofs = (fixtureProofs = createPostgresShortReadPool(
      {
        ...isolated.db.options,
        debug(_connection, statement) {
          turnReadStatements?.push(statement);
        },
      },
      {
        max: 4,
        retain: true,
      },
    ));
    const read: NonNullable<
      ReturnType<typeof database.getDatabase>['shortRead']
    > = (signal, operation, options) =>
      proofs.read(signal, operation, undefined, options);
    const source = Object.assign(isolated.db, {
      shortRead: Object.assign(read, { project: proofs.project }),
    });
    vi.spyOn(database, 'getDatabase').mockReturnValue(source);
    // The production LISTEN connection is separate from the fixture query pool.
    vi.stubEnv('DATABASE_URL', isolated.databaseUrl);
    await isolated.db`create table a4_test_execution_journal (
      execution_id uuid not null, generation uuid not null, evidence jsonb not null
    )`;
  }, 120_000);

  afterAll(async () => {
    try {
      try {
        await closeDEntryAuthorityFeeds();
      } finally {
        try {
          await fixtureProofs?.close();
        } finally {
          if (isolated)
            expect(await isolated.close()).toMatchObject({
              isolatedDatabaseRemoved: true,
            });
        }
      }
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  async function setup({
    productionFence = false,
    historicalEmployee = false,
    thirdEmployee,
    crossWorkspaceColleague = false,
  }: {
    productionFence?: boolean;
    historicalEmployee?: boolean;
    thirdEmployee?: string;
    crossWorkspaceColleague?: boolean;
  } = {}) {
    const { db } = isolated;
    const f = await createRunAuthorityFixture(db, { configure: false });
    selections.push({ organizationId: f.org, personId: f.user });
    await db.begin(async (tx) => {
      await tx`set local lock_timeout = '1s'`;
      await tx`set local statement_timeout = '2s'`;
      await tx`insert into allrice_settings(scope_type,key,value)
        values ('system',${dEntryReleasePolicyKey},${tx.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections,
        })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
    });
    const login = await createSession(f.user);
    const context = await authenticateSession(login.token, {
      organizationId: f.org,
      workspaceId: f.workspace,
    });
    if (!context) throw Error('fixture_login');
    const initial = {
      organizationId: f.org,
      personId: f.user,
      vmId: randomUUID(),
      instanceId: randomUUID(),
      leaseEpoch: 1,
      generation: randomUUID(),
    };
    let host = initial;
    const paths = new Map<string, string>();
    const sessions = new Map<
      string,
      Awaited<ReturnType<DEntryEmployeeSessionNativePort['inspect']>>
    >();
    const sessionNative: DEntryEmployeeSessionNativePort = {
      async ensurePreset() {},
      async create({ workspaceId, agentPreset }) {
        const id = randomUUID();
        sessions.set(id, {
          nativeSessionId: id,
          parentNativeSessionId: null,
          nativeWorkspaceId: workspaceId,
          cwd: paths.get(workspaceId),
          agentPreset,
          liveAgentPreset: agentPreset,
          started: false,
          subagent: false,
        });
        return { sessionId: id, agentPreset };
      },
      async inspect(id) {
        const found = sessions.get(id);
        if (!found) throw Error('fixture_missing_native_session');
        return found;
      },
      async selectBlankPreset(id, agentPreset) {
        const found = sessions.get(id)!;
        sessions.set(id, {
          ...found,
          agentPreset,
          liveAgentPreset: agentPreset,
        });
      },
    };
    const sessionAuthority = createEmployeeSessionAuthority(sessionNative);
    async function makeEmployee(
      name: string,
      instanceId?: string,
      workspaceId = f.workspace,
    ) {
      const scopedContext =
        workspaceId === f.workspace
          ? context!
          : await authenticateSession(login.token, {
              organizationId: f.org,
              workspaceId,
            });
      if (!scopedContext) throw Error('Missing colleague workspace login');
      const employeeId =
        instanceId ??
        (
          await createEmployeeInstance(scopedContext, {
            expectedOwnerId: f.user,
            workspaceId,
            requestId: randomUUID(),
            profile: { name },
          })
        ).id;
      const workspace = randomUUID();
      const cwd = '/work/employees/' + employeeId;
      paths.set(workspace, cwd);
      return async () => {
        const thread = await createChatSession(
          scopedContext,
          {
            workspaceId,
            employeeInstanceId: employeeId,
            title: 'queue fixture',
          },
          { executionGeneration: '4.0' },
        );
        return sessionAuthority.open(
          scopedContext,
          host,
          {
            vmId: host.vmId,
            personId: host.personId,
            organizationId: host.organizationId,
            workspaceId,
            employeeInstanceId: employeeId,
            nativeWorkspaceId: workspace,
            cwd,
            threadId: thread.id,
          },
          signal,
        );
      };
    }
    if (historicalEmployee)
      await ensureGeneralEmployeeInstance(db, f.assignment);
    const employeeA = await makeEmployee(
      'Queue A',
      historicalEmployee ? f.assignment : undefined,
    );
    let colleagueWorkspace = f.workspace;
    if (crossWorkspaceColleague) {
      colleagueWorkspace = randomUUID();
      await db`insert into allrice_workspaces (id,organization_id,slug,name)
        values (${colleagueWorkspace},${f.org},'colleague','Colleague workspace')`;
      await db`insert into allrice_memberships (organization_id,workspace_id,user_id,role)
        values (${f.org},${colleagueWorkspace},${f.user},'member')`;
    }
    const employeeB = await makeEmployee(
      'Queue B',
      undefined,
      colleagueWorkspace,
    );
    const employeeC = thirdEmployee ? await makeEmployee(thirdEmployee) : null;
    await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
      values (${host.personId},${host.vmId},${host.organizationId},'running','warm',true,${host.instanceId},1,'{}')`;
    const a = await employeeA();
    const b = await employeeB();
    const c = await employeeC?.();
    const jobId = randomUUID();
    await db`insert into allrice_d_entry_account_hosts
      (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
      values (${host.personId},${host.organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
        ${host.generation},'running',${jobId},clock_timestamp())`;
    const hostStore = createDEntryAccountHostStore(db);
    const journal =
      vi.fn<(transition: DEntryTaskExecutionTransition) => void>();
    const fence: DEntryTaskHostAuthority = {
      withEvidenceWriter: hostStore.withEvidenceWriter,
      withWriter(key, operation) {
        return hostStore.withWriter(key, (writer) =>
          operation({
            ...writer,
            async advance(transition) {
              await writer.tx`insert into a4_test_execution_journal values (
                ${transition.executionId},${key.generation},${writer.tx.json(transition)})`;
              journal(transition);
            },
          }),
        );
      },
    };
    const queue = createDEntryTaskQueue(
      db,
      productionFence ? hostStore : fence,
    );
    const send = vi.fn<DEntryTaskNativeInbox['send']>(async (task) =>
      acceptance(task),
    );
    const observe = vi.fn<DEntryTaskNativeInbox['observe']>(async () => ({
      kind: 'unknown',
    }));
    const resume = vi.fn<DEntryTaskNativeInbox['resume']>(async (task) =>
      acceptance(task),
    );
    const scheduled = new Map<string, string>();
    const worker = (
      lease = host,
      dispatch = sessionAuthority.dispatch,
      onUncertainDispatch?: Parameters<
        typeof createEmployeeTaskDispatcher
      >[0]['onUncertainDispatch'],
      prepareOutsideDispatchFence?: true,
      taskQueue = queue,
      productionRecovery?: ReturnType<typeof createAccountRecoveryAuthority>,
      discardRevokedDelegation?: DEntryTaskNativeInbox['discardRevokedDelegation'],
    ) =>
      createEmployeeTaskDispatcher({
        host: lease,
        lifetime: signal,
        queue: taskQueue,
        sessionNative,
        sessionAuthority: {
          dispatch,
          prepareDispatch: sessionAuthority.prepareDispatch,
        },
        nativeInbox: {
          send,
          observe,
          resume,
          discardRevokedDelegation,
          prepareOutsideDispatchFence,
        },
        onUncertainDispatch,
        recoveryAuthority: productionRecovery ?? {
          async withCurrent(
            _host,
            binding,
            task,
            checkpoint,
            active,
            operation,
          ) {
            if (
              binding.nativeSessionId !== task.nativeSessionId ||
              checkpoint.source.receiptId === null
            )
              throw new DataAccessError('authorization_denied');
            return operation(active);
          },
        },
        scheduleAuthority: {
          async withCurrent(_host, binding, occurrence, active, operation) {
            if (scheduled.get(occurrence) !== binding.nativeSessionId)
              throw new DataAccessError('authorization_denied');
            return operation(active);
          },
        },
      });
    function prompt(
      binding: DEntryEmployeeSessionBinding,
      requestId = randomUUID(),
      text = 'private prompt',
    ) {
      return queue.enqueuePrompt(
        context!,
        binding,
        { requestId, input: { text } },
        signal,
      );
    }
    const submitScheduled = async (binding: DEntryEmployeeSessionBinding) => {
      const occurrence = randomUUID();
      scheduled.set(occurrence, binding.nativeSessionId);
      const job = await queue.enqueueSchedule(
        binding,
        {
          requestId: occurrence,
          input: { text: 'scheduled prompt' },
        },
        async (_tx, current, requestId) => {
          if (scheduled.get(requestId) !== current.nativeSessionId)
            throw new DataAccessError('authorization_denied');
        },
        signal,
      );
      return { ...job, occurrence };
    };
    return {
      queue,
      hostStore,
      fence,
      journal,
      sessionAuthority,
      sessionNative,
      context,
      initial,
      jobId,
      login,
      a,
      b,
      c,
      historicalRunId: f.rootRunId,
      employeeA,
      prompt,
      submitScheduled,
      send,
      observe,
      resume,
      scheduled,
      worker,
      sessions,
      async state(id: string) {
        const [row] =
          await db`select state from allrice_d_entry_task_queue where id=${id}`;
        return row?.state;
      },
      async takeover(logicalOnly = false, replaceVm = false) {
        host = {
          ...host,
          vmId: replaceVm ? randomUUID() : host.vmId,
          ...(logicalOnly
            ? {}
            : { instanceId: randomUUID(), leaseEpoch: host.leaseEpoch + 1 }),
          generation: randomUUID(),
        };
        await db.begin(async (tx) => {
          if (!logicalOnly)
            await tx`update person_virtual_machines set vm_id=${host.vmId},instance_id=${host.instanceId},lease_epoch=${host.leaseEpoch}
              where person_id=${host.personId}`;
          await tx`update allrice_d_entry_account_hosts set vm_id=${host.vmId},
            instance_id=${host.instanceId},lease_epoch=${host.leaseEpoch},generation=${host.generation}
            where person_id=${host.personId}`;
        });
        return host;
      },
    };
  }

  async function openNativeMemberInbox(
    nativeSessionId: string,
    test: TestContext,
  ) {
    const root = await mkdtemp(join(tmpdir(), 'allrice-member-inbox-'));
    const ctx = new Context();
    test.onTestFinished(async () => {
      try {
        await ctx.fiber.dispose();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(jsonlPersistence, { root, compression: 'none' });
    await ctx.plugin(SessionStore);
    await ctx.plugin(SessionProjectionRegistry);
    await ctx.plugin(SystemPrompt, {});
    await ctx.plugin(ToolRuntime, {});
    await ctx.plugin(LlmRuntime);
    await ctx.plugin(AgentLoop, {});
    await ctx.plugin(TypertRegistry);
    ctx.provide('fileUploads', {
      registerAgentResolver: () => () => {},
      retirePrompt() {},
      bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
    } as unknown as Context['fileUploads']);
    ctx.provide('attachments', {
      async admitPromptContent(content: unknown) {
        return content;
      },
    } as unknown as Context['attachments']);
    const id = SessionId(nativeSessionId);
    const { agent } = await ctx.agents.create({
      sessionId: id,
      meta: { cwd: root },
      agentOptions: { provider: 'fixture', model: 'unused' },
    });
    const sessionController = new SessionController(ctx, { nativeOpen: false });
    const journal = () => readNativeDelegationJournal(ctx, id, test.signal);
    return {
      journal,
      async offer(task: DEntryTaskClaim, text: string, viaController = false) {
        const scopeId = task.attempt!.attemptId;
        const requestId = task.requestId as SessionRequestId;
        const source = {
          kind: 'user',
          rpcId: requestId,
          principal: { kind: 'allrice-d-entry', scopeId },
        } as const;
        const content = [{ type: 'text', text }] as const;
        if (viaController) {
          // Use the same invocation Context seam as the native Gateway. The
          // fixture contains only the authenticated principal read by prompt.
          const invocation = {
            peer: { principal: source.principal },
          } as NonNullable<Context['invocation']>;
          await ctx.extend({ invocation }).sessionController.prompt(
            {
              sessionId: id,
              requestId,
              mode: 'queue',
              content: [...content],
            },
            test.signal,
          );
        } else {
          agent.send(
            createUserMessage({ source, content }),
            'next-turn',
            false,
          );
        }
        const receipt = nativeDelegationReceipt(await journal(), {
          requestId: task.requestId,
          scopeId,
        });
        if (!receipt) throw Error('Missing native receipt');
        return {
          ...witness(task),
          kind: 'accepted' as const,
          receiptId: receipt.messageId,
          messageId: receipt.messageId,
          cursor: receipt.cursor,
        };
      },
      remove: (args: Parameters<typeof discardRetainedAccountInput>[1]) =>
        discardRetainedAccountInput(
          {
            sessions: ctx.sessions,
            sessionPersistence: ctx.sessionPersistence,
            sessionController,
          },
          args,
          test.signal,
          async () => {},
          (resolved) => expect(resolved).toBe(agent),
        ),
    };
  }

  it(
    'admits built-in Team from the exact human Queue run without legacy preferences',
    { timeout: 25_000 },
    verifyBuiltInTeam,
  );

  async function verifyBuiltInTeam(test: TestContext) {
    const f = await setup();
    await openModelGate(test);
    const { db } = isolated;
    const signal = new AbortController().signal;
    await db`update allrice_employee_instances set archived_at=clock_timestamp() where id=${f.b.employeeInstanceId}`;

    const statements: string[] = [];
    const debug = db.options.debug;
    db.options.debug = (_connection, statement) => statements.push(statement);
    try {
      await expect(
        db.begin((tx) => readTeamTaskPluginGrant(tx, f.a)),
      ).resolves.toBeNull();
      const originalSql = statements.length;
      statements.length = 0;
      await expect(
        db.begin((tx) => readDEntryTeamAccess(tx, f.a)),
      ).resolves.toEqual({
        legacy: null,
        available: false,
        history: false,
        epoch: null,
      });
      expect(statements).toHaveLength(originalSql);
      expect(
        statements.filter((sql) => sql.trimStart().startsWith('with settings')),
      ).toHaveLength(1);
    } finally {
      db.options.debug = debug;
    }

    const requestId = randomUUID();
    const request = { requestId, input: { text: '核对团队准入' } };
    const submit = () =>
      f.queue.enqueuePrompt(f.context, f.a, request, signal, undefined, {
        guardFirstPrompt: true,
      });
    await expect(
      f.queue.enqueuePrompt(
        f.context,
        f.a,
        {
          ...request,
          input: { builtInDelegation: { kind: 'built-in' } },
        },
        signal,
        undefined,
        { guardFirstPrompt: true },
      ),
    ).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    const task = await submit();
    await expect(submit()).resolves.toEqual(task);
    const [stored] =
      await db`select input from allrice_d_entry_task_queue where id=${task.id}`;
    expect(stored?.input).toEqual({
      text: request.input.text,
      builtInDelegation: {
        kind: 'built-in',
        taskId: task.id,
        requestId,
        loginSessionId: f.context.sessionId,
        binding: f.a,
      },
    });

    await db`update allrice_employee_instances set archived_at=null where id=${f.b.employeeInstanceId}`;
    const access = await db.begin((tx) => readDEntryTeamAccess(tx, f.a));
    expect(access).toMatchObject({
      legacy: null,
      available: true,
      history: false,
    });
    const reserved = (await f.queue.reserve(f.initial))!;
    const armed = (await f.queue.arm(f.initial, reserved, 'dispatch'))!;
    const receipt = acceptance(armed);
    expect(await f.queue.accepted(f.initial, armed, receipt)).toBe(true);
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${task.id},${f.initial.organizationId},${f.a.workspaceId},${f.initial.personId},'running','{}')`;
    await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
      values (${task.id},${db.json({
        employee: { session: f.a, rootNativeSessionId: f.a.nativeSessionId },
        source: { kind: 'human', loginSessionId: f.context.sessionId },
      })})`;
    const publishRoster = vi.fn();
    const list = (messageId: string, grantEpoch = access.epoch!) =>
      runAccountTeamDelegation(
        {
          host: f.initial,
          id: f.a.nativeSessionId,
          callId: randomUUID(),
          messageId,
          grantEpoch,
          request: {
            operation: 'list',
            employeeInstanceId: undefined,
            instructions: undefined,
          },
        },
        signal,
        {
          publishRoster,
          enqueue: async () => {
            throw Error('List cannot submit');
          },
        },
      );
    await expect(list(receipt.messageId)).resolves.toEqual({
      colleagues: [{ id: f.b.employeeInstanceId, name: 'Queue B' }],
    });
    const delegatedCall = {
      host: f.initial,
      id: f.a.nativeSessionId,
      callId: randomUUID(),
      messageId: receipt.messageId,
      grantEpoch: access.epoch!,
      request: {
        operation: 'delegate' as const,
        employeeInstanceId: f.b.employeeInstanceId,
        instructions: '核对三条记录',
      },
    };
    const receiverSessions: EmployeeSessionNativePort = {
      ...f.sessionNative,
      createAuthorized: offerNativeCreation,
      runtimeArtifact: {
        runtimeGeneration: DSH_INSTALLED_DISTRIBUTION.generation,
        artifactId: 'sha256:' + 'a'.repeat(64),
      },
      async create({ workspaceId, agentPreset, sessionId }) {
        if (!sessionId) throw Error('Expected the reserved member root');
        f.sessions.set(sessionId, {
          nativeSessionId: sessionId,
          parentNativeSessionId: null,
          nativeWorkspaceId: workspaceId,
          cwd: '/work/employees/' + f.b.employeeInstanceId,
          agentPreset,
          liveAgentPreset: agentPreset,
          started: false,
          subagent: false,
        });
        return { sessionId, agentPreset };
      },
    };
    const delegate = (
      instructions = delegatedCall.request.instructions,
      afterAuthorization?: () => Promise<void>,
    ) =>
      runAccountTeamDelegation(
        {
          ...delegatedCall,
          ...(instructions !== delegatedCall.request.instructions && {
            callId: randomUUID(),
          }),
          request: { ...delegatedCall.request, instructions },
        },
        signal,
        {
          receiver: {
            enrollEmployee: async () => f.b.nativeWorkspaceId,
            sessions: receiverSessions,
            opening: new Set(),
          },
          enqueue: (root, submission, caller, authorizeIssuer) =>
            f.queue.enqueueDelegation(
              f.initial,
              { ...f.initial, nativeSessionId: root },
              submission,
              caller,
              async (tx, binding) => {
                await authorizeIssuer?.(tx, binding);
                await afterAuthorization?.();
              },
            ),
        },
      );
    const accepted = await delegate();
    expect(accepted).toMatchObject({ state: 'queued' });
    if (!('delegationId' in accepted)) throw Error('Expected member receipt');
    await expect(delegate()).resolves.toEqual(accepted);
    await expect(
      f.queue.cancel(f.context, accepted.delegationId, f.a.threadId),
    ).resolves.toBe('cancelled');
    await expect(delegate()).resolves.toEqual({
      ...accepted,
      state: 'cancelled',
    });
    await expect(list(randomUUID())).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await expect(list(receipt.messageId, randomUUID())).rejects.toMatchObject({
      code: 'authorization_denied',
    });

    // The deployment revoker commits a freeze before changing any tenant
    // rows. Force it to reach that point after final Queue authorization.
    const platform = await createEmployeeAdministrationFixture(db);
    const [deployment] = await db<
      { tenant_employee_id: string; version: string }[]
    >`
      insert into allrice_platform_employee_tenant_assignments as d
        (employee_id,revision_id,organization_id,workspace_id,tenant_employee_id,tenant_employee_version_id)
      select ${platform.employeeId},${platform.revisionId},a.organization_id,
        a.workspace_id,a.employee_id,a.employee_version_id
      from allrice_employee_assignments a
      join allrice_employee_instances i on i.assignment_id=a.id
      where i.id=${f.a.employeeInstanceId}
      returning tenant_employee_id,md5(to_jsonb(d)::text) as version`;
    const [member] = await db<{ email: string }[]>`
      select email from allrice_users where id=${f.initial.personId}`;
    if (!deployment || !member) throw Error('Missing deployment fixture');
    const adminEmail = process.env.ALLRICE_PLATFORM_ADMIN_EMAILS;
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', member.email);
    test.onTestFinished(() => {
      vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', adminEmail);
    });
    const writeId = randomUUID();
    const stateOfFreeze = () => db`
      select subject_id from allrice_d_entry_a2_revocation_freezes
      where organization_id=${f.a.organizationId} and workspace_id=${f.a.workspaceId}
        and scope_kind='assignment' and subject_id=${deployment.tenant_employee_id}`;
    const pinned = deferred();
    const release = deferred();
    await f.hostStore.withWriter(f.initial, ({ tx }) =>
      recordDEntryA2Write(tx, f.initial, f.jobId, f.a, writeId),
    );
    const admission = delegate('撤权交错前已通过准入', async () => {
      pinned.resolve();
      await release.promise;
    });
    void admission.catch(() => {});
    let withdrawal: Promise<unknown> | undefined;
    try {
      await Promise.race([pinned.promise, admission]);
      withdrawal = changeAdminTenantEmployee(
        f.context,
        f.initial.organizationId,
        {
          workspaceId: f.a.workspaceId,
          employeeId: platform.employeeId,
          revisionId: platform.revisionId,
          expectedVersion: deployment.version,
          action: 'withdraw',
        },
      ).catch((error: unknown) => error);
      await vi.waitFor(async () => {
        const [waiting] = await db`
          select 1 from pg_stat_activity where datname=current_database()
          and wait_event='advisory' and query like 'select pg_advisory_xact_lock(hashtextextended%'`;
        expect(waiting).toBeDefined();
      });
      expect(await stateOfFreeze()).toHaveLength(0);
      release.resolve();
      const admitted = await admission;
      if (!('delegationId' in admitted))
        throw Error('Missing member admission');
      const executionId = admitted.delegationId;
      await vi.waitFor(async () =>
        expect(await stateOfFreeze()).toHaveLength(1),
      );

      const publishedBeforeFreeze = publishRoster.mock.calls.length;
      await expect(list(receipt.messageId)).rejects.toBeInstanceOf(
        DEntryA2WriteFrozenError,
      );
      expect(publishRoster).toHaveBeenCalledTimes(publishedBeforeFreeze);
      await expect(delegate('冻结后提交的新任务')).rejects.toBeInstanceOf(
        DEntryA2WriteFrozenError,
      );
      expect(
        await db`select id from allrice_d_entry_task_queue
        where person_id=${f.initial.personId} and source='delegation' order by enqueued_at`,
      ).toEqual([{ id: accepted.delegationId }, { id: executionId }]);

      const first = (await f.queue.arm(
        f.initial,
        (await f.queue.reserve(f.initial))!,
        'dispatch',
      ))!;
      expect(first.id).toBe(executionId);
      const inbox = await openNativeMemberInbox(first.nativeSessionId, test);
      const demand = {
        source: 'delegation' as const,
        requestId: first.requestId,
        scopeId: first.attempt!.attemptId,
      };
      expect(nativeDispatchInboxOutcome(await inbox.journal(), demand)).toEqual(
        { kind: 'not-accepted' },
      );
      expect(
        await f.queue.requeueVerifiedDispatch(f.initial, first, {
          receiptId: demand.scopeId,
          retryable: true,
        }),
      ).toBe(true);
      f.send.mockImplementation(async (task, active, authority) => {
        try {
          await authority!.withInboxAuthority!(async (_, tx) =>
            lockAccountTeamDelegationSender(tx, f.initial, f.a, {
              kind: 'built-in',
              grantEpoch: access.epoch!,
            }),
          );
        } catch (error) {
          expect(error).toBeInstanceOf(DEntryA2WriteFrozenError);
          return {
            ...witness(task),
            kind: 'not-accepted',
            retryable: retryAccountPromptPreparation(
              error,
              active,
              task.source,
            ),
            localNoOffer: true,
          };
        }
        return inbox.offer(task, '撤权交错前已通过准入', true);
      });
      const lostOffers: unknown[] = [];
      const worker = f.worker(
        f.initial,
        undefined,
        (_task, error) => {
          lostOffers.push(error);
        },
        true,
      );
      await vi.waitFor(
        async () => expect(await worker.dispatchOne(signal)).toBe(true),
        { timeout: 3_000 },
      );
      expect(await f.state(executionId)).toBe('queued');
      expect(f.send).toHaveBeenCalledOnce();
      expect(nativeDispatchInboxOutcome(await inbox.journal(), demand)).toEqual(
        { kind: 'not-accepted' },
      );

      expect(await withdrawal).toMatchObject({
        message: 'employee_access_busy',
      });
      await f.hostStore.withWriter(f.initial, ({ tx }) =>
        finishDEntryA2Write(
          tx,
          f.initial,
          f.jobId,
          f.a.nativeSessionId,
          writeId,
        ),
      );
      // The drain timeout and the freeze deadline are separate. Wait for
      // the actual publication gate to reopen before counting the replay.
      await vi.waitFor(
        () =>
          expect(
            db.begin((tx) =>
              lockAccountTeamDelegationSender(tx, f.initial, f.a, {
                kind: 'built-in',
                grantEpoch: access.epoch!,
              }),
            ),
          ).resolves.toBeUndefined(),
        { timeout: 5_000 },
      );
      await vi.waitFor(
        async () => {
          await worker.dispatchOne(signal);
          if (lostOffers.length) throw lostOffers[0];
          expect(await f.state(executionId)).toBe('running');
        },
        { timeout: 5_000 },
      );
      expect(f.send).toHaveBeenCalledTimes(2);
      const sent = f.send.mock.calls[1]![0];
      expect(sent).toMatchObject({
        id: executionId,
        requestId: dEntryDelegationDeliveryIds(
          task.id,
          f.b.employeeInstanceId,
          '撤权交错前已通过准入',
        ).requestId,
        input: { nativeDispatchReplayed: true },
      });
      const journal = await inbox.journal();
      const actualReceipt = nativeDelegationReceipt(journal, {
        requestId: sent.requestId,
        scopeId: sent.attempt!.attemptId,
      });
      expect(actualReceipt).toBeTruthy();
      expect(
        journal.events
          .flatMap((event) =>
            event.type === 'agent/inbox/spliced' ? event.data.inserted : [],
          )
          .map(({ id }) => id),
      ).toEqual([actualReceipt?.messageId]);
      const live = (
        await f.queue.readActiveAttempts(f.initial, undefined, {
          ids: [executionId],
        })
      )[0];
      expect(live?.attempt).toMatchObject({
        receiptId: actualReceipt?.messageId,
        messageId: actualReceipt?.messageId,
        cursor: actualReceipt?.cursor,
      });
    } finally {
      release.resolve();
      await admission.catch(() => {});
      await withdrawal;
      await f.hostStore.withWriter(f.initial, ({ tx }) =>
        finishDEntryA2Write(
          tx,
          f.initial,
          f.jobId,
          f.a.nativeSessionId,
          writeId,
        ),
      );
    }
    await db`update allrice_sessions set revoked_at=clock_timestamp() where id=${f.context.sessionId}`;
    await expect(list(receipt.messageId)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
  }

  const memberRemovalCases = [
    'pending',
    'lost-ack',
    'unconfirmed',
    'takeover-before-arm',
    'takeover-with-effects',
    'takeover-after-lead-stop',
  ] as const;
  it.for(memberRemovalCases)(
    'retires only proved unclaimed member input after Lead revocation (%s)',
    verifyMemberRevocation,
  );
  it('cancels a queued built-in member after the Lead has stopped', (test) =>
    verifyMemberRevocation('cancelled-lead', test));
  it.for(['stopped-lead-dispatch', 'failed-lead-dispatch'] as const)(
    'checks the Lead Run outcome before the native member offer (%s)',
    verifyMemberRevocation,
  );

  async function verifyMemberRevocation(
    removal:
      | (typeof memberRemovalCases)[number]
      | 'cancelled-lead'
      | 'stopped-lead-dispatch'
      | 'failed-lead-dispatch',
    test: TestContext,
  ) {
    const f = await setup({
      crossWorkspaceColleague: true,
      productionFence: true,
    });
    await openModelGate(test);
    const { db } = isolated;
    const { initial: host, queue } = f;
    const active = test.signal;
    const lead = await queue.enqueuePrompt(
      f.context,
      f.a,
      { requestId: randomUUID(), input: { text: '请同事复核' } },
      active,
      undefined,
      { guardFirstPrompt: true },
    );
    const leadArmed = (await queue.arm(
      host,
      (await queue.reserve(host))!,
      'dispatch',
    ))!;
    const leadAccepted = acceptance(leadArmed);
    expect(await queue.accepted(host, leadArmed, leadAccepted)).toBe(true);
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
    values (${lead.id},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
    await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
    values (${lead.id},${db.json({
      employee: { session: f.a, rootNativeSessionId: f.a.nativeSessionId },
      source: { kind: 'human', loginSessionId: f.context.sessionId },
    })})`;
    const epoch = await db.begin((tx) => readDEntryTeamEpoch(tx, f.a));
    const { requestId } = dEntryDelegationDeliveryIds(
      lead.id,
      f.b.employeeInstanceId,
      '复核单据',
    );
    const member = await queue.enqueueDelegation(
      host,
      f.b,
      {
        requestId,
        input: {
          delegation: {
            runId: lead.id,
            nativeSessionId: f.a.nativeSessionId,
            callId: randomUUID(),
          },
          teamReturnAuthorization: { kind: 'built-in', grantEpoch: epoch },
          request: {
            requestId,
            sessionId: f.b.nativeSessionId,
            mode: 'queue',
            content: [{ type: 'text', text: '复核单据' }],
          },
        },
      },
      active,
    );
    async function settleLead(runState: 'succeeded' | 'failed' | 'canceled') {
      await db`update allrice_runs set state=${runState} where id=${lead.id}`;
      // An aborted human Run closes A4 as failed and keeps its native receipt.
      const terminal = runState === 'succeeded' ? 'succeeded' : 'failed';
      expect(
        await queue.terminal(
          host,
          leadArmed,
          terminal,
          leadAccepted.receiptId,
          leadAccepted,
        ),
      ).toBe(true);
      expect(
        await db`select q.state, q.native_attempt_id, q.native_message_id,
          q.native_receipt_id, r.state as run_state from allrice_d_entry_task_queue q
          join allrice_runs r on r.id=q.id where q.id=${lead.id}`,
      ).toEqual([
        {
          state: terminal,
          run_state: runState,
          native_attempt_id: leadArmed.attempt!.attemptId,
          native_message_id: leadAccepted.messageId,
          native_receipt_id: leadAccepted.receiptId,
        },
      ]);
    }
    if (removal === 'cancelled-lead') {
      await settleLead('canceled');
      const board = await readDEntryDelegationTeam(
        f.context,
        host,
        f.a.threadId,
        active,
      );
      expect(board.tasks).toContainEqual(
        expect.objectContaining({
          id: member.id,
          state: 'queued',
          canCancel: true,
        }),
      );
      await expect(
        queue.cancel(f.context, member.id, f.a.threadId),
      ).resolves.toBe('cancelled');
      await expect(f.state(member.id)).resolves.toBe('cancelled');
      await expect(f.state(lead.id)).resolves.toBe('failed');
      await expect(queue.reserve(host)).resolves.toBeNull();
      await expect(readDEntryTeamReturns(db, host, lead.id)).resolves.toEqual(
        [],
      );
      return;
    }
    const memberArmed = (await queue.arm(
      host,
      (await queue.reserve(host))!,
      'dispatch',
    ))!;
    if (
      removal === 'stopped-lead-dispatch' ||
      removal === 'failed-lead-dispatch'
    ) {
      const verifyOffer = () =>
        db.begin((tx) =>
          readAccountMemberDelegationGrant(tx, host, memberArmed, active, true),
        );
      await expect(verifyOffer()).resolves.toMatchObject({ binding: f.a });
      if (removal === 'stopped-lead-dispatch') {
        await db.begin(async (tx) => {
          await tx`select id from allrice_runs where id=${lead.id} for update`;
          await expect(verifyOffer()).rejects.toMatchObject({ code: '55P03' });
        });
        await settleLead('canceled');
        await expect(verifyOffer()).rejects.toMatchObject({
          code: 'authorization_denied',
        });
      } else {
        await settleLead('failed');
        await expect(verifyOffer()).resolves.toMatchObject({ binding: f.a });
      }
      return;
    }
    const inbox = await openNativeMemberInbox(f.b.nativeSessionId, test);
    const receipt = await inbox.offer(memberArmed, '复核单据');
    const target = {
      nativeSessionId: f.b.nativeSessionId,
      requestId,
      messageId: receipt.messageId,
      cursor: receipt.cursor,
    };
    expect(await queue.accepted(host, memberArmed, receipt)).toBe(true);
    if (removal === 'takeover-after-lead-stop') {
      const readModelAdmission = () =>
        queue.readModelAdmission(
          host,
          f.b,
          'delegation',
          receipt.messageId,
          receipt.cursor,
        );
      await expect(readModelAdmission()).resolves.toMatchObject({
        id: member.id,
      });
      await settleLead('canceled');
      await expect(readModelAdmission()).rejects.toBeInstanceOf(
        DEntryDelegationIssuerRevoked,
      );
    } else {
      await settleLead('succeeded');
    }

    let later = await f.takeover(true);
    const [prior] = await f.hostStore.readRecoveryCandidates(later);
    expect(prior?.executionId).toBe(member.id);
    await f.hostStore.recordRecovery(later, prior!, {
      state: 'resume-native',
      cursor: receipt.cursor,
    });
    const recovered = await queue.recoverNext(later);
    if (recovered?.kind !== 'reconcile')
      throw Error('Expected the accepted member to reconcile');
    const cut = readPendingAccountRecovery(await inbox.journal(), target);
    if (!cut) throw Error('Missing the original pending member');
    const checkpoint = {
      checkpointId: cut.checkpointId,
      evidenceId: receipt.messageId,
      source: recovered.task.attempt!,
    };
    const authority = createAccountRecoveryAuthority(f.hostStore);
    const discardNative: NonNullable<
      DEntryTaskNativeInbox['discardRevokedDelegation']
    > = async (task, attempt) => {
      await f.hostStore.withWriter(later, ({ tx }) =>
        assertAccountRecoveryArm(tx, later, f.b, task, attempt, 'discard'),
      );
      expect(attempt).toEqual(checkpoint);
      const removed = await inbox.remove({
        ...target,
        checkpointId: attempt.checkpointId,
      });
      expect(removed).toMatchObject({
        messageId: receipt.messageId,
        cursor: receipt.cursor,
        checkpointId: attempt.checkpointId,
      });
      return {
        ...witness(task),
        kind: 'failed',
        receiptId: receipt.messageId,
        acceptance: receipt,
      };
    };
    const observeCut = async () =>
      nativeDelegationReceipt(
        await inbox.journal(),
        target,
        target.nativeSessionId,
      );

    if (
      removal === 'takeover-before-arm' ||
      removal === 'takeover-with-effects' ||
      removal === 'takeover-after-lead-stop'
    ) {
      const unknown = removal === 'takeover-with-effects';
      const middle = later;
      if (removal !== 'takeover-after-lead-stop')
        await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${f.a.threadId}`;
      if (unknown)
        await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
          values (${member.id},${host.organizationId},${f.b.workspaceId},${host.personId},'running','{}')`;
      // H2 adopted the accepted fence, then stopped before it armed resume.
      later = await f.takeover(true);
      const [handoff] = await f.hostStore.readRecoveryCandidates(later);
      expect(handoff).toMatchObject({
        generation: middle.generation,
        executionId: member.id,
        stage: 'accepted',
        messageId: receipt.messageId,
        cursor: receipt.cursor,
      });
      await expect(
        readAccountRecoveryPrompt(f.b, handoff!, active),
      ).resolves.toEqual(unknown ? null : { requestId });
      await f.hostStore.recordRecovery(
        later,
        handoff!,
        unknown
          ? { state: 'needs-reconciliation' }
          : { state: 'resume-native', cursor: receipt.cursor },
      );
      f.observe.mockImplementation(
        createAccountTaskObserver({
          host: later,
          readInbox: async (_root, wanted) =>
            nativeInboxFacts(await inbox.journal(), wanted),
          async readCheckpoint(task, acceptance) {
            if (!(await readAccountRecoveryDecision(later, task))) return null;
            const pending = readPendingAccountRecovery(await inbox.journal(), {
              ...target,
              messageId: acceptance.messageId,
              cursor: acceptance.cursor,
            });
            return pending?.checkpointId ?? null;
          },
          readTeam: async () => ({ busy: false, revision: 0 }),
          readActivity: async () => ({ complete: true, work: new Set() }),
        }),
      );
      const discard = vi.fn(discardNative);
      const replacement = f.worker(
        later,
        undefined,
        undefined,
        undefined,
        queue,
        authority,
        discard,
      );
      expect(await replacement.recoverOne(active)).toBe(true);
      expect(discard).toHaveBeenCalledTimes(unknown ? 0 : 1);
      expect(f.resume).not.toHaveBeenCalled();
      expect(await f.state(member.id)).toBe(unknown ? 'uncertain' : 'failed');
      expect((await observeCut())?.recoveryCut).toEqual({
        kind: unknown ? 'pending' : 'discarded',
        checkpointId: checkpoint.checkpointId,
      });
      expect(await queue.readHostActivity(later)).toMatchObject(
        unknown ? { active: 1, uncertain: 1 } : { active: 0, uncertain: 0 },
      );
      if (removal === 'takeover-after-lead-stop') {
        await expect(queue.reserve(later)).resolves.toBeNull();
        await expect(
          readDEntryTeamReturns(db, later, lead.id),
        ).resolves.toEqual([]);
      }
      return;
    }
    const armed = (await queue.arm(
      later,
      recovered.task,
      'resume',
      checkpoint,
    ))!;
    const resume = vi.fn(async () => receipt.messageId);
    const withCurrent = () =>
      authority.withCurrent(later, f.b, armed, checkpoint, active, resume);
    await expect(withCurrent()).resolves.toBe(receipt.messageId);
    await db`insert into allrice_d_entry_a2_revocation_freezes
    (organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
    values (${host.organizationId},'instance',${f.a.workspaceId},${f.a.employeeInstanceId},1,
      clock_timestamp()+interval '1 minute')`;
    try {
      await expect(withCurrent()).rejects.toBeInstanceOf(NativePromptReprepare);
      expect(resume).toHaveBeenCalledOnce();
    } finally {
      await db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${f.a.employeeInstanceId}`;
    }
    await expect(withCurrent()).resolves.toBe(receipt.messageId);
    await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${f.a.threadId}`;
    await expect(withCurrent()).rejects.toBeInstanceOf(
      DEntryDelegationIssuerRevoked,
    );
    expect(resume).toHaveBeenCalledTimes(2);

    // The prior preflight never sent a native resume. Persist that evidence
    // and let the real dispatcher retry under the current Lead authority.
    expect(
      await queue.noteNoAcceptance(later, armed, {
        receiptId: checkpoint.checkpointId,
        retryable: true,
      }),
    ).toBe(true);
    f.observe.mockImplementation(async (task) => {
      const retained = await observeCut();
      if (retained?.recoveryCut?.kind === 'discarded')
        return {
          ...witness(task),
          kind: 'failed',
          receiptId: receipt.messageId,
          acceptance: receipt,
        };
      if (removal === 'unconfirmed' && task.noAcceptance?.retryable === false)
        return { kind: 'unknown' };
      if (retained?.recoveryCut?.kind !== 'pending') return { kind: 'unknown' };
      return {
        ...witness(task),
        kind: 'delegation-pending',
        checkpointId: checkpoint.checkpointId,
        receiptId: receipt.messageId,
      };
    });
    const discard = vi.fn<
      NonNullable<DEntryTaskNativeInbox['discardRevokedDelegation']>
    >(async (task, attempt) => {
      if (discard.mock.calls.length === 1) {
        if (removal === 'lost-ack') await discardNative(task, attempt, active);
        throw new PersonVmError('RUNTIME_NOT_READY');
      }
      return discardNative(task, attempt, active);
    });
    const worker = () =>
      f.worker(
        later,
        undefined,
        undefined,
        undefined,
        queue,
        authority,
        discard,
      );
    await worker().observeRunning(active);
    expect(discard).toHaveBeenCalledOnce();
    expect(await f.state(member.id)).toBe('uncertain');
    expect(await queue.readHostActivity(later)).toMatchObject({
      active: 1,
      uncertain: 1,
    });
    const [held] = await queue.readActiveAttempts(later);
    expect(held?.noAcceptance).toEqual({
      receiptId: checkpoint.checkpointId,
      retryable: false,
    });

    // Re-granting the Lead cannot revive the already refused member. The
    // replacement dispatcher must consume the persisted no-resume witness.
    await db`update allrice_chat_sessions set archived_at=null where id=${f.a.threadId}`;
    await worker().observeRunning(active);
    expect(f.resume).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledTimes(removal === 'pending' ? 2 : 1);
    expect(await f.state(member.id)).toBe(
      removal === 'unconfirmed' ? 'uncertain' : 'failed',
    );
    expect(await queue.readHostActivity(later)).toMatchObject(
      removal === 'unconfirmed'
        ? { active: 1, uncertain: 1 }
        : { active: 0, uncertain: 0 },
    );
  }

  function teamListHttp(
    f: Awaited<ReturnType<typeof setup>>,
    beforeReply?: (assertCurrent: () => void) => void,
  ) {
    const host = f.initial;
    const entry: Entry = {
      host,
      secret: 'a'.repeat(64),
      launch: {} as Entry['launch'],
      web: {} as Entry['web'],
      profiles: new Map(),
      stop: new AbortController(),
      job: {
        binding: host,
        jobId: f.jobId,
        wait: vi.fn(),
        cancelAndWait: vi.fn(),
      },
    };
    const entries = new Map([[host.personId, entry]]);
    const input = {} as AccountHostInput;
    const dispatch = createAccountHostCapabilityHandler(
      input,
      { entries, uploads: new Map() },
      createAccountHostNative(input, entries),
      (
        _entry,
        id,
        callId,
        messageId,
        grantEpoch,
        preferenceRevision,
        request,
        signal,
        history,
        publish,
      ) =>
        runAccountTeamDelegation(
          {
            host,
            id,
            callId,
            messageId,
            grantEpoch,
            preferenceRevision,
            request,
            history,
          },
          signal,
          {
            jobId: f.jobId,
            async enqueue() {
              throw Error('Unexpected Team submission');
            },
            publishRoster(reply, assertCurrent) {
              if (!publish) throw Error('Missing Team list HTTP writer');
              publish(
                reply,
                beforeReply ? () => beforeReply(assertCurrent) : assertCurrent,
              );
            },
          },
        ),
    );
    return (
      args: Extract<AccountHostReverseCommand, { command: 'delegate' }>['args'],
      response: ServerResponse,
      signal: AbortSignal,
    ) =>
      dispatch(
        {
          entry,
          job: entry.job!,
          body: { command: 'delegate', generation: host.generation, args },
          origin: null,
          context: f.context,
          id: args.id,
          personId: host.personId,
          organizationId: host.organizationId,
          receivedAt: performance.now(),
          readWithCurrentHost: (checking, read) => read(checking),
          logGuestReadFailure() {},
          guestReadFailure: (error) => error,
          async verify(checking) {
            checking.throwIfAborted();
          },
        },
        response,
        signal,
      );
  }

  async function modelInbox(
    f: Awaited<ReturnType<typeof setup>>,
    binding: DEntryEmployeeSessionBinding,
    options: {
      teamGrantEpoch?: string;
      teamDelegationOffered?: true;
      history?: Pick<
        Parameters<ReturnType<typeof createProductionAccountModel>>[1],
        | 'teamHistoryReturns'
        | 'teamHistorySubjects'
        | 'returnFileProofIds'
        | 'brandMediaHistory'
      >;
      excludeTeamHistory?: Awaited<
        ReturnType<ProductionAccountModelOwner['currentModel']>
      >['excludeTeamHistory'];
      kind?: 'assistant' | 'compaction';
      readTeamReturnPreference?: ReadTeamReturnPreference;
      accepted?: { requestId: string; receipt: DEntryTaskNativeAcceptance };
      active?: AbortSignal;
      taskRuntimeRevoked?: AbortSignal;
    } = {},
  ) {
    const active = options.active ?? signal;
    active.throwIfAborted();
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const accepted = options.accepted;
    const requestId = randomUUID();
    const task = accepted ? undefined : await f.prompt(binding, requestId);
    const reserved = task ? await queue.reserve(f.initial) : undefined;
    if (task && reserved?.id !== task.id) throw Error('Wrong fixture task');
    const armed = reserved
      ? (await queue.arm(f.initial, reserved, 'dispatch'))!
      : undefined;
    const receipt = accepted?.receipt ?? acceptance(armed!);
    if (armed)
      expect(await queue.accepted(f.initial, armed, receipt)).toBe(true);
    const attempt = {
      kind: options.kind ?? 'assistant',
      id: randomUUID(),
      turn: 1,
      cursor: SessionSeq(receipt.cursor),
      sourceTurn: 1,
      rootSessionId: binding.nativeSessionId,
      delegated: false,
      inheritedPromptIndexes: [],
      observation: null,
      recipient: 'e'.repeat(43),
      prompts: [
        {
          sessionId: binding.nativeSessionId,
          messageId: receipt.messageId,
          requestId: accepted?.requestId ?? requestId,
          scopeId: randomUUID(),
          turn: 1,
        },
      ],
      promptIds: [],
      scheduled: undefined,
    };
    let recipientLive = true;
    const follow = vi.fn<AccountNativeModelGuest['readNativeAttemptFor']>(
      async () => attempt,
    );
    const pin = vi.fn<
      NonNullable<AccountNativeModelGuest['withNativeModelFirstWrite']>
    >(async (address, opening, active, send) => {
      expect(address).toEqual({
        kind: 'session',
        sessionId: binding.nativeSessionId,
      });
      expect(opening).toBe(attempt);
      if (!recipientLive) throw new ModelGatewayError('AUTHORIZATION_DENIED');
      await send(active);
    });
    const guest: AccountNativeModelGuest = {
      nativeInstanceId: randomUUID(),
      modelAdapterId: 'd'.repeat(64),
      revoked: signal,
      readNativeAttemptFor: follow,
      withNativeModelFirstWrite: pin,
      async readScheduleCatalog() {
        return [];
      },
      async readScheduleDelivery() {
        return undefined;
      },
      async readManagedModelImageFor() {
        throw Error('No fixture image');
      },
    };
    const owner: ProductionAccountModelOwner = {
      runJournalOwners: () => [],
      async currentModel() {
        return {
          key: f.initial,
          guest,
          sessions: f.sessionNative,
          readTeamReturnPreference: options.readTeamReturnPreference,
          excludeTeamHistory: options.excludeTeamHistory,
          taskRuntimeRevoked: options.taskRuntimeRevoked,
          async readAcceptedMessage() {
            return null;
          },
        };
      },
    };
    const authorize = createProductionAccountModel(owner);
    const selection = {
      sessionId: binding.nativeSessionId,
      adapterId: guest.modelAdapterId!,
      recipient: attempt.recipient,
      ...(options.teamGrantEpoch && { teamGrantEpoch: options.teamGrantEpoch }),
      ...(options.teamDelegationOffered && {
        teamDelegationOffered: true as const,
      }),
      ...options.history,
    };
    const admission = await authorize(
      f.initial,
      selection,
      attempt.kind,
      active,
    );
    return {
      admission,
      binding,
      host: f.initial,
      owner,
      kind: attempt.kind,
      selection,
      accepted: { requestId: accepted?.requestId ?? requestId, receipt },
      startStep() {
        attempt.id = randomUUID();
      },
      follow,
      pin,
      retireRecipient() {
        recipientLive = false;
      },
    };
  }

  it('pins ordinary material history through model delivery and the final Web frame after Brand Media is offline', async (test) => {
    await openModelGate(test);
    const f = await setup();
    const { db } = isolated;
    const material = await publishBrandMediaReference(isolated, f.context);
    const newlyQuoted = await publishBrandMediaReference(isolated, f.context);
    const source = {
      kind: 'link' as const,
      url:
        'https://allricevm.bplabs.xyz/r/' +
        encodeReferenceShortId(material.pin.revisionId),
    };
    const current = {
      kind: 'link' as const,
      url:
        'https://allricevm.bplabs.xyz/r/' +
        encodeReferenceShortId(newlyQuoted.pin.revisionId),
    };
    const { admission, follow } = await modelInbox(f, f.a, {
      active: test.signal,
      history: { brandMediaHistory: [source] },
    });
    expect(admission.ordinaryAttemptEvidence).toBeDefined();
    expect(admission.withSourceDelivery).toBeDefined();
    expect(admission.withCurrentMaterialDelivery).toBeDefined();
    const { runId } = admission.execution;
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${runId},${f.a.organizationId},${f.a.workspaceId},${f.a.personId},'running','{"generation":"4.0"}')
      on conflict do nothing`;
    const firstWrite = vi.fn(async () => {});
    await db.begin((tx) =>
      withDEntryAccountFirstModelDispatch(
        f.context,
        f.a,
        test.signal,
        firstWrite,
        tx,
        (locked, active, readPrincipal) => {
          expect(locked).toBe(tx);
          return admission.lockAdmission(active, tx, readPrincipal);
        },
      ),
    );
    expect(firstWrite).toHaveBeenCalledOnce();

    const emit = vi.fn(async () => {});
    const backendReads = follow.mock.calls.length;
    const begin = vi.spyOn(db, 'begin');
    try {
      await admission.withCurrentMaterialDelivery!(test.signal, emit, false, [
        current,
      ]);
      expect(begin).toHaveBeenCalledOnce();
    } finally {
      begin.mockRestore();
    }
    expect(follow).toHaveBeenCalledTimes(backendReads);
    expect(emit).toHaveBeenCalledOnce();

    const ctx = new Context();
    test.onTestFinished(async () => {
      await ctx.fiber.dispose();
    });
    await ctx.plugin(SessionStore);
    ctx.provide('tokenMeter', { estimateMessage: () => 1 });
    const history = installModelDisclosureHistory(ctx, z, {
      appendPluginRecord,
      pluginRecordOf,
    });
    const id = SessionId(f.a.nativeSessionId);
    const session = await createFixtureSession(ctx, id, {});
    session.append('turn/start', { turn: 1 });
    const older = session.append('step/start', { turn: 1, step: 1 });
    const legacyRecord = {
      phase: 'assistant' as const,
      anchor: older.seq,
      claims: {},
      disclosurePolicy:
        accountDisclosurePolicy as typeof accountDisclosurePolicy,
      brandMediaGrant: {
        version: 1,
        sessionId: id,
        grant: null,
        human: true,
        replayed: false,
        history: [source],
      },
    };
    appendPluginRecord(session, accountHistoryRecord, legacyRecord);
    const olderText = 'Previously authorized material A';
    const oldDirectText = 'Legacy direct material B';
    const oldCombinedText = 'Legacy material B with older proof for A';
    const protectedText = 'New material B and historical A';
    const unrelatedText = 'Independent reply remains available';
    const reply = (turn: number, step: number, text: string) =>
      session.append(
        'assistant/message',
        {
          turn,
          step,
          stream: [],
          message: createAssistantMessage({
            source: { provider: 'fixture', model: 'model' },
            content: [{ type: 'text', text }],
          }),
        },
        { surfaceOp: 'append' },
      );
    reply(1, 1, olderText);
    session.append('step/end', { turn: 1, step: 1 });
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    session.append('turn/start', { turn: 2 });
    session.append('step/start', { turn: 2, step: 1 });
    session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: current.url }],
      }),
      { surfaceOp: 'append' },
    );
    reply(2, 1, oldDirectText);
    session.append('step/end', { turn: 2, step: 1 });
    const legacyCombined = session.append('step/start', { turn: 2, step: 2 });
    appendPluginRecord(session, accountHistoryRecord, {
      ...legacyRecord,
      anchor: legacyCombined.seq,
    });
    reply(2, 2, oldCombinedText);
    session.append('step/end', { turn: 2, step: 2 });
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
    session.append('turn/start', { turn: 3 });
    const open = session.append('step/start', { turn: 3, step: 1 });
    const attemptId = randomUUID();
    const opening = { id: attemptId, cursor: open.seq };
    history.record(id, { brandMediaHistory: [source] }, 'assistant', opening);
    history.record(
      id,
      { materialHistory: [current] },
      'assistant',
      opening,
      admission.currentMaterialLoginIds,
    );
    const output = reply(3, 1, protectedText);
    session.append('step/end', { turn: 3, step: 1 });
    session.append('turn/end', { turn: 3, reason: { kind: 'completed' } });
    session.append('turn/start', { turn: 4 });
    session.append('step/start', { turn: 4, step: 1 });
    reply(4, 1, unrelatedText);
    const snapshot = () => ({
      type: 'snapshot',
      cursor: session.seq - 1,
      records: session
        .snapshotEvents()
        .map((event) => ({ type: 'event', event })),
    });
    const projectWeb = async (
      frame: unknown,
      cursor?: DEntryModelFollowCursor,
    ) => {
      const proof = await history.read(id, frame, test.signal, cursor);
      if (!proof) throw Error('Missing material delivery evidence');
      return db.begin(async (tx) => {
        const login = await modelSelection.readDEntryLoginDispatchDeadline(
          tx,
          f.context,
        );
        const verdict = await lockDEntryModelDisclosure(
          tx,
          f.initial,
          f.context.sessionId!,
          f.a,
          proof,
          test.signal,
          login,
        );
        return JSON.stringify(
          projectDEntryModelHistory(frame, proof, verdict()),
        );
      });
    };
    const beforeRevocation = await projectWeb(snapshot());
    expect(beforeRevocation).toContain(protectedText);
    expect(beforeRevocation).toContain(oldDirectText);
    expect(beforeRevocation).toContain(oldCombinedText);
    await newlyQuoted.revoke();
    await expect(
      admission.withCurrentMaterialDelivery!(test.signal, emit, false, [
        current,
      ]),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    expect(emit).toHaveBeenCalledOnce();
    const frame = {
      type: 'assistant-stream',
      frame: {
        type: 'chunk',
        attemptId,
        index: 0,
        revision: 2,
        time: 0,
        chunk: { type: 'text-delta', index: 0, text: protectedText },
      },
    };
    const cursor = {
      attempt: { attemptId, startedAfterSeq: open.seq, turn: 3, step: 1 },
    };
    expect(await projectWeb(frame, cursor)).not.toContain(protectedText);
    expect(
      await projectWeb(
        {
          type: 'assistant-stream',
          frame: {
            type: 'end',
            attemptId,
            index: 1,
            revision: 3,
            outcome: {
              kind: 'committed',
              eventType: 'assistant/message',
              seq: output.seq,
            },
          },
        },
        cursor,
      ),
    ).toContain('abandoned');
    const afterCurrent = await projectWeb(snapshot());
    expect(afterCurrent).not.toContain(protectedText);
    expect(afterCurrent).not.toContain(oldDirectText);
    expect(afterCurrent).not.toContain(oldCombinedText);
    expect(afterCurrent).toContain(olderText);
    await admission.withSourceDelivery!(test.signal, emit);
    await material.revoke();
    await expect(
      admission.withSourceDelivery!(test.signal, emit),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    expect(emit).toHaveBeenCalledTimes(2);
    const afterBoth = await projectWeb(snapshot());
    expect(afterBoth).not.toContain(olderText);
    expect(afterBoth).toContain(unrelatedText);

    session.append('step/end', { turn: 4, step: 1 });
    session.append('turn/end', { turn: 4, reason: { kind: 'completed' } });
    session.append('turn/start', { turn: 5 });
    const { seq: unreadAnchor } = session.append('step/start', {
      turn: 5,
      step: 1,
    });
    session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: current.url }],
      }),
      { surfaceOp: 'append' },
    );
    const unreadOpening = { id: randomUUID(), cursor: unreadAnchor };
    history.record(id, {}, 'assistant', unreadOpening);
    history.record(id, { materialHistory: [] }, 'assistant', unreadOpening);
    const retryOpening = { id: randomUUID(), cursor: unreadAnchor };
    history.record(id, {}, 'assistant', retryOpening);
    // A late verdict from the first attempt cannot vouch for the retry.
    history.record(id, { materialHistory: [] }, 'assistant', unreadOpening);
    const retryText = 'Pending source authority';
    const retryFrame = {
      type: 'assistant-stream',
      frame: {
        type: 'chunk',
        attemptId: retryOpening.id,
        index: 0,
        revision: 2,
        time: 0,
        chunk: { type: 'text-delta', index: 0, text: retryText },
      },
    };
    const retryCursor = {
      attempt: {
        attemptId: retryOpening.id,
        startedAfterSeq: unreadAnchor,
        turn: 5,
        step: 1,
      },
    };
    expect(await projectWeb(retryFrame, retryCursor)).not.toContain(retryText);
    history.record(id, { materialHistory: [] }, 'assistant', retryOpening);
    expect(
      await history.read(id, retryFrame, test.signal, retryCursor),
    ).toBeUndefined();
    const unavailableText =
      'No material was read because the shared link is unavailable';
    reply(5, 1, unavailableText);
    expect(await projectWeb(snapshot())).toContain(unavailableText);
  });

  it('batches 0, 1, 8 and 50 material source pins and serializes withdrawal against their transaction', async (test) => {
    const f = await setup();
    const { db, storageRoot } = isolated;
    const storage = new LocalStorageAdapter(storageRoot);
    const sources = [];
    for (let index = 0; index < 50; index++) {
      sources.push(
        await publishReference(
          f.context,
          {
            origin: 'upload',
            workspaceId: f.a.workspaceId,
            requestId: randomUUID(),
            audience: { scope: 'personal', departmentIds: [] },
            fileName: `proof-${index}.txt`,
            mediaType: 'text/plain',
            contentBase64: Buffer.from(`isolated source ${index}`).toString(
              'base64',
            ),
          },
          storage,
        ),
      );
    }
    const selectors = sources.map(({ revisionId }) => ({
      kind: 'link' as const,
      url:
        'https://allricevm.bplabs.xyz/r/' + encodeReferenceShortId(revisionId),
    }));
    const samples = [];
    for (const count of [0, 1, 8, 50]) {
      samples.push(
        await db.begin(async (tx) => {
          let statements = 0;
          const measured = new Proxy(tx, {
            apply(target, receiver, args) {
              if ((args[0] as TemplateStringsArray | undefined)?.raw)
                statements++;
              return Reflect.apply(target, receiver, args);
            },
          });
          const pins = selectors.slice(0, count);
          const checked = await readDEntryMaterialHistory(
            measured,
            f.context,
            f.a.threadId,
            pins,
            true,
          );
          expect(pins.filter(checked.allows)).toHaveLength(count);
          return statements;
        }),
      );
    }
    expect(samples).toEqual([0, samples[1], samples[1], samples[1]]);
    expect(samples[1]).toBeLessThanOrEqual(45);

    const pinned = deferred();
    let blockerPid: number | undefined;
    const release = deferred();
    const protectedRead = db.begin(async (tx) => {
      const checked = await readDEntryMaterialHistory(
        tx,
        f.context,
        f.a.threadId,
        selectors,
        true,
      );
      const [backend] = await tx<
        { pid: number }[]
      >`select pg_backend_pid() as pid`;
      blockerPid = backend!.pid;
      pinned.resolve();
      await release.promise;
      expect(selectors.every(checked.allows)).toBe(true);
    });
    let revoke: Promise<unknown> | undefined;
    try {
      await Promise.race([
        pinned.promise,
        protectedRead.then(() => {
          throw Error('Missing material pin');
        }),
      ]);
      if (blockerPid === undefined)
        throw Error('Missing material lock backend');
      const pid = blockerPid;
      revoke = changeReferencePublication(f.context, sources[1]!.sourceId, {
        workspaceId: f.a.workspaceId,
        action: 'delete',
        expectedRevision: 1,
        requestId: randomUUID(),
      });
      void revoke.catch(() => {});
      await vi.waitFor(async () => {
        const [blocked] =
          await db`select pid from pg_stat_activity where ${pid}=any(pg_blocking_pids(pid))`;
        expect(blocked).toBeDefined();
      });
      release.resolve();
      await revoke;
      await db.begin(async (tx) => {
        const checked = await readDEntryMaterialHistory(
          tx,
          f.context,
          f.a.threadId,
          selectors,
          true,
        );
        expect(selectors.filter(checked.allows)).toEqual(
          selectors.filter((_, index) => index !== 1),
        );
      });
    } finally {
      release.resolve();
      await Promise.allSettled([protectedRead, revoke]);
    }
    test.signal.throwIfAborted();
  }, 45_000);

  it.for(['current', 'replaced'] as const)(
    'rechecks the %s claim after waiting past 500ms for the VM writer',
    async (claim, test) => {
      const f = await setup();
      await openModelGate(test);
      const active = test.signal;
      const { admission } = await modelInbox(f, f.a, { active });
      const db = isolated.db;
      const locked = deferred();
      const release = deferred();
      let writerPid: number | undefined;
      const writer = db.begin(async (tx) => {
        await tx`select vm_id from person_virtual_machines
          where person_id=${f.initial.personId} for update`;
        const [backend] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        writerPid = backend!.pid;
        locked.resolve();
        await release.promise;
        if (claim === 'replaced')
          await tx`update allrice_d_entry_task_queue set claim_id=${randomUUID()}
            where id=${admission.execution.runId}`;
      });
      let read: Promise<unknown> | undefined;
      try {
        await Promise.race([locked.promise, writer]);
        const result = admission
          .assertAdmission(active)
          .catch((error: unknown) => error);
        read = result;
        await vi.waitFor(async () => {
          const [waiting] = await db`select pid from pg_stat_activity
            where datname=current_database() and wait_event_type='Lock'
              and ${writerPid!}=any(pg_blocking_pids(pid))
              and query like '%from person_virtual_machines%for share%'`;
          expect(waiting).toBeDefined();
        });
        await delay(700, undefined, { signal: active });
        release.resolve();
        await writer;
        if (claim === 'current') expect(await result).toBeUndefined();
        else
          expect(await result).toMatchObject({ code: 'AUTHORIZATION_DENIED' });
      } finally {
        release.resolve();
        await Promise.allSettled([writer, read]);
      }
    },
  );

  it('settles a cancelled model admission while the pool is still occupied', async (test) => {
    const f = await setup();
    await openModelGate(test);
    const { admission } = await modelInbox(f, f.a, { active: test.signal });
    const pool = database.createDedicatedDatabase(isolated.db, {
      max: 1,
      lockTimeoutMs: 500,
      statementTimeoutMs: 1500,
    });
    const acquired = deferred();
    const release = deferred();
    const occupied = pool.begin(async () => {
      acquired.resolve();
      await release.promise;
    });
    const getDatabase = vi.mocked(database.getDatabase);
    let checked: Promise<unknown> | undefined;
    try {
      await Promise.race([acquired.promise, occupied]);
      getDatabase.mockReturnValue(pool);
      const caller = new AbortController();
      const closed = Error('model request closed');
      checked = admission
        .assertAdmission(caller.signal)
        .catch((error: unknown) => error);
      caller.abort(closed);
      expect(await waitForPromptFact(checked, AbortSignal.timeout(750))).toBe(
        closed,
      );
    } finally {
      getDatabase.mockReturnValue(isolated.db);
      release.resolve();
      await Promise.allSettled([occupied, checked]);
      await pool.end({ timeout: 3 });
    }
  });

  it('rolls back a managed reservation when the task runtime revokes during A5', async (test) => {
    const f = await setup();
    await openModelGate(test);
    const active = test.signal;
    const runtime = new AbortController();
    const { admission } = await modelInbox(f, f.a, {
      active,
      taskRuntimeRevoked: runtime.signal,
    });
    const bound = await admission.bind(
      {
        context: admission.context,
        vm: f.initial,
        execution: admission.execution,
        employeeInstanceId: f.a.employeeInstanceId,
        employeeRelease: admission.identity.employeeVersionId,
        allriceThreadRef: f.a.threadId,
        native: {
          instanceId: admission.guest.nativeInstanceId,
          profile: admission.guest.modelAdapterId!,
          sessionId: f.a.nativeSessionId,
          rootSessionId: f.a.nativeSessionId,
          parentSessionId: null,
          callId: randomUUID(),
          attemptKind: 'assistant',
          attemptId: admission.attempt.id,
          attemptTurn: admission.attempt.turn,
          attemptCursor: admission.attempt.cursor,
        },
        executionGeneration: '4.0',
        gatewayRelease: 'fixture',
        provider: 'deepseek',
        model: 'fixture',
      },
      active,
    );
    const revoked = Error('account task runtime stopped');
    const reserve = vi.fn(async (tx: EmployeeInboxTransaction) => {
      const gateway = createPostgresModelGatewayStore(
        isolated.db,
        undefined,
        tx,
      );
      await gateway.reserveNativeCall!(bound.call);
      runtime.abort(revoked);
    });
    await expect(
      admission.withModelEvidence!(bound, active, false, reserve),
    ).rejects.toBe(revoked);
    expect(reserve).toHaveBeenCalledOnce();
    expect(
      await isolated.db`select id from allrice_model_gateway_calls
      where person_id=${f.initial.personId}`,
    ).toEqual([]);
    expect(admission.guest.revoked.aborted).toBe(false);
  });

  async function openModelInboxGateway(
    model: Awaited<ReturnType<typeof modelInbox>>,
    report?: () => Promise<void>,
    pool?: typeof isolated.db,
    options: {
      beforePayload?(signal: AbortSignal): Promise<void>;
      beforeTerminal?(signal: AbortSignal): Promise<void>;
      messages?: GenerateOptions['messages'];
      text?: string;
    } = {},
  ) {
    const body: Buffer[] = [];
    const writerBackends = new Set<number>();
    const resources: (() => Promise<void>)[] = [];
    async function close() {
      const failures: unknown[] = [];
      for (const release of resources.splice(0).reverse()) {
        try {
          await release();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length)
        throw new AggregateError(failures, 'Fixture gateway cleanup failed');
    }
    try {
      const execution = createProductionNativeModelExecution();
      type Attach = typeof execution.attach;
      const current = createProductionPersonVmAuthority(signal);
      resources.push(() => current.close());
      const reserve = vi.fn<Parameters<Attach>[0]['reserveNativeModelCall']>();
      const route = {
        provider: 'deepseek',
        model: 'fixture',
        transport: 'sse',
      } as const;
      const issueReference: Parameters<Attach>[0]['issueReference'] = async (
        _call,
        active,
        issue,
      ) => issue(active);
      const attached = await execution.attach(
        {
          lifetime: signal,
          current,
          issueReference,
          reserveNativeModelCall: reserve,
          nativeMemory: {
            ...createProductionNativeMemorySource(),
            moduleConfigRevisionRef: 'sha256:' + 'a'.repeat(64),
          },
          providers: { applicationBuild: { manifestDigest: 'fixture-build' } },
          account: model.owner,
        } as unknown as Parameters<Attach>[0],
        {
          routeRevoked: signal,
          route: { ...route, classify: () => null },
          assertRouteCurrent: async () => signal,
          bindReference() {},
          issueCall: async () => 'fixture-reference',
          confirmTransportStopped: vi.fn(),
          readModelMetadata: vi.fn(),
        },
      );
      resources.push(() => attached.close());
      const server = createServer((request, reply) => {
        request.on('data', (chunk: Buffer) => body.push(chunk));
        request.once('end', () => {
          reply.writeHead(200, { 'content-type': 'text/event-stream' });
          reply.end(
            'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          );
        });
      });
      resources.push(() => closeServer(server));
      const endpoint = await listen(server);
      const transport = createOwnedModelTransport('account-first-write');
      resources.push(() => transport.close());
      let call: ModelCallBinding;
      const withRoute = createProductionAccountModelDispatch(
        execution.authority,
        {
          matches: () => true,
          accountModelSelection: undefined,
        },
      );
      const withPeerRoute: typeof withRoute = (
        selected,
        active,
        authority,
        effort,
        send,
        transaction,
      ) => {
        expect(database.getDatabase()).toBe(pool);
        expect(transaction).toBeUndefined();
        return withAccountModelDispatchTransaction(
          true,
          active,
          transaction,
          async (borrowed, writer) => {
            if (!borrowed) throw Error('Missing peer business transaction');
            const [backend] = await borrowed<
              { pid: number }[]
            >`select pg_backend_pid() as pid`;
            const guard = await execution.authority.lockAccountExecution!(
              selected,
              writer,
              borrowed,
            );
            await withRoute(
              selected,
              writer,
              authority,
              effort,
              (current, assertCurrent, lifetime) => {
                expect(current).toBe(borrowed);
                writerBackends.add(backend!.pid);
                return send(
                  current,
                  () => {
                    guard?.();
                    assertCurrent?.();
                  },
                  lifetime ?? writer,
                );
              },
              borrowed as Parameters<typeof withRoute>[5],
            );
          },
        );
      };
      const gateway = await gatewayFixture({
        nextBinding: () => call,
        authority: {
          ...execution.authority,
          withAccountModelDispatch: pool ? withPeerRoute : withRoute,
          ...(options.beforeTerminal && {
            openDelivery(binding, lifetime) {
              const delivery = execution.authority.openDelivery!(
                binding,
                lifetime,
              );
              if (!delivery?.deliverTerminal)
                throw Error('Missing terminal delivery');
              return {
                ...delivery,
                async deliverTerminal(active, write) {
                  await options.beforeTerminal!(active);
                  return delivery.deliverTerminal!(active, write);
                },
              };
            },
          }),
        },
        provider: {
          classify: () => ({
            kind: 'model',
            protocol: 'openai-chat-completions',
          }),
          fetchOwned: transport.fetchOwned,
          requireTransportProof: true,
          async *stream(call, input, active) {
            const response = await fetch(endpoint, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                model: call.model,
                ...(options.messages && { messages: input.messages }),
              }),
              signal: active,
            });
            await response.text();
            await options.beforePayload?.(active);
            yield {
              type: 'text-delta',
              index: 0,
              text: options.text ?? 'report fixture',
            };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        },
      });
      resources.push(() => gateway.close());
      const wire: string[] = [];
      if (options.messages) {
        gateway.server.on('request', (_request, response) => {
          const write = response.write.bind(response);
          response.write = ((chunk: Buffer | string, ...args: unknown[]) => {
            wire.push(chunk.toString());
            return Reflect.apply(write, response, [chunk, ...args]);
          }) as typeof response.write;
        });
      }
      const stream = (caller: AbortSignal) =>
        gateway.adapter.stream({
          ...gateway.input(caller),
          ...(options.messages && { messages: options.messages }),
          ...(model.kind === 'compaction' && {
            purpose: 'compaction' as const,
          }),
        });
      return {
        stream,
        wire,
        body,
        writerBackends,
        async prepare(caller: AbortSignal) {
          const content = Buffer.from(
            JSON.stringify({
              ...model.selection,
              provider: route.provider,
              model: route.model,
            }),
          );
          const request = Object.assign(Readable.from([content]), {
            headers: {
              'content-length': String(content.length),
              'content-type': 'application/json',
            },
            method: 'POST',
            httpVersionMajor: 1,
            httpVersionMinor: 1,
          }) as IncomingMessage;
          const response = new ServerResponse(request);
          const reference = await attached.references![
            model.kind === 'compaction' ? 1 : 0
          ]!.resolve!(request, model.host, caller);
          await reference.dispatch(response, caller);
          expect(response.statusCode).toBe(200);
          call = reserve.mock.lastCall![0];
          attached.redeem!(call, caller);
          return {
            liveLogins: response.getHeader('x-allrice-live-disclosure-logins'),
            teamReturn: response.getHeader('x-allrice-team-return-disclosure'),
          };
        },
        async collect(revoked: boolean, caller: AbortSignal) {
          const frames: Awaited<ReturnType<typeof gateway.collect>> = [];
          try {
            for await (const frame of stream(caller)) {
              frames.push(frame);
              if (frame.type === 'text-delta') await report?.();
            }
            if (revoked) {
              expect(frames).toMatchObject([
                {
                  type: 'finish',
                  reason: {
                    kind: 'error',
                    failure: { code: 'AUTHORIZATION_DENIED' },
                  },
                },
              ]);
            } else {
              expect(frames.at(-1)).toMatchObject({
                type: 'finish',
                reason: { kind: 'stop' },
              });
            }
          } catch (error) {
            const failure =
              error instanceof LlmError && error.code === 'CONNECTION_CLOSED'
                ? error.cause
                : error;
            if (
              !revoked ||
              !(failure instanceof TypeError) ||
              !failure.cause ||
              typeof failure.cause !== 'object' ||
              !('code' in failure.cause) ||
              failure.cause.code !== 'UND_ERR_SOCKET'
            )
              throw error;
            expect(frames).toEqual([]);
          }
          model.startStep();
          return frames;
        },
        async run(revoked = false, caller = signal) {
          await this.prepare(caller);
          return this.collect(revoked, caller);
        },
        close,
      };
    } catch (error) {
      try {
        await close();
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          'Fixture gateway initialization failed',
          { cause: error },
        );
      }
      throw error;
    }
  }

  function joinTestWork<T>(
    test: TestContext,
    operation: (
      active: AbortSignal,
      openGate: () => Promise<void>,
    ) => Promise<T>,
  ) {
    test.signal.throwIfAborted();
    const stop = new AbortController();
    const active = AbortSignal.any([test.signal, stop.signal]);
    let releaseGate: (() => Promise<void>) | undefined;
    // Finished hooks are LIFO. Keep gate disposal in its own hook so it
    // still runs if joining the case itself hits the runner's hook deadline.
    test.onTestFinished(async () => {
      await releaseGate?.();
    });
    test.onTestFinished(async () => {
      stop.abort();
      await Promise.allSettled([pending]);
    });
    const pending = operation(active, () =>
      openModelGate(test, (release) => {
        releaseGate = release;
      }),
    );
    return pending;
  }

  async function whileGuestIsSlow(
    caller: AbortSignal,
    operation: (
      block: () => Promise<void>,
      active: AbortSignal,
    ) => Promise<void>,
    concurrent: (active: AbortSignal) => Promise<unknown>,
  ) {
    caller.throwIfAborted();
    const entered = deferred();
    const release = deferred();
    const stop = new AbortController();
    const active = AbortSignal.any([caller, stop.signal]);
    const pending = operation(async () => {
      entered.resolve();
      await release.promise;
    }, active);
    const premature = pending.then(() => {
      throw Error('Guest operation finished before the barrier was released');
    });
    let peer: Promise<unknown> | undefined;
    try {
      await waitForPromptFact(
        Promise.race([entered.promise, premature]),
        AbortSignal.any([active, AbortSignal.timeout(8_000)]),
      );
      active.throwIfAborted();
      // The Guest stays blocked until the peer writes and lock checks complete.
      // This contention window must fit the production cold preference deadline.
      const timeout = AbortSignal.timeout(2_200);
      peer = concurrent(active);
      try {
        await waitForPromptFact(
          Promise.race([peer, premature]),
          AbortSignal.any([active, timeout]),
        );
      } catch (error) {
        if (error === timeout.reason)
          throw Error(
            'The peer writes did not complete while the Guest was blocked',
            {
              cause: error,
            },
          );
        throw error;
      }
    } catch (error) {
      stop.abort(error);
      release.resolve();
      await Promise.allSettled([pending, peer]);
      throw error;
    }
    release.resolve();
    await pending;
  }

  async function independentFirstWrites(
    blocked: Awaited<ReturnType<typeof setup>>,
    foreign: Awaited<ReturnType<typeof setup>>,
    pool: typeof isolated.db,
    caller: AbortSignal,
  ) {
    caller.throwIfAborted();
    await blocked.queue.configureAccount(blocked.initial.personId, 3);
    const sibling = await modelInbox(blocked, blocked.b, { active: caller });
    const other = await modelInbox(foreign, foreign.a, { active: caller });
    return async (
      scenario: (
        write: (active: AbortSignal) => Promise<void>,
      ) => Promise<void>,
    ) => {
      const peers: Awaited<ReturnType<typeof openModelInboxGateway>>[] = [];
      const operations: Promise<unknown>[] = [];
      const startup = new AbortController();
      const active = AbortSignal.any([caller, startup.signal]);
      try {
        const siblingGateway = await openModelInboxGateway(
          sibling,
          undefined,
          pool,
        );
        peers.push(siblingGateway);
        const otherGateway = await openModelInboxGateway(
          other,
          undefined,
          pool,
        );
        peers.push(otherGateway);
        // Reference issuance and server startup are fixture preparation.
        // Sending through the real shared-pool writer starts inside the barrier.
        active.throwIfAborted();
        const preparation = peers.map((peer) => peer.prepare(active));
        operations.push(...preparation);
        await waitForPromptFact(
          Promise.all(preparation),
          AbortSignal.any([active, AbortSignal.timeout(8_000)]),
        );
        for (const peer of peers) expect(peer.body).toHaveLength(0);
        await scenario(async (active) => {
          const writes = peers.map((peer) => peer.collect(false, active));
          operations.push(...writes);
          await Promise.all(writes);
          for (const peer of peers) {
            expect(peer.body.length).toBeGreaterThan(0);
            expect(peer.writerBackends.size).toBe(1);
          }
        });
      } finally {
        startup.abort();
        const closing = peers.map((peer) => peer.close());
        await Promise.allSettled([...closing, ...operations]);
        await Promise.all(closing);
      }
    };
  }

  it('joins the bare scheduled writer after its real PostgreSQL connection is lost', async () => {
    const pinned = gatewayDeferred<number>();
    const stopped = deferred();
    const socketJoined = deferred();
    const write = vi.fn();
    let returned = false;
    const pending = withAccountModelDispatchTransaction(
      true,
      signal,
      undefined,
      async (transaction, active) => {
        if (!transaction) throw Error('Missing scheduled write transaction');
        const [record] = await transaction<{ pid: number }[]>`
          select pg_backend_pid() as pid`;
        pinned.resolve(record!.pid);
        await new Promise<void>((resolve) => {
          if (active.aborted) resolve();
          else
            active.addEventListener('abort', () => resolve(), { once: true });
        });
        stopped.resolve();
        await socketJoined.promise;
        active.throwIfAborted();
        write();
      },
    ).finally(() => {
      returned = true;
    });
    void pending.catch(() => {});
    try {
      const pid = await waitForPromptFact(pinned.promise, signal);
      await isolated.db`select pg_terminate_backend(${pid})`;
      await waitForPromptFact(stopped.promise, signal);
      expect(returned).toBe(false);
    } finally {
      socketJoined.resolve();
    }
    await expect(pending).rejects.toMatchObject({
      code: expect.stringMatching(/^(57P01|CONNECTION_CLOSED)$/),
    });
    expect(write).not.toHaveBeenCalled();
  });

  it(
    'lets other employees and accounts write while Team follow is slow and rechecks the recipient at first write',
    (test) =>
      joinTestWork(test, async (active, openGate) => {
        const fixture = await setup();
        active.throwIfAborted();
        await openGate();
        await verifyTeamFirstWrite(fixture, active);
      }),
    30_000,
  );

  it('admits a draft after a legacy Team revocation and preserves an exact prior admission', async () => {
    const f = await setup();
    const { db } = isolated;
    const employee = await requireEmployeePanelsAccess(
      f.context,
      {
        workspaceId: f.a.workspaceId,
        employeeInstanceId: f.a.employeeInstanceId,
      },
      db,
    );
    await changeTeamTaskPlugin(
      f.context,
      employee,
      {
        operation: 'install',
        revision: 0,
        employeeIds: [f.a.employeeInstanceId],
      },
      signal,
      db,
    );
    const request = {
      requestId: 'draft-original',
      input: { text: 'draft body' },
    };
    const options = { guardFirstPrompt: true as const };
    const admit = (input = request) =>
      f.queue.enqueuePrompt(f.context, f.a, input, signal, undefined, options);
    const original = await admit();
    await changeTeamTaskPlugin(
      f.context,
      employee,
      { operation: 'uninstall', revision: 1 },
      signal,
      db,
    );
    await expect(
      admit({ ...request, requestId: 'draft-after-revocation' }),
    ).resolves.toMatchObject({ state: 'queued' });
    await expect(admit()).resolves.toEqual(original);
    await expect(
      admit({ ...request, input: { text: 'different body' } }),
    ).rejects.toThrow('D_ENTRY_TASK_REQUEST_CONFLICT');
    expect(
      await db`select request_id from allrice_d_entry_task_queue where person_id=${f.a.personId}`,
    ).toEqual(
      expect.arrayContaining([
        { request_id: 'draft-original' },
        { request_id: 'draft-after-revocation' },
      ]),
    );
  });

  it('preserves the unresolved original unless a legacy root already has a native receipt', async () => {
    const f = await setup();
    const prompt = (requestId: string, guard = false) =>
      f.queue.enqueuePrompt(
        f.context,
        f.a,
        {
          requestId,
          input: {
            request: {
              sessionId: f.a.nativeSessionId,
              requestId,
              content: [{ type: 'text', text: requestId }],
            },
          },
        },
        signal,
        undefined,
        guard ? { guardFirstPrompt: true } : undefined,
      );
    const unknown = await prompt('legacy-unconfirmed');
    const first = (await f.queue.reserve(f.initial))!;
    expect(first.id).toBe(unknown.id);
    const dispatched = (await f.queue.arm(f.initial, first, 'dispatch'))!;
    expect(await f.queue.closeUnconfirmedDispatch(f.initial, dispatched)).toBe(
      true,
    );
    await expect(
      f.queue.read(f.context, undefined, f.a.threadId),
    ).resolves.toMatchObject({
      firstPrompt: {
        requestId: 'legacy-unconfirmed',
        state: 'failed',
        nativeAccepted: false,
      },
    });
    await expect(prompt('blocked-unconfirmed', true)).resolves.toMatchObject({
      unresolvedFirstPrompt: true,
      originalRequestId: 'legacy-unconfirmed',
    });

    // This ticket represents a subsequent message admitted by the old behavior.
    const next = await prompt('legacy-followup');
    const reserved = (await f.queue.reserve(f.initial))!;
    expect(reserved.id).toBe(next.id);
    const armed = (await f.queue.arm(f.initial, reserved, 'dispatch'))!;
    expect(await f.queue.accepted(f.initial, armed, acceptance(armed))).toBe(
      true,
    );
    const [accepted] = await f.queue.readActiveAttempts(f.initial);
    expect(
      await f.queue.terminal(f.initial, accepted!, 'succeeded', 'terminal'),
    ).toBe(true);
    expect(
      (await f.queue.read(f.context, undefined, f.a.threadId)).firstPrompt,
    ).toBeUndefined();
    await expect(prompt('current-followup', true)).resolves.toMatchObject({
      state: 'queued',
    });
  });

  it('definitively rejects a new draft before enqueue on a competing model selection lock', async () => {
    const f = await setup();
    const { db } = isolated;
    await db.begin(async (tx) => {
      await lockDEntryAccountModelSelection(tx, f.a, true);
      await expect(
        f.queue.enqueuePrompt(
          f.context,
          f.a,
          { requestId: 'model-busy', input: { text: 'not inserted' } },
          signal,
          undefined,
          {
            draft: {
              model: {
                revision: 1,
                provider: 'openai-codex',
                model: 'gpt-6.2-sol',
                reasoningEffort: 'high',
              },
            },
          },
        ),
      ).rejects.toBeInstanceOf(DEntryDraftPromptConflict);
    });
    expect(
      await db`select id from allrice_d_entry_task_queue where request_id='model-busy'`,
    ).toEqual([]);
  });

  async function verifyTeamFirstWrite(
    f: Awaited<ReturnType<typeof setup>>,
    signal: AbortSignal,
  ) {
    const { db } = isolated;
    const employee = await requireEmployeePanelsAccess(
      f.context,
      {
        workspaceId: f.a.workspaceId,
        employeeInstanceId: f.a.employeeInstanceId,
      },
      db,
    );
    await changeTeamTaskPlugin(
      f.context,
      employee,
      {
        operation: 'install',
        revision: 0,
        employeeIds: [f.a.employeeInstanceId],
      },
      signal,
      db,
    );
    const teamGrantEpoch = await db.begin((tx) =>
      readTeamTaskPluginGrant(tx, f.a),
    );
    if (!teamGrantEpoch) throw Error('Missing Team grant');
    let preference = { enabled: true, revision: 1 };
    const readPreference = async () => preference;
    const team = await modelInbox(f, f.a, {
      teamGrantEpoch,
      readTeamReturnPreference: Object.assign(readPreference, {
        checkReady: readPreference,
      }),
      active: signal,
    });
    const pool = database.createDedicatedDatabase(db, {
      max: 1,
      lockTimeoutMs: 500,
      statementTimeoutMs: 1500,
    });
    const gateway = await openModelInboxGateway(team);
    const getDatabase = vi.mocked(database.getDatabase);
    try {
      const foreign = await setup();
      const withPeers = await independentFirstWrites(f, foreign, pool, signal);
      signal.throwIfAborted();
      getDatabase.mockReturnValue(pool);
      const acquire = team.pin.getMockImplementation()!;
      await withPeers((write) =>
        whileGuestIsSlow(
          signal,
          async (block, active) => {
            team.pin.mockImplementationOnce(async (...args) => {
              await block();
              return acquire(...args);
            });
            expect(await gateway.run(false, active)).toContainEqual(
              expect.objectContaining({ type: 'text-delta' }),
            );
          },
          write,
        ),
      );
      expect(team.follow.mock.calls.some((args) => args[5])).toBe(false);
      const delivered = gateway.body.length;
      expect(delivered).toBeGreaterThan(0);
      team.pin.mockImplementationOnce((address, proof, active, write) =>
        acquire(address, proof, active, async (fenced) => {
          await withTeamTaskEmployeeMutation(f.a, signal, async () => {
            preference = { enabled: false, revision: 2 };
          });
          await write(fenced);
        }),
      );
      await gateway.run(true, signal);
      expect(preference).toEqual({ enabled: false, revision: 2 });
      expect(gateway.body).toHaveLength(delivered);
      preference = { enabled: true, revision: 3 };
      team.retireRecipient();
      const acquisitions = team.pin.mock.calls.length;
      await gateway.run(true, signal);
      expect(team.pin).toHaveBeenCalledTimes(acquisitions + 1);
      expect(team.follow.mock.calls.some((args) => args[5])).toBe(false);
      expect(gateway.body).toHaveLength(delivered);
    } finally {
      try {
        await gateway.close();
      } finally {
        getDatabase.mockReturnValue(db);
        await pool.end({ timeout: 0 });
      }
    }
  }

  function goalRequest(requestId: string = randomUUID()) {
    return {
      requestId,
      mutation: {
        operation: 'create' as const,
        objective: '逐条检查验收记录并报告差异',
        maxGoalRounds: 2,
      },
    };
  }

  function goalMutation(
    activation: DEntryGoalActivation,
  ): DEntryGoalMutationReceipt {
    return {
      scope: activation.scope,
      operation: 'create',
      goalId: 'goal-' + randomUUID(),
      revision: 1,
      maxRounds: 2,
      nextRound: 1,
      receiptId: randomUUID(),
      mutationCursor: 5,
    };
  }

  function goalRound(
    mutation: DEntryGoalMutationReceipt,
    round: number,
  ): DEntryGoalRoundReceipt {
    const { scope, goalId, revision } = mutation;
    const ref = { goalId, revision, round };
    return {
      ...ref,
      scope,
      receiptId: randomUUID(),
      messageId: randomUUID(),
      cursor: 10 * round + 2,
      nativeTurn: round,
      nativeTurnStartSequence: 10 * round,
      runId: dEntryGoalRunId(scope, ref),
    };
  }

  it.each([
    { reason: { kind: 'completed' }, state: 'succeeded' },
    { reason: { kind: 'aborted', reason: { kind: 'user' } }, state: 'failed' },
  ] as const)(
    'settles the first native /goal as $state after a $reason.kind turn',
    async ({ reason, state }) => {
      const f = await setup();
      const { db } = isolated;
      const host = f.initial;
      const queue = createDEntryTaskQueue(db, f.hostStore);
      const objective =
        'Return the Goal settlement marker and complete the Goal';
      const line = '/goal ' + objective;
      let guestFixture:
        Awaited<ReturnType<typeof createAccountGoalGuestFixture>> | undefined;
      const runtime: ReturnType<typeof createAccountGoalRuntime> =
        createAccountGoalRuntime({
          host,
          queue,
          lifetime: signal,
          async invoke(command, args, active) {
            const scope = DEntryGoalScopeSchema.parse(
              Reflect.get(args, 'scope'),
            );
            if (command === 'goal-mutate') {
              guestFixture = await createAccountGoalGuestFixture(
                {
                  authorize: (request, current) =>
                    runtime.authorize(request.scope, request.mutation, current),
                  authorizeRound: runtime.authorizeRound,
                  recordMutation: (receipt, current) =>
                    runtime.recordMutation(receipt.scope, receipt, current),
                },
                true,
                { scope, binding: f.a },
              );
              const mutation = DEntryGoalMutationSchema.parse(
                Reflect.get(args, 'mutation'),
              );
              expect(args).toMatchObject({ scope, mutation, line });
              return guestFixture.guest.mutate(
                { scope, mutation, line },
                active,
              );
            }
            if (command === 'goal-close' && guestFixture) {
              expect(args).toEqual({ scope, disposition: 'natural' });
              return guestFixture.guest.close({
                scope,
                disposition: 'natural',
              });
            }
            throw Error(`Unexpected Goal command ${command}`);
          },
        });

      try {
        expect(await queue.readHostActivity(host)).toEqual({
          active: 0,
          queued: 0,
          uncertain: 0,
        });
        expect(
          await runtime.mutate(
            f.context,
            f.a,
            randomUUID(),
            { operation: 'create', objective },
            signal,
            line,
          ),
        ).toMatchObject({ result: { kind: 'success' } });
        if (!guestFixture) throw Error('Goal Guest was not started');
        const { agent, ctx, lifecycle, native, session } = guestFixture;
        const goal = ctx.goals.get(agent)!;
        lifecycle.status = 'running';
        session.append('turn/start', { turn: 1 });
        const message = createUserMessage({
          content: [{ type: 'text', text: goal.objective }],
          source: {
            kind: 'goal',
            goalId: goal.id,
            revision: goal.revision,
            round: 1,
          },
        });
        native.emit('agent/inbox/claimed', { message, turn: 1 });
        await ctx.agents.withInitiator(agent, () =>
          ctx.systemPrompt.assemble(assembleContextFor(agent, signal)),
        );
        expect(
          await native.waterfall(
            'agent/pre-step',
            { messages: [message], turn: 1, step: 1, signal },
            async () => ({ kind: 'enter', messages: [message] }),
          ),
        ).toMatchObject({ kind: 'enter' });
        const input = session.append('user/message', message, {
          surfaceOp: 'append',
        });
        const result = await ctx.agents.withInitiator(agent, () =>
          executeNativeTool(ctx.tools, {
            agent,
            name: 'update_goal',
            callId: ToolCallId(randomUUID()),
            arguments: {
              goal_id: goal.id,
              revision: goal.revision,
              action: 'complete',
            },
            signal,
          }),
        );
        expect(result.isError).toBe(false);
        const marker = 'GOAL_COMPLETED_' + randomUUID();
        const reply = createAssistantMessage({
          content: [{ type: 'text', text: marker }],
          source: { provider: 'openai-codex', model: 'fixture' },
        });
        session.append(
          'assistant/message',
          {
            turn: 1,
            step: 2,
            message: reply,
            stream: [],
            ...(reason.kind === 'aborted' && { interrupted: true as const }),
          },
          { surfaceOp: 'append' },
        );
        session.append('turn/end', { turn: 1, reason });
        lifecycle.status = 'idle';
        expect(ctx.goals.get(agent)).toMatchObject({ phase: 'complete' });
        const [activation] = await queue.listGoalActivations(host);
        await runtime.observe(signal, true);

        const [row] = await db`
        select source,state,native_receipt_id,native_message_id,native_cursor,claim_id
        from allrice_d_entry_task_queue
        where id=${guestFixture.scope.executionId}`;
        expect(row).toEqual({
          source: 'goal',
          state,
          native_receipt_id: expect.any(String),
          native_message_id: message.id,
          native_cursor: String(input.seq),
          claim_id: null,
        });
        const joined = await guestFixture.guest.close({
          scope: guestFixture.scope,
          disposition: 'natural',
        });
        expect(joined?.receipt.completion).toEqual(
          state === 'succeeded'
            ? { goalId: goal.id, revision: goal.revision + 1, nativeTurn: 1 }
            : undefined,
        );
        expect(
          await queue.settleGoal(host, activation!, joined!.receipt, 'natural'),
        ).toBe('settled');
        expect(session.snapshotEvents()).toContainEqual(
          expect.objectContaining({
            type: 'assistant/message',
            data: expect.objectContaining({ message: reply }),
          }),
        );
      } finally {
        await guestFixture?.ctx.fiber.dispose();
      }
    },
  );

  it('Goal arms one exact slot, binds native rounds and denies new attempts on an earlier round', async () => {
    const f = await setup();
    const { db } = isolated;
    const host = f.initial;
    const queue = createDEntryTaskQueue(db, f.hostStore);
    await queue.configureAccount(host.personId, 1);
    const submitted = goalRequest();
    const reserve = () =>
      queue.reserveGoal(host, f.context, f.a, submitted, signal);
    const reserved = (await Promise.all([reserve(), reserve()])).filter(
      (value) => value !== null,
    );
    expect(reserved).toHaveLength(1);
    const activation = reserved[0]!;
    expect(activation.scope.loginSessionId).toBe(f.context.sessionId);
    expect(activation.scope.host).toEqual(host);
    expect(activation.request).toEqual(submitted.mutation);
    expect(activation.state).toBe('dispatching');
    expect(
      await queue.readGoalActivationCurrent(host, activation, signal),
    ).toBe(true);
    expect(
      await queue.reserveGoal(host, f.context, f.b, goalRequest(), signal),
    ).toBeNull();
    expect((await queue.read(f.context)).tasks).toEqual([]);
    expect(
      await db`select stage from allrice_d_entry_account_execution_fences
      where execution_id=${activation.scope.executionId}`,
    ).toEqual([{ stage: 'dispatching' }]);

    const mutation = goalMutation(activation);
    const first = goalRound(mutation, 1);
    const second = goalRound(mutation, 2);
    expect(await queue.recordGoalRound(host, activation, first)).toBe(false);
    expect(
      await queue.recordGoalMutation(host, activation, {
        ...mutation,
        maxRounds: 3,
      }),
    ).toBe(false);
    expect(await queue.recordGoalMutation(host, activation, mutation)).toBe(
      true,
    );
    expect(await queue.recordGoalRound(host, activation, second)).toBe(false);
    expect(await queue.recordGoalRound(host, activation, first)).toBe(true);

    const nativeInstanceId = (await f.hostStore.read(host.personId))!.jobId!;
    const attempt = {
      ...first,
      nativeAttemptId: randomUUID(),
      nativeAttemptCursor: first.cursor,
      nativeInstanceId,
    };
    expect(await queue.readGoalModelAdmission(host, f.a, attempt)).toBeNull();
    expect(
      await queue.recordGoalModelAttempt(
        host,
        f.a,
        { ...attempt, nativeInstanceId: randomUUID() },
        signal,
      ),
    ).toBe(false);
    expect(await queue.recordGoalModelAttempt(host, f.a, attempt, signal)).toBe(
      true,
    );
    expect((await queue.readGoalModelAdmission(host, f.a, attempt))?.id).toBe(
      activation.scope.executionId,
    );
    expect(
      await queue.readGoalModelAdmission(host, f.a, {
        ...attempt,
        nativeAttemptCursor: first.cursor + 1,
      }),
    ).toBeNull();

    expect(await queue.recordGoalRound(host, activation, second)).toBe(true);
    expect(await queue.readGoalModelAdmission(host, f.a, attempt)).toBeNull();
    expect(
      await queue.recordGoalModelAttempt(
        host,
        f.a,
        { ...attempt, nativeAttemptId: randomUUID() },
        signal,
      ),
    ).toBe(false);
    expect(
      await queue.recordGoalModelAttempt(
        host,
        f.a,
        {
          ...second,
          nativeAttemptId: attempt.nativeAttemptId,
          nativeAttemptCursor: second.cursor,
          nativeInstanceId,
        },
        signal,
      ),
    ).toBe(false);
    expect(
      await queue.recordGoalModelAttempt(
        host,
        f.a,
        {
          ...second,
          nativeAttemptId: randomUUID(),
          nativeAttemptCursor: second.cursor,
          nativeInstanceId,
        },
        signal,
      ),
    ).toBe(true);
    expect(await queue.readHostActivity(host)).toEqual({
      active: 1,
      queued: 0,
      uncertain: 0,
    });
    expect(
      await db`select message_id,cursor from allrice_d_entry_account_execution_fences
      where execution_id=${activation.scope.executionId}`,
    ).toEqual([{ message_id: first.messageId, cursor: String(first.cursor) }]);

    expect(await queue.fenceGoalClose(host, activation)).toBe(true);
    expect(await queue.readGoalModelAdmission(host, f.a, attempt)).toBeNull();
    const close: DEntryGoalCloseReceipt = {
      scope: activation.scope,
      mutation,
      acceptance: { kind: 'accepted', receipts: [first, second] },
      join: { receiptId: randomUUID(), joined: true },
    };
    expect(
      await queue.settleGoal(host, activation, {
        ...close,
        acceptance: {
          kind: 'accepted',
          receipts: [{ ...first, receiptId: randomUUID() }, second],
        },
      }),
    ).toBe('unverified');
    expect(
      await queue.settleGoal(host, activation, {
        ...close,
        completion: {
          goalId: mutation.goalId,
          revision: mutation.revision + 1,
          nativeTurn: first.nativeTurn,
        },
      }),
    ).toBe('unverified');
    expect(await queue.settleGoal(host, activation, close)).toBe('settled');
    expect(await queue.settleGoal(host, activation, close)).toBe('settled');
    expect(await reserve()).toBeNull();
  });

  it('distinguishes a temporary physical lease from withdrawal of a Goal activation', async () => {
    const f = await setup();
    const host = f.initial;
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const activation = await queue.reserveGoal(
      host,
      f.context,
      f.a,
      goalRequest(),
      signal,
    );
    if (!activation) throw Error('fixture_goal_reservation');

    const mutation = goalMutation(activation);
    const leaseOwner = randomUUID();
    const { db } = isolated;
    await db`update person_virtual_machines set lease_owner=${leaseOwner},
      lease_expires_at=clock_timestamp()+interval '1 minute'
      where person_id=${host.personId}`;
    try {
      await expect(
        queue.readGoalActivationCurrent(host, activation, signal),
      ).rejects.toBeInstanceOf(DEntryAccountHostLeaseBusy);
      await expect(
        queue.recordGoalMutation(host, activation, mutation, signal),
      ).rejects.toBeInstanceOf(DEntryAccountHostLeaseBusy);
    } finally {
      await db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
        where person_id=${host.personId} and lease_owner=${leaseOwner}`;
    }

    await expect(
      queue.readGoalActivationCurrent(host, activation, signal),
    ).resolves.toBe(true);
    await expect(
      queue.recordGoalMutation(host, activation, mutation, signal),
    ).resolves.toBe(true);
    await revokeSession(f.login.token);
    await expect(
      queue.readGoalActivationCurrent(host, activation, signal),
    ).resolves.toBe(false);
  });

  it('Goal preserves an exact mutation receipt after login revocation and settles only explicit no-input join', async () => {
    const f = await setup();
    const host = f.initial;
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const activation = (await queue.reserveGoal(
      host,
      f.context,
      f.a,
      goalRequest(),
      signal,
    ))!;
    await queue.assertGoalActivationCurrent(host, activation, signal);
    const mutation = goalMutation(activation);
    await revokeSession(f.login.token);
    expect(
      await queue.readGoalActivationCurrent(host, activation, signal),
    ).toBe(false);
    await expect(
      queue.assertGoalActivationCurrent(host, activation, signal),
    ).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    expect(await queue.fenceGoalClose(host, activation)).toBe(true);
    expect(await queue.recordGoalMutation(host, activation, mutation)).toBe(
      true,
    );
    expect(
      await queue.recordGoalRound(host, activation, goalRound(mutation, 1)),
    ).toBe(false);
    const close: DEntryGoalCloseReceipt = {
      scope: activation.scope,
      mutation,
      acceptance: { kind: 'none' },
      join: { receiptId: randomUUID(), joined: true },
    };
    expect(
      await queue.settleGoal(host, activation, { ...close, mutation: null }),
    ).toBe('unverified');
    expect(await f.state(activation.scope.executionId)).toBe('uncertain');
    expect(await queue.settleGoal(host, activation, close)).toBe('settled');
    expect(
      await isolated.db`select stage,message_id from allrice_d_entry_account_execution_fences
      where execution_id=${activation.scope.executionId}`,
    ).toEqual([{ stage: 'finished', message_id: null }]);

    const login = await createSession(host.personId);
    const current = (await authenticateSession(login.token, {
      organizationId: host.organizationId,
      workspaceId: f.a.workspaceId,
    }))!;
    const resumed = (await queue.reserveGoal(
      host,
      current,
      f.a,
      {
        requestId: randomUUID(),
        mutation: { operation: 'resume', goalId: mutation.goalId, revision: 1 },
      },
      signal,
    ))!;
    expect(
      await queue.recordGoalMutation(host, resumed, {
        ...mutation,
        scope: resumed.scope,
        operation: 'resume',
      }),
    ).toBe(false);
    await queue.fenceGoalClose(host, resumed);
    expect(
      await queue.settleGoal(host, resumed, {
        scope: resumed.scope,
        mutation: null,
        acceptance: { kind: 'none' },
        join: { receiptId: randomUUID(), joined: true },
      }),
    ).toBe('settled');
  });

  it.each([false, true])(
    'Goal keeps the close outcome and slot until A2 and A5 are settled (complete: %s)',
    async (complete) => {
      const f = await setup();
      const { db } = isolated;
      const host = f.initial;
      const queue = createDEntryTaskQueue(db, f.hostStore);
      const activation = (await queue.reserveGoal(
        host,
        f.context,
        f.a,
        goalRequest(),
        signal,
      ))!;
      const mutation = goalMutation(activation);
      const first = goalRound(mutation, 1);
      const second = goalRound(mutation, 2);
      await queue.recordGoalMutation(host, activation, mutation);
      await queue.recordGoalRound(host, activation, first);
      const jobId = (await f.hostStore.read(host.personId))!.jobId!;
      const operationId = randomUUID();
      await f.hostStore.withWriter(host, ({ tx }) =>
        recordDEntryA2Write(tx, host, jobId, f.a, operationId),
      );
      await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${first.runId},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
      await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
      values (${first.runId},${db.json({ employee: { session: f.a, rootNativeSessionId: f.a.nativeSessionId } })})`;
      await queue.fenceGoalClose(host, activation);
      expect(await queue.recordGoalRound(host, activation, second)).toBe(false);
      const close: DEntryGoalCloseReceipt = {
        scope: activation.scope,
        mutation,
        acceptance: { kind: 'accepted', receipts: [first, second] },
        join: { receiptId: randomUUID(), joined: true },
        ...(complete && {
          completion: {
            goalId: mutation.goalId,
            revision: mutation.revision + 1,
            nativeTurn: second.nativeTurn,
          },
        }),
      };
      expect(await queue.settleGoal(host, activation, close)).toBe('pending');
      await expect(queue.readGoalWorkHint(host, signal)).resolves.toEqual({
        retired: true,
        active: true,
      });
      expect((await queue.listGoalActivations(host))[0]?.rounds).toEqual([
        first,
        second,
      ]);
      expect(await queue.settleRetiredGoals(host, signal)).toBe(0);
      await db`update allrice_runs set state='succeeded' where id=${first.runId}`;
      expect(await queue.settleRetiredGoals(host, signal)).toBe(0);
      await db.begin((tx) =>
        finishDEntryA2Write(tx, host, jobId, f.a.nativeSessionId, operationId),
      );
      expect(await queue.settleRetiredGoals(host, signal)).toBe(1);
      await expect(queue.readGoalWorkHint(host, signal)).resolves.toEqual({
        retired: false,
        active: false,
      });
      expect(await queue.readHostActivity(host)).toEqual({
        active: 0,
        queued: 0,
        uncertain: 0,
      });
      expect(await f.state(activation.scope.executionId)).toBe(
        complete ? 'succeeded' : 'failed',
      );
    },
  );

  it('Goal holds unknown predecessor work and uses exact A3 job join to settle without replay', async () => {
    const unknown = await setup();
    const { db } = isolated;
    const unknownQueue = createDEntryTaskQueue(db, unknown.hostStore);
    await unknownQueue.configureAccount(unknown.initial.personId, 1);
    const uncertain = (await unknownQueue.reserveGoal(
      unknown.initial,
      unknown.context,
      unknown.a,
      goalRequest(),
      signal,
    ))!;
    const later = await unknown.takeover(true);
    expect(await unknownQueue.recoverNext(later)).toBeNull();
    expect(await unknownQueue.settleRetiredGoals(later, signal)).toBe(0);
    expect(
      await unknownQueue.reserveGoal(
        later,
        unknown.context,
        unknown.b,
        goalRequest(),
        signal,
      ),
    ).toBeNull();
    expect(
      (
        await unknownQueue.listGoalActivations(later, {
          previousGenerations: true,
        })
      )[0]?.scope,
    ).toEqual(uncertain.scope);

    const f = await setup();
    const host = f.initial;
    const queue = createDEntryTaskQueue(db, f.hostStore);
    const original = (await queue.reserveGoal(
      host,
      f.context,
      f.a,
      goalRequest(),
      signal,
    ))!;
    const jobId = (await f.hostStore.read(host.personId))!.jobId!;
    const receiptId = randomUUID();
    const proof = { kind: 'job-joined' as const, host, jobId, receiptId };
    expect(
      await f.hostStore.confirmStopped({ ...proof, jobId: randomUUID() }),
    ).toBe(false);
    expect(await f.hostStore.confirmStopped(proof)).toBe(true);
    const successor = await f.hostStore.reserve(host);
    expect(successor.kind).toBe('launch');
    const key = successor.record.key;
    await f.hostStore.registerJob(key, randomUUID());
    const candidates = await f.hostStore.readRecoveryCandidates(key);
    expect(candidates.map((candidate) => candidate.executionId)).toEqual([
      original.scope.executionId,
    ]);
    await f.hostStore.recordRecovery(key, candidates[0]!, {
      state: 'needs-reconciliation',
    });
    await f.hostStore.publishReady(key);
    expect(await queue.recoverNext(key)).toBeNull();
    expect(await queue.settleRetiredGoals(key, signal)).toBe(1);
    expect(
      await db`select generation,stage,recovery,recovery_generation from allrice_d_entry_account_execution_fences
      where execution_id=${original.scope.executionId}`,
    ).toEqual([
      {
        generation: host.generation,
        stage: 'finished',
        recovery: 'finished',
        recovery_generation: key.generation,
      },
    ]);
    expect(
      await queue.reserveGoal(
        key,
        f.context,
        f.a,
        goalRequest(original.requestId),
        signal,
      ),
    ).toBeNull();
    expect(
      await queue.reserveGoal(key, f.context, f.a, goalRequest(), signal),
    ).not.toBeNull();
  });

  it.each(['exact', 'missing', 'other organization'] as const)(
    'Goal physical-stop recovery after epoch advancement requires an %s terminal audit',
    async (evidence) => {
      const f = await setup();
      const { db } = isolated;
      const host = f.initial;
      const queue = createDEntryTaskQueue(db, f.hostStore);
      const goal = (await queue.reserveGoal(
        host,
        f.context,
        f.a,
        goalRequest(),
        signal,
      ))!;
      const jobId = (await f.hostStore.read(host.personId))!.jobId!;
      const write = randomUUID();
      await f.hostStore.withWriter(host, ({ tx }) =>
        recordDEntryA2Write(tx, host, jobId, f.a, write),
      );
      const auditId = randomUUID();
      await db.begin(async (tx) => {
        await tx`update person_virtual_machines set phase='stopped',
          stopped_at=clock_timestamp(), egress_receipt=null
          where person_id=${host.personId}`;
        if (evidence !== 'missing') {
          await tx`insert into person_vm_audit
            (vm_id,person_id,organization_id,lease_epoch,request_id,action,result)
            values (${host.vmId},${host.personId},
              ${evidence === 'exact' ? host.organizationId : randomUUID()},
              ${host.leaseEpoch},${auditId},'stop.owner-joined','succeeded')`;
        }
      });
      const proof = {
        kind: 'vm-stopped' as const,
        host,
        receiptId: auditId,
      };
      const nextVm = {
        ...host,
        instanceId: randomUUID(),
        leaseEpoch: host.leaseEpoch + 1,
      };
      await db`update person_virtual_machines set phase='running',
        instance_id=${nextVm.instanceId}, lease_epoch=${nextVm.leaseEpoch},
        stopped_at=null, egress_receipt='{}' where person_id=${host.personId}`;

      expect(
        await f.hostStore.confirmStopped({
          ...proof,
          host: { ...host, instanceId: nextVm.instanceId },
        }),
      ).toBe(false);
      expect((await f.hostStore.read(host.personId))?.phase).toBe('running');
      expect(
        await f.hostStore.confirmStopped({ ...proof, receiptId: randomUUID() }),
      ).toBe(false);
      const observed = await f.hostStore.readPhysicalStop(host);
      if (evidence === 'exact') {
        expect(observed).toEqual(proof);
        expect(await f.hostStore.confirmStopped(observed!)).toBe(true);
      } else {
        expect(observed).toBeNull();
        expect(await f.hostStore.confirmStopped(proof)).toBe(false);
        expect((await f.hostStore.read(host.personId))?.phase).toBe('running');
      }
      const [row] =
        await db`select input->'retired' as retired from allrice_d_entry_task_queue
        where id=${goal.scope.executionId}`;
      const [a2] =
        await db`select completion_kind,stop_receipt from allrice_d_entry_a2_write_operations
        where operation_id=${write}`;
      if (evidence === 'exact') {
        expect(row?.retired).toEqual({
          generation: host.generation,
          vmId: host.vmId,
          instanceId: host.instanceId,
          leaseEpoch: host.leaseEpoch,
          kind: 'vm-stopped',
          jobId,
          receiptId: auditId,
        });
        expect(a2).toEqual({
          completion_kind: 'vm-stopped',
          stop_receipt: auditId,
        });
      } else {
        expect(row?.retired).toBeNull();
        expect(a2).toEqual({ completion_kind: null, stop_receipt: null });
        return;
      }
      const successor = await f.hostStore.reserve(nextVm);
      expect(successor.kind).toBe('launch');
      const next = successor.record.key;
      await f.hostStore.registerJob(next, randomUUID());
      const [original] = await f.hostStore.readRecoveryCandidates(next);
      expect(original?.executionId).toBe(goal.scope.executionId);
      await f.hostStore.recordRecovery(next, original!, {
        state: 'needs-reconciliation',
      });
      await f.hostStore.publishReady(next);
      expect(await queue.settleRetiredGoals(next, signal)).toBe(1);
      expect(await f.hostStore.confirmStopped(proof)).toBe(false);
      expect((await f.hostStore.read(host.personId))?.key).toEqual(next);
    },
  );

  it('Goal preserves the exact pause intent when the Worker loses its Guest call', async () => {
    const f = await setup();
    const host = f.initial;
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const activation = (await queue.reserveGoal(
      host,
      f.context,
      f.a,
      goalRequest(),
      signal,
    ))!;
    const mutation = goalMutation(activation);
    expect(await queue.recordGoalMutation(host, activation, mutation)).toBe(
      true,
    );
    const pause = {
      expected: { id: mutation.goalId, revision: mutation.revision },
      line: '/goal pause',
    };
    expect(
      await queue.fenceGoalClose(host, activation, {
        ...pause,
        expected: { ...pause.expected, revision: pause.expected.revision + 1 },
      }),
    ).toBe(false);
    expect(await queue.fenceGoalClose(host, activation, pause)).toBe(true);

    const reloaded = createDEntryTaskQueue(isolated.db, f.hostStore);
    const [ticket] = await reloaded.listGoalActivations(host);
    expect(ticket).toMatchObject({
      state: 'uncertain',
      pause: { ...pause, scope: activation.scope },
    });
    expect(await reloaded.fenceGoalClose(host, ticket!)).toBe(false);
    expect(
      await reloaded.fenceGoalClose(host, ticket!, {
        ...pause,
        line: '/goal stop',
      }),
    ).toBe(false);
    expect(await reloaded.fenceGoalClose(host, ticket!, pause)).toBe(true);

    const close: DEntryGoalCloseReceipt = {
      scope: activation.scope,
      mutation,
      acceptance: { kind: 'none' },
      join: { receiptId: randomUUID(), joined: true },
    };
    expect(await reloaded.settleGoal(host, ticket!, close, 'revoke')).toBe(
      'unverified',
    );
    expect(await f.state(activation.scope.executionId)).toBe('uncertain');
    expect(await reloaded.settleGoal(host, ticket!, close, 'pause')).toBe(
      'settled',
    );
  });

  it('keeps A4 capacity and the A3 fence until the original and delegated A5 effects settle', async () => {
    const f = await setup();
    const { db } = isolated;
    const host = f.initial;
    const queue = createDEntryTaskQueue(db, f.hostStore);
    await f.prompt(f.a);
    await f.prompt(f.b);

    async function activeAttempt() {
      const reserved = (await queue.reserve(host))!;
      const task = (await queue.arm(host, reserved, 'dispatch'))!;
      const receipt = acceptance(task);
      expect(await queue.accepted(host, task, receipt)).toBe(true);
      return {
        task,
        receipt,
        finish: () =>
          queue.terminal(host, task, 'succeeded', receipt.receiptId, receipt),
      };
    }
    const a = await activeAttempt();
    const b = await activeAttempt();
    expect(a.task.nativeSessionId).toBe(f.a.nativeSessionId);
    expect(b.task.nativeSessionId).toBe(f.b.nativeSessionId);

    const childRun = randomUUID(),
      charge = randomUUID(),
      pending = randomUUID(),
      unknown = randomUUID();
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${childRun},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
    const child = {
      ...f.a,
      nativeSessionId: randomUUID(),
      parentNativeSessionId: f.a.nativeSessionId,
    };
    await db`insert into allrice_d_entry_business_run_origins (run_id, origin)
      values (${childRun},${db.json({ employee: { session: child, rootNativeSessionId: f.a.nativeSessionId } })})`;
    await db`insert into allrice_model_gateway_calls (id,native_key,person_id,organization_id,binding,request_digest)
      values (${charge},${randomUUID()},${host.personId},${host.organizationId},${db.json({ execution: { runId: childRun } })},'fixture')`;
    await db`insert into allrice_model_gateway_attempts (id,call_id,person_id,owner_id,kind,protocol)
      values (${pending},${charge},${host.personId},'fixture','model','opaque'),
        (${unknown},${charge},${host.personId},'fixture','model','opaque')`;
    expect(await a.finish()).toBe(false);
    expect(await b.finish()).toBe(true);
    await db`update allrice_runs set state='succeeded' where id=${childRun}`;
    expect(await a.finish()).toBe(false);
    await db`update allrice_model_gateway_attempts set closed_at=clock_timestamp(),receipt='{"outcome":"closed"}'
      where id=${pending}`;
    await db`update allrice_model_gateway_attempts set closed_at=clock_timestamp(),receipt='{"outcome":"unknown"}'
      where id=${unknown}`;
    await db`insert into allrice_model_gateway_slots (person_id,slot,attempt_id,owner_id)
      values (${host.personId},1,${unknown},'fixture')`;
    expect(await a.finish()).toBe(false);
    expect(await f.state(a.task.id)).toBe('running');
    const stage =
      () => db`select stage from allrice_d_entry_account_execution_fences
      where person_id=${host.personId} and generation=${host.generation} and execution_id=${a.task.id}`;
    expect(await stage()).toEqual([{ stage: 'accepted' }]);

    await db`update allrice_model_gateway_attempts set recovery_evidence_ref='exact-transport-join'
      where id=${unknown}`;
    expect(await a.finish()).toBe(false);
    await db`delete from allrice_model_gateway_slots where attempt_id=${unknown}`;
    expect(await a.finish()).toBe(true);
    expect(await f.state(a.task.id)).toBe('succeeded');
    expect(await stage()).toEqual([{ stage: 'finished' }]);
  });

  it.for([
    'identical',
    '12-step no progress',
    'different',
    'follow-up',
    'cold reattach',
    'orphan steer on takeover',
    'goal owner',
    'child owner',
  ] as const)(
    'settles a real DSH tool fuse and its accepted fence (%s)',
    { timeout: 30_000 },
    async (scenario, test) => {
      const f = await setup({ productionFence: true });
      let host = f.initial;
      const { db } = isolated;
      const highWatermark = scenario === '12-step no progress';
      if (highWatermark) await openModelGate(test);
      let recipient = f.a;
      async function enqueueRecipient() {
        const issuer = await f.prompt(f.a);
        const armed = (await f.queue.arm(
          host,
          (await f.queue.reserve(host))!,
          'dispatch',
        ))!;
        const received = acceptance(armed);
        expect(await f.queue.accepted(host, armed, received)).toBe(true);
        await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
          values (${issuer.id},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
        await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
          values (${issuer.id},${db.json({
            employee: {
              session: f.a,
              rootNativeSessionId: f.a.nativeSessionId,
            },
            source: { kind: 'human', loginSessionId: f.context.sessionId },
          })})`;
        const { requestId, operationId } = dEntryDelegationDeliveryIds(
          issuer.id,
          f.b.employeeInstanceId,
          'Run lookup',
        );
        const target = await openDEntryAccountThread(
          f.context,
          {
            workspaceId: f.b.workspaceId,
            employeeInstanceId: f.b.employeeInstanceId,
          },
          operationId,
          test.signal,
          async () => {},
        );
        recipient = await f.sessionAuthority.open(
          f.context,
          host,
          { ...f.b, threadId: target.threadId },
          test.signal,
        );
        const delegated = await f.queue.enqueueDelegation(
          host,
          recipient,
          {
            requestId,
            input: {
              delegation: {
                runId: issuer.id,
                nativeSessionId: f.a.nativeSessionId,
                callId: randomUUID(),
              },
              request: { content: [{ type: 'text', text: 'Run lookup' }] },
            },
          },
          test.signal,
        );
        await db`update allrice_runs set state='succeeded' where id=${issuer.id}`;
        expect(
          await f.queue.terminal(
            host,
            armed,
            'succeeded',
            received.receiptId,
            received,
          ),
        ).toBe(true);
        return delegated;
      }
      const execution = highWatermark
        ? await enqueueRecipient()
        : await f.prompt(f.a);
      const id = SessionId(recipient.nativeSessionId);
      if (highWatermark) {
        await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
          values (${execution.id},${host.organizationId},${recipient.workspaceId},${host.personId},'running','{}')`;
        await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
          values (${execution.id},${db.json({ employee: { session: recipient, rootNativeSessionId: id } })})`;
      }
      const root = await mkdtemp(join(tmpdir(), 'allrice-terminal-fuse-'));
      const original = new Context();
      let ctx = original;
      const thirdTool = deferred();
      const releaseThird = deferred();
      const stopAt = highWatermark ? 12 : 3;
      const stopReason = highWatermark
        ? 'ACCOUNT_STEP_NO_PROGRESS'
        : 'TOOL_OUTCOME_UNKNOWN';
      const name = highWatermark
        ? 'mcp__allrice__memory_read'
        : 'mcp__fixture__lookup';
      const parameters: number[] = [];
      const meter = createPostgresModelGatewayStore(db);
      let finishLastUsage: (() => Promise<void>) | undefined;
      let runtime: ReturnType<typeof createAccountTaskRuntime> | undefined;
      async function mountNativeSession(path: string) {
        await ctx.plugin(AgentRegistry);
        await ctx.plugin(jsonlPersistence, { root: path, compression: 'none' });
        await ctx.plugin(SessionStore);
        await ctx.plugin(SessionProjectionRegistry);
        await ctx.plugin(SystemPrompt, {});
        await ctx.plugin(ToolRuntime, {});
        await ctx.plugin(LlmRuntime);
        await ctx.plugin(AgentLoop, {});
        await ctx.plugin(RepeatToolReminder, {
          thresholds: [3, 5, 8, 12],
          include: [name],
        });
        await ctx.plugin(TypertRegistry);
        await ctx.plugin(AgentDefaultModel, {
          provider: 'fixture',
          model: 'test',
        });
        await ctx.plugin(SqliteSessionQueryEngine, {
          path: ':memory:',
          openAt: 'never',
        });
        ctx.provide('fileUploads', {
          registerAgentResolver: () => () => {},
        } as unknown as Context['fileUploads']);
        if (!highWatermark) installAccountEmployeeDispatchProof(ctx);
        return new SessionController(ctx, { nativeOpen: false });
      }
      try {
        const originalDisk = join(root, 'original');
        let controller = await mountNativeSession(originalDisk);
        const definition = defineTool({
          name,
          description: 'Fixture lookup',
          parameters: { page: { type: 'number', required: true } },
          output: {
            schema: { type: 'string' },
            render: (_args, text) => [{ type: 'text', text }],
          },
          async execute({ page }) {
            parameters.push(page);
            if (parameters.length === stopAt) {
              thirdTool.resolve();
              await releaseThird.promise;
              throw new HarnessError(
                'Lookup outcome is unknown',
                'TOOL_OUTCOME_UNKNOWN',
              );
            }
            throw Error('Lookup failed');
          },
        });
        ctx.tools.register(definition);
        const prepare = highWatermark
          ? installAccountEmployeeToolGuard(ctx, {
              admitted: () => new Map([[name, definition]]),
              readToolTurn: () => 'other',
              delegationDepthOf: () => 0,
              appendSkillHistory: (session, record) =>
                appendPluginRecord(session, skillHistoryRecord, record),
              current: new AsyncLocalStorage(),
              lifetime: test.signal,
              readCurrent: async () => ({
                binding: recipient,
                revoked: test.signal,
              }),
            })
          : (installAccountToolFailureBudget(ctx), undefined);
        let providerCalls = 0;
        if (highWatermark)
          ctx.on(
            'tools/post-execute',
            async (exec, result, next) => {
              if (exec.name === name && providerCalls === stopAt) {
                expect(result.isError).toBe(true);
                thirdTool.resolve();
                await releaseThird.promise;
              }
              return next();
            },
            { global: true },
          );
        class FixtureModel extends LlmAdapter {
          async *stream(request: GenerateOptions): AsyncGenerator<StreamChunk> {
            request.signal?.throwIfAborted();
            providerCalls++;
            if (providerCalls > stopAt) {
              yield { type: 'finish', reason: { kind: 'stop' } };
              return;
            }
            if (highWatermark) {
              const prepared = (await prepare!(request))!;
              const outbound = prepared.completeRequest(prepared.request, []);
              expect(JSON.stringify(outbound)).not.toContain(name);
              expect(JSON.stringify(outbound)).not.toContain('"page"');
              expect(
                JSON.stringify(outbound).includes(accountCapabilityCorrection),
              ).toBe(providerCalls > 1);
              const nativeStep = ctx.sessions
                .get(id)!
                .snapshotEvents()
                .findLast(({ type }) => type === 'step/start')!;
              if (nativeStep.type !== 'step/start')
                throw Error('Missing native step');
              const fixture = modelBinding(host.personId, host.organizationId);
              const call = {
                ...fixture,
                vm: host,
                context: f.context,
                execution: { runId: execution.id, executionId: execution.id },
                employeeInstanceId: recipient.employeeInstanceId,
                allriceThreadRef: recipient.threadId,
                native: {
                  ...fixture.native,
                  instanceId: host.instanceId,
                  rootSessionId: id,
                  sessionId: id,
                  attemptKind: 'assistant' as const,
                  attemptId: String(nativeStep.seq),
                  attemptTurn: nativeStep.data.turn,
                  attemptCursor: nativeStep.seq,
                },
              };
              await meter.reserveNativeCall!(call);
              const callId = await meter.claimCall(
                call,
                createHash('sha256')
                  .update(JSON.stringify(outbound))
                  .digest('hex'),
              );
              const attempt = {
                id: randomUUID(),
                callId,
                personId: host.personId,
                ownerId: host.instanceId,
                kind: 'model' as const,
                protocol: 'opaque' as const,
              };
              expect(await meter.tryStartAttempt(attempt)).toBe(true);
              const usage = {
                inputTokens: 9,
                outputTokens: 1,
                totalTokens: 10,
              };
              const finish = () =>
                meter.finishAttempt({
                  ...attempt,
                  dispatchObserved: true,
                  httpStatus: 200,
                  terminal: 'completed',
                  outcome: 'closed',
                  usage: {
                    ...usage,
                    cachedInputTokens: null,
                    usageComplete: true,
                    cacheUsageKnown: false,
                  },
                });
              if (providerCalls === stopAt) finishLastUsage = finish;
              else await finish();
              yield { type: 'usage', usage };
            }
            const page = scenario === 'different' ? providerCalls : 1;
            const args = JSON.stringify({ page });
            const call = {
              id: ToolCallId(randomUUID()),
              name,
              arguments: args,
            };
            yield { type: 'block-start', index: 0, blockType: 'tool-call' };
            yield {
              type: 'tool-call-delta',
              index: 0,
              id: call.id,
              name,
              argumentsDelta: args,
            };
            yield {
              type: 'block-end',
              index: 0,
              block: { type: 'tool-call', ...call },
            };
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
          }
        }
        ctx.llm.registerAdapter(['fixture'], new FixtureModel());
        const { agent, dispose } = await ctx.agents.create({
          sessionId: id,
          meta: { cwd: root },
          agentOptions: { provider: 'fixture', model: 'test' },
        });
        if (scenario === 'goal owner' || scenario === 'child owner') {
          const child =
            scenario === 'child owner' &&
            (
              await ctx.agents.create({
                sessionId: SessionId(randomUUID()),
                parentAgent: agent,
                meta: {
                  cwd: root,
                  parentSession: agent.id,
                  origin: 'subagent',
                },
                agentOptions: { provider: 'fixture', model: 'test' },
              })
            ).agent;
          const driver = child || agent;
          driver.send(
            createUserMessage({
              source: child
                ? { kind: 'user' }
                : {
                    kind: 'goal',
                    goalId: GoalId(randomUUID()),
                    revision: 1,
                    round: 1,
                  },
              content: [{ type: 'text', text: 'Autonomous lookup' }],
            }),
            'next-turn',
            true,
          );
          await waitForPromptFact(thirdTool.promise, test.signal);
          const rename = vi.fn(() =>
            driver.session.append('session/title', {
              title: 'Concurrent rename',
              messageSeqs: [],
              source: { kind: 'user' },
            }),
          );
          if (scenario === 'goal owner') {
            const storage = ctx.sessionPersistence;
            const open = storage.open.bind(storage);
            vi.spyOn(storage, 'open').mockImplementation(
              async (sessionId, access, options) => {
                const handle = await open(sessionId, access, options);
                if (
                  sessionId === driver.id &&
                  access === 'read' &&
                  !rename.mock.calls.length
                ) {
                  const close = handle.close.bind(handle);
                  vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
                    await close();
                    rename();
                  });
                }
                return handle;
              },
            );
          }
          releaseThird.resolve();
          await waitForPromptFact(driver.whenIdle(), test.signal);
          await expect
            .poll(() => driver.inbox.nextStep, { timeout: 3_000 })
            .toEqual([]);
          expect(providerCalls).toBe(3);
          if (scenario === 'goal owner') expect(rename).toHaveBeenCalledOnce();
          const timeline = driver.session.snapshotEvents();
          const inserted = timeline.find(
            (event) =>
              event.type === 'agent/inbox/spliced' &&
              event.data.inserted.some(
                ({ source }) => source.kind === 'repeat-tool-reminder',
              ),
          );
          expect(inserted).toBeDefined();
          expect(timeline.at(-1)).toMatchObject({
            type: 'agent/inbox/spliced',
            data: {
              target: 'next-step',
              outcome: 'canceled',
              removedCount: 1,
              inserted: [],
            },
          });
          return;
        }
        const readInbox = (
          rootId: string,
          wanted: NativeInboxLookup,
          active: AbortSignal,
        ) =>
          readAccountNativeInbox(
            {
              agents: ctx.agents,
              sessions: ctx.sessions,
              sessionPersistence: ctx.sessionPersistence,
              sessionController: controller,
            },
            { ...wanted, id: rootId },
            active,
          );
        const readTeam = vi.fn(async () => ({ busy: false, revision: 0 }));
        const mayAttachForReminder = vi.fn(async () => true);
        const redeliver = vi.fn(
          (
            task: DEntryTaskClaim,
            receipts: Parameters<typeof f.queue.requeueInterruptedSteers>[2],
            active: AbortSignal,
          ) => f.queue.requeueInterruptedSteers(host, task, receipts, active),
        );
        const observer = () =>
          createAccountTaskObserver({
            host,
            readInbox,
            mayAttachForReminder,
            requeueInterruptedSteers: redeliver,
            readCheckpoint: async () => null,
            readTeam,
            readActivity: (rootId, active, purpose) =>
              readNativeProfileActivity(
                {
                  sessions: async () => [
                    {
                      sessionId: id,
                      agentAvailable: !!ctx.agents.get(id),
                      running: ctx.agents.get(id)?.status === 'running',
                      blank: false,
                      updatedAt: 1,
                    },
                  ],
                  jobs: async () => ({ type: 'rows', jobs: [] }),
                  projections: (sessionId, checking) =>
                    controller.projections({ sessionId }, checking),
                  goal: async () => undefined,
                },
                active,
                SessionId(rootId),
                purpose,
              ),
          });
        f.observe.mockImplementation(observer());
        f.send.mockImplementationOnce(async (task) => {
          if (highWatermark) expect(task.source).toBe('delegation');
          const message = createUserMessage({
            source: {
              kind: 'user',
              rpcId: task.requestId as SessionRequestId,
              principal: {
                kind: 'allrice-d-entry',
                scopeId: task.attempt!.attemptId,
              },
            },
            content: [{ type: 'text', text: 'Run lookup' }],
          });
          const cursor = agent.session.seq;
          agent.send(message, 'next-turn', true);
          return { ...acceptance(task), messageId: message.id, cursor };
        });
        const worker = f.worker(host);
        expect(await worker.dispatchOne(test.signal)).toBe(true);
        const [task] = await f.queue.readActiveAttempts(host);
        if (highWatermark) expect(f.send).toHaveBeenCalledOnce();
        const readQueueAndFence = () => db`
          select q.state, f.stage from allrice_d_entry_task_queue q
          join allrice_d_entry_account_execution_fences f on f.execution_id=q.id
            and f.generation=${host.generation} where q.id=${execution.id}`;
        await waitForPromptFact(
          Promise.race([
            thirdTool.promise,
            agent.whenIdle().then(() => {
              throw Error(
                'Native turn stopped before the held tool: ' +
                  JSON.stringify(agent.session.snapshotEvents().at(-1)),
              );
            }),
          ]),
          test.signal,
        );
        expect(await readQueueAndFence()).toEqual([
          { state: 'running', stage: 'accepted' },
        ]);
        await expect(
          readAccountUpgradeBatch(db, test.signal, [host]),
        ).rejects.toMatchObject({ code: 'VM_ACTIVE' });

        const followUps = ['First follow-up', 'Second follow-up'].map((text) =>
          createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text }],
          }),
        );
        let steeringTaskId: string | undefined;
        let orphan:
          | {
              requestId: string;
              scopeId: string;
              messageId: string;
              cursor: number;
            }
          | undefined;
        if (
          scenario === 'follow-up' ||
          scenario === 'orphan steer on takeover'
        ) {
          let steeringContext = f.context;
          if (scenario === 'follow-up') {
            const login = randomUUID();
            await db`insert into allrice_sessions (id,user_id,token_hash,expires_at)
              values (${login},${host.personId},${randomBytes(32).toString('hex')},clock_timestamp()+interval '1 day')`;
            steeringContext = { ...f.context, sessionId: login };
          }
          if (scenario === 'follow-up')
            for (const followUp of followUps)
              agent.send(followUp, 'next-step', false);
          const requested = await f.prompt(
            f.a,
            randomUUID(),
            'Recoverable steer',
          );
          const steer = await f.queue.beginSteerQueued(
            host,
            steeringContext,
            requested.id,
            f.a.threadId,
          );
          if (steer.kind !== 'armed') throw Error('Expected an admitted steer');
          const prompt = createUserMessage({
            source: {
              kind: 'user',
              rpcId: steer.task.requestId as SessionRequestId,
              principal: {
                kind: 'allrice-d-entry',
                scopeId: steer.attempt.attemptId,
                steerTargetMessageId: steer.target.messageId,
              } as { kind: 'allrice-d-entry'; scopeId: string },
            },
            content: [{ type: 'text', text: 'Recoverable steer' }],
          });
          const cursor = agent.session.seq;
          agent.steer(prompt);
          if (scenario === 'follow-up') {
            expect(
              await f.queue.commitSteerQueued(
                host,
                requested.id,
                steer.attempt.attemptId,
                {
                  receiptId: prompt.id,
                  messageId: prompt.id,
                  cursor,
                },
              ),
            ).toBe(true);
            redeliver.mockResolvedValueOnce(false);
          } else {
            orphan = {
              requestId: steer.task.requestId,
              scopeId: steer.attempt.attemptId,
              messageId: prompt.id,
              cursor,
            };
          }
          steeringTaskId = requested.id;
        }
        releaseThird.resolve();
        await waitForPromptFact(agent.whenIdle(), test.signal);
        expect(providerCalls).toBe(stopAt);
        expect(parameters).toEqual(
          highWatermark
            ? []
            : scenario === 'different'
              ? [1, 2, 3]
              : Array.from({ length: stopAt }, () => 1),
        );
        const events = agent.session.snapshotEvents();
        expect(
          events.filter(({ type }) => type === 'tool/result'),
        ).toHaveLength(stopAt);
        expect(events.at(-1)).toMatchObject({
          type: 'turn/end',
          data: {
            reason: {
              kind: 'aborted',
              reason: { reason: stopReason },
            },
          },
        });
        const reminders = agent.inbox.nextStep.filter(
          ({ source }) => source.kind === 'repeat-tool-reminder',
        );
        expect(reminders).toHaveLength(scenario === 'different' ? 0 : 1);

        // A different acceptance cursor or prompt scope cannot retire a notice.
        const attempt = task!.attempt!;
        const wanted = {
          source: highWatermark ? 'delegation' : 'prompt',
          requestId: task!.requestId,
          messageId: attempt.messageId!,
          terminalDetails: true,
        } as const;
        for (const settlement of [
          { cursor: attempt.cursor! + 1 },
          { cursor: attempt.cursor!, dispatchScopeId: randomUUID() },
        ])
          await readInbox(id, { ...wanted, settlement }, test.signal);
        expect(
          agent.inbox.nextStep.filter(
            ({ source }) => source.kind === 'repeat-tool-reminder',
          ),
        ).toEqual(reminders);

        if (scenario === 'cold reattach' || orphan) {
          // A graceful DSH teardown clears its inbox. Continue from the exact
          // persisted prefix a replacement would see after a lost owner.
          const retainedDisk = join(root, 'retained');
          await cp(originalDisk, retainedDisk, { recursive: true });
          await dispose();
          ctx = new Context();
          controller = await mountNativeSession(retainedDisk);
          expect(ctx.agents.get(id)).toBeUndefined();
          if (!orphan)
            await expect(
              readInbox(
                id,
                {
                  ...wanted,
                  settlement: {
                    cursor: attempt.cursor!,
                    dispatchScopeId: attempt.attemptId,
                  },
                },
                test.signal,
              ),
            ).resolves.toMatchObject({ coldReminder: true });
          host = await f.takeover(true);
          const [candidate] = await f.hostStore.readRecoveryCandidates(host);
          expect(candidate?.executionId).toBe(execution.id);
          await f.hostStore.recordRecovery(host, candidate!, {
            state: 'needs-reconciliation',
          });
          if (orphan) {
            // Force the successor's orphan ACK to commit before A4 adopts R.
            const fact = await readInbox(
              id,
              {
                source: 'prompt',
                requestId: orphan.requestId,
                scopeId: orphan.scopeId,
                steered: true,
              },
              test.signal,
            );
            expect(fact).toMatchObject({
              messageId: orphan.messageId,
              cursor: orphan.cursor,
            });
            expect(
              await f.queue.commitSteerQueued(
                host,
                steeringTaskId!,
                orphan.scopeId,
                {
                  receiptId: fact!.messageId,
                  messageId: fact!.messageId,
                  cursor: fact!.cursor,
                },
              ),
            ).toBe(true);
            expect(
              await db`select native_generation from allrice_d_entry_task_queue where id=${steeringTaskId!}`,
            ).toEqual([{ native_generation: host.generation }]);
          }
          f.observe.mockImplementation(observer());
        }
        if (scenario === 'identical') {
          await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
            values (${execution.id},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
          await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
            values (${execution.id},${db.json({ employee: { session: f.a, rootNativeSessionId: id } })})`;
          const deferred = vi.fn();
          expect(
            await f.queue.terminal(
              host,
              task!,
              'failed',
              attempt.receiptId!,
              undefined,
              undefined,
              deferred,
            ),
          ).toBe(false);
          expect(deferred).toHaveBeenCalledExactlyOnceWith(
            'a5-or-external-effects-pending',
          );
        }
        if (highWatermark)
          await db`update allrice_runs set state='failed' where id=${execution.id}`;
        readTeam.mockClear();
        if (scenario === 'cold reattach' || orphan) {
          expect(await f.worker(host).recoverOne(test.signal)).toBe(true);
          expect(mayAttachForReminder).toHaveBeenCalledOnce();
          expect(ctx.agents.get(id)?.inbox.nextStep).toEqual([]);
        } else await worker.observeRunning(test.signal);
        if (highWatermark) {
          expect(await readQueueAndFence()).toEqual([
            { state: 'running', stage: 'accepted' },
          ]);
          await finishLastUsage!();
          await finishLastUsage!();
          await worker.observeRunning(test.signal);
          expect(
            await db`select count(*)::int as attempts, sum((receipt->'usage'->>'totalTokens')::int)::int as tokens
            from allrice_model_gateway_attempts where person_id=${host.personId}`,
          ).toEqual([{ attempts: 12, tokens: 120 }]);
        }
        if (scenario === 'follow-up') {
          expect(await f.state(steeringTaskId!)).toBe('succeeded');
          expect(agent.inbox.nextStep).toEqual(followUps);
          expect(await readQueueAndFence()).toEqual([
            { state: 'running', stage: 'accepted' },
          ]);
          await worker.observeRunning(test.signal);
          expect(redeliver).toHaveBeenCalledTimes(2);
          await expect(redeliver.mock.results[1]!.value).resolves.toBe(true);
          expect(await f.state(steeringTaskId!)).toBe('queued');
          expect(readTeam).toHaveBeenCalledOnce();
          expect(agent.inbox.nextStep).toEqual(followUps);
          expect(await readQueueAndFence()).toEqual([
            { state: 'running', stage: 'accepted' },
          ]);
          await expect(
            readAccountUpgradeBatch(db, test.signal, [host]),
          ).rejects.toMatchObject({ code: 'VM_ACTIVE' });
          // The waiting turn still belongs to the user. Remove it explicitly
          // as the fixture user so a later observer can see a quiet Session.
          for (const followUp of followUps) agent.inbox.remove(followUp.id);
          await worker.observeRunning(test.signal);
        } else if (scenario === 'identical') {
          expect(agent.inbox.nextStep).toEqual([]);
          expect(await readQueueAndFence()).toEqual([
            { state: 'running', stage: 'accepted' },
          ]);
          const deny = async () => {
            throw new Error('unexpected offer');
          };
          runtime = createAccountTaskRuntime({
            host,
            lifetime: test.signal,
            store: f.hostStore,
            authorizePrompt: deny,
            businessProof: {
              assertSource: deny,
              assertBuiltinModule: deny,
              assertScheduleAdmission: deny,
            },
            ports: {
              sessionAuthority: f.sessionAuthority,
              sessionNative: f.sessionNative,
              recoveryAuthority: { withCurrent: deny },
              nativeInbox: { send: deny, observe: f.observe, resume: deny },
            },
          });
          // A5 settles independently. The live reconciliation loop releases A4.
          await db`update allrice_runs set state='canceled' where id=${execution.id}`;
          await expect
            .poll(readQueueAndFence, { timeout: 7_000 })
            .toEqual([{ state: 'failed', stage: 'finished' }]);
        }
        expect(await readQueueAndFence()).toEqual([
          { state: 'failed', stage: 'finished' },
        ]);
        if (highWatermark) {
          expect(agent.inbox.nextStep).toEqual([]);
          expect(await f.queue.readHostActivity(host)).toEqual({
            queued: 0,
            active: 0,
            uncertain: 0,
          });
        }
        const stages = vi.fn();
        expect(
          await f.queue.terminal(
            host,
            task!,
            'failed',
            attempt.receiptId!,
            undefined,
            undefined,
            stages,
          ),
        ).toBe(false);
        expect(stages).toHaveBeenLastCalledWith('already-settled');
        expect(
          await f.queue.terminal(
            host,
            { ...task!, attempt: { ...attempt, attemptId: randomUUID() } },
            'failed',
            attempt.receiptId!,
            undefined,
            undefined,
            stages,
          ),
        ).toBe(false);
        expect(stages).toHaveBeenLastCalledWith('evidence-changed');
        await expect(
          readAccountUpgradeBatch(db, test.signal, [host]),
        ).resolves.toMatchObject([host]);
        expect(providerCalls).toBe(stopAt);
        if (steeringTaskId) {
          expect(await f.state(steeringTaskId)).toBe('queued');
          expect(
            await db`select login_session_id from allrice_d_entry_task_queue where id=${steeringTaskId}`,
          ).toEqual([{ login_session_id: f.context.sessionId }]);
          expect(await f.worker(host).dispatchOne(test.signal)).toBe(true);
          expect(f.send.mock.lastCall?.[0].id).toBe(steeringTaskId);
        }
      } finally {
        releaseThird.resolve();
        await runtime?.close();
        if (ctx !== original) await original.fiber.dispose();
        await ctx.fiber.dispose();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('reuses the exact preset for model preparation and inspects again before offering', async (test) => {
    const f = await setup({ productionFence: true });
    await openModelGate(test);
    const inspect = vi.spyOn(f.sessionNative, 'inspect');
    const authority = createEmployeeSessionAuthority(
      f.sessionNative,
      f.initial,
      true,
      {
        jobId: f.jobId,
        readHost: f.hostStore.read,
        assertAttached: async (active) => active.throwIfAborted(),
      },
    );
    const prepared = await authority.prepareDispatch(
      f.context,
      f.initial,
      f.a,
      f.a.nativeSessionId,
      test.signal,
    );
    const prepareRoute = vi.fn(async () => {});
    const offer = vi.fn(async () => {});
    expect(inspect).toHaveBeenCalledTimes(1);
    await prepared.withInboxAuthority(prepareRoute, 'prepare-exact-job');
    expect(prepareRoute).toHaveBeenCalledOnce();
    expect(inspect).toHaveBeenCalledTimes(1);
    await prepared.withInboxAuthority(offer, 'exact-job');
    expect(offer).toHaveBeenCalledOnce();
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it('shares N across employees and schedules, admits the oldest eligible task and serializes a Session', async () => {
    const f = await setup();
    expect((await f.queue.read(f.context)).activeLimit).toBe(
      D_ENTRY_DEFAULT_ACTIVE_TASK_LIMIT,
    );
    expect(await f.queue.readHostActivity(f.initial)).toEqual({
      queued: 0,
      active: 0,
      uncertain: 0,
    });
    await f.queue.configureAccount(f.initial.personId, 2);
    const a1 = await f.prompt(f.a);
    const a2 = await f.prompt(f.a);
    const a3 = await f.employeeA();
    const submissions = await Promise.all([
      f.submitScheduled(f.b),
      f.prompt(a3),
    ]);
    const worker = f.worker();
    const dispatched = await Promise.all(
      Array.from({ length: 8 }, () => worker.dispatchOne(signal)),
    );
    expect(dispatched.filter(Boolean)).toHaveLength(2);
    const sent = f.send.mock.calls.map(([task]) => task);
    expect(sent.map((task) => task.id)).toContain(a1.id);
    expect(sent.map((task) => task.id)).not.toContain(a2.id);
    expect(
      submissions.some(({ id }) => sent.some((task) => task.id === id)),
    ).toBe(true);
    expect(await f.queue.readHostActivity(f.initial)).toEqual({
      queued: 2,
      active: 2,
      uncertain: 0,
    });

    await f.queue.configureAccount(f.initial.personId, 1);
    expect((await f.queue.read(f.context)).activeLimit).toBe(1);
    const first = sent.find((task) => task.id === a1.id)!;
    const other = sent.find((task) => task.id !== a1.id)!;
    await expect(
      worker.finish(first, {
        ...witness(first),
        kind: 'succeeded',
        acceptance: acceptance(first),
      }),
    ).resolves.toBe(true);
    await expect(worker.dispatchOne(signal)).resolves.toBe(false);
    await expect(
      worker.finish(other, {
        ...witness(other),
        kind: 'succeeded',
        acceptance: acceptance(other),
      }),
    ).resolves.toBe(true);
    await expect(worker.dispatchOne(signal)).resolves.toBe(true);
    expect(f.send.mock.lastCall![0].id).toBe(a2.id);
  }, 30_000);

  it('overlaps 13 primary Runs and leaves the Host, login and physical VM rows free during a slow native ACK', async (test) => {
    const { db } = isolated;
    const f = await setup({ productionFence: true });
    await openModelGate(test);
    await f.queue.configureAccount(f.initial.personId, 13);
    const first = await f.prompt(f.a, randomUUID(), '每天早上九点提醒我');
    const next = await f.prompt(f.a);
    const roots = [f.b];
    for (let index = 0; index < 11; index++) roots.push(await f.employeeA());
    const peers = await Promise.all(roots.map((root) => f.prompt(root)));
    const peerIds = peers.map(({ id }) => id);
    const preparing = deferred();
    const releasePreparation = deferred();
    const awaitingAck = deferred();
    const releaseAck = deferred();
    const native = {
      ...f.sessionNative,
      async inspect(
        ...args: Parameters<DEntryEmployeeSessionNativePort['inspect']>
      ) {
        if (args[0] === f.a.nativeSessionId) {
          preparing.resolve();
          await releasePreparation.promise;
        }
        return f.sessionNative.inspect(...args);
      },
    };
    const authority = createEmployeeSessionAuthority(native, f.initial, true, {
      jobId: f.jobId,
      readHost: f.hostStore.read,
      async assertAttached(active) {
        active.throwIfAborted();
      },
    });
    const deny = async () => {
      throw new DataAccessError('authorization_denied');
    };
    f.send.mockImplementation(async (task, _active, prepared) => {
      if (!prepared?.withInboxAuthority) throw Error('fixture_missing_fence');
      await prepared.withInboxAuthority(async (active, tx) => {
        await assertEmployeeInboxClaim(tx, f.initial, task, active);
      }, 'exact-job');
      if (task.id === first.id) {
        awaitingAck.resolve();
        await releaseAck.promise;
      }
      return acceptance(task);
    });
    const runtime = createAccountTaskRuntime({
      host: f.initial,
      lifetime: signal,
      store: f.hostStore,
      authorizePrompt: deny,
      businessProof: {
        assertSource: deny,
        assertBuiltinModule: deny,
        assertScheduleAdmission: deny,
      },
      ports: {
        sessionAuthority: authority,
        sessionNative: native,
        recoveryAuthority: { withCurrent: deny },
        nativeInbox: {
          prepareOutsideDispatchFence: true,
          send: f.send,
          observe: f.observe,
          resume: f.resume,
        },
      },
    });
    const state = (id: string, expected: string) =>
      vi.waitFor(async () => expect(await f.state(id)).toBe(expected), {
        timeout: 5_000,
      });
    const activeCount = (ids: readonly string[]) =>
      vi.waitFor(
        async () => {
          const [row] = await db<{ count: number }[]>`
          select count(*)::integer as count from allrice_d_entry_task_queue
          where id=any(${ids}::uuid[]) and state='running'`;
          expect(row?.count).toBe(ids.length);
        },
        { timeout: 8_000 },
      );
    async function finish(id: string) {
      const task = f.send.mock.calls.find(([offered]) => offered.id === id)![0];
      await expect(
        runtime.finish(task, {
          ...witness(task),
          kind: 'succeeded',
          acceptance: acceptance(task),
        }),
      ).resolves.toBe(true);
    }
    try {
      const active = AbortSignal.timeout(15_000);
      await waitForPromptFact(preparing.promise, active);
      await activeCount(peerIds);
      expect(await f.state(first.id)).toBe('dispatching');
      expect(await f.state(next.id)).toBe('queued');
      releasePreparation.resolve();
      await waitForPromptFact(awaitingAck.promise, active);
      // Queue scans can briefly lock the Host row. This probe must acquire it
      // before the test releases the pending ACK.
      await db.begin(async (tx) => {
        await tx`set local lock_timeout = '500ms'`;
        const rows = await tx`select 1 from allrice_d_entry_account_hosts
          where person_id=${f.initial.personId} for update`;
        expect(rows).toHaveLength(1);
      });
      // The exact dispatch owns the queue slot, leaving revocation and Gateway
      // completion free to acquire their rows while the inbox ACK is pending.
      await db.begin(async (tx) => {
        expect(
          await tx`select 1 from person_virtual_machines where person_id=${f.initial.personId} for update nowait`,
        ).toHaveLength(1);
        expect(
          await tx`select 1 from allrice_sessions where id=${f.context.sessionId} for update nowait`,
        ).toHaveLength(1);
      });
      releaseAck.resolve();
      await activeCount([first.id, ...peerIds]);
      expect(await f.state(next.id)).toBe('queued');
      for (const id of [first.id, ...peerIds]) await finish(id);
      await state(next.id, 'running');
      await finish(next.id);
      expect(f.send.mock.calls.map(([task]) => task.id).sort()).toEqual(
        [first.id, next.id, ...peerIds].sort(),
      );
    } finally {
      releasePreparation.resolve();
      releaseAck.resolve();
      await runtime.close();
    }
  }, 30_000);

  it('joins parallel offers at shutdown and requeues only the ticket with proof of no offer', async (test) => {
    const f = await setup({ productionFence: true });
    await openModelGate(test);
    await f.queue.configureAccount(f.initial.personId, 2);
    const sent = await f.prompt(f.a);
    const requestId = randomUUID();
    const unsent = await f.prompt(f.b, requestId);
    const pendingAck = deferred();
    const pendingPreparation = deferred();
    const hold = deferred();
    const deny = async () => {
      throw new DataAccessError('authorization_denied');
    };
    f.send.mockImplementation(async (task, active) => {
      if (task.id === sent.id) {
        pendingAck.resolve();
        await waitForPromptFact(hold.promise, active);
        return acceptance(task);
      }
      pendingPreparation.resolve();
      try {
        await waitForPromptFact(hold.promise, active);
        throw Error('The fixture must shut down before the offer');
      } catch (error) {
        return {
          ...witness(task),
          kind: 'not-accepted',
          retryable: retryAccountPromptPreparation(error, active),
        };
      }
    });
    const runtime = createAccountTaskRuntime({
      host: f.initial,
      lifetime: signal,
      store: f.hostStore,
      authorizePrompt: deny,
      businessProof: {
        assertSource: deny,
        assertBuiltinModule: deny,
        assertScheduleAdmission: deny,
      },
      ports: {
        sessionAuthority: f.sessionAuthority,
        sessionNative: f.sessionNative,
        recoveryAuthority: { withCurrent: deny },
        nativeInbox: {
          prepareOutsideDispatchFence: true,
          send: f.send,
          observe: f.observe,
          resume: f.resume,
        },
      },
    });
    try {
      await waitForPromptFact(
        Promise.all([pendingAck.promise, pendingPreparation.promise]),
        test.signal,
      );
      await runtime.close();
      expect(await f.state(sent.id)).toBe('uncertain');
      expect(await f.state(unsent.id)).toBe('queued');
      expect((await f.prompt(f.b, requestId)).id).toBe(unsent.id);
      expect(f.send).toHaveBeenCalledTimes(2);
    } finally {
      await runtime.close();
      hold.resolve();
    }
  }, 30_000);

  it.for(['claim', 'login', 'generation', 'job'] as const)(
    'refuses the prepared offer when the %s changes before authorization',
    { timeout: 30_000 },
    async (change, test) => {
      const { db } = isolated;
      const f = await setup({ productionFence: true });
      await openModelGate(test);
      await f.prompt(f.a);
      const task = (await f.queue.reserve(f.initial))!;
      const armed = (await f.queue.arm(f.initial, task, 'dispatch'))!;
      const authority = createEmployeeSessionAuthority(
        f.sessionNative,
        f.initial,
        true,
        {
          jobId: f.jobId,
          readHost: f.hostStore.read,
          async assertAttached(active) {
            active.throwIfAborted();
          },
        },
      );
      const prepared = await authority.prepareDispatch(
        f.context,
        f.initial,
        f.a,
        f.a.nativeSessionId,
        signal,
      );
      switch (change) {
        case 'claim':
          await db`update allrice_d_entry_task_queue set claim_id=${randomUUID()} where id=${armed.id}`;
          break;
        case 'login':
          await revokeSession(f.login.token);
          break;
        case 'generation':
          await db`update allrice_d_entry_account_hosts set generation=${randomUUID()}
            where person_id=${f.initial.personId}`;
          break;
        case 'job':
          await db`update allrice_d_entry_account_hosts set job_id=${randomUUID()}
            where person_id=${f.initial.personId}`;
          break;
      }
      const invoked = vi.fn();
      await expect(
        prepared.withInboxAuthority(async (active, tx) => {
          await assertEmployeeInboxClaim(tx, f.initial, armed, active);
          invoked();
        }, 'exact-job'),
      ).rejects.toThrow();
      expect(invoked).not.toHaveBeenCalled();
    },
  );

  it('rechecks the exact offered attempt and login when the Guest claims it', async (test) => {
    const f = await setup({ productionFence: true });
    await openModelGate(test);
    async function armPrompt() {
      await f.prompt(f.a, randomUUID());
      const armed = await f.queue.arm(
        f.initial,
        (await f.queue.reserve(f.initial))!,
        'dispatch',
      );
      if (!armed?.attempt) throw Error('Missing fixture prompt attempt');
      return armed;
    }
    const armed = await armPrompt();
    const host = { host: f.initial, stop: new AbortController() };
    const settled = deferred();
    const binding = { ...f.a, parentNativeSessionId: null };
    function register(task: DEntryTaskClaim) {
      const occurrence = {
        requestId: task.requestId,
        scopeId: task.attempt!.attemptId,
      };
      const release = trackAccountTurnClaim(
        host,
        {
          locator: { sessionId: binding.nativeSessionId, ...occurrence },
          preparation: {
            sessionBinding: { binding, peerEmployeeIds: [] },
            brandMediaGrant: null,
            modelRoute: null,
          },
          authority: {
            taskId: task.id,
            loginSessionId: f.login.id,
            employeeRevision: f.a.preset.employeeRevision,
            employeeVersionId: f.a.preset.employeeVersionId,
            route: null,
            carrier: {
              host: f.initial,
              jobId: f.jobId,
              worker: randomUUID(),
              version: 2,
              adapterId: 'a'.repeat(64),
              carrier: randomUUID(),
              offer: 'a'.repeat(43),
            },
          },
        },
        settled.promise,
      );
      return { occurrence, release };
    }
    const original = register(armed);
    const read = (claim: typeof original.occurrence) =>
      readAccountTurnContext(
        host,
        binding,
        {
          command: 'read-turn-dispatch',
          generation: f.initial.generation,
          args: {
            id: binding.nativeSessionId,
            model: false,
            picker: true,
            claim,
          },
        },
        randomUUID(),
        signal,
        async (active, tx) => {
          active.throwIfAborted();
          expect(await f.hostStore.read(f.initial.personId, tx)).toMatchObject({
            key: f.initial,
            jobId: f.jobId,
            phase: 'running',
          });
        },
      );
    try {
      await expect(read(original.occurrence)).resolves.toMatchObject({
        sessionBinding: { binding },
        modelRoute: null,
      });
      await expect(f.queue.uncertain(f.initial, armed)).resolves.toBe(true);
      const recovery = await f.queue.reconcileUncertain(f.initial, armed.id);
      expect(recovery?.claimId).not.toBe(original.occurrence.scopeId);
      expect(recovery).toMatchObject({
        state: 'recovering',
        attempt: { attemptId: original.occurrence.scopeId },
      });
      await expect(read(original.occurrence)).resolves.toMatchObject({
        sessionBinding: { binding },
      });
      const nativeReceipt = acceptance(armed);
      await expect(
        f.queue.terminal(
          f.initial,
          recovery!,
          'failed',
          nativeReceipt.receiptId,
          nativeReceipt,
          1,
        ),
      ).resolves.toBe(true);
      original.release();
      await expect(read(original.occurrence)).rejects.toMatchObject({
        code: 'STALE_BINDING',
      });
      const next = register(await armPrompt());
      await expect(read(next.occurrence)).resolves.toMatchObject({
        sessionBinding: { binding },
      });
      for (const stale of [
        original.occurrence,
        { ...next.occurrence, scopeId: original.occurrence.scopeId },
        { ...next.occurrence, requestId: original.occurrence.requestId },
      ]) {
        await expect(read(stale)).rejects.toMatchObject({
          code: 'STALE_BINDING',
        });
      }
      await revokeSession(f.login.token);
      await expect(read(next.occurrence)).rejects.toMatchObject({
        code: 'authorization_denied',
      });
    } finally {
      settled.resolve();
    }
  });

  it('requeues before offering when the initial session origin read is blocked', async () => {
    const f = await setup({ productionFence: true });
    const task = await f.prompt(f.a);
    const { db } = isolated;
    const worker = f.worker(f.initial, undefined, undefined, true);
    const limit = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
    await db.begin(async (tx) => {
      // A3 arms against a session foreign key. Block only the subsequent
      // preset lookup so the timeout starts after the arm has committed.
      await tx`lock table allrice_d_entry_employee_presets in access exclusive mode`;
      await expect(
        waitForPromptFact(worker.dispatchOne(limit), limit),
      ).resolves.toBe(true);
      expect(f.send).not.toHaveBeenCalled();
      expect(await f.state(task.id)).toBe('queued');
      expect(await f.queue.readHostActivity(f.initial)).toEqual({
        active: 0,
        queued: 1,
        uncertain: 0,
      });
      await vi.waitFor(async () => {
        expect(
          await tx`select pid from pg_locks
          where relation='allrice_d_entry_employee_presets'::regclass and not granted`,
        ).toHaveLength(0);
      });
    });
    await vi.waitFor(
      async () => {
        const [row] = await db<
          { eligible: boolean }[]
        >`select eligible_at <= clock_timestamp() as eligible
        from allrice_d_entry_task_queue where id=${task.id}`;
        expect(row?.eligible).toBe(true);
      },
      { timeout: 2_000 },
    );
    expect(await worker.dispatchOne(signal)).toBe(true);
    expect(f.send).toHaveBeenCalledOnce();
    expect(await f.state(task.id)).toBe('running');
  }, 12_000);

  it('keeps ordinary prompt dispatch running while no-intake evidence waits for the quota lock', async () => {
    const f = await setup({ productionFence: true });
    const rejected = await f.prompt(f.a);
    const next = await f.prompt(f.b);
    const offered = deferred();
    const reply = deferred();
    f.send.mockImplementationOnce(async (task) => {
      offered.resolve();
      await reply.promise;
      return { ...witness(task), kind: 'not-accepted', retryable: false };
    });
    const worker = f.worker(f.initial, undefined, undefined, true);
    const dispatch = Promise.allSettled([worker.dispatchOne(signal)]);
    try {
      await Promise.race([
        offered.promise,
        dispatch.then(() => {
          throw Error('Fixture dispatch did not reach the inbox');
        }),
      ]);
      await isolated.db.begin(async (tx) => {
        await tx`select person_id from allrice_d_entry_task_quotas
          where person_id=${f.initial.personId} for update`;
        reply.resolve();
        await delay(700);
        expect(await f.state(rejected.id)).toBe('dispatching');
      });
      expect(await dispatch).toEqual([{ status: 'fulfilled', value: true }]);
      expect(await f.state(rejected.id)).toBe('failed');
      expect(await worker.dispatchOne(signal)).toBe(true);
      expect(await f.state(next.id)).toBe('running');
      expect(f.send).toHaveBeenCalledTimes(2);
    } finally {
      reply.resolve();
      await dispatch;
    }
  }, 12_000);

  it('keeps a page PTY admission readable during workspace, memory and skill prompt preparation', async () => {
    const f = await setup({ productionFence: true });
    const { db } = isolated;
    const operationId = randomUUID();
    await f.hostStore.withWriter(f.initial, ({ tx }) =>
      recordDEntryA2Write(
        tx,
        f.initial,
        f.jobId,
        f.a,
        operationId,
        'page-terminal',
      ),
    );
    const worker = f.worker(f.initial, undefined, undefined, true);
    const promptKinds = ['workspace', 'memory', 'skill'];
    const acknowledged: string[] = [];
    const observeTerminal = () =>
      db.begin(async (tx) => {
        await tx`set local lock_timeout='100ms'`;
        const [row] = await tx`select lease_epoch from person_virtual_machines
        where person_id=${f.initial.personId} for share`;
        expect(Number(row?.lease_epoch)).toBe(f.initial.leaseEpoch);
        return readAccountGuestSession({
          session: f.a,
          request: { id: f.a.nativeSessionId },
          requestId: randomUUID(),
          signal,
        });
      });
    for (const kind of promptKinds) {
      const prepared = deferred();
      const releasePreparation = deferred();
      const ticket = await f.prompt(f.a, randomUUID(), kind);
      f.send.mockImplementationOnce(async (task, active, authority) => {
        prepared.resolve();
        await releasePreparation.promise;
        active.throwIfAborted();
        if (!authority?.withInboxAuthority)
          throw Error('Expected an exact, deferred native inbox fence');
        return authority.withInboxAuthority(async () => {
          // The final native ACK still owns a physical pin.
          await expect(
            db.begin(async (tx) => {
              await tx`select 1 from person_virtual_machines
              where person_id=${f.initial.personId} for update nowait`;
            }),
          ).rejects.toMatchObject({ code: '55P03' });
          acknowledged.push(kind);
          return acceptance(task);
        });
      });
      const dispatch = worker.dispatchOne(signal);
      try {
        await Promise.race([prepared.promise, dispatch]);
        // A real writer can join the VM during pre-offer native preparation.
        // The old callback already held a physical SHARE at this point.
        await db.begin(async (tx) => {
          await tx`select 1 from person_virtual_machines
            where person_id=${f.initial.personId} for update nowait`;
        });
        await expect(observeTerminal()).resolves.toMatchObject({
          binding: f.a,
        });
      } finally {
        releasePreparation.resolve();
        await dispatch;
      }
      const task = f.send.mock.lastCall![0];
      await expect(
        worker.finish(task, {
          ...witness(task),
          kind: 'succeeded',
          acceptance: acceptance(task),
        }),
      ).resolves.toBe(true);
      expect(await f.state(ticket.id)).toBe('succeeded');
      await expect(observeTerminal()).resolves.toMatchObject({ binding: f.a });
    }
    expect(acknowledged).toEqual(promptKinds);
    const current = await f.sessionAuthority.prepareDispatch(
      f.context,
      f.initial,
      f.a,
      f.a.nativeSessionId,
      signal,
    );
    await revokeSession(f.login.token);
    const unfenced = vi.fn(async () => {});
    await expect(current.withInboxAuthority(unfenced)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    expect(unfenced).not.toHaveBeenCalled();
    await db.begin((tx) =>
      finishDEntryA2Write(
        tx,
        f.initial,
        f.jobId,
        f.a.nativeSessionId,
        operationId,
      ),
    );
  }, 30_000);

  it('keeps an untouched prompt queued when PostgreSQL refuses the short inbox admission transaction', async () => {
    const { db } = isolated;
    const f = await setup({ productionFence: true });
    const ticket = await f.prompt(f.a);
    const worker = f.worker(f.initial, undefined, undefined, true);
    const offer = vi.fn(async (task: DEntryTaskClaim) => acceptance(task));
    let refuseOnce = true;
    f.send.mockImplementation(async (task, _active, authority) => {
      if (!authority?.withInboxAuthority)
        throw Error('Expected an exact native inbox fence');
      const begin = !refuseOnce
        ? undefined
        : vi.spyOn(db, 'begin').mockRejectedValueOnce(
            Object.assign(Error('fixture connection refused'), {
              code: '53300',
            }),
          );
      refuseOnce = false;
      try {
        return await authority.withInboxAuthority(() => offer(task));
      } catch (error) {
        if (!accountTaskDatabaseUnavailable(error)) throw error;
        return {
          kind: 'not-accepted',
          executionId: task.id,
          attemptId: task.attempt!.attemptId,
          receiptId: randomUUID(),
          retryable: true,
        };
      } finally {
        begin?.mockRestore();
      }
    });
    await expect(worker.dispatchOne(signal)).resolves.toBe(true);
    expect(await f.state(ticket.id)).toBe('queued');
    expect(offer).not.toHaveBeenCalled();
    await vi.waitFor(
      async () => expect(await worker.dispatchOne(signal)).toBe(true),
      { timeout: 5_000 },
    );
    expect(offer).toHaveBeenCalledOnce();
    const task = offer.mock.calls[0]![0];
    await expect(
      worker.finish(task, {
        ...witness(task),
        kind: 'succeeded',
        acceptance: acceptance(task),
      }),
    ).resolves.toBe(true);
    expect(await f.state(ticket.id)).toBe('succeeded');
  }, 30_000);

  it('keeps the same dispatcher alive when prompt preflight loses a lock', async () => {
    const f = await setup({ productionFence: true });
    const held = vi
      .spyOn(f.sessionAuthority, 'prepareDispatch')
      .mockRejectedValueOnce(
        Object.assign(new Error('fixture lock timeout'), {
          name: 'PostgresError',
          code: '55P03',
        }),
      );
    const worker = f.worker(f.initial, undefined, undefined, true);
    const ticket = await f.prompt(f.a);
    await expect(worker.dispatchOne(signal)).resolves.toBe(true);
    expect(f.send).not.toHaveBeenCalled();
    expect(await f.state(ticket.id)).toBe('queued');
    await vi.waitFor(
      async () => expect(await worker.dispatchOne(signal)).toBe(true),
      {
        timeout: 5_000,
      },
    );
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.lastCall?.[0].id).toBe(ticket.id);
    expect(await f.state(ticket.id)).toBe('running');
    held.mockRestore();
  }, 30_000);

  it.for([1, 4])(
    'reconciles native schedule creation across lost Inbox replies at concurrency %i',
    { timeout: 120_000 },
    async (width, test) => {
      const f = await setup({ productionFence: true });
      await openModelGate(test);
      const { initial: host, context } = f;
      const { db } = isolated;
      await f.queue.configureAccount(host.personId, width);
      const identity = await requireEmployeePanelsAccess(
        context,
        {
          workspaceId: f.a.workspaceId,
          employeeInstanceId: f.a.employeeInstanceId,
          threadId: f.a.threadId,
        },
        db,
      );
      const active = test.signal;
      const cleanup: (() => Promise<void>)[] = [];
      const roots: string[] = [];
      const schedulePrompt = '请在两小时后提醒我核对报告。';
      const plans = [
        'before',
        'after',
        'receipt',
        'slow-reply',
        'read-retry',
        'unknown',
      ].map((fault) => ({
        fault,
        requestId: randomUUID(),
        title: '耐久提醒 ' + fault,
        attempts: [] as string[],
      }));
      const scheduled = new Map<string, string>();
      const scheduleCalls: string[] = [];
      const references = new Map<
        string,
        { sessionId: string; title: boolean }
      >();
      const wireErrors: unknown[] = [];
      const heldReply = deferred();
      const releaseReply = deferred();
      const earlyReadStarted = deferred();
      let receiptReadAttempts = 0;
      const capability = randomBytes(32).toString('base64url');
      const secret = randomBytes(32).toString('hex');
      const server = createServer((request, response) => {
        void (async () => {
          const chunks = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          if (request.url === '/fixture-vocational-grants') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ tools: [] }));
            return;
          }
          expect(request.headers.authorization).toBe('Bearer ' + capability);
          if (request.url === '/v1/account-control') {
            expect(request.headers['x-allrice-account-control']).toBe(secret);
            const { generation, command, args } = JSON.parse(
              Buffer.concat(chunks).toString(),
            );
            expect(generation).toBe(host.generation);
            let value: object;
            if (
              command === 'read-ant-collab-grant' ||
              command === 'read-subagent-grant'
            ) {
              value = { epoch: null };
            } else if (command === 'read-session') {
              const session = await readCurrentAccountGuestSessionOrigin(
                host,
                args.id,
                active,
              );
              if (!session) throw Error('Unexpected fixture session');
              value = await readAccountGuestSession({
                session: session.binding,
                request: args,
                requestId: randomUUID(),
                signal: active,
              });
            } else {
              throw Error('Unexpected fixture account command ' + command);
            }
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify(value));
            return;
          }
          if (request.url?.startsWith('/v1/reference')) {
            const { sessionId } = JSON.parse(Buffer.concat(chunks).toString());
            const reference = randomBytes(32).toString('base64url');
            references.set(reference, {
              sessionId,
              title: request.url.endsWith('/session-title'),
            });
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ reference }));
            return;
          }
          expect(request.url).toBe('/v1/stream');
          const ref = String(request.headers['x-allrice-model-call-reference']);
          const call = references.get(ref);
          if (!call) throw Error('Missing fixture model reference');
          references.delete(ref);
          const payload = JSON.parse(Buffer.concat(chunks).toString()) as {
            messages?: {
              role: string;
              content?: string | { type: string; text?: string }[];
            }[];
          };
          const title = scheduled.get(call.sessionId);
          // DSH can append skill reminders with role=user between model steps.
          const lastInput = payload.messages?.findLast(
            ({ role, content }) =>
              role === 'tool' ||
              (role === 'user' &&
                (content === schedulePrompt ||
                  (Array.isArray(content) &&
                    content.some(
                      (part) =>
                        part.type === 'text' && part.text === schedulePrompt,
                    )))),
          );
          const create = !call.title && lastInput?.role === 'user';
          if (create) {
            expect(title).toBeDefined();
            scheduleCalls.push(call.sessionId);
          }
          response.writeHead(200, { 'content-type': 'application/x-ndjson' });
          response.end(
            [
              create
                ? {
                    type: 'tool-call-delta',
                    index: 0,
                    id: randomUUID(),
                    name: 'schedule_create',
                    argumentsDelta: JSON.stringify({
                      title,
                      prompt: '确认这条测试提醒。',
                      after_seconds: 7200,
                    }),
                  }
                : { type: 'text-delta', index: 0, text: '已创建提醒。' },
              { type: 'finish', reason: create ? 'tool-calls' : 'stop' },
            ]
              .map((frame) => JSON.stringify(frame) + '\n')
              .join(''),
          );
        })().catch((error: unknown) => {
          wireErrors.push(error);
          response.destroy();
        });
      });
      const origin = await listen(server);
      cleanup.push(() => closeServer(server));
      const adapter: NativeWebModelAdapter = {
        origin,
        capability,
        provider: 'openai-codex',
        model: 'fixture-codex',
        // The fixture's account control installer supplies Agent access
        // when an enabled vocational tool is configured.
        vocationalTools: vocationalTools.filter(
          ({ ref }) => ref === 'market.quote',
        ),
        modelInfo: {
          provider: 'openai-codex',
          id: 'fixture-codex',
          name: 'fixture-codex',
          inputModalities: ['text'],
        },
      };
      const failures: unknown[] = [];
      try {
        const cli = createRequire(
          new URL(
            '../../../../packages/dsh-web-composition/package.json',
            import.meta.url,
          ),
        ).resolve('@deepseek-ai/dsh/package.json');
        const fixture = await setupNativeWebFixture(
          join(dirname(cli), 'lib/bin.js'),
          roots,
          cleanup,
          undefined,
          {
            accountHost: true,
            accountHostKey: host,
            accountControlSecret: secret,
            accountVocationalControl: true,
            identity,
            loginSessionId: context.sessionId,
            startupTimeoutMs: 20_000,
          },
          adapter,
        );
        expect(fixture.owner.legacyModelCarrier).toBe(true);
        expect(fixture.owner.rootModelRouting).toBe(
          accountRootModelRoutingProof(adapter, false),
        );
        const plansById = new Map<string, (typeof plans)[number]>(
          plans.map((plan) => [plan.requestId, plan]),
        );
        const reset = () =>
          Object.assign(Error('fixture response lost'), { code: 'ECONNRESET' });
        const lost = () =>
          new PersonVmError('PROVIDER_FAILED', { cause: reset() });
        const socketFault = new AsyncLocalStorage<
          'before' | 'after' | 'unknown'
        >();
        const httpRequests = channel('http.client.request.created');
        const injectSocketFault = (event: unknown) => {
          const fault = socketFault.getStore();
          const request = (event as { request: ClientRequest }).request;
          if (request.path !== '/api/allricePrincipal/invokeScoped') return;
          if (fault === 'before' || fault === 'unknown') {
            const end = request.end;
            // Fail at the real transport boundary, after the local handoff
            // has become possible but before sending fixture bytes.
            request.end = function (this: ClientRequest, ...args: unknown[]) {
              request.destroy(reset());
              return Reflect.apply(end, this, args);
            } as typeof request.end;
          }
          if (fault === 'after')
            request.prependOnceListener(
              'response',
              (response: IncomingMessage) => response.destroy(reset()),
            );
        };
        httpRequests.subscribe(injectSocketFault);
        cleanup.push(async () => {
          httpRequests.unsubscribe(injectSocketFault);
        });
        const warnings = vi.spyOn(console, 'warn');
        cleanup.push(async () => {
          warnings.mockRestore();
        });
        const owner: NativeWebOwner = {
          ...fixture.owner,
          acquirePrincipal(...args) {
            const activity = fixture.owner.acquirePrincipal(...args);
            return {
              ...activity,
              async run(signal) {
                const scope = await activity.run(signal);
                return {
                  ...scope,
                  async invoke(call, checking) {
                    if (call.endpoint !== 'session/prompt')
                      return scope.invoke(call, checking);
                    const plan = plansById.get(call.args.request.requestId);
                    if (!plan) throw Error('Unexpected fixture prompt');
                    plan.attempts.push(call.scopeId);
                    if (plan.fault === 'unknown')
                      return socketFault.run('unknown', () =>
                        scope.invoke(call, checking),
                      );
                    if (
                      plan.fault === 'after' ||
                      (plan.fault === 'before' && plan.attempts.length === 1)
                    )
                      return socketFault.run(plan.fault, () =>
                        scope.invoke(call, checking),
                      );
                    if (plan.fault === 'slow-reply') {
                      const original = await scope.invoke(call, checking);
                      heldReply.resolve();
                      await releaseReply.promise;
                      return original;
                    }
                    if (plan.fault === 'read-retry') {
                      const original = await scope.invoke(call, checking);
                      await waitForPromptFact(
                        earlyReadStarted.promise,
                        checking,
                      );
                      return original;
                    }
                    return scope.invoke(call, checking);
                  },
                };
              },
            };
          },
          observeAccountPrompt(wanted, ...args) {
            const observation = fixture.owner.observeAccountPrompt(
              wanted,
              ...args,
            );
            return plansById.get(wanted.requestId)?.fault === 'unknown'
              ? {
                  ...observation,
                  async readInsertedMessageId() {
                    throw lost();
                  },
                }
              : observation;
          },
        };
        const verify = (checking: AbortSignal) =>
          fixture.current(context, host, checking);
        async function control<T>(
          command: string,
          args: object,
          checking = active,
        ): Promise<T> {
          const reply = await owner
            .readAccountControl(
              secret,
              JSON.stringify({ generation: host.generation, command, args }),
              verify,
              checking,
            )
            .catch((cause: unknown) => {
              throw Error('Fixture native control failed for ' + command, {
                cause,
              });
            });
          if (!reply || typeof reply !== 'object' || !('value' in reply))
            throw Error('Missing fixture result for ' + command);
          return reply.value as T;
        }
        const placement = await control<{ id: string; cwd: string }>(
          'fixture-enroll',
          { id: f.a.employeeInstanceId },
        );
        const sessions: DEntryEmployeeSessionNativePort = {
          ensurePreset: (preset, checking) =>
            control('ensure-preset', { preset }, checking),
          create: (args) => control('create-session', args),
          async inspect(id, workspaceId, checking, verify) {
            await verify?.(checking);
            const fact = await control<
              Awaited<ReturnType<DEntryEmployeeSessionNativePort['inspect']>>
            >('inspect-session', { id, workspaceId }, checking);
            expect(fact.cwd).toBe(placement.cwd);
            return { ...fact, cwd: f.a.cwd };
          },
          selectBlankPreset: (id, preset, checking) =>
            control('select-blank-preset', { id, preset }, checking),
        };
        const authority = createEmployeeSessionAuthority(sessions);
        const submissions: {
          plan: (typeof plans)[number];
          binding: DEntryEmployeeSessionBinding;
        }[] = [];
        for (const plan of plans) {
          const thread = await createChatSession(
            context,
            {
              title: plan.title,
              workspaceId: f.a.workspaceId,
              employeeInstanceId: f.a.employeeInstanceId,
            },
            { executionGeneration: '4.0' },
          );
          const binding = await authority.open(
            context,
            host,
            { ...f.a, threadId: thread.id, nativeWorkspaceId: placement.id },
            active,
          );
          scheduled.set(binding.nativeSessionId, plan.title);
          submissions.push({ plan, binding });
        }
        const job = { ...fixture.job, jobId: owner.nativeInstanceId };
        await db`update allrice_d_entry_account_hosts set job_id=${job.jobId}
          where person_id=${host.personId}`;
        const entry = {
          host,
          secret,
          owner,
          job,
          launch: fixture.launch,
          adapter,
          stop: fixture.lifetime,
          profiles: new Map(),
        } as Entry;
        const entries = new Map([[host.personId, entry]]);
        const unexpected = async () => {
          throw Error('Unexpected fixture native operation');
        };
        const hostInput: AccountHostInput = {
          native: { openAccountWebGuest: unexpected },
          store: f.hostStore,
          lifetime: fixture.lifetime.signal,
          vmStore: new PostgresPersonVmStore(() =>
            database.createDedicatedDatabase(db),
          ),
          readEgress: async () => ({ origin, capability }),
          prepareGuestModelAdapter: async () => adapter,
          configuration: {
            publicOrigin: origin,
            cliPath: cli,
            startupTimeoutMs: 20_000,
            terminalEnabled: false,
            nativeMemoryEnabled: false,
            cleanupTimeoutMs: 5_000,
          },
        };
        const native = createAccountHostNative(hostInput, entries);
        let lostReceipt = false;
        let unknownReads = 0;
        const disconnected = new AbortController();
        const receipts = vi.fn<typeof native.call>(async (...args) => {
          const [, command, data, , , pinned] = args;
          if (
            command === 'read-dispatch-inbox' &&
            plansById.get((data as { requestId: string }).requestId)?.fault ===
              'unknown'
          ) {
            unknownReads++;
            return { kind: 'unknown' };
          }
          const reply = await native.call(...args);
          if (
            command === 'read-inbox' &&
            pinned &&
            plansById.get((data as { requestId: string }).requestId)?.fault ===
              'read-retry' &&
            ++receiptReadAttempts === 1
          ) {
            earlyReadStarted.resolve();
            await new Promise<void>((resolve) => setImmediate(resolve));
            throw lost();
          }
          if (
            command === 'read-inbox' &&
            pinned &&
            plansById.get((data as { requestId: string }).requestId)?.fault ===
              'receipt' &&
            !lostReceipt
          ) {
            lostReceipt = true;
            disconnected.abort();
            throw lost();
          }
          return reply;
        });
        const runtime = createAccountHostTaskRuntime(hostInput, entries, {
          ...native,
          call: receipts,
          antActivity: async () => ({ busy: false, revision: 0 }),
        })(
          entry,
          {
            host,
            jobId: job.jobId,
            sessions,
            employeeWorkspace: async () => placement.id,
            editor: unexpected,
            activity: unexpected,
            async assertScheduledReady() {},
          },
          owner,
        );
        cleanup.push(() => runtime.close());
        async function submit({ plan, binding }: (typeof submissions)[number]) {
          const prompt = (checking: AbortSignal) =>
            runtime.prompt(
              context,
              JSON.stringify({
                type: 'client-request',
                rpcId: randomUUID(),
                method: 'session/prompt',
                payload: {
                  args: {
                    request: {
                      sessionId: binding.nativeSessionId,
                      requestId: plan.requestId,
                      content: [{ type: 'text', text: schedulePrompt }],
                      mode: 'queue',
                    },
                  },
                },
              }),
              checking,
            );
          if (plan.fault === 'receipt')
            await expect(
              prompt(AbortSignal.any([active, disconnected.signal])),
            ).rejects.toMatchObject({ name: 'AbortError' });
          const pendingResponse = prompt(active);
          if (plan.fault === 'slow-reply')
            await waitForPromptFact(heldReply.promise, active);
          const response = await pendingResponse;
          expect(await response.json(), plan.fault).toMatchObject({
            result:
              plan.fault === 'unknown'
                ? { ok: false, error: { code: 'gateway/unavailable' } }
                : { ok: true, value: { accepted: true } },
          });
          const readTask = async () => {
            const [row] = await db<
              {
                id: string;
                state: string;
                native_attempt_id: string;
                native_message_id: string | null;
                native_cursor: string | null;
              }[]
            >`select id,state,native_attempt_id,native_message_id,native_cursor
              from allrice_d_entry_task_queue where request_id=${plan.requestId}`;
            if (!row) throw Error('Missing queued prompt');
            return row;
          };
          await expect
            .poll(async () => (await readTask())?.state, {
              timeout: 10_000,
            })
            .toBe(plan.fault === 'unknown' ? 'uncertain' : 'succeeded');
          return await readTask();
        }
        const tasks: Awaited<ReturnType<typeof submit>>[] = [];
        if (width === 1) {
          for (const submission of submissions)
            tasks.push(await submit(submission));
        } else {
          tasks.push(...(await Promise.all(submissions.map(submit))));
        }
        expect(plans.map(({ attempts }) => attempts.length)).toEqual([
          2, 1, 1, 1, 1, 1,
        ]);
        expect(receiptReadAttempts).toBe(2);
        releaseReply.resolve();
        expect(lostReceipt).toBe(true);
        expect(wireErrors).toEqual([]);
        for (const task of tasks.slice(0, 2))
          expect(warnings).toHaveBeenCalledWith(
            '[person-vm] account native inbox result unconfirmed',
            expect.objectContaining({
              executionId: task.id,
              stage: 'inbox-offer',
              transportChain: [
                { errorType: 'SystemError', errorCode: 'ECONNRESET' },
              ],
            }),
          );
        expect(scheduleCalls.sort()).toEqual(
          submissions
            .filter(({ plan }) => plan.fault !== 'unknown')
            .map(({ binding }) => binding.nativeSessionId)
            .sort(),
        );
        if (width === 1) {
          // The sixth original read is possible only if the expired
          // observation budget left the inconclusive attempt active.
          await expect
            .poll(() => unknownReads, { timeout: 30_000 })
            .toBeGreaterThanOrEqual(6);
          expect(await f.state(tasks.at(-1)!.id)).toBe('uncertain');
          expect(plans.at(-1)!.attempts).toHaveLength(1);
        }
        expect(await f.queue.readHostActivity(host)).toEqual({
          queued: 0,
          active: 1,
          uncertain: 1,
        });
        async function readBack(nativeOwner: NativeWebOwner) {
          const schedules = await nativeOwner.readScheduleCatalog(
            verify,
            active,
          );
          expect(schedules.map(({ title }) => title).sort()).toEqual(
            plans
              .filter(({ fault }) => fault !== 'unknown')
              .map(({ title }) => title)
              .sort(),
          );
          const observed = [];
          for (const [index, { plan, binding }] of submissions.entries()) {
            const matches = [];
            for (const scopeId of plan.attempts) {
              const reply = await nativeOwner.readAccountControl(
                secret,
                JSON.stringify({
                  generation: host.generation,
                  command: 'read-inbox',
                  args: {
                    id: binding.nativeSessionId,
                    requestId: plan.requestId,
                    scopeId,
                    source: 'prompt',
                  },
                }),
                verify,
                active,
              );
              if (!reply || typeof reply !== 'object' || !('value' in reply))
                throw Error('Missing retained native Inbox reply');
              const fact = inboxFacts.nullable().parse(reply.value);
              if (fact)
                matches.push({
                  scopeId,
                  fact: {
                    messageId: fact.messageId,
                    cursor: fact.cursor,
                    terminal: fact.terminal,
                  },
                });
            }
            const task = tasks[index]!;
            if (plan.fault === 'unknown') expect(matches).toEqual([]);
            else
              expect(matches).toEqual([
                {
                  scopeId: task.native_attempt_id,
                  fact: expect.objectContaining({
                    messageId: task.native_message_id,
                    cursor: Number(task.native_cursor),
                    terminal: 'succeeded',
                  }),
                },
              ]);
            observed.push(matches);
          }
          return {
            schedules: schedules
              .map(({ id, sessionId, title }) => ({ id, sessionId, title }))
              .sort((a, b) => a.title.localeCompare(b.title)),
            observed,
          };
        }
        const original = await readBack(owner);
        await runtime.close();
        // New client reads after the task runtime disconnects.
        await expect(readBack(owner)).resolves.toEqual(original);
        const oldPid = fixture.child.pid;
        await owner.close();
        await fixture.exited;
        const restarted = await fixture.restartRetained(adapter);
        expect(restarted.child.pid).not.toBe(oldPid);
        await expect(readBack(restarted.owner)).resolves.toEqual(original);
      } catch (error) {
        failures.push(error, ...wireErrors);
      }
      releaseReply.resolve();
      earlyReadStarted.resolve();
      for (const release of cleanup.reverse()) {
        try {
          await release();
        } catch (error) {
          failures.push(error);
        }
      }
      for (const root of roots)
        await rm(root, { recursive: true, force: true });
      if (failures.length === 1) throw failures[0];
      if (failures.length)
        throw new AggregateError(
          failures,
          'Native Inbox reconciliation fixture failed',
        );
    },
  );

  it.each([
    'reply-lost',
    'receipt-frozen',
    'reply-lost-and-frozen',
    'reply-lost-before-failed-pre-step',
    'reply-lost-before-aborted-pre-step',
  ] as const)(
    'adopts the exact native splice without replaying the prompt after %s',
    async (mode) => {
      const f = await setup({ productionFence: true });
      await f.queue.configureAccount(f.initial.personId, 1);
      const requestId = randomUUID();
      const first = await f.prompt(f.a, requestId);
      const second = await f.prompt(f.a);
      const worker = f.worker(f.initial, undefined, vi.fn(), true);
      const events: SessionEvent[] = [];
      const preStepAbort = mode === 'reply-lost-before-aborted-pre-step';
      const preStepFailure =
        mode === 'reply-lost-before-failed-pre-step' || preStepAbort;
      const receiptFrozen =
        mode === 'receipt-frozen' || mode === 'reply-lost-and-frozen';
      let message!: ReturnType<typeof createUserMessage>;
      const freeze = randomUUID();
      f.send.mockImplementationOnce(async (task) => {
        message = createUserMessage({
          content: [{ type: 'text', text: 'retained native prompt' }],
          source: {
            kind: 'user',
            rpcId: requestId as SessionRequestId,
            principal: {
              kind: 'allrice-d-entry',
              scopeId: task.attempt!.attemptId,
              ...(preStepFailure && { managedTurn: 2 }),
            },
          },
        });
        if (receiptFrozen)
          await isolated.db`update person_virtual_machines set lease_owner=${freeze},
          lease_expires_at=clock_timestamp()+interval '30 seconds'
          where person_id=${f.initial.personId}`;
        if (mode !== 'receipt-frozen')
          throw new PersonVmError('PROVIDER_FAILED');
        return { ...acceptance(task), messageId: message.id, cursor: 0 };
      });
      f.observe.mockImplementation(
        createAccountTaskObserver({
          host: f.initial,
          readInbox: async (root, wanted) => {
            expect(root).toBe(f.a.nativeSessionId);
            return nativeInboxFacts(
              { events, inheritedEventCount: SessionLogOffset(0) },
              wanted,
            );
          },
          readCheckpoint: async () => null,
          readTeam: async () => ({ busy: false, revision: 0 }),
          readActivity: async () => ({ complete: true, work: new Set() }),
        }),
      );
      const unsettled = receiptFrozen ? 'dispatching' : 'uncertain';
      try {
        await expect(worker.dispatchOne(signal)).resolves.toBe(true);
        expect(await f.state(first.id)).toBe(unsettled);
      } finally {
        if (receiptFrozen)
          await isolated.db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
          where person_id=${f.initial.personId} and lease_owner=${freeze}`;
      }
      await worker.observeRunning(signal);
      expect(await f.state(first.id)).toBe(unsettled);
      await expect(worker.dispatchOne(signal)).resolves.toBe(false);
      events.push(
        {
          type: 'agent/inbox/spliced',
          seq: SessionSeq(0),
          time: 0,
          data: { target: 'next-turn', start: 0, inserted: [message] },
        },
        { type: 'turn/start', seq: SessionSeq(1), time: 1, data: { turn: 1 } },
        preStepFailure
          ? {
              type: 'agent/inbox/spliced',
              seq: SessionSeq(2),
              time: 2,
              data: {
                target: 'next-turn',
                start: 0,
                removedCount: 1,
                inserted: [],
              },
            }
          : {
              type: 'user/message',
              seq: SessionSeq(2),
              time: 2,
              surfaceOp: 'append',
              data: message,
            },
        {
          type: 'turn/end',
          seq: SessionSeq(3),
          time: 3,
          data: {
            turn: 1,
            reason: preStepAbort
              ? { kind: 'aborted', reason: { kind: 'user' } }
              : preStepFailure
                ? { kind: 'blocked' }
                : { kind: 'completed' },
          },
        },
      );
      if (preStepAbort) {
        const wanted = {
          source: 'prompt',
          requestId,
          scopeId: f.send.mock.calls[0]![0].attempt!.attemptId,
          terminalDetails: true,
        } as const;
        const inheritedEventCount = SessionLogOffset(0);
        expect(
          nativeInboxFacts({ events, inheritedEventCount }, wanted),
        ).toMatchObject({ terminal: 'failed', terminalTurn: 1 });
        const requeued: SessionEvent = {
          type: 'agent/inbox/spliced',
          seq: SessionSeq(4),
          time: 4,
          data: { target: 'next-turn', start: 0, inserted: [message] },
        };
        expect(
          nativeInboxFacts(
            { events: [...events, requeued], inheritedEventCount },
            wanted,
          ),
        ).toMatchObject({ terminal: null });
      }
      await vi.waitFor(
        async () => {
          await worker.observeRunning(signal);
          expect(await f.state(first.id)).toBe('running');
        },
        { timeout: 3_000 },
      );
      await worker.observeRunning(signal);
      const finalState = preStepFailure ? 'failed' : 'succeeded';
      expect(await f.state(first.id)).toBe(finalState);
      await expect(
        f.queue.readPromptAcceptance(
          f.context,
          f.a,
          first.id,
          requestId,
          signal,
        ),
      ).resolves.toMatchObject({ state: finalState, nativeAccepted: true });
      await expect(worker.dispatchOne(signal)).resolves.toBe(true);
      expect(f.send.mock.calls.map(([task]) => task.id)).toEqual([
        first.id,
        second.id,
      ]);
      expect(await f.state(second.id)).toBe('running');
    },
    30_000,
  );

  it('keeps caller cancellation attached to a detached native task observation', async () => {
    const f = await setup();
    const ticket = await f.prompt(f.a);
    const worker = f.worker();
    expect(await worker.dispatchOne(signal)).toBe(true);
    const caller = new AbortController();
    const started = deferred();
    const finish = deferred();
    const reason = Error('fixture observer request closed');
    let observing: AbortSignal | undefined;
    let joined: Promise<void> | undefined;
    f.observe.mockImplementationOnce(async (_task, active) => {
      observing = active;
      started.resolve();
      await finish.promise;
      active.throwIfAborted();
      return { kind: 'unknown' };
    });
    try {
      expect(
        await worker.observeRunning(
          caller.signal,
          [ticket.id],
          undefined,
          (id, observe) => {
            expect(id).toBe(ticket.id);
            joined = observe();
            void joined.catch(() => {});
          },
        ),
      ).toBe(true);
      await started.promise;
      expect(observing?.aborted).toBe(false);
      caller.abort(reason);
      expect(observing?.reason).toBe(reason);
      finish.resolve();
      await expect(joined).rejects.toBe(reason);
      expect(await f.state(ticket.id)).toBe('running');
    } finally {
      caller.abort(reason);
      finish.resolve();
      await joined?.catch(() => {});
    }
  });

  it('settles consecutive tool turns in PG with an open browser PTY on the same native root', async () => {
    const f = await setup({ productionFence: true });
    const { db } = isolated;
    await f.queue.configureAccount(f.initial.personId, 1);
    const worker = f.worker();
    const root = SessionId(f.a.nativeSessionId);
    const events: SessionEvent[] = [];
    const cursor = () => ({
      seq: SessionSeq(events.length),
      time: events.length,
    });
    const nextTurn = ['memory', 'skill', 'memory', 'workspace', 'memory'];
    const tickets = [];
    for (const tool of nextTurn.slice(0, 4))
      tickets.push(await f.prompt(f.a, randomUUID(), tool));

    const pageTerminal = randomUUID();
    const childWrite = randomUUID();
    const childSessionId = await f.hostStore.withWriter(
      f.initial,
      async ({ tx }) => {
        const child = await pinDEntryEmployeeSession(tx, {
          ...f.a,
          parentNativeSessionId: f.a.nativeSessionId,
          nativeSessionId: randomUUID(),
        });
        await recordDEntryA2Write(
          tx,
          f.initial,
          f.jobId,
          f.a,
          pageTerminal,
          'page-terminal',
        );
        await recordDEntryA2Write(tx, f.initial, f.jobId, child, childWrite);
        return child.nativeSessionId;
      },
    );
    let pageHeld = true;
    const reads: Parameters<typeof readNativeProfileActivity>[0] = {
      holdsTerminal: (sessions) =>
        pageHeld && (sessions === undefined || sessions.has(root)),
      sessions: async () => [
        {
          sessionId: root,
          agentAvailable: true,
          updatedAt: events.length,
          running: false,
          blank: false,
        },
      ],
      jobs: async () => ({ type: 'rows', jobs: [] }),
      projections: async () => ({
        kind: 'sequenced',
        asOfSeq: events.length,
        values: { inbox: { 'next-turn': [], 'next-step': [] } },
      }),
      goal: async () => undefined,
    };
    f.send.mockImplementation(async (task) => {
      const turn = f.send.mock.calls.length;
      const message = createUserMessage({
        content: [{ type: 'text', text: nextTurn[turn - 1]! }],
        source: { kind: 'user', rpcId: task.requestId as SessionRequestId },
      });
      const accepted = cursor();
      events.push({
        ...accepted,
        type: 'agent/inbox/spliced',
        data: { target: 'next-turn', start: 0, inserted: [message] },
      });
      events.push({ ...cursor(), type: 'turn/start', data: { turn } });
      events.push({
        ...cursor(),
        type: 'user/message',
        surfaceOp: 'append',
        data: message,
      });
      const callId = ToolCallId(randomUUID());
      const name = nextTurn[turn - 1]!;
      events.push({
        ...cursor(),
        type: 'tool/call',
        data: { turn, step: 1, callId, name, arguments: '{}' },
      });
      events.push({
        ...cursor(),
        type: 'tool/result',
        surfaceOp: 'append',
        data: {
          turn,
          step: 1,
          message: createToolResultMessage({
            callId,
            isError: false,
            content: [{ type: 'text', text: 'fixture tool result' }],
          }),
        },
      });
      return {
        ...acceptance(task),
        messageId: message.id,
        cursor: accepted.seq,
      };
    });
    const readActivity = vi.fn(
      (root: string, active: AbortSignal, purpose?: 'task-settlement') =>
        readNativeProfileActivity(reads, active, SessionId(root), purpose),
    );
    function observer(host: typeof f.initial) {
      return createAccountTaskObserver({
        host,
        readInbox: async (_root, wanted) =>
          nativeInboxFacts(
            { events, inheritedEventCount: SessionLogOffset(0) },
            wanted,
          ),
        readCheckpoint: async () => null,
        readTeam: async () => ({ busy: false, revision: 0 }),
        readActivity,
      });
    }
    f.observe.mockImplementation(observer(f.initial));

    function closeTurn(turn: number) {
      events.push({
        ...cursor(),
        type: 'turn/end',
        data: { turn, reason: { kind: 'completed' } },
      });
    }
    function joinWrite(nativeSessionId: string, operationId: string) {
      return db.begin((tx) =>
        finishDEntryA2Write(
          tx,
          f.initial,
          f.jobId,
          nativeSessionId,
          operationId,
        ),
      );
    }

    for (const [index, ticket] of tickets.entries()) {
      expect(await worker.dispatchOne(signal)).toBe(true);
      expect(f.send.mock.lastCall![0].id).toBe(ticket.id);
      await worker.observeRunning(signal);
      expect(await f.state(ticket.id)).toBe('running');
      expect(await worker.dispatchOne(signal)).toBe(false);

      closeTurn(index + 1);
      if (index === 0) {
        // Even a completed native turn cannot release an unjoined delegated write.
        await worker.observeRunning(signal);
        expect(await f.state(ticket.id)).toBe('running');
        expect(await worker.dispatchOne(signal)).toBe(false);
        await joinWrite(childSessionId, childWrite);
      }
      await worker.observeRunning(signal);
      expect(await f.state(ticket.id)).toBe('succeeded');
    }
    expect(await f.queue.readHostActivity(f.initial)).toEqual({
      active: 0,
      queued: 0,
      uncertain: 0,
    });
    expect(await readNativeProfileActivity(reads, signal, root)).toEqual({
      complete: false,
      work: new Set(['job']),
    });

    const prior = await f.prompt(f.a, randomUUID(), nextTurn[4]);
    expect(await worker.dispatchOne(signal)).toBe(true);
    closeTurn(5);
    const nextHost = await f.takeover(true);
    const [candidate] = await f.hostStore.readRecoveryCandidates(nextHost);
    expect(candidate?.executionId).toBe(prior.id);
    await f.hostStore.recordRecovery(nextHost, candidate!, {
      state: 'needs-reconciliation',
    });
    f.observe.mockImplementation(observer(nextHost));
    readActivity.mockClear();
    const next = f.worker(nextHost);
    expect(await next.recoverOne(signal)).toBe(true);
    expect(await f.state(prior.id)).toBe('uncertain');
    expect(readActivity).toHaveBeenLastCalledWith(
      root,
      expect.any(AbortSignal),
      undefined,
    );
    await next.observeRunning(signal);
    expect(await f.state(prior.id)).toBe('uncertain');

    // Adoption must keep both the page guard and its durable old write.
    pageHeld = false;
    await next.observeRunning(signal);
    expect(await f.state(prior.id)).toBe('uncertain');
    await joinWrite(root, pageTerminal);
    await next.observeRunning(signal);
    expect(await f.state(prior.id)).toBe('succeeded');
    expect(await f.queue.readHostActivity(nextHost)).toEqual({
      active: 0,
      queued: 0,
      uncertain: 0,
    });
  }, 30_000);

  it('settles a witnessed prompt rejection before acceptance while its page terminal stays open', async () => {
    const f = await setup({ productionFence: true });
    await f.queue.configureAccount(f.initial.personId, 2);
    const pageTerminal = randomUUID();
    await f.hostStore.withWriter(f.initial, ({ tx }) =>
      recordDEntryA2Write(
        tx,
        f.initial,
        f.jobId,
        f.a,
        pageTerminal,
        'page-terminal',
      ),
    );
    const rejected = await f.prompt(f.a);
    const other = await f.prompt(f.b);
    f.send.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'not-accepted',
      retryable: false,
    }));
    const worker = f.worker();

    expect(await worker.dispatchOne(signal)).toBe(true);
    expect(await f.state(rejected.id)).toBe('failed');
    expect(await worker.dispatchOne(signal)).toBe(true);
    expect(f.send.mock.lastCall![0].id).toBe(other.id);
    expect(await f.state(other.id)).toBe('running');
    const [open] = await isolated.db`select finished_at
      from allrice_d_entry_a2_write_operations where operation_id=${pageTerminal}`;
    expect(open?.finished_at).toBeNull();
  });

  it('accepts only login-bound Goal source records and keeps them out of legacy dispatch', async () => {
    const f = await setup();
    const task = await f.prompt(f.a);
    const update = (source: string, session: string | null) => isolated.db`
      update allrice_d_entry_task_queue
      set source=${source},login_session_id=${session}
      where id=${task.id} returning id`;
    const sessionId = f.context.sessionId!;
    await expect(update('unsupported', null)).rejects.toMatchObject({
      code: '23514',
      constraint_name: 'allrice_d_entry_task_queue_source_check',
    });
    await expect(update('goal', null)).rejects.toMatchObject({
      code: '23514',
      constraint_name: 'allrice_d_entry_task_queue_login_source_check',
    });
    await expect(update('schedule', sessionId)).rejects.toMatchObject({
      code: '23514',
      constraint_name: 'allrice_d_entry_task_queue_login_source_check',
    });
    await expect(update('prompt', null)).rejects.toMatchObject({
      code: '23514',
      constraint_name: 'allrice_d_entry_task_queue_login_source_check',
    });
    await expect(
      isolated.db`update allrice_d_entry_task_queue
        set dispatch_position=position-1 where id=${task.id}`,
    ).rejects.toMatchObject({
      code: '23514',
      constraint_name: 'allrice_d_entry_task_queue_check',
    });
    await expect(update('goal', sessionId)).resolves.toEqual([{ id: task.id }]);
    expect((await f.queue.read(f.context)).tasks).toEqual([]);
    expect(await f.queue.readHostActivity(f.initial)).toEqual({
      queued: 0,
      active: 0,
      uncertain: 0,
    });
    await isolated.db`update allrice_d_entry_task_queue
      set native_message_id='goal-evidence', native_cursor=9 where id=${task.id}`;
    expect(await f.queue.readHostActivity(f.initial)).toMatchObject({
      queued: 1,
    });
    const scheduled = await f.submitScheduled(f.a);
    expect(await f.queue.reserve(f.initial)).toBeNull();
    await isolated.db`update allrice_d_entry_task_queue
      set native_message_id=null, native_cursor=null where id=${task.id}`;
    await expect(f.queue.cancel(f.context, task.id)).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(await f.queue.reserve(f.initial)).toMatchObject({
      id: scheduled.id,
    });
    expect(await f.state(task.id)).toBe('queued');
  });

  it('returns excess unarmed reservations to the queue when the limit is lowered', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 2);
    const first = await f.prompt(f.a);
    const second = await f.prompt(f.b);
    const firstTicket = await f.queue.reserve(f.initial);
    const secondTicket = await f.queue.reserve(f.initial);
    expect(firstTicket?.id).toBe(first.id);
    expect(secondTicket?.id).toBe(second.id);
    await f.queue.configureAccount(f.initial.personId, 1);
    await expect(
      f.queue.arm(f.initial, secondTicket!, 'dispatch'),
    ).resolves.toBeNull();
    expect(await f.state(second.id)).toBe('queued');
    await expect(f.worker().dispatchOne(signal)).resolves.toBe(true);
    await expect(f.worker().dispatchOne(signal)).resolves.toBe(false);
    expect(f.send.mock.calls.map(([task]) => task.id)).toEqual([first.id]);
  }, 30_000);

  it('commits A4 native receipts together with the real A3 execution fence', async () => {
    const f = await setup();
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const first = await queue.enqueuePrompt(
      f.context,
      f.a,
      { requestId: randomUUID(), input: {} },
      signal,
    );
    const info = () => queue.readPromptAcceptance(f.context, f.a, first.id);
    const stage = async () => {
      const [row] = await isolated.db`select stage,message_id,cursor
        from allrice_d_entry_account_execution_fences where execution_id=${first.id}`;
      return row;
    };
    expect(await info()).toEqual({ state: 'queued', nativeAccepted: false });
    const reserved = (await queue.reserve(f.initial))!;
    expect(reserved.id).toBe(first.id);
    expect(await stage()).toBeUndefined();
    const armed = (await queue.arm(f.initial, reserved, 'dispatch'))!;
    expect(await info()).toEqual({
      state: 'dispatching',
      nativeAccepted: false,
    });
    expect(await stage()).toMatchObject({
      stage: 'dispatching',
      message_id: null,
    });
    const receipt = {
      receiptId: 'native-inbox',
      messageId: 'native-message',
      cursor: 13,
    };
    await expect(queue.accepted(f.initial, armed, receipt)).resolves.toBe(true);
    expect(await info()).toEqual({ state: 'running', nativeAccepted: true });
    expect(await stage()).toMatchObject({
      stage: 'accepted',
      message_id: receipt.messageId,
    });
    const [accepted] = await queue.readActiveAttempts(f.initial);
    await expect(
      queue.terminal(f.initial, accepted!, 'succeeded', 'native-terminal'),
    ).resolves.toBe(true);
    expect(await stage()).toMatchObject({
      stage: 'finished',
      message_id: receipt.messageId,
    });
  });

  it('records only a positive exact lost Inbox ACK before recovering a joined Host', async () => {
    const f = await setup({ productionFence: true });
    const requestId = randomUUID();
    const enqueued = await f.prompt(f.a, requestId);
    const reserved = (await f.queue.reserve(f.initial))!;
    const armed = (await f.queue.arm(f.initial, reserved, 'dispatch'))!;
    const ack = acceptance(armed);
    const replacement = await f.takeover(true);
    const [prior] = await f.hostStore.readRecoveryCandidates(replacement);
    expect(prior).toMatchObject({
      executionId: enqueued.id,
      stage: 'dispatching',
      messageId: null,
    });
    const current = await f.hostStore.read(replacement.personId);
    const nextJobId = current!.jobId!;
    await expect(
      f.hostStore.recoverPromptAcceptance(
        replacement,
        nextJobId,
        prior!,
        {
          ...ack,
          attemptId: randomUUID(),
        },
        signal,
      ),
    ).resolves.toBeNull();
    expect(await f.state(enqueued.id)).toBe('dispatching');
    const recover = vi.fn<DEntryAccountHostProcessPort['recover']>(
      async (_host, received) => ({
        executionId: received.executionId,
        predecessor: received.generation,
        sessionId: received.nativeSessionId,
        messageId: received.messageId!,
        cursor: received.cursor!,
        disposition: 'native-resumable',
      }),
    );
    const supervisor = createAccountHostSupervisor({
      store: f.hostStore,
      lifetime: signal,
      process: {
        async launch() {
          throw Error('unexpected_launch');
        },
        async observe() {
          return { kind: 'ready', host: replacement, jobId: nextJobId };
        },
        recoverPromptAcceptance(key, candidate, active) {
          return f.hostStore.recoverPromptAcceptance(
            key,
            nextJobId,
            candidate,
            ack,
            active,
          );
        },
        recover,
        withIdleFence: (_host, _active, operation) => operation(null),
      },
    });
    await expect(supervisor.acquire(replacement, signal)).resolves.toEqual({
      kind: 'ready',
      host: replacement,
    });
    expect(recover).toHaveBeenCalledExactlyOnceWith(
      replacement,
      expect.objectContaining({
        stage: 'accepted',
        messageId: ack.messageId,
        cursor: ack.cursor,
      }),
      expect.any(AbortSignal),
    );
    await expect(
      f.queue.readPromptAcceptance(f.context, f.a, undefined, requestId),
    ).resolves.toEqual({
      taskId: enqueued.id,
      state: 'running',
      nativeAccepted: true,
    });
    await expect(f.queue.recoverNext(replacement)).resolves.toMatchObject({
      kind: 'reconcile',
      task: {
        id: enqueued.id,
        attempt: { attemptId: ack.attemptId, messageId: ack.messageId },
      },
    });
    expect(await f.queue.reserve(replacement)).toBeNull();
  });

  it('rolls back adoption without an A3 recovery decision and adopts the same native message once proved', async () => {
    const f = await setup();
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const job = await f.prompt(f.a);
    const reserved = (await queue.reserve(f.initial))!;
    const armed = (await queue.arm(f.initial, reserved, 'dispatch'))!;
    const receipt = acceptance(armed);
    await expect(queue.accepted(f.initial, armed, receipt)).resolves.toBe(true);
    const replacement = await f.takeover(true);
    const fences =
      () => isolated.db`select generation,stage,message_id,cursor,superseded_by
      from allrice_d_entry_account_execution_fences where execution_id=${job.id}`;

    await expect(queue.recoverNext(replacement)).resolves.toBeNull();
    expect(await f.state(job.id)).toBe('running');
    expect(await fences()).toEqual([
      expect.objectContaining({
        generation: f.initial.generation,
        stage: 'accepted',
        message_id: receipt.messageId,
        superseded_by: null,
      }),
    ]);
    const [prior] = await f.hostStore.readRecoveryCandidates(replacement);
    expect(prior?.executionId).toBe(job.id);
    await f.hostStore.recordRecovery(replacement, prior!, {
      state: 'resume-native',
      cursor: receipt.cursor,
    });
    await expect(queue.recoverNext(replacement)).resolves.toMatchObject({
      kind: 'reconcile',
      task: {
        id: job.id,
        generation: replacement.generation,
        attempt: { attemptId: receipt.attemptId, messageId: receipt.messageId },
      },
    });
    expect(await f.state(job.id)).toBe('recovering');
    expect(await fences()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          generation: f.initial.generation,
          superseded_by: replacement.generation,
        }),
        expect.objectContaining({
          generation: replacement.generation,
          stage: 'accepted',
          message_id: receipt.messageId,
          superseded_by: null,
        }),
      ]),
    );
    await expect(queue.recoverNext(replacement)).resolves.toBeNull();
    expect(f.send).not.toHaveBeenCalled();
  }, 30_000);

  it.for(['pending', 'already cancelled'] as const)(
    'lets the current owner skip an expired-login predecessor over HTTP with native input %s',
    { timeout: 30_000 },
    async (nativeInput, test) => {
      const { db } = isolated;
      const f = await setup({ productionFence: true });
      await openModelGate(test);
      // Vitest loads the actual handler at runtime. The Web project owns
      // typechecking its Next.js sources under bundler resolution.
      const route = '../../../web/app/api/v1/me/native-task-queue/route.ts';
      const { POST }: { POST(request: Request): Promise<Response> } =
        await import(route);
      await f.queue.configureAccount(f.initial.personId, 1);
      const original = await f.prompt(f.a, randomUUID(), '哈哈');
      const messageId = randomUUID();
      f.send.mockImplementationOnce(async (task) => ({
        ...acceptance(task),
        receiptId: messageId,
        messageId,
      }));
      expect(await f.worker(f.initial).dispatchOne(signal)).toBe(true);
      expect(await f.state(original.id)).toBe('running');
      await db`update allrice_sessions set expires_at=clock_timestamp()
      where id=${f.context.sessionId!}`;

      const replacement = await f.takeover();
      expect(replacement.leaseEpoch).toBe(f.initial.leaseEpoch + 1);
      const [prior] = await f.hostStore.readRecoveryCandidates(replacement);
      expect(prior).toMatchObject({
        executionId: original.id,
        messageId,
        stage: 'accepted',
      });
      const [ledger] = await db`select
      (select count(*)::int from allrice_runs where id=${original.id}) as runs,
      (select count(*)::int from allrice_model_gateway_calls
        where binding->'execution'->>'runId'=${original.id}) as calls`;
      expect(ledger).toEqual({ runs: 0, calls: 0 });
      await expect(
        readAccountRecoveryPrompt(f.a, prior!, signal),
      ).resolves.toBeNull();
      await f.hostStore.recordRecovery(replacement, prior!, {
        state: 'needs-reconciliation',
      });
      const dispatcher = f.worker(replacement);
      expect(await dispatcher.recoverOne(signal)).toBe(true);
      expect(await f.state(original.id)).toBe('uncertain');

      async function login(
        personId: string,
        scope: {
          organizationId: string;
          workspaceId: string;
        },
      ) {
        const created = await createSession(personId);
        const context = await authenticateSession(created.token, scope);
        if (!context) throw Error('fixture_login');
        return { token: created.token, context };
      }
      const owner = await login(f.initial.personId, f.a);
      const revokedBeforeSend = await login(f.initial.personId, f.a);
      const followingLogin = await login(f.initial.personId, f.a);
      const next = await f.queue.enqueuePrompt(
        followingLogin.context,
        f.a,
        { requestId: randomUUID(), input: { text: '请继续处理这个会话' } },
        signal,
      );
      expect(await dispatcher.dispatchOne(signal)).toBe(false);
      expect(await f.state(next.id)).toBe('queued');

      function skip({ context, token }: Awaited<ReturnType<typeof login>>) {
        const url = new URL('http://127.0.0.1/api/v1/me/native-task-queue');
        url.search = new URLSearchParams({
          id: original.id,
          threadId: f.a.threadId,
        }).toString();
        return POST(
          new Request(url, {
            method: 'POST',
            headers: {
              origin: url.origin,
              cookie: 'allrice_session=' + token,
              'x-allrice-organization-id': context.organizationId,
              'x-allrice-workspace-id': context.workspaceId!,
              'x-allrice-expected-organization-id': context.organizationId,
              'x-allrice-expected-workspace-id': context.workspaceId!,
              'x-allrice-expected-viewer-id': context.actor.id,
              'x-allrice-expected-session-id': context.sessionId!,
            },
          }),
        );
      }
      // The GET adapter gets cookies from the Next.js request scope.
      // Verify its backing query against the same database as the real POST.
      const skipStatus = () =>
        f.queue.read(
          followingLogin.context,
          undefined,
          f.a.threadId,
          original.id,
        );
      expect(
        (await skip({ context: f.context, token: f.login.token })).status,
      ).toBe(401);
      const other = await createRunAuthorityFixture(db, { configure: false });
      const outside = await login(other.user, {
        organizationId: other.org,
        workspaceId: other.workspace,
      });
      expect((await skip(outside)).status).toBe(404);

      await db`update allrice_chat_sessions set archived_at=clock_timestamp()
      where id=${f.a.threadId}`;
      expect((await skip(owner)).status).toBe(404);
      expect(await skipStatus()).toMatchObject({ skipOutcome: 'withdrawn' });
      await db`update allrice_chat_sessions set archived_at=null
      where id=${f.a.threadId}`;

      if (nativeInput === 'already cancelled') {
        expect((await skip(owner)).status).toBe(202);
        const readCancellation = vi.fn(
          async (target: { messageId: string; cursor: number }) => ({
            messageId: target.messageId,
            cursor: target.cursor,
            checkpointId: 'a'.repeat(64),
          }),
        );
        f.observe.mockImplementation(async (task, active) => {
          expect(
            await settleRequestedAccountSkip(
              f.hostStore,
              replacement,
              task,
              active,
              readCancellation,
            ),
          ).toBe(true);
          return { kind: 'unknown' };
        });
        await dispatcher.observeRunning(signal);
        expect(readCancellation).toHaveBeenCalledOnce();
        expect(await skipStatus()).toMatchObject({ skipOutcome: 'settled' });
        const [row] = await db`select input->'ownerSkipRequest' as request
        from allrice_d_entry_task_queue where id=${original.id}`;
        expect(row?.request).toMatchObject({
          reconciledByLoginSessionId: owner.context.sessionId,
        });
        expect(row?.request).not.toHaveProperty('admittedLoginSessionId');
        expect(await dispatcher.dispatchOne(signal)).toBe(true);
        expect(f.send.mock.calls.map(([task]) => task.id)).toEqual([
          original.id,
          next.id,
        ]);
        expect(f.resume).not.toHaveBeenCalled();
        return;
      }

      const listened = deferred();
      const settled: string[] = [];
      const requests: string[] = [];
      const rejected = deferred();
      const triedWithOpenWrite = deferred();
      const removedBeforeReply = deferred();
      const loseReply = deferred();
      const discarded = vi.fn(
        async (target: { messageId: string; cursor: number }) => ({
          messageId: target.messageId,
          cursor: target.cursor,
          checkpointId: 'a'.repeat(64),
        }),
      );
      let retainedReceipt: Awaited<ReturnType<typeof discarded>> | undefined;
      let revokeAfterCommit = true;
      const observedStore: typeof f.hostStore = {
        ...f.hostStore,
        async withWriter(key, operation, assertCommit) {
          const result = await f.hostStore.withWriter(
            key,
            operation,
            assertCommit,
          );
          if (revokeAfterCommit && result === true) {
            revokeAfterCommit = false;
            await revokeSession(revokedBeforeSend.token);
          }
          return result;
        },
      };
      const detach = subscribeDEntryTaskWakeups(f.initial.personId, {
        receive(wake) {
          if (wake.kind === 'observe' && wake.taskId === original.id)
            requests.push(wake.taskId);
          if (wake.kind === 'settled' && wake.taskId === original.id)
            settled.push(wake.taskId);
        },
        rescan: listened.resolve,
      });
      const deny = async () => {
        throw new DataAccessError('authorization_denied');
      };
      f.observe.mockImplementation(async (task, active) => {
        if (task.id === original.id && accountSkipRequested(task)) {
          await settleRequestedAccountSkip(
            observedStore,
            replacement,
            task,
            active,
            async (target, signal, admission) => {
              if (retainedReceipt) return retainedReceipt;
              const revoking =
                admission.loginSessionId ===
                revokedBeforeSend.context.sessionId;
              const proof = await admission.send(
                performance.now() + 3_000,
                signal,
                async (beforeSend) => {
                  beforeSend();
                  retainedReceipt = await discarded(target);
                  removedBeforeReply.resolve();
                  await loseReply.promise;
                  return null;
                },
              );
              if (!revoking && !retainedReceipt) triedWithOpenWrite.resolve();
              return proof;
            },
          );
          if (
            (task.input.ownerSkipRequest as { loginSessionId: string })
              .loginSessionId === revokedBeforeSend.context.sessionId
          )
            rejected.resolve();
        }
        return { kind: 'unknown' };
      });
      const runtime = createAccountTaskRuntime({
        host: replacement,
        lifetime: test.signal,
        store: f.hostStore,
        authorizePrompt: deny,
        businessProof: {
          assertSource: deny,
          assertBuiltinModule: deny,
          assertScheduleAdmission: deny,
        },
        ports: {
          sessionAuthority: f.sessionAuthority,
          sessionNative: f.sessionNative,
          recoveryAuthority: { withCurrent: deny },
          nativeInbox: { send: f.send, observe: f.observe, resume: f.resume },
        },
      });
      const allowCommit = deferred();
      let registering: Promise<unknown> | undefined;
      try {
        await waitForPromptFact(listened.promise, AbortSignal.timeout(5_000));
        // Commit the admission, then revoke before the final transport pin.
        expect((await skip(revokedBeforeSend)).status).toBe(202);
        await waitForPromptFact(rejected.promise, AbortSignal.timeout(5_000));
        const [rejectedAdmission] =
          await db`select input->'ownerSkipRequest' as request
        from allrice_d_entry_task_queue where id=${original.id}`;
        expect(rejectedAdmission?.request).toMatchObject({
          admittedLoginSessionId: revokedBeforeSend.context.sessionId,
        });
        expect(discarded).not.toHaveBeenCalled();
        expect(await skipStatus()).toMatchObject({ skipOutcome: 'pending' });
        expect(await f.state(original.id)).toBe('uncertain');
        expect(await f.state(next.id)).toBe('queued');

        const writeId = randomUUID();
        const registered = deferred();
        registering = f.hostStore.withWriter(replacement, async ({ tx }) => {
          await recordDEntryA2Write(tx, replacement, f.jobId, f.a, writeId);
          registered.resolve();
          await allowCommit.promise;
        });
        await waitForPromptFact(registered.promise, AbortSignal.timeout(5_000));
        const responses = await Promise.all([skip(owner), skip(owner)]);
        expect(responses.map(({ status }) => status)).toEqual([202, 202]);
        const results = await Promise.all(
          responses.map((response) => response.json()),
        );
        expect(results).toEqual([
          { outcome: 'requested' },
          { outcome: 'requested' },
        ]);
        expect(await f.state(original.id)).toBe('uncertain');
        expect(await f.state(next.id)).toBe('queued');
        expect(settled).toEqual([]);
        expect(discarded).not.toHaveBeenCalled();
        allowCommit.resolve();
        await registering;
        await waitForPromptFact(
          triedWithOpenWrite.promise,
          AbortSignal.timeout(5_000),
        );
        expect(discarded).not.toHaveBeenCalled();
        expect(await f.state(next.id)).toBe('queued');
        await db.begin((tx) =>
          finishDEntryA2Write(
            tx,
            replacement,
            f.jobId,
            f.a.nativeSessionId,
            writeId,
          ),
        );
        await waitForPromptFact(
          removedBeforeReply.promise,
          AbortSignal.timeout(5_000),
        );
        const [admitted] =
          await db`select q.input->'ownerSkipRequest' as request
        from allrice_d_entry_task_queue q where q.id=${original.id}`;
        expect(admitted?.request).toMatchObject({
          admittedLoginSessionId: owner.context.sessionId,
        });
        expect(await f.state(original.id)).toBe('uncertain');
        expect(await f.state(next.id)).toBe('queued');
        await revokeSession(owner.token);
        loseReply.resolve();
        await vi.waitFor(
          async () => expect(await f.state(next.id)).toBe('running'),
          {
            timeout: 8_000,
          },
        );
        expect(requests).toEqual([original.id, original.id]);
        expect(settled).toEqual([original.id]);
        expect(discarded).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            messageId,
            nativeSessionId: f.a.nativeSessionId,
          }),
        );
        expect(f.send.mock.calls.map(([task]) => task.id)).toEqual([
          original.id,
          next.id,
        ]);
        expect(f.resume).not.toHaveBeenCalled();
        const [row] =
          await db`select q.state, q.claim_id, q.native_message_id, f.stage
        from allrice_d_entry_task_queue q
        join allrice_d_entry_account_execution_fences f
          on f.person_id=q.person_id and f.execution_id=q.id
        where q.id=${original.id} and f.generation=${replacement.generation}`;
        expect(row).toEqual({
          state: 'failed',
          claim_id: null,
          native_message_id: messageId,
          stage: 'finished',
        });
        expect(await skipStatus()).toMatchObject({ skipOutcome: 'settled' });
        expect(await (await skip(followingLogin)).json()).toEqual({
          outcome: 'already_settled',
        });
      } finally {
        allowCommit.resolve();
        loseReply.resolve();
        await Promise.all([detach(), runtime.close(), registering]);
      }
    },
  );

  it('keeps a live-generation uncertain attempt behind its own fence', async () => {
    const f = await setup({ productionFence: true });
    const original = await f.prompt(f.a, randomUUID(), '哈哈');
    const reserved = (await f.queue.reserve(f.initial))!;
    const armed = (await f.queue.arm(f.initial, reserved, 'dispatch'))!;
    expect(await f.queue.uncertain(f.initial, armed)).toBe(true);
    await expect(
      f.queue.skipUncertain(f.context, original.id, f.a.threadId),
    ).resolves.toBe('not_ready');
    expect(await f.state(original.id)).toBe('uncertain');
  }, 30_000);

  it('authorizes continuation only from the joined original acceptance and its current durable arm', async () => {
    const f = await setup();
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const requestId = randomUUID();
    const ticket = await f.prompt(f.a, requestId);
    const reserved = (await queue.reserve(f.initial))!;
    const first = (await queue.arm(f.initial, reserved, 'dispatch'))!;
    const messageId = randomUUID();
    const acceptance = { receiptId: messageId, messageId, cursor: 9 };
    await queue.accepted(f.initial, first, acceptance);
    const replacement = await f.takeover(true);
    const [prior] = await f.hostStore.readRecoveryCandidates(replacement);
    expect(prior?.executionId).toBe(ticket.id);
    await expect(
      readAccountRecoveryPrompt(f.a, prior!, signal),
    ).resolves.toEqual({
      requestId,
    });
    await expect(
      readAccountRecoveryPrompt(f.a, { ...prior!, cursor: 8 }, signal),
    ).resolves.toBeNull();
    const { db } = isolated;
    const delegated = randomUUID();
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${delegated},${replacement.organizationId},${f.a.workspaceId},${replacement.personId},'running','{}')`;
    await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
      values (${delegated},${db.json({
        employee: {
          session: {
            ...f.a,
            nativeSessionId: randomUUID(),
            parentNativeSessionId: f.a.nativeSessionId,
          },
          rootNativeSessionId: f.a.nativeSessionId,
        },
      })})`;
    await expect(
      readAccountRecoveryPrompt(f.a, prior!, signal),
    ).resolves.toBeNull();
    await db`update allrice_runs set state='succeeded' where id=${delegated}`;
    await f.hostStore.recordRecovery(replacement, prior!, {
      state: 'resume-native',
      cursor: acceptance.cursor,
    });
    const reclaimed = await queue.recoverNext(replacement);
    if (reclaimed?.kind !== 'reconcile')
      throw Error('lost native recovery arm');
    expect(await readAccountRecoveryDecision(replacement, reclaimed.task)).toBe(
      true,
    );
    const checkpoint = {
      checkpointId: 'a'.repeat(64),
      source: reclaimed.task.attempt!,
      evidenceId: messageId,
    };
    const current = createAccountRecoveryAuthority(f.hostStore).withCurrent;
    const resumed = vi.fn(async () => messageId);
    await expect(
      current(replacement, f.a, reclaimed.task, checkpoint, signal, resumed),
    ).rejects.toThrow();
    const armed = (await queue.arm(
      replacement,
      reclaimed.task,
      'resume',
      checkpoint,
    ))!;
    await db`update allrice_runs set state='running' where id=${delegated}`;
    await expect(
      current(replacement, f.a, armed, checkpoint, signal, resumed),
    ).rejects.toThrow();
    expect(resumed).not.toHaveBeenCalled();
    await db`update allrice_runs set state='succeeded' where id=${delegated}`;
    await expect(
      current(replacement, f.a, armed, checkpoint, signal, resumed),
    ).resolves.toBe(messageId);
    await revokeSession(f.login.token);
    await expect(
      current(replacement, f.a, armed, checkpoint, signal, resumed),
    ).rejects.toThrow();
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(f.send).not.toHaveBeenCalled();
  }, 30_000);

  it('linearizes cancellation against a claim and projects neither input nor native identifiers', async () => {
    const f = await setup();
    const first = await f.prompt(f.a);
    const view = await f.queue.read(f.context);
    expect(view.tasks).toEqual([
      expect.objectContaining({
        id: first.id,
        state: 'queued',
        threadId: f.a.threadId,
      }),
    ]);
    expect(JSON.stringify(view)).not.toContain('private prompt');
    expect(JSON.stringify(view)).not.toContain(f.a.nativeSessionId);
    expect(
      await f.queue.read(f.context, undefined, f.b.threadId),
    ).toMatchObject({ tasks: [] });

    const [cancel, reserved] = await Promise.all([
      f.queue.cancel(f.context, first.id),
      f.queue.reserve(f.initial),
    ]);
    if (cancel === 'cancelled') {
      expect(reserved).toBeNull();
      expect(await f.queue.cancel(f.context, first.id)).toBe('cancelled');
    } else {
      expect(reserved?.id).toBe(first.id);
      expect(await f.queue.arm(f.initial, reserved!, 'dispatch')).toMatchObject(
        { id: first.id },
      );
    }
    const second = await f.prompt(f.b);
    await expect(f.queue.cancel(f.context, second.id)).resolves.toBe(
      'cancelled',
    );
    const reloaded = createDEntryTaskQueue(isolated.db, f.fence);
    expect((await reloaded.reserve(f.initial))?.id).not.toBe(second.id);
  }, 30_000);

  it('rechecks the complete account page when an employee is withdrawn after its rows were read', async () => {
    const f = await setup();
    const task = await f.prompt(f.b);
    const db = isolated.db;
    let withdrew = false;
    const exposed = new Proxy(db, {
      get(target, property, receiver) {
        if (property !== 'begin')
          return Reflect.get(target, property, receiver);
        return (read: (tx: TransactionSql) => Promise<unknown>) =>
          db.begin((tx) =>
            read(
              new Proxy(tx, {
                apply(query, receiver, args) {
                  const result = Reflect.apply(query, receiver, args);
                  const [parts] = args;
                  if (
                    !Array.isArray(parts) ||
                    !parts.some(
                      (part) =>
                        typeof part === 'string' &&
                        part.includes('order by q.position limit 101'),
                    )
                  )
                    return result;
                  return Promise.resolve(result).then(async (rows) => {
                    expect(rows).toContainEqual(
                      expect.objectContaining({ id: task.id }),
                    );
                    await db`update allrice_employee_instances set archived_at=clock_timestamp()
                  where id=${f.b.employeeInstanceId}`;
                    withdrew = true;
                    return rows;
                  });
                },
              }),
            ),
          );
      },
    });
    const context = { ...f.context, workspaceId: null };
    await expect(
      createDEntryTaskQueue(exposed).read(context),
    ).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    expect(withdrew).toBe(true);
    await expect(f.queue.read(context)).resolves.toMatchObject({ tasks: [] });
  }, 30_000);

  it('scopes state and mutations to the current account and deduplicates exact submissions', async () => {
    const a = await setup();
    const b = await setup();
    const request = randomUUID();
    const original = await a.prompt(a.a, request);
    expect(await a.prompt(a.a, request)).toEqual(original);
    await expect(a.prompt(a.a, request, 'different')).rejects.toThrow(
      'D_ENTRY_TASK_REQUEST_CONFLICT',
    );
    await expect(b.queue.cancel(b.context, original.id)).rejects.toThrow(
      'not_found',
    );
    await expect(b.queue.read(b.context)).resolves.toMatchObject({ tasks: [] });
    expect(() =>
      b.queue.enqueuePrompt(
        b.context,
        a.a,
        { requestId: request, input: {} },
        signal,
      ),
    ).toThrow('authorization_denied');
    const other = await b.prompt(b.a, request);
    expect(other.id).not.toBe(original.id);
    const positions = await isolated.db<{ position: string }[]>`select position
      from allrice_d_entry_task_queue where id in ${isolated.db([other.id, original.id])}`;
    expect(positions.map(({ position }) => position)).toEqual(['1', '1']);
    await a.queue.configureAccount(a.initial.personId, 1);
    await b.queue.configureAccount(b.initial.personId, 1);
    const rows = await Promise.all([
      a.queue.reserve(a.initial),
      b.queue.reserve(b.initial),
    ]);
    expect(rows.map((row) => row?.id)).toEqual([original.id, other.id]);
  }, 30_000);

  it('reclaims an exact dispatch arm after its PG commit reply is lost before any native call', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    const ticket = await f.prompt(f.a);
    const worker = f.worker();
    const arm = f.queue.arm.bind(f.queue);
    vi.spyOn(f.queue, 'arm').mockImplementationOnce(async (...args) => {
      expect(await arm(...args)).not.toBeNull();
      throw Object.assign(Error('lost arm commit reply'), {
        code: 'CONNECTION_CLOSED',
      });
    });

    await expect(worker.dispatchOne(signal)).rejects.toMatchObject({
      code: 'CONNECTION_CLOSED',
    });
    expect(await f.state(ticket.id)).toBe('dispatching');
    expect(f.send).not.toHaveBeenCalled();
    await expect(worker.dispatchOne(signal)).resolves.toBe(true);
    expect(await f.state(ticket.id)).toBe('queued');
    expect(f.send).not.toHaveBeenCalled();
    await isolated.db`update allrice_d_entry_task_queue set eligible_at=clock_timestamp()
      where id=${ticket.id}`;
    await expect(worker.dispatchOne(signal)).resolves.toBe(true);
    expect(f.send).toHaveBeenCalledOnce();
    expect(await f.state(ticket.id)).toBe('running');
  }, 30_000);

  it('passes current employee and login authority to the inbox even for an old native preset', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    const ticket = await f.prompt(f.a);
    await isolated.db`update allrice_employee_instances set revision=revision+1
      where id=${f.a.employeeInstanceId}`;
    await expect(f.worker().dispatchOne(signal)).resolves.toBe(true);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: ticket.id }),
      expect.any(AbortSignal),
      expect.objectContaining({
        employeeRevision: f.a.preset.employeeRevision + 1,
        employeeVersionId: f.a.preset.employeeVersionId,
        context: expect.objectContaining({
          sessionId: f.context.sessionId,
          organizationId: f.context.organizationId,
          actor: f.context.actor,
          workspaceId: f.context.workspaceId,
          memberships: expect.arrayContaining([
            expect.objectContaining({
              userId: f.context.actor.id,
              active: true,
            }),
          ]),
        }),
      }),
    );
    expect(await f.state(ticket.id)).toBe('running');
  }, 30_000);

  it('keeps watching other eligible work after recording an unconfirmed dispatch', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 2);
    const first = await f.prompt(f.a);
    const second = await f.prompt(f.b);
    const failure = Error('lost native prompt reply');
    f.send.mockRejectedValueOnce(failure);
    const report = vi.fn();
    const worker = f.worker(undefined, undefined, report);

    await expect(worker.dispatchOne(signal)).resolves.toBe(true);
    expect(await f.state(first.id)).toBe('uncertain');
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: first.id }),
      failure,
    );
    await expect(worker.dispatchOne(signal)).resolves.toBe(true);
    await worker.observeRunning(signal);
    expect(await f.state(first.id)).toBe('uncertain');
    expect(await f.state(second.id)).toBe('running');
    expect(f.send.mock.calls.map(([task]) => task.id)).toEqual([
      first.id,
      second.id,
    ]);
  }, 30_000);

  it.each(['uncommitted', 'committed'] as const)(
    'retains the original native acceptance across a PostgreSQL write timeout (%s)',
    async (mode) => {
      const f = await setup({ productionFence: true });
      const requestId = randomUUID();
      const ticket = await f.prompt(f.a, requestId);
      const dbFailure = Object.assign(
        Error('fixture PostgreSQL reply timed out'),
        {
          code: 'ETIMEDOUT',
        },
      );
      const report = vi.fn();
      const accepted = vi
        .fn(f.queue.accepted)
        .mockImplementationOnce(async (...args) => {
          if (mode === 'committed')
            expect(await f.queue.accepted(...args)).toBe(true);
          throw dbFailure;
        });
      const worker = f.worker(f.initial, undefined, report, true, {
        ...f.queue,
        accepted,
      });
      let nativeReceipt: ReturnType<typeof acceptance> | undefined;
      f.send.mockImplementationOnce(
        async (task) => (nativeReceipt = acceptance(task)),
      );
      await expect(worker.dispatchOne(signal)).resolves.toBe(true);
      const readReply = () =>
        f.queue.readPromptAcceptance(f.context, f.a, ticket.id, requestId);
      await expect(readReply()).resolves.toEqual(
        mode === 'committed'
          ? { state: 'running', nativeAccepted: true }
          : { state: 'dispatching', nativeAccepted: false },
      );
      expect(report).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: ticket.id }),
        dbFailure,
      );
      if (!nativeReceipt) throw Error('Missing native receipt');
      f.observe.mockResolvedValueOnce(nativeReceipt);
      await worker.observeRunning(signal);
      await expect(readReply()).resolves.toEqual({
        state: 'running',
        nativeAccepted: true,
      });
      const [row] =
        await isolated.db`select native_receipt_id,native_message_id,native_cursor
        from allrice_d_entry_task_queue where id=${ticket.id}`;
      expect(row?.native_receipt_id).toBe(nativeReceipt.receiptId);
      expect(row?.native_message_id).toBe(nativeReceipt.messageId);
      expect(Number(row?.native_cursor)).toBe(nativeReceipt.cursor);
      expect(f.send).toHaveBeenCalledOnce();
    },
    30_000,
  );

  it('requeues a fenced prior reservation without replaying an ambiguous inbox write', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    const job = await f.prompt(f.a);
    const old = await f.queue.reserve(f.initial);
    const newHost = await f.takeover();
    await expect(f.queue.arm(f.initial, old!, 'dispatch')).resolves.toBeNull();
    const current = f.worker(newHost);
    await expect(current.recoverOne(signal)).resolves.toBe(true);
    expect(await f.state(job.id)).toBe('queued');
    f.send.mockRejectedValueOnce(Error('lost inbox ACK'));
    await expect(current.dispatchOne(signal)).rejects.toThrow('lost inbox ACK');
    const dispatched = f.send.mock.lastCall![0];
    expect(dispatched.id).toBe(job.id);
    expect(await f.state(job.id)).toBe('uncertain');
    await f.prompt(f.b);
    await expect(current.dispatchOne(signal)).resolves.toBe(false);

    const nextHost = await f.takeover(true);
    expect(nextHost.leaseEpoch).toBe(newHost.leaseEpoch);
    const next = f.worker(nextHost);
    f.observe.mockRejectedValueOnce(Error('Guest read interrupted'));
    await expect(next.recoverOne(signal)).resolves.toBe(true);
    expect(await f.state(job.id)).toBe('uncertain');
    await expect(next.dispatchOne(signal)).resolves.toBe(false);
    await expect(
      current.finish(dispatched, {
        ...witness(dispatched),
        kind: 'succeeded',
        acceptance: acceptance(dispatched),
      }),
    ).resolves.toBe(false);
    f.observe.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'not-accepted',
      retryable: true,
    }));
    await expect(next.recheckUncertain(job.id, signal)).resolves.toBe(true);
    expect(await f.state(job.id)).toBe('queued');
    // Simulate a later scheduler tick when both Session heads are already eligible.
    await isolated.db`update allrice_d_entry_task_queue set eligible_at=clock_timestamp()
      where id=${job.id}`;
    const unrelated = await next.dispatchOne(signal);
    expect(unrelated).toBe(true);
    const sent = f.send.mock.lastCall![0];
    expect(sent.id).not.toBe(job.id);
    await next.finish(sent, {
      ...witness(sent),
      kind: 'succeeded',
      acceptance: acceptance(sent),
    });
    await vi.waitFor(
      async () => {
        expect(await next.dispatchOne(signal)).toBe(true);
      },
      { timeout: 4000 },
    );
    expect(f.send.mock.lastCall![0].id).toBe(job.id);
    expect(f.send.mock.lastCall![0].attempt?.attemptId).not.toBe(
      dispatched.attempt?.attemptId,
    );
  }, 30_000);

  it('fences submissions during physical idle-stop and reclaims an unarmed ticket in the same Host', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    const job = await f.prompt(f.a);
    const abandoned = await f.queue.reserve(f.initial);
    expect(abandoned?.id).toBe(job.id);
    const freezeOwner = randomUUID();
    await isolated.db`update person_virtual_machines set lease_owner=${freezeOwner},
      lease_expires_at=clock_timestamp()+interval '30 seconds' where person_id=${f.initial.personId}`;
    expect(await f.queue.readHostActivity(f.initial, randomUUID())).toBeNull();
    expect(await f.queue.readHostActivity(f.initial, freezeOwner)).toEqual({
      queued: 0,
      active: 1,
      uncertain: 0,
    });
    await expect(f.prompt(f.b)).rejects.toThrow('D_ENTRY_TASK_VM_TRANSITION');
    await isolated.db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
      where person_id=${f.initial.personId}`;
    const reloaded = createDEntryTaskQueue(isolated.db, f.fence);
    const reclaimed = await reloaded.reserve(f.initial);
    expect(reclaimed?.id).toBe(job.id);
    expect(reclaimed?.claimId).not.toBe(abandoned?.claimId);
    expect(await f.queue.arm(f.initial, abandoned!, 'dispatch')).toBeNull();
    await expect(f.worker().dispatchOne(signal)).resolves.toBe(true);
    expect(f.send).toHaveBeenCalledTimes(1);
  }, 30_000);

  it.each(['prompt', 'goal'] as const)(
    'keeps dispatch available after replacement with an old unarmed %s reservation',
    async (source) => {
      const f = await setup();
      await f.queue.configureAccount(f.initial.personId, 1);
      const old = await f.prompt(f.a);
      const oldReservation = await f.queue.reserve(f.initial);
      expect(oldReservation?.id).toBe(old.id);
      if (source === 'goal') {
        await isolated.db`update allrice_d_entry_task_queue
        set source='goal' where id=${old.id}`;
        await f.queue.configureAccount(f.initial.personId, 2);
        const current = await f.prompt(f.b);
        expect(await f.queue.reserve(f.initial)).toMatchObject({
          id: current.id,
        });
        await f.queue.configureAccount(f.initial.personId, 1);
        expect(await f.state(old.id)).toBe('reserved');
        expect(await f.state(current.id)).toBe('queued');
      }
      const replacement = await f.takeover(false, true);
      expect(replacement.vmId).not.toBe(f.initial.vmId);
      const next = await f.prompt(await f.employeeA());
      await expect(f.worker().dispatchOne(signal)).resolves.toBe(true);
      expect(f.send.mock.calls.map(([task]) => task.id)).toEqual([next.id]);
      expect(await f.state(old.id)).toBe(
        source === 'goal' ? 'reserved' : 'failed',
      );
      await expect(
        f.queue.arm(f.initial, oldReservation!, 'dispatch'),
      ).resolves.toBeNull();
    },
    30_000,
  );

  it('commits the dispatch marker and execution fence together before original intake', async () => {
    const f = await setup();
    const queued = await f.prompt(f.a);
    const worker = f.worker();
    f.journal.mockImplementationOnce(() => {
      throw Error('fixture_execution_fence');
    });
    await expect(worker.dispatchOne(signal)).rejects.toThrow(
      'fixture_execution_fence',
    );
    expect(await f.state(queued.id)).toBe('reserved');
    expect(f.send).not.toHaveBeenCalled();
    const journal =
      () => isolated.db`select evidence from a4_test_execution_journal
      where execution_id=${queued.id} order by evidence->>'state'`;
    expect(await journal()).toEqual([]);
    expect(await worker.dispatchOne(signal)).toBe(true);
    expect(await journal()).toEqual([
      { evidence: expect.objectContaining({ state: 'dispatching' }) },
      {
        evidence: expect.objectContaining({
          state: 'running',
          attempt: expect.objectContaining({
            cursor: 7,
            messageId: expect.any(String),
          }),
        }),
      },
    ]);
  }, 30_000);

  it('retries an expired physical freeze that still holds the A1 fence without passing a later input in the same Session', async () => {
    const f = await setup();
    const first = await f.prompt(f.a);
    const second = await f.prompt(f.a);
    const other = await f.prompt(f.b);
    const owner = randomUUID();
    const withFrozenVm: typeof f.sessionAuthority.dispatch = async (
      ...args
    ) => {
      await isolated.db`update person_virtual_machines set lease_owner=${owner},
        lease_expires_at=clock_timestamp()-interval '1 second' where person_id=${f.initial.personId}`;
      return f.sessionAuthority.dispatch(...args);
    };
    await expect(
      f.worker(f.initial, withFrozenVm).dispatchOne(signal),
    ).rejects.toThrow('authorization_denied');
    expect(await f.state(first.id)).toBe('dispatching');
    expect(f.send).not.toHaveBeenCalled();
    await isolated.db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
      where person_id=${f.initial.personId}`;
    const worker = f.worker();
    expect(await worker.dispatchOne(signal)).toBe(true);
    expect(await f.state(first.id)).toBe('queued');
    expect(f.observe).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(await worker.dispatchOne(signal)).toBe(true);
    expect(f.send.mock.lastCall?.[0].id).toBe(other.id);
    expect(await f.state(second.id)).toBe('queued');
  }, 30_000);

  it('rejects no-intake evidence from a superseded Host even before the next Host adopts the task', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    const original = await f.prompt(f.a);
    const ticket = await f.queue.reserve(f.initial);
    const armed = await f.queue.arm(f.initial, ticket!, 'dispatch');
    if (!armed) throw Error('fixture_arm');
    const next = await f.takeover(true);
    expect(next.leaseEpoch).toBe(f.initial.leaseEpoch);
    await expect(
      f.queue.noteNoAcceptance(f.initial, armed, {
        retryable: true,
        receiptId: null,
      }),
    ).resolves.toBe(false);
    const worker = f.worker(next);
    expect(await worker.recoverOne(signal)).toBe(true);
    expect(f.observe).toHaveBeenCalledOnce();
    expect(await f.state(original.id)).toBe('uncertain');
    await f.prompt(f.b);
    expect(await worker.dispatchOne(signal)).toBe(false);
    expect(f.send).not.toHaveBeenCalled();
  }, 30_000);

  it('recovers a joined lost ACK in the same generation and settles a late matching native terminal', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    const job = await f.prompt(f.a);
    const ticket = await f.queue.reserve(f.initial);
    const armed = await f.queue.arm(f.initial, ticket!, 'dispatch');
    if (!armed) throw Error('fixture_arm');
    const worker = f.worker();
    expect(await worker.recheckUncertain(job.id, signal)).toBe(false);
    const accepted = await f.send(armed, signal);
    f.observe.mockResolvedValueOnce(accepted);
    const reloaded = createDEntryTaskQueue(isolated.db, f.fence);
    const [recovered] = await reloaded.readActiveAttempts(f.initial);
    expect(recovered).toEqual(armed);
    expect(await worker.recheckJoinedAttempt(recovered!, signal)).toBe(true);
    expect(await f.state(job.id)).toBe('running');
    const [running] = await reloaded.readActiveAttempts(f.initial);
    expect(await worker.recheckJoinedAttempt(running!, signal)).toBe(true);
    expect(await f.state(job.id)).toBe('uncertain');
    expect(
      await worker.finish(armed, {
        ...witness(armed),
        kind: 'succeeded',
        acceptance: acceptance(armed),
      }),
    ).toBe(true);
    expect(await f.state(job.id)).toBe('succeeded');
    expect(f.journal.mock.lastCall?.[0]).toMatchObject({
      state: 'succeeded',
      previousAttempt: { messageId: armed.attempt?.attemptId, cursor: 7 },
    });
    expect(f.send).toHaveBeenCalledTimes(1);
  }, 30_000);

  it.for(['accepted', 'replayed', 'exhausted', 'unknown', 'revoked'] as const)(
    'settles live-Host prompt and delegation dispatches with %s inbox evidence',
    { timeout: 45_000 },
    async (scenario, test) => {
      const f = await setup({
        productionFence: true,
        thirdEmployee: 'Queue C',
      });
      await openModelGate(test);
      const { db } = isolated;
      const host = f.initial;
      await f.queue.configureAccount(host.personId, 16);
      const issuer = await f.prompt(f.a);
      const issued = (await f.queue.arm(
        host,
        (await f.queue.reserve(host))!,
        'dispatch',
      ))!;
      expect(await f.queue.accepted(host, issued, acceptance(issued))).toBe(
        true,
      );
      await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
        values (${issuer.id},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
      await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
        values (${issuer.id},${db.json({
          employee: { session: f.a, rootNativeSessionId: f.a.nativeSessionId },
          source: { kind: 'human', loginSessionId: f.context.sessionId },
        })})`;
      const { requestId, operationId } = dEntryDelegationDeliveryIds(
        issuer.id,
        f.b.employeeInstanceId,
        'Background review',
      );
      const target = await openDEntryAccountThread(
        f.context,
        {
          workspaceId: f.b.workspaceId,
          employeeInstanceId: f.b.employeeInstanceId,
        },
        operationId,
        signal,
        async () => {},
      );
      const root = await f.sessionAuthority.open(
        f.context,
        host,
        { ...f.b, threadId: target.threadId },
        signal,
      );
      const delegated = await f.queue.enqueueDelegation(
        host,
        root,
        {
          requestId,
          input: {
            delegation: {
              runId: issuer.id,
              nativeSessionId: f.a.nativeSessionId,
              callId: randomUUID(),
            },
            request: { content: [{ type: 'text', text: 'Background review' }] },
          },
        },
        signal,
      );
      const ordinaryRequestId = randomUUID();
      const ordinary = await f.prompt(f.c!, ordinaryRequestId);
      const pageTerminal = randomUUID();
      if (scenario === 'unknown')
        await f.hostStore.withWriter(host, ({ tx }) =>
          recordDEntryA2Write(
            tx,
            host,
            f.jobId,
            f.c!,
            pageTerminal,
            'page-terminal',
          ),
        );
      const attempts = new Map<string, DEntryTaskClaim[]>();
      const received = new Map<string, ReturnType<typeof acceptance>>();
      f.send.mockImplementation(async (task) => {
        const previous = attempts.get(task.id) ?? [];
        attempts.set(task.id, [...previous, task]);
        if (
          scenario === 'accepted' ||
          (scenario === 'replayed' && previous.length)
        ) {
          expect(received.has(task.requestId)).toBe(false);
          received.set(task.requestId, acceptance(task));
        }
        if (scenario === 'replayed' && previous.length)
          return received.get(task.requestId)!;
        if (scenario === 'unknown') throw Error('wire outcome lost');
        throw new JoinedAccountInboxOffer(
          Error('wire reply lost after scope join'),
        );
      });
      f.observe.mockImplementation(async (task, _active, joined) => {
        if (task.id === issuer.id) return { kind: 'unknown' };
        const evidence = received.get(task.requestId);
        if (evidence && task.attempt?.messageId)
          return {
            ...witness(task),
            kind: 'succeeded',
            acceptance: evidence,
            terminalTurn: 1,
          };
        if (evidence) {
          expect(joined).toBe(true);
          return task.source === 'delegation'
            ? { ...evidence, kind: 'delegation-receipt', terminal: false }
            : evidence;
        }
        if (scenario === 'unknown') {
          expect(joined).toBeUndefined();
          return { kind: 'unknown' };
        }
        if (scenario === 'revoked') return { kind: 'revoked' };
        expect(joined).toBe(true);
        return { ...witness(task), kind: 'not-accepted', retryable: true };
      });
      const denied = async () => {
        throw new DataAccessError('authorization_denied');
      };
      const runtime = createAccountTaskRuntime({
        host,
        lifetime: test.signal,
        store: f.hostStore,
        authorizePrompt: denied,
        businessProof: {
          assertSource: denied,
          assertBuiltinModule: denied,
          assertScheduleAdmission: denied,
        },
        ports: {
          sessionAuthority: f.sessionAuthority,
          sessionNative: f.sessionNative,
          recoveryAuthority: { withCurrent: denied },
          nativeInbox: { send: f.send, observe: f.observe, resume: f.resume },
        },
      });
      const succeeded = scenario === 'accepted' || scenario === 'replayed';
      const expected = succeeded ? 'succeeded' : 'failed';
      try {
        await vi.waitFor(
          async () => {
            expect(await f.state(ordinary.id)).toBe(expected);
            expect(await f.state(delegated.id)).toBe(expected);
          },
          { timeout: 35_000, interval: 100 },
        );
        for (const [id, originalRequest] of [
          [ordinary.id, ordinaryRequestId],
          [delegated.id, requestId],
        ]) {
          const sent = attempts.get(id!)!;
          expect(sent.map(({ requestId }) => requestId)).toEqual(
            scenario === 'replayed' || scenario === 'exhausted'
              ? [originalRequest, originalRequest]
              : [originalRequest],
          );
          expect(
            new Set(sent.map(({ attempt }) => attempt!.attemptId)).size,
          ).toBe(sent.length);
          expect(
            sent.every(({ generation }) => generation === host.generation),
          ).toBe(true);
        }
        const readResult = vi.fn(async () => 'Native result');
        const status = await readAccountDelegationStatuses(
          host,
          f.context,
          delegated.id,
          signal,
          { readResult },
        );
        expect(status.statuses).toEqual([
          expect.objectContaining({ id: delegated.id, state: expected }),
        ]);
        expect(readResult).toHaveBeenCalledTimes(succeeded ? 1 : 0);
        if (scenario === 'unknown')
          expect(
            await db`select finished_at from allrice_d_entry_a2_write_operations where operation_id=${pageTerminal}`,
          ).toEqual([{ finished_at: null }]);
        const [record] =
          await db`select native_message_id,native_receipt_id,native_prompt_not_accepted
          from allrice_d_entry_task_queue where id=${ordinary.id}`;
        expect(record).toEqual({
          native_message_id: received.get(ordinaryRequestId)?.messageId ?? null,
          native_receipt_id: succeeded ? expect.any(String) : null,
          native_prompt_not_accepted: scenario === 'exhausted',
        });
        const directory = await readDEntryAccountDirectory(
          f.context,
          {
            workspaceId: f.a.workspaceId,
            employeeInstanceId: f.a.employeeInstanceId,
            threadId: f.a.threadId,
          },
          host.vmId,
          signal,
        );
        expect(
          directory.workspace.sessions.find(({ id }) => id === f.c!.threadId)
            ?.nativeTask,
        ).toEqual({ state: expected, ...(succeeded && { terminalTurn: 1 }) });
        expect(received.size).toBe(succeeded ? 2 : 0);
        expect(f.resume).not.toHaveBeenCalled();
      } finally {
        await runtime.close();
      }
    },
  );

  it('preserves model synchronization committed after the original claim when requeuing the exact undelivered request', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    await f.prompt(f.a);
    const armed = (await f.queue.arm(
      f.initial,
      (await f.queue.reserve(f.initial))!,
      'dispatch',
    ))!;
    expect(readAccountTaskModelSelection(armed)).toBeNull();
    const route = {
      connectionId: randomUUID(),
      pickerRevision: 1,
      selected: {
        provider: 'openai-codex',
        model: 'gpt-6-sol',
        reasoningEffort: 'high',
      },
    } as const;
    await recordAccountTaskModelSelection(
      isolated.db,
      armed,
      f.jobId,
      route,
      true,
    );
    expect(
      await f.queue.requeueVerifiedDispatch(f.initial, armed, {
        receiptId: armed.attempt!.attemptId,
        retryable: true,
      }),
    ).toBe(true);
    let requeued: DEntryTaskClaim | null = null;
    await vi.waitFor(
      async () => {
        requeued = await f.queue.reserve(f.initial);
        expect(requeued).toBeTruthy();
      },
      { timeout: 4_000 },
    );
    expect(requeued).toMatchObject({
      id: armed.id,
      requestId: armed.requestId,
    });
    expect(readAccountTaskModelSelection(requeued!)).toEqual({
      attemptId: armed.attempt!.attemptId,
      jobId: f.jobId,
      route,
      synced: true,
    });
  }, 30_000);

  it('uses the durable checkpoint and keeps the slot if a resume was not accepted', async () => {
    const f = await setup();
    await f.queue.configureAccount(f.initial.personId, 1);
    const job = await f.prompt(f.a);
    f.send.mockRejectedValueOnce(Error('lost initial native ACK'));
    await expect(f.worker().dispatchOne(signal)).rejects.toThrow(
      'lost initial native ACK',
    );
    const original = f.send.mock.lastCall![0];
    f.observe.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'checkpoint',
      checkpointId: 'native-checkpoint-1',
      acceptance: { ...acceptance(task), attemptId: randomUUID() },
    }));
    f.resume.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'not-accepted',
      retryable: false,
    }));
    await revokeSession(f.login.token);
    const host = await f.takeover(true);
    const worker = f.worker(host);
    await expect(worker.recoverOne(signal)).resolves.toBe(true);
    expect(f.send).toHaveBeenCalledTimes(1);
    const [resumed, checkpoint] = f.resume.mock.lastCall!;
    expect(resumed.id).toBe(original.id);
    expect(resumed.attempt?.attemptId).not.toBe(original.attempt?.attemptId);
    expect(checkpoint).toBe('native-checkpoint-1');
    const rejected = {
      ...witness(resumed),
      kind: 'not-accepted' as const,
      retryable: true,
    };
    f.observe.mockResolvedValueOnce(rejected);
    f.resume.mockImplementationOnce(async (task) => {
      expect(task.checkpoint?.source.attemptId).toBe(
        original.attempt?.attemptId,
      );
      throw Error('lost resume reply');
    });
    await expect(worker.recheckUncertain(job.id, signal)).rejects.toThrow(
      'lost resume reply',
    );
    expect(
      f.journal.mock.calls.some(
        ([transition]) =>
          transition.state === 'dispatching' &&
          transition.notAcceptedReceiptId === rejected.receiptId &&
          transition.previousAttempt?.attemptId === resumed.attempt?.attemptId,
      ),
    ).toBe(true);
    expect(await f.state(job.id)).toBe('uncertain');
    await f.submitScheduled(f.b);
    expect(await worker.dispatchOne(signal)).toBe(false);

    f.observe.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'succeeded',
      acceptance: acceptance(task),
    }));
    await expect(worker.recheckUncertain(job.id, signal)).resolves.toBe(true);
    expect(await f.state(job.id)).toBe('succeeded');
    expect(await worker.dispatchOne(signal)).toBe(true);
  }, 30_000);

  it('durably retains an immediate resume refusal and retries only its original checkpoint', async () => {
    const f = await setup();
    const job = await f.prompt(f.a);
    await f.worker().dispatchOne(signal);
    f.observe.mockImplementationOnce(async (task) => ({
      ...witness(task),
      kind: 'checkpoint',
      checkpointId: 'immediate-refusal-checkpoint',
      acceptance: acceptance(task),
    }));
    const refusal = randomUUID();
    const freezeOwner = randomUUID();
    f.resume.mockImplementationOnce(async (task) => {
      await isolated.db`update person_virtual_machines set lease_owner=${freezeOwner},
        lease_expires_at=clock_timestamp()+interval '30 seconds' where person_id=${f.initial.personId}`;
      return {
        ...witness(task),
        kind: 'not-accepted',
        retryable: true,
        receiptId: refusal,
      };
    });
    const current = await f.takeover(true);
    const worker = f.worker(current);
    expect(await worker.recoverOne(signal)).toBe(true);
    expect(await f.state(job.id)).toBe('dispatching');
    await isolated.db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
      where person_id=${f.initial.personId}`;
    const interrupted = await f.queue.reconcileUncertain(current, job.id);
    if (!interrupted?.checkpoint) throw Error('fixture_missing_checkpoint');
    await isolated.db`update person_virtual_machines set lease_owner=${freezeOwner},
      lease_expires_at=clock_timestamp()+interval '30 seconds' where person_id=${f.initial.personId}`;
    await expect(
      f.queue.arm(
        current,
        interrupted,
        'resume',
        interrupted.checkpoint,
        refusal,
      ),
    ).resolves.toBeNull();
    expect(await f.state(job.id)).toBe('recovering');
    await isolated.db`update person_virtual_machines set lease_owner=null,lease_expires_at=null
      where person_id=${f.initial.personId}`;
    expect(await worker.recheckUncertain(job.id, signal)).toBe(true);
    expect(
      f.journal.mock.calls.some(
        ([transition]) =>
          transition.state === 'dispatching' &&
          transition.notAcceptedReceiptId === refusal,
      ),
    ).toBe(true);
    expect(await f.state(job.id)).toBe('running');
    expect(f.observe).toHaveBeenCalledTimes(1);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.resume.mock.calls.map(([, checkpoint]) => checkpoint)).toEqual([
      'immediate-refusal-checkpoint',
      'immediate-refusal-checkpoint',
    ]);
  }, 30_000);

  it('joins native intake across a cancel race, repairs a blank preset, and rejects revoked authority', async () => {
    const f = await setup();
    const scheduled = await f.submitScheduled(f.a);
    const found = f.sessions.get(f.a.nativeSessionId)!;
    f.sessions.set(f.a.nativeSessionId, {
      ...found,
      agentPreset: 'standard',
      liveAgentPreset: 'standard',
    });
    let enter!: (task: DEntryTaskClaim) => void;
    const entered = new Promise<DEntryTaskClaim>((resolve) => {
      enter = resolve;
    });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.send.mockImplementationOnce(async (task) => {
      enter(task);
      await hold;
      return acceptance(task);
    });
    const worker = f.worker();
    const dispatch = worker.dispatchOne(signal);
    try {
      const armed = await Promise.race([
        entered,
        dispatch.then(() => {
          throw Error('missing dispatch');
        }),
      ]);
      expect(armed.id).toBe(scheduled.id);
      expect(await f.queue.cancel(f.context, scheduled.id)).toBe(
        'already_started',
      );
      expect(f.sessions.get(f.a.nativeSessionId)?.agentPreset).toBe(
        f.a.preset.agentPreset,
      );
      expect(() =>
        worker.finish(armed, {
          ...witness(armed),
          attemptId: randomUUID(),
          kind: 'succeeded',
          acceptance: acceptance(armed),
        }),
      ).toThrow('D_ENTRY_TASK_RECEIPT_MISMATCH');
      // Terminal notification can reach PostgreSQL before the submission ACK.
      await expect(
        worker.finish(armed, {
          ...witness(armed),
          kind: 'succeeded',
          acceptance: acceptance(armed),
        }),
      ).resolves.toBe(true);
    } finally {
      release();
      await dispatch;
    }
    expect(await f.state(scheduled.id)).toBe('succeeded');

    const revokedSchedule = await f.submitScheduled(f.b);
    f.scheduled.delete(revokedSchedule.occurrence);
    await expect(worker.dispatchOne(signal)).rejects.toThrow(
      'authorization_denied',
    );
    expect(await f.state(revokedSchedule.id)).toBe('failed');
    const revokedHuman = await f.prompt(f.a);
    await revokeSession(f.login.token);
    await expect(worker.dispatchOne(signal)).rejects.toThrow(
      'authorization_denied',
    );
    await expect(f.queue.read(f.context)).rejects.toThrow(
      'authorization_denied',
    );
    expect(await f.state(revokedHuman.id)).toBe('failed');
    expect(f.send).toHaveBeenCalledTimes(1);
  }, 30_000);
  it('reads team status while the memory model owns its first-write Host pin', async (t) => {
    const f = await setup();
    const { context, a, initial: host } = f;
    const { db } = isolated;
    await openModelGate(t);
    const accountId = randomUUID();
    const endpoint = accountTeamAccessEndpoint;
    const expected = await db.begin((tx) => readDEntryTeamAccess(tx, a));
    expect(expected).toMatchObject({
      available: true,
      epoch: expect.any(String),
    });
    const readAccess = vi.fn(readAccountTeamAccess);
    const document: DEntryAccountDocument = {
      scope: {
        accountId,
        organizationId: a.organizationId,
        workspaceId: a.workspaceId,
      },
      vmId: a.vmId,
      personId: a.personId,
      loginSessionId: context.sessionId,
      revoked: signal,
      assertCurrent: async () => {},
      directory: async () => {
        throw Error('unexpected directory');
      },
      select: async () => {
        throw Error('unexpected selection');
      },
      bundle: async () => {
        throw Error('unexpected bundle');
      },
      mux: async () => {
        throw Error('unexpected stream');
      },
      async rpc(login, request, active) {
        expect(request.endpoint).toBe(endpoint);
        const value = await readAccess(
          host,
          f.jobId,
          login,
          a.nativeSessionId,
          active,
        );
        return Response.json(value);
      },
    };
    const owner = {
      lookup: (id: string) => (id === accountId ? document : undefined),
      bootstrap: async () => {
        throw Error('unexpected bootstrap');
      },
    };
    const route = createDEntryAccountWorkbenchHandlers(signal, {
      owner: () => owner,
      authenticate: authenticateSession,
      assertOpen: async () => {},
    });
    const server = createServer((request, response) => {
      void route.handle(request, response);
    });
    t.onTestFinished(async () => {
      try {
        await route.close();
      } finally {
        if (server.listening)
          await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    const modelPinned = deferred();
    const finishModel = deferred();
    const model = db.begin((tx) =>
      withDEntryAccountFirstModelDispatch(
        context,
        a,
        signal,
        async () => {
          modelPinned.resolve();
          await finishModel.promise;
        },
        tx,
        () => assertDEntryAccountHostWriter(tx, host, true),
      ),
    );
    const read = () =>
      fetch(`http://127.0.0.1:${port}/internal/d-entry/account/rpc`, {
        method: 'POST',
        signal: AbortSignal.timeout(12_000),
        headers: {
          authorization: 'Bearer ' + f.login.token,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          organizationId: a.organizationId,
          accountId,
          endpoint,
          envelope: JSON.stringify({
            type: 'client-request',
            rpcId: randomUUID(),
            method: endpoint,
            payload: { args: { sessionId: a.nativeSessionId } },
          }),
        }),
      });
    try {
      await Promise.race([modelPinned.promise, model]);
      const started = performance.now();
      const reply = await read();
      const result: unknown = await reply.json();
      expect(
        reply.status,
        JSON.stringify({
          elapsedMs: Math.round(performance.now() - started),
          result,
        }),
      ).toBe(200);
      expect(result).toEqual({ epoch: expected.epoch });
      expect(readAccess).toHaveBeenCalledOnce();

      finishModel.resolve();
      await model;
      await db`update allrice_employee_instances set archived_at=clock_timestamp() where id=${f.b.employeeInstanceId}`;
      const revoked = await read();
      expect(revoked.status).toBe(200);
      await expect(revoked.json()).resolves.toEqual({ epoch: null });
      expect(readAccess).toHaveBeenCalledTimes(2);
    } finally {
      finishModel.resolve();
      await Promise.allSettled([model]);
    }
  }, 30_000);

  it('keeps a rejected draft first send out of fresh directories until the native receipt', async (test) => {
    const f = await setup();
    await openModelGate(test);
    const { workspaceId, employeeInstanceId } = f.a;
    const selection = { workspaceId, employeeInstanceId };
    const operationId = randomUUID();
    const open = () =>
      openDEntryAccountThread(
        f.context,
        selection,
        operationId,
        signal,
        undefined,
        'draft',
      );
    const [thread, same] = await Promise.all([open(), open()]);
    expect(same).toEqual(thread);
    const binding = await f.sessionAuthority.open(
      f.context,
      f.initial,
      {
        ...thread,
        organizationId: f.initial.organizationId,
        personId: f.initial.personId,
        vmId: f.initial.vmId,
        nativeWorkspaceId: f.a.nativeWorkspaceId,
        cwd: f.a.cwd,
      },
      signal,
    );
    const directory = (active?: string) =>
      readDEntryAccountDirectory(
        f.context,
        active ? thread : selection,
        f.initial.vmId,
        signal,
        active
          ? { requireActiveAnchor: true, activeDraftThreadId: active }
          : { draftStartup: true },
      );
    const send = async () => {
      const requestId = randomUUID();
      const ticket = await f.queue.enqueuePrompt(
        f.context,
        binding,
        {
          requestId,
          input: {
            request: {
              requestId,
              sessionId: binding.nativeSessionId,
              content: [{ type: 'text', text: 'Draft-only first send' }],
            },
          },
        },
        signal,
      );
      return { ...ticket, requestId };
    };
    const rejected = await send();
    expect(
      (await directory(thread.threadId)).workspace.sessions,
    ).toContainEqual(
      expect.objectContaining({
        id: thread.threadId,
        awaitingFirstPrompt: true,
      }),
    );
    const firstTask = (await f.queue.reserve(f.initial))!;
    expect(firstTask.id).toBe(rejected.id);
    const firstAttempt = (await f.queue.arm(f.initial, firstTask, 'dispatch'))!;
    expect(
      await f.queue.unsent(f.initial, firstAttempt, false, randomUUID()),
    ).toBe(true);
    await expect(
      f.queue.readPromptReceipt(f.context, thread.threadId, rejected.requestId),
    ).resolves.toMatchObject({
      requestId: rejected.requestId,
      nativeNotAccepted: true,
      nativeAccepted: false,
    });
    async function expectUnpublished() {
      const fresh = await directory();
      expect(fresh.workspace.sessions.map(({ id }) => id)).not.toContain(
        thread.threadId,
      );
      expect(fresh.roots.map(({ threadId }) => threadId)).not.toContain(
        thread.threadId,
      );
      expect(
        (
          await readDEntrySessionArchivePage(f.context, workspaceId, {})
        ).sessions.map(({ id }) => id),
      ).not.toContain(thread.threadId);
      await expect(
        requireDEntryAccountStartupIdentity(f.context, thread),
      ).rejects.toMatchObject({ code: 'not_found' });
    }
    await expectUnpublished();
    const readback = (login = f.context, target = thread) =>
      openDEntryAccountThread(
        login,
        target,
        undefined,
        signal,
        undefined,
        'draft',
      );
    await expect(readback()).resolves.toEqual(thread);
    await expect(
      readback({ ...f.context, sessionId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    const missing = { ...thread, threadId: randomUUID() };
    await expect(readback(f.context, missing)).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(
      await isolated.db`select id from allrice_chat_sessions where id=${missing.threadId}`,
    ).toEqual([]);
    await expect(open()).resolves.toEqual(thread);
    const retry = await send();
    const task = (await f.queue.reserve(f.initial))!;
    expect(task.id).toBe(retry.id);
    const armed = (await f.queue.arm(f.initial, task, 'dispatch'))!;
    await expectUnpublished();
    const readOriginal = () =>
      f.queue.readPromptReceipt(f.context, thread.threadId, retry.requestId);
    await expect(readOriginal()).resolves.toEqual({
      requestId: retry.requestId,
      state: 'dispatching',
      nativeAccepted: false,
    });
    expect(await f.queue.accepted(f.initial, armed, acceptance(armed))).toBe(
      true,
    );
    const publicRow = (await directory()).workspace.sessions.find(
      ({ id }) => id === thread.threadId,
    );
    expect(publicRow?.id).toBe(thread.threadId);
    expect(publicRow?.awaitingFirstPrompt).toBeUndefined();
    await expect(
      requireDEntryAccountStartupIdentity(f.context, thread),
    ).resolves.toMatchObject({ threadId: thread.threadId });
    expect(
      await isolated.db`select id from allrice_chat_sessions where id=${operationId}`,
    ).toHaveLength(1);
    await expect(readOriginal()).resolves.toMatchObject({
      requestId: retry.requestId,
      nativeAccepted: true,
    });
    await isolated.db`update allrice_sessions set revoked_at=clock_timestamp()
      where id=${f.context.sessionId}`;
    await expect(readOriginal()).rejects.toMatchObject({
      code: 'authorization_denied',
    });
  });

  it('opens and binds a DSH-family thread after cutover, independently of the Host generation', async (test) => {
    const f = await setup();
    const selection = {
      workspaceId: f.a.workspaceId,
      employeeInstanceId: f.a.employeeInstanceId,
    };
    const operationId = randomUUID();
    await expect(
      openDEntryAccountThread(f.context, selection, operationId, signal),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await openModelGate(test);
    await expect(
      findExistingDEntryAccountThread(f.context, selection),
    ).resolves.toBe(f.a.threadId);
    await isolated.db`update person_virtual_machines set verified_web_slot_capacity=20
      where vm_id=${f.initial.vmId}`;
    const blankEmployee = await createEmployeeInstance(f.context, {
      workspaceId: f.a.workspaceId,
      expectedOwnerId: f.initial.personId,
      requestId: randomUUID(),
      profile: { name: 'First conversation is explicit' },
    });
    const blank = { ...selection, employeeInstanceId: blankEmployee.id };
    await expect(
      findExistingDEntryAccountThread(f.context, blank),
    ).resolves.toBeNull();
    await expect(
      openDEntryAccountThread(f.context, blank, undefined, signal),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(
      await isolated.db`select id from allrice_chat_sessions
      where employee_instance_id=${blankEmployee.id}`,
    ).toEqual([]);
    const explicit = randomUUID();
    await expect(
      openDEntryAccountThread(f.context, blank, explicit, signal),
    ).resolves.toEqual({ ...blank, threadId: explicit });
    await expect(
      findExistingDEntryAccountThread(f.context, blank),
    ).resolves.toBe(explicit);
    const [first, retry] = await Promise.all([
      openDEntryAccountThread(f.context, selection, operationId, signal),
      openDEntryAccountThread(f.context, selection, operationId, signal),
    ]);
    expect(first).toEqual({ ...selection, threadId: operationId });
    expect(retry).toEqual(first);
    const directory = await readDEntryAccountDirectory(
      f.context,
      { ...selection, threadId: f.a.threadId },
      f.initial.vmId,
      signal,
    );
    expect(directory.roots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nativeSessionId: f.a.nativeSessionId,
          threadId: f.a.threadId,
        }),
        expect.objectContaining({
          nativeSessionId: f.b.nativeSessionId,
          threadId: f.b.threadId,
        }),
      ]),
    );
    expect(
      directory.roots.every((root) => root.personId === f.initial.personId),
    ).toBe(true);
    expect(JSON.stringify(directory.roots)).not.toContain(f.a.cwd);
    expect(
      directory.roots.some((root) => root.threadId === first.threadId),
    ).toBe(false);
    expect(
      await isolated.db`select execution_generation from allrice_chat_sessions
      where id=${first.threadId}`,
    ).toEqual([{ execution_generation: '4.0' }]);
    const authority = createEmployeeSessionAuthority(
      f.sessionNative,
      f.initial,
      true,
    );
    const target = {
      ...first,
      organizationId: f.initial.organizationId,
      personId: f.initial.personId,
      vmId: f.initial.vmId,
      nativeWorkspaceId: f.a.nativeWorkspaceId,
      cwd: f.a.cwd,
    };
    const binding = await authority.open(f.context, f.initial, target, signal);
    const selected = await readDEntryAccountDirectory(
      f.context,
      first,
      f.initial.vmId,
      signal,
    );
    expect(selected.roots).toContainEqual(
      expect.objectContaining({
        threadId: first.threadId,
        nativeSessionId: binding.nativeSessionId,
      }),
    );
    await expect(
      readDEntryAccountDirectory(f.context, first, randomUUID(), signal),
    ).rejects.toMatchObject({ code: 'not_found' });

    const root = await requireDEntryAccountSessionChangeRoot(
      f.context,
      first,
      f.initial,
    );
    expect(root.rootNativeSessionId).toBe(binding.nativeSessionId);
    await expect(
      requireDEntryAccountSessionChangeRoot(
        f.context,
        {
          ...first,
          employeeInstanceId: f.b.employeeInstanceId,
        },
        f.initial,
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    const entered = deferred();
    const complete = deferred();
    const rename = vi.fn(async () => {
      entered.resolve();
      await complete.promise;
      return { title: 'Renamed in native' };
    });
    const renaming = writeDEntryAccountSessionMetadata(
      f.context,
      first,
      f.initial,
      { title: 'Renamed in native' },
      signal,
      rename,
    );
    try {
      // Wait for native dispatch or propagate an unexpected pre-dispatch failure.
      await Promise.race([entered.promise, renaming]);
      await expect(
        isolated.db`select person_id from allrice_d_entry_account_hosts
          where person_id=${f.initial.personId} for update nowait`,
      ).resolves.toEqual([{ person_id: f.initial.personId }]);
      await expect(
        isolated.db`select title from allrice_chat_sessions where id=${first.threadId}
          for no key update nowait`,
      ).resolves.toHaveLength(1);
    } finally {
      complete.resolve();
      await renaming;
    }
    expect(rename).toHaveBeenCalledExactlyOnceWith(
      binding.nativeSessionId,
      expect.any(AbortSignal),
      expect.any(Function),
    );
    const sessionLocked = deferred();
    const releaseSessionLock = deferred();
    const lockedSession = isolated.db.begin(async (tx) => {
      await tx`select id from allrice_chat_sessions where id=${first.threadId} for no key update`;
      sessionLocked.resolve();
      await releaseSessionLock.promise;
    });
    try {
      await Promise.race([sessionLocked.promise, lockedSession]);
      const unexpectedWrite = vi.fn(async () => ({ title: 'Blocked' }));
      await expect(
        writeDEntryAccountSessionMetadata(
          f.context,
          first,
          f.initial,
          { title: 'Blocked' },
          signal,
          unexpectedWrite,
        ),
      ).rejects.toMatchObject({ code: '55P03' });
      expect(unexpectedWrite).not.toHaveBeenCalled();
    } finally {
      releaseSessionLock.resolve();
      await lockedSession;
    }

    const nativeReadStarted = deferred();
    const allowNativeReturn = deferred();
    let finished = false;
    const unexpectedAfterConflict = vi.fn();
    const loseProjection = writeDEntryAccountSessionMetadata(
      f.context,
      first,
      f.initial,
      { title: 'Unconfirmed projection' },
      signal,
      async (_id, _signal, beforeNativeWrite) => {
        nativeReadStarted.resolve();
        await allowNativeReturn.promise;
        await beforeNativeWrite();
        unexpectedAfterConflict();
        return { title: 'Unconfirmed projection' };
      },
    ).then(
      () => {
        finished = true;
        throw Error('Expected stale history projection');
      },
      (error: unknown) => {
        finished = true;
        return error;
      },
    );
    try {
      await Promise.race([nativeReadStarted.promise, loseProjection]);
      await isolated.db`update allrice_chat_sessions set title='Concurrent projection'
        where id=${first.threadId}`;
      expect(finished).toBe(false);
    } finally {
      allowNativeReturn.resolve();
      expect(await loseProjection).toMatchObject({
        message: 'D_ENTRY_ACCOUNT_METADATA_CONFLICT',
      });
    }
    expect(unexpectedAfterConflict).not.toHaveBeenCalled();
    expect(
      await isolated.db`select title from allrice_chat_sessions where id=${first.threadId}`,
    ).toEqual([{ title: 'Concurrent projection' }]);

    const acknowledged = vi.fn(async () => {
      const [row] =
        await isolated.db`select title from allrice_chat_sessions where id=${first.threadId}`;
      expect(row?.title).toBe('Reconciled original rename');
    });
    await expect(
      writeDEntryAccountSessionMetadata(
        f.context,
        first,
        f.initial,
        { archived: true },
        signal,
        async (_id, _active, beforeNativeWrite) => {
          await beforeNativeWrite();
          return {
            title: 'Reconciled original rename',
            prior: true,
            acknowledge: acknowledged,
          };
        },
      ),
    ).rejects.toMatchObject({ message: 'D_ENTRY_ACCOUNT_METADATA_CONFLICT' });
    expect(acknowledged).toHaveBeenCalledOnce();

    await writeDEntryAccountSessionMetadata(
      f.context,
      first,
      f.initial,
      { archived: true },
      signal,
      async () => ({ archived: true }),
    );
    const archived = await readDEntrySessionArchivePage(
      f.context,
      first.workspaceId,
      {
        archivedOnly: true,
        employeeInstanceId: first.employeeInstanceId,
      },
    );
    expect(archived.sessions).toEqual([
      expect.objectContaining({
        id: first.threadId,
        title: 'Reconciled original rename',
        archivedAt: expect.any(String),
      }),
    ]);
    const document = await readDEntryAccountDirectory(
      f.context,
      first,
      f.initial.vmId,
      signal,
      { allowArchivedAnchor: true },
    );
    expect(
      document.roots.some(({ threadId }) => threadId === first.threadId),
    ).toBe(false);
    await writeDEntryAccountSessionMetadata(
      f.context,
      first,
      f.initial,
      { archived: false },
      signal,
      async () => ({ archived: false }),
    );
    const restored = await readDEntrySessionArchivePage(
      f.context,
      first.workspaceId,
      {
        archivedOnly: true,
        employeeInstanceId: first.employeeInstanceId,
      },
    );
    expect(restored.sessions).toEqual([]);

    const prepared = await authority.prepareDispatch(
      f.context,
      f.initial,
      target,
      binding.nativeSessionId,
      signal,
    );
    const replacement = await f.takeover(true);
    expect(replacement.generation).not.toBe(f.initial.generation);
    expect(replacement.instanceId).toBe(f.initial.instanceId);
    expect(replacement.leaseEpoch).toBe(f.initial.leaseEpoch);
    const deliver = vi.fn(async () => 'native ACK');
    await expect(prepared.withInboxAuthority(deliver)).rejects.toThrow(
      'D_ENTRY_ACCOUNT_HOST_FENCE',
    );
    await expect(
      authority.dispatch(
        f.context,
        replacement,
        target,
        binding.nativeSessionId,
        signal,
        deliver,
      ),
    ).rejects.toThrow('D_ENTRY_ACCOUNT_HOST_FENCE');
    expect(deliver).not.toHaveBeenCalled();
    const current = createEmployeeSessionAuthority(
      f.sessionNative,
      replacement,
      true,
    );
    await expect(
      current.dispatch(
        f.context,
        replacement,
        target,
        binding.nativeSessionId,
        signal,
        deliver,
      ),
    ).resolves.toBe('native ACK');
    expect(deliver).toHaveBeenCalledOnce();
  });

  it.for(['notify', 'rescan'] as const)(
    'claims a new prompt after an empty idle scan through %s',
    { timeout: 15_000 },
    async (delivery, test) => {
      const f = await setup();
      await openModelGate(test);
      await f.queue.configureAccount(f.initial.personId, 1);
      const deny = async () => {
        throw new DataAccessError('authorization_denied');
      };
      const listened = deferred();
      const hints = vi.spyOn(database, 'withDatabaseShortReadProjection');
      const writer = vi.spyOn(f.hostStore, 'withWriter');
      if (delivery === 'rescan') vi.stubEnv('DATABASE_URL', undefined);
      const runtime = createAccountTaskRuntime({
        host: f.initial,
        lifetime: test.signal,
        store: f.hostStore,
        onTaskWake: (taskId) => {
          if (taskId === undefined) listened.resolve();
        },
        authorizePrompt: deny,
        businessProof: {
          assertSource: deny,
          assertBuiltinModule: deny,
          assertScheduleAdmission: deny,
        },
        ports: {
          sessionAuthority: f.sessionAuthority,
          sessionNative: f.sessionNative,
          recoveryAuthority: { withCurrent: deny },
          nativeInbox: { send: f.send, observe: f.observe, resume: f.resume },
        },
      });
      vi.stubEnv('DATABASE_URL', isolated.databaseUrl);
      try {
        if (delivery === 'notify') await listened.promise;
        await vi.waitFor(async () => {
          const reads = await Promise.allSettled(
            hints.mock.results.map(({ value }) => value),
          );
          expect(reads).toContainEqual({
            status: 'fulfilled',
            value: [
              expect.objectContaining({ recover: false, dispatch: false }),
            ],
          });
        });
        expect(writer).not.toHaveBeenCalled();
        const ticket = await f.prompt(f.a, randomUUID(), '整理今天的工作记录');
        await vi.waitFor(
          async () => {
            expect(await f.state(ticket.id)).toBe('running');
          },
          { timeout: delivery === 'notify' ? 4_500 : 8_000 },
        );
        expect(writer).toHaveBeenCalled();
        expect(f.send.mock.calls.map(([task]) => task.id)).toEqual([ticket.id]);
      } finally {
        await runtime.close();
        writer.mockRestore();
        hints.mockRestore();
      }
    },
  );

  it('uses A5 occurrence authority at schedule enqueue and again before the A4 native inbox write', async (test) => {
    const f = await setup();
    await openModelGate(test);
    const store = createDEntryAccountHostStore(isolated.db, undefined, {
      requireCutover: true,
    });
    const queue = createDEntryTaskQueue(isolated.db, store, {
      requireCutover: true,
    });
    await queue.configureAccount(f.initial.personId, 1);
    await f.prompt(f.a);
    const reserved = (await queue.reserve(f.initial))!;
    const armed = (await queue.arm(f.initial, reserved, 'dispatch'))!;
    const active = acceptance(armed);
    await queue.accepted(f.initial, armed, active);
    const trustedOccurrence = randomUUID();
    const withdrawnOccurrence = randomUUID();
    f.scheduled.set(trustedOccurrence, f.b.nativeSessionId);
    f.scheduled.set(withdrawnOccurrence, f.b.nativeSessionId);
    const deny = async () => {
      throw new DataAccessError('authorization_denied');
    };
    const freeze = randomUUID();
    const writerFenced = deferred();
    const withWriter = store.withWriter;
    const writer = vi
      .spyOn(store, 'withWriter')
      .mockImplementation(async (host, operation, assertCommit) => {
        try {
          return await withWriter(host, operation, assertCommit);
        } catch (error) {
          if (
            error instanceof Error &&
            error.message === 'D_ENTRY_ACCOUNT_HOST_FENCE'
          )
            writerFenced.resolve();
          throw error;
        }
      });
    writer.mockRejectedValueOnce(
      Object.assign(Error('temporary PostgreSQL disconnect'), {
        code: 'CONNECTION_CLOSED',
      }),
    );
    await isolated.db`update person_virtual_machines set lease_owner=${freeze},
      lease_expires_at=clock_timestamp()+interval '30 seconds'
      where person_id=${f.initial.personId}`;
    const runtime = createAccountTaskRuntime({
      host: f.initial,
      lifetime: signal,
      store,
      authorizePrompt: deny,
      businessProof: {
        assertSource: deny,
        assertBuiltinModule: deny,
        async assertScheduleAdmission(occurrence, binding) {
          if (f.scheduled.get(occurrence) !== binding.nativeSessionId)
            await deny();
        },
      },
      ports: {
        sessionAuthority: f.sessionAuthority,
        sessionNative: f.sessionNative,
        recoveryAuthority: { withCurrent: deny },
        nativeInbox: { send: f.send, observe: f.observe, resume: f.resume },
      },
    });
    const enqueue = (nativeSessionId: string, requestId: string) =>
      runtime.enqueueSchedule(
        nativeSessionId,
        { requestId, input: {} },
        signal,
      );
    try {
      await waitForPromptFact(writerFenced.promise, test.signal);
      const attempts = await Promise.allSettled(
        writer.mock.results.map(({ value }) => value),
      );
      expect(attempts).toContainEqual({
        status: 'rejected',
        reason: expect.objectContaining({ code: 'CONNECTION_CLOSED' }),
      });
      expect(attempts).toContainEqual({
        status: 'rejected',
        reason: expect.objectContaining({
          message: 'D_ENTRY_ACCOUNT_HOST_FENCE',
        }),
      });
      await isolated.db`update person_virtual_machines set lease_owner=null,
        lease_expires_at=null where person_id=${f.initial.personId} and lease_owner=${freeze}`;
      expect(runtime.revoked.aborted).toBe(false);
      await expect(
        enqueue(f.a.nativeSessionId, trustedOccurrence),
      ).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      const withdrawn = await enqueue(f.b.nativeSessionId, withdrawnOccurrence);
      const accepted = await enqueue(f.b.nativeSessionId, trustedOccurrence);
      await expect(
        enqueue(f.b.nativeSessionId, trustedOccurrence),
      ).resolves.toEqual(accepted);
      expect(await f.state(withdrawn.id)).toBe('queued');
      expect(await f.state(accepted.id)).toBe('queued');
      expect(f.send).not.toHaveBeenCalled();
      f.scheduled.delete(withdrawnOccurrence);
      await expect(
        queue.terminal(
          f.initial,
          armed,
          'succeeded',
          'fixture-terminal',
          active,
        ),
      ).resolves.toBe(true);

      await vi.waitFor(
        async () => {
          expect(await f.state(withdrawn.id)).toBe('failed');
          expect(await f.state(accepted.id)).toBe('running');
        },
        { timeout: 6000 },
      );
      expect(f.send.mock.calls.map(([task]) => task.id)).toEqual([accepted.id]);
      const [task] = f.send.mock.lastCall!;
      const receipt = (await f.send.mock.results[0]!.value) as ReturnType<
        typeof acceptance
      >;
      await expect(
        runtime.finish(task, {
          ...receipt,
          kind: 'succeeded',
          acceptance: receipt,
        }),
      ).resolves.toBe(true);
      expect(await f.state(accepted.id)).toBe('succeeded');
    } finally {
      writer.mockRestore();
      await runtime.close();
    }
  }, 30_000);
  async function openModelGate(
    test: TestContext,
    register = (release: () => Promise<void>) => test.onTestFinished(release),
  ) {
    test.signal.throwIfAborted();
    const { db } = isolated;
    const gateDb = database.createDedicatedDatabase(db, {
      max: 1,
      lockTimeoutMs: 500,
      statementTimeoutMs: 1500,
    });
    const gate = createDEntryCutoverGateStore(gateDb);
    const plan = {
      cutoverId: randomUUID(),
      generation: '41',
      fence: randomUUID(),
      plan: 'a'.repeat(64),
    };
    // A timed-out case must join its gate write before removing its row.
    register(async () => {
      await Promise.allSettled([opening]);
      try {
        await gateDb`delete from allrice_settings where scope_type='system'
          and key='d_entry_account_cutover' and value->>'cutoverId'=${plan.cutoverId}`;
      } finally {
        await gateDb.end({ timeout: 0 });
      }
    });
    const opening = (async () => {
      test.signal.throwIfAborted();
      await gate.freeze(plan);
      test.signal.throwIfAborted();
      const receipt = 'b'.repeat(64);
      await gate.openOnce(plan, receipt, async () => receipt);
    })();
    await opening;
    test.signal.throwIfAborted();
  }

  it('fences replay from a revoked sender preference between Guest readback and the native send', async (test) => {
    const f = await setup({ productionFence: true });
    await openModelGate(test);
    const { db } = isolated;
    const employee = await requireEmployeePanelsAccess(
      f.context,
      {
        workspaceId: f.a.workspaceId,
        employeeInstanceId: f.a.employeeInstanceId,
      },
      db,
    );
    await changeTeamTaskPlugin(
      f.context,
      employee,
      {
        operation: 'install',
        revision: 0,
        employeeIds: [f.a.employeeInstanceId],
      },
      test.signal,
      db,
    );
    const epoch = (await db.begin((tx) => readTeamTaskPluginGrant(tx, f.a)))!;
    const verified = readTeamTaskEmployeeVersion(f.a);
    const send = vi.fn();
    const transmit = (preference: number) =>
      db.begin(async (tx) => {
        await lockAccountTeamDelegationSender(
          tx,
          f.initial,
          f.a,
          { grantEpoch: epoch, preferenceRevision: 1 },
          preference,
        );
        send();
      });
    await transmit(verified);
    const entered = deferred();
    const release = deferred();
    const mutation = withTeamTaskEmployeeMutation(
      f.a,
      test.signal,
      async () => {
        entered.resolve();
        await release.promise;
      },
    );
    try {
      await entered.promise;
      await expect(transmit(verified)).rejects.toBeInstanceOf(
        TeamTaskPluginConflict,
      );
    } finally {
      release.resolve();
      await mutation;
    }
    await expect(transmit(verified)).rejects.toBeDefined();
    expect(send).toHaveBeenCalledOnce();
  }, 30_000);

  it('joins a failed account observer before retirement without releasing either native attempt', async (test) => {
    const f = await setup();
    await openModelGate(test);
    await f.queue.configureAccount(f.initial.personId, 2);
    const accepted: DEntryTaskClaim[] = [];
    for (const binding of [f.a, f.b]) {
      await f.prompt(binding);
      const reserved = (await f.queue.reserve(f.initial))!;
      const armed = (await f.queue.arm(f.initial, reserved, 'dispatch'))!;
      await f.queue.accepted(f.initial, armed, acceptance(armed));
      accepted.push(armed);
    }
    const entered = deferred();
    const joined = deferred();
    const forbidden = async () => {
      throw Error('unexpected native dispatch');
    };
    const runtime = createAccountTaskRuntime({
      host: f.initial,
      lifetime: signal,
      store: f.hostStore,
      authorizePrompt: forbidden,
      businessProof: {
        assertSource: forbidden,
        assertBuiltinModule: forbidden,
        assertScheduleAdmission: forbidden,
      },
      ports: {
        sessionAuthority: f.sessionAuthority,
        sessionNative: f.sessionNative,
        recoveryAuthority: { withCurrent: forbidden },
        nativeInbox: {
          send: forbidden,
          resume: forbidden,
          async observe(task) {
            if (task.nativeSessionId === f.a.nativeSessionId)
              return {
                ...witness(task),
                attemptId: randomUUID(),
                kind: 'failed',
                acceptance: acceptance(task),
              };
            entered.resolve();
            await joined.promise;
            return { kind: 'unknown' };
          },
        },
      },
    });
    try {
      await entered.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(runtime.revoked.aborted).toBe(false);
      joined.resolve();
      await expect(runtime.done).rejects.toThrow(
        'D_ENTRY_TASK_RECEIPT_MISMATCH',
      );
      expect(runtime.revoked.reason).toMatchObject({
        message: 'D_ENTRY_TASK_RECEIPT_MISMATCH',
      });
      await expect(runtime.close()).resolves.toBeUndefined();
      expect(await Promise.all(accepted.map(({ id }) => f.state(id)))).toEqual([
        'running',
        'running',
      ]);
    } finally {
      joined.resolve();
      await Promise.allSettled([runtime.close()]);
    }
  });

  it('locks the current employee model grant through the first upstream write', async (test) => {
    const f = await setup();
    await openModelGate(test);
    const db = isolated.db;
    const {
      configuration: { connectionId },
    } = await readPlatformModelSettings(db);
    await db`update allrice_model_connections set status='ready' where id=${connectionId}`;
    const chosen = {
      provider: 'openai-codex',
      model: 'gpt-6.1-sol',
      reasoningEffort: 'high',
    };
    const scopes = await readDEntryAccountModelPool(f.a, db);
    expect(scopes.some(({ model }) => model === chosen.model)).toBe(true);
    const entered = deferred();
    const finish = deferred();
    const send = vi.fn(async () => {
      entered.resolve();
      await finish.promise;
    });
    const route = {
      connectionId,
      model: chosen.model,
      reasoningEffort: chosen.reasoningEffort,
    };
    const wire = withDEntryAccountModelPoolDispatch(f.a, route, signal, send);
    const ready = await Promise.race([
      entered.promise.then(() => true),
      wire.then(() => false),
    ]);
    expect(ready).toBe(true);
    try {
      await expect(
        db.begin(async (tx) => {
          await tx`set local lock_timeout = '100ms'`;
          await tx`update allrice_model_catalog_entries set enabled=false where model=${chosen.model}`;
        }),
      ).rejects.toMatchObject({ code: '55P03' });
    } finally {
      finish.resolve();
      await wire;
    }
    await db`update allrice_model_catalog_entries set enabled=false where model=${chosen.model}`;
    try {
      await expect(
        withDEntryAccountModelPoolDispatch(f.a, route, signal, send),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      await db`update allrice_model_catalog_entries set enabled=true where model=${chosen.model}`;
    }
  });

  it('retains the Goal, prompt and schedule login rules when migration 0272 adds delegation', async () => {
    const f = await setup();
    const task = await f.prompt(f.a);
    const { db } = isolated;
    await db.begin(async (tx) => {
      for (const source of ['prompt', 'goal', 'delegation']) {
        await expect(tx`update allrice_d_entry_task_queue set source=${source}
          where id=${task.id} returning source`).resolves.toEqual([{ source }]);
        await expect(
          tx.savepoint(async (probe) => {
            await probe`update allrice_d_entry_task_queue set login_session_id=null where id=${task.id}`;
          }),
        ).rejects.toMatchObject({ code: '23514' });
      }
      await expect(tx`update allrice_d_entry_task_queue
        set source='schedule',login_session_id=null where id=${task.id} returning source`).resolves.toEqual(
        [{ source: 'schedule' }],
      );
      await expect(
        tx.savepoint(async (probe) => {
          await probe`update allrice_d_entry_task_queue set login_session_id=${f.context.sessionId} where id=${task.id}`;
        }),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        tx.savepoint(async (probe) => {
          await probe`update allrice_d_entry_task_queue set source='unrecognized' where id=${task.id}`;
        }),
      ).rejects.toMatchObject({ code: '23514' });
    });
  });

  const delegationRecoveryCases = [
    'terminal',
    'pending',
    'uncertain',
    'lost-resume',
    'read-retry',
    'rejected-write-retry',
    'rejected-commit-retry',
    'preflight-retry',
    'before-offer-retry',
    'abort-before-offer',
    'abort-before-offer-write-retry',
    'arm-commit-retry',
  ] as const;

  const teamReturnRecoveryCases = [
    'switch-changed',
    'login-revoked',
    'lead-archived',
    'second-host-takeover',
  ] as const;

  it.for(teamReturnRecoveryCases)(
    'coalesces team deliveries and recovers the pending return after %s',
    { timeout: 25_000 },
    (revocation, test) =>
      verifyTeamReturnRevocation(
        revocation,
        () => openModelGate(test),
        test.signal,
      ),
  );

  it(
    'keeps Team return model dispatch independent and rejects revoked disclosure through the gateway',
    (test) =>
      joinTestWork(test, (active, openGate) =>
        verifyTeamReturnRevocation('switch-changed', openGate, active, true),
      ),
    25_000,
  );

  async function verifyTeamReturnRevocation(
    revocation: (typeof teamReturnRecoveryCases)[number],
    openGate: () => Promise<void>,
    signal: AbortSignal,
    verifyModelWrite = false,
  ) {
    const f = await setup({ thirdEmployee: 'Queue C' });
    await openGate();
    const { db } = isolated;
    const host = f.initial;
    const queue = createDEntryTaskQueue(db, f.hostStore);
    const colleagueC = f.c!;
    const admit = async (id: string) => {
      const reserved = (await queue.reserve(host))!;
      expect(reserved.id).toBe(id);
      const armed = (await queue.arm(host, reserved, 'dispatch'))!;
      const receipt = acceptance(armed);
      expect(await queue.accepted(host, armed, receipt)).toBe(true);
      return {
        async settle(outcome: 'succeeded' | 'failed') {
          await db`update allrice_runs set state=${outcome} where id=${id}`;
          expect(
            await queue.terminal(
              host,
              armed,
              outcome,
              receipt.receiptId,
              receipt,
            ),
          ).toBe(true);
        },
      };
    };
    const lead = await f.prompt(f.a);
    const leadTurn = await admit(lead.id);
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
    values (${lead.id},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
    await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
    values (${lead.id},${db.json({
      employee: { session: f.a, rootNativeSessionId: f.a.nativeSessionId },
      source: { kind: 'human', loginSessionId: f.context.sessionId },
    })})`;
    const employee = await requireEmployeePanelsAccess(
      f.context,
      {
        workspaceId: f.a.workspaceId,
        employeeInstanceId: f.a.employeeInstanceId,
      },
      db,
    );
    const plugin = await changeTeamTaskPlugin(
      f.context,
      employee,
      {
        operation: 'install',
        revision: 0,
        employeeIds: [f.a.employeeInstanceId],
      },
      signal,
      db,
    );
    const grant = await db.begin((tx) => readTeamTaskPluginGrant(tx, f.a));
    if (!grant) throw Error('Fixture missing Team Task grant');
    async function delegate(
      receiver: DEntryEmployeeSessionBinding,
      instructions: string,
    ) {
      const issuer = {
        runId: lead.id,
        nativeSessionId: f.a.nativeSessionId,
        callId: randomUUID(),
      };
      const { requestId, operationId } = dEntryDelegationDeliveryIds(
        lead.id,
        receiver.employeeInstanceId,
        instructions,
      );
      const target = await openDEntryAccountThread(
        f.context,
        {
          workspaceId: receiver.workspaceId,
          employeeInstanceId: receiver.employeeInstanceId,
        },
        operationId,
        signal,
        async () => {},
      );
      const root = await f.sessionAuthority.open(
        f.context,
        host,
        { ...receiver, threadId: target.threadId },
        signal,
      );
      const delivery = await queue.enqueueDelegation(
        host,
        root,
        {
          requestId,
          input: {
            delegation: issuer,
            teamReturnAuthorization: {
              grantEpoch: grant!,
              preferenceRevision: 1,
            },
            request: { content: [{ type: 'text', text: instructions }] },
          },
        },
        signal,
      );
      const turn = await admit(delivery.id);
      const source = {
        kind: 'delegation',
        loginSessionId: f.context.sessionId,
        executionId: delivery.id,
        issuer,
      } as const;
      await withDEntryBusinessAuthority(
        { address: root, host, source },
        signal,
        async (scope, tx) => {
          expect(scope.memoryScope.instanceId).toBe(
            receiver.employeeInstanceId,
          );
          await tx`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
        values (${delivery.id},${host.organizationId},${root.workspaceId},${host.personId},'running',${tx.json(
          {
            generation: '4.0',
            employeeInstanceId: root.employeeInstanceId,
            threadId: root.threadId,
            vmId: root.vmId,
            rootSessionId: root.nativeSessionId,
          },
        )})`;
          await recordDEntryBusinessRunOrigin(tx, scope, delivery.id, source);
        },
      );
      return { id: delivery.id, root, turn };
    }
    const b = await delegate(f.b, '请提供第一项数字');
    const c = await delegate(colleagueC, '请提供第二项数字');
    if (revocation === 'switch-changed') {
      await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${b.root.threadId}`;
      for (const options of [
        { archivedOnly: true },
        { includeArchived: true },
      ]) {
        const archived = await readDEntrySessionArchivePage(
          f.context,
          b.root.workspaceId,
          {
            ...options,
          },
        );
        expect(archived.sessions.map(({ id }) => id)).toContain(
          b.root.threadId,
        );
        expect(archived.sessions.map(({ id }) => id)).not.toContain(
          c.root.threadId,
        );
      }
      await db`update allrice_chat_sessions set archived_at=null where id=${b.root.threadId}`;
    }
    expect((await queue.readActiveAttempts(host)).map(({ id }) => id)).toEqual([
      lead.id,
      b.id,
      c.id,
    ]);
    const publish = vi.fn((_board, _ordinary, assertLive: () => void) =>
      assertLive(),
    );
    const board = await readDEntryDelegationTeam(
      f.context,
      host,
      b.root.threadId,
      signal,
      { write: publish },
    );
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      board,
      new Set(),
      expect.any(Function),
    );
    expect(board).toMatchObject({
      lead: { employeeName: 'Queue A', threadId: f.a.threadId },
      leadRunning: true,
      tasks: [
        {
          employeeName: 'Queue C',
          state: 'running',
          threadId: c.root.threadId,
        },
        {
          employeeName: 'Queue B',
          state: 'running',
          threadId: b.root.threadId,
        },
      ],
    });
    const directory = await readDEntryAccountDirectory(
      f.context,
      {
        workspaceId: f.a.workspaceId,
        employeeInstanceId: f.a.employeeInstanceId,
        threadId: f.a.threadId,
      },
      host.vmId,
      signal,
    );
    expect(directory.workspace.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: b.root.threadId, teamSession: true }),
        expect.objectContaining({ id: c.root.threadId, teamSession: true }),
      ]),
    );
    expect(
      await findExistingDEntryAccountThread(f.context, {
        workspaceId: f.b.workspaceId,
        employeeInstanceId: f.b.employeeInstanceId,
      }),
    ).toBe(f.b.threadId);

    await c.turn.settle('failed');
    expect(await readDEntryTeamReturns(db, host)).toEqual([]);
    await leadTurn.settle('failed');
    expect(await readDEntryTeamReturns(db, host)).toEqual([]);
    await b.turn.settle('succeeded');
    const pending = await readDEntryTeamReturns(db, host);
    expect(pending).toEqual([
      expect.objectContaining({
        runId: lead.id,
        threadId: f.a.threadId,
        loginSessionId: f.context.sessionId,
        members: [
          expect.objectContaining({ id: b.id, state: 'succeeded' }),
          expect.objectContaining({ id: c.id, state: 'failed' }),
        ],
      }),
    ]);
    const delivery = pending[0]!;
    expect(await queue.readHostActivity(host)).toMatchObject({
      queued: 1,
      active: 0,
    });
    const aAssignment = f.a.employeeInstanceId;
    await db`update allrice_employee_assignments set active=false
    where id=(select assignment_id from allrice_employee_instances where id=${aAssignment})`;
    try {
      expect(await queue.readHostActivity(host)).toMatchObject({ queued: 0 });
    } finally {
      await db`update allrice_employee_assignments set active=true
      where id=(select assignment_id from allrice_employee_instances where id=${aAssignment})`;
    }
    const report =
      teamReturnInstruction +
      '\n' +
      JSON.stringify({
        originatingRunId: lead.id,
        reports: [
          {
            delegationId: b.id,
            employee: '小蓝哥',
            status: 'succeeded',
            task: '独立报数',
            result: '14',
          },
          {
            delegationId: c.id,
            employee: '小红妹',
            status: 'failed',
            task: '独立报数',
            result: 'C private detail',
          },
        ],
      });
    const returnToLead = (epoch: string, enabled = true) =>
      queue.enqueueTeamReturn(
        host,
        delivery,
        report,
        epoch,
        [b.id, c.id],
        async () => enabled,
        signal,
      );
    if (revocation === 'switch-changed') {
      async function expectHostUnlocked(
        lockRow: (tx: EmployeeInboxTransaction) => Promise<unknown>,
        operation: () => Promise<unknown>,
      ) {
        await db.begin(async (tx) => {
          await lockRow(tx);
          const [backend] = await tx<
            { pid: number }[]
          >`select pg_backend_pid() as pid`;
          const pending = operation().catch((error: unknown) => error);
          try {
            await vi.waitFor(
              async () => {
                const [blocked] = await db`select pid from pg_stat_activity
                where ${backend!.pid} = any(pg_blocking_pids(pid))`;
                expect(blocked).toBeDefined();
              },
              { timeout: 450, interval: 10 },
            );
            await db.begin(async (pty) => {
              const [locked] =
                await pty`select generation from allrice_d_entry_account_hosts
                where person_id=${host.personId} for update nowait`;
              expect(locked?.generation).toBe(host.generation);
            });
          } finally {
            expect(await pending).toMatchObject({ code: '55P03' });
          }
        });
      }
      await expectHostUnlocked(
        async (tx) =>
          tx`select id from allrice_chat_sessions where id=${c.root.threadId} for update`,
        () => returnToLead(grant),
      );
      await db.begin(async (tx) => {
        await tx`select id from allrice_d_entry_task_queue where id=${lead.id} for update`;
        await expect(
          waitForPromptFact(
            queue.dismissTeamReturn(host, lead.id, signal),
            AbortSignal.timeout(450),
          ),
        ).rejects.toMatchObject({ code: '55P03' });
        await db.begin(async (pty) => {
          const [unlocked] =
            await pty`select generation from allrice_d_entry_account_hosts
            where person_id=${host.personId} for update nowait`;
          expect(unlocked?.generation).toBe(host.generation);
        });
      });
    }
    await expect(returnToLead(randomUUID())).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await expect(returnToLead(grant, false)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${b.root.threadId}`;
    await expect(returnToLead(grant)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await db`update allrice_chat_sessions set archived_at=null where id=${b.root.threadId}`;
    const [first, replay] = await Promise.all([
      returnToLead(grant),
      returnToLead(grant),
    ]);
    expect(replay.id).toBe(first.id);
    expect(await readDEntryTeamReturns(db, host)).toEqual([]);
    const ticket = (await queue.reserve(host))!;
    expect(ticket.id).toBe(first.id);
    const recheck = async (revision: number) => {
      const verified = await prepareAccountTeamReturnPreference(
        f.a,
        ticket,
        signal,
        async () => ({ enabled: true, revision }),
      );
      return db.begin((tx) =>
        assertAccountTeamReturn(tx, host, f.a, ticket, signal, verified),
      );
    };
    await recheck(1);
    await expect(recheck(3)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    // Defense-in-depth: even a tampered snapshot inside tx is still rejected without Guest RPC.
    await expect(
      db.begin((tx) =>
        assertAccountTeamReturn(tx, host, f.a, ticket, signal, {
          snapshot: { enabled: true, revision: 3 },
          mutationVersion: readTeamTaskEmployeeVersion(f.a),
        }),
      ),
    ).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    const freeze = () => db`insert into allrice_d_entry_a2_revocation_freezes
    (organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
    values (${host.organizationId},'instance',${c.root.workspaceId},${c.root.employeeInstanceId},1,
      clock_timestamp()+interval '1 minute')`;
    const thaw = () => db`delete from allrice_d_entry_a2_revocation_freezes
    where organization_id=${host.organizationId} and scope_kind='instance'
      and workspace_id=${c.root.workspaceId} and subject_id=${c.root.employeeInstanceId}`;
    await db.begin(async (tx) => {
      await lockTeamTaskEmployee(tx, f.a, true);
      await expect(recheck(1)).rejects.toBeInstanceOf(NativePromptReprepare);
    });
    await recheck(1);
    await freeze();
    await expect(recheck(1)).rejects.toBeInstanceOf(DEntryA2WriteFrozenError);
    await thaw();
    await db`update allrice_employee_assignments set active=false
    where id=(select assignment_id from allrice_employee_instances where id=${c.root.employeeInstanceId})`;
    await expect(recheck(1)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    expect(
      (
        await readDEntryDelegationTeam(f.context, host, f.a.threadId, signal)
      ).tasks.map(({ id }) => id),
    ).toEqual([b.id]);
    expect(ticket).toMatchObject({
      id: first.id,
      source: 'delegation',
      nativeSessionId: f.a.nativeSessionId,
      loginSessionId: f.context.sessionId,
    });

    const dispatched = (await queue.arm(host, ticket, 'dispatch'))!;
    const prepare = () =>
      prepareAccountTeamReturn(
        (use) =>
          db
            .begin(async (tx) => ({ prepared: await use(signal, tx) }))
            .then(({ prepared }) => prepared),
        host,
        f.a,
        dispatched,
        async () => ({
          enabled: true,
          revision: 1,
        }),
      );
    await db`update allrice_employee_assignments set active=true
      where id=(select assignment_id from allrice_employee_instances where id=${c.root.employeeInstanceId})`;
    const preparedBeforeRevocation = await prepare();
    await db`update allrice_employee_assignments set active=false
      where id=(select assignment_id from allrice_employee_instances where id=${c.root.employeeInstanceId})`;
    await expect(
      db.begin((tx) => preparedBeforeRevocation!.assertBeforeOffer(tx, signal)),
    ).rejects.toBeInstanceOf(NativePromptReprepare);
    const redacted = await prepare();
    expect(redacted!.text).toBe(teamReturnInstruction);
    const [sealed] = await db<{ input: typeof dispatched.input }[]>`
      select input from allrice_d_entry_task_queue where id=${dispatched.id}`;
    const modelText = readAccountTeamReturnModelText({
      ...dispatched,
      input: sealed!.input,
    });
    expect(modelText).toContain(
      '小蓝哥 · 已完成\n> 任务：独立报数\n> 结果：14\n\n一项委派结果暂不可查看。',
    );
    expect(modelText).not.toMatch(/小红妹|C private detail/);
    expect(modelText).not.toContain(lead.id);
    await expect(
      db.begin(async (tx) => {
        await redacted!.assertBeforeOffer(tx, signal);
        throw Error('receipt transaction interrupted after the native offer');
      }),
    ).rejects.toThrow('receipt transaction interrupted');
    expect(
      await db`select input->'teamReturnDisclosedMemberIds' as disclosed
    from allrice_d_entry_task_queue where id=${first.id}`,
    ).toEqual([{ disclosed: [b.id] }]);
    const offered = acceptance(dispatched);
    const received = { ...offered, receiptId: offered.messageId };
    expect(await queue.accepted(host, dispatched, received)).toBe(true);
    if (verifyModelWrite) {
      // The original A1 preset remains fixed when a user edits employee
      // details. The new model admission reads the current deployment.
      await db`update allrice_employee_instances set revision=revision+1
        where id=${f.a.employeeInstanceId}`;
      // A cold return preference may take longer than the writer deadline.
      // Other employees still send, and the locked response sees any toggle
      // committed after the pre-read instead of using its old value.
      let currentRevision = 1;
      let stall: (() => Promise<void>) | undefined;
      const preference = Object.assign(
        vi.fn(async () => {
          const revision = currentRevision;
          await stall?.();
          return { enabled: true, revision };
        }),
        {
          checkReady: vi.fn(async () => ({
            enabled: true,
            revision: currentRevision,
          })),
        },
      );
      const model = await modelInbox(f, f.a, {
        readTeamReturnPreference: preference,
        accepted: { receipt: received, requestId: dispatched.requestId },
        active: signal,
      });
      const returnRun = model.admission.execution.runId;
      const pool = database.createDedicatedDatabase(db, {
        max: 1,
        lockTimeoutMs: 500,
        statementTimeoutMs: 1500,
      });
      const getDatabase = vi.mocked(database.getDatabase);
      const response = vi.fn(async () => {});
      const gateway = await openModelInboxGateway(model, response);
      const proofs = createPostgresShortReadPool(pool.options, {
        max: 4,
        retain: true,
      });
      const shortRead: NonNullable<typeof pool.shortRead> = (
        active,
        read,
        options,
      ) => proofs.read(active, read, undefined, options);
      Object.assign(pool, { shortRead });
      const sendReturn = async (
        block: () => Promise<void>,
        active: AbortSignal,
        revoked = false,
      ) => {
        stall = block;
        return gateway.run(revoked, active);
      };
      try {
        const foreign = await setup();
        const withPeers = await independentFirstWrites(
          f,
          foreign,
          pool,
          signal,
        );
        signal.throwIfAborted();
        getDatabase.mockReturnValue(pool);
        await withPeers((write) =>
          whileGuestIsSlow(
            signal,
            async (block, active) => {
              expect(await sendReturn(block, active)).toContainEqual(
                expect.objectContaining({ type: 'text-delta' }),
              );
            },
            write,
          ),
        );
        expect(preference).toHaveBeenCalled();
        const lastReady = preference.checkReady.mock.calls.length;
        expect(lastReady).toBeGreaterThanOrEqual(2);
        expect(response).toHaveBeenCalledOnce();
        const delivered = gateway.body.length;
        expect(delivered).toBeGreaterThan(0);
        await whileGuestIsSlow(
          signal,
          async (block, active) => {
            await sendReturn(block, active, true);
          },
          (active) =>
            withTeamTaskEmployeeMutation(f.a, active, async () => {
              currentRevision += 1;
            }),
        );
        expect(preference.checkReady.mock.calls.length).toBeGreaterThan(
          lastReady,
        );
        expect(response).toHaveBeenCalledOnce();
        expect(gateway.body).toHaveLength(delivered);
        currentRevision = 1;
        stall = undefined;
        // Unfenced Guest fails closed before opening PG tx with ZERO in-tx readNativeAttemptFor RPCs.
        model.pin.mockImplementationOnce(
          async (_address, _proof, _active, send) => send(),
        );
        const read = model.follow.getMockImplementation()!;
        model.follow.mockImplementation((...args) =>
          args[5] ? Promise.resolve(null) : read(...args),
        );
        await gateway.run(true, signal);
        expect(model.follow.mock.calls.some((args) => args[5])).toBe(false);
        expect(gateway.body).toHaveLength(delivered);
        await db`update allrice_runs set state='canceled' where id=${returnRun}`;
        await expect(
          model.admission.withTeamReturnDelivery!(signal, response),
        ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
        expect(response).toHaveBeenCalledOnce();
      } finally {
        try {
          await gateway.close();
        } finally {
          getDatabase.mockReturnValue(db);
          try {
            await proofs.close();
          } finally {
            await pool.end({ timeout: 0 });
          }
        }
      }
      return;
    }

    if (revocation === 'switch-changed') {
      const history = {
        runId: lead.id,
        preferenceRevision: 1,
        memberIds: [b.id],
      };
      const replay = (memberIds = history.memberIds) =>
        db.begin((tx) =>
          assertHistoricalAccountTeamReturn(
            tx,
            host,
            f.a,
            grant,
            { ...history, memberIds },
            signal,
          ),
        );
      expect((await replay()).deadline).toBeGreaterThan(performance.now());
      await expect(replay([])).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      const [login] = await db<{ expiresAt: Date }[]>`
        select expires_at as "expiresAt" from allrice_sessions where id=${f.context.sessionId!}`;
      await db`update allrice_sessions set expires_at=clock_timestamp()+interval '1 second'
        where id=${f.context.sessionId!}`;
      const stagedWrite = vi.fn();
      try {
        await expect(
          db.begin(async (tx) => {
            await tx`set local transaction_timeout = '5s'`;
            const assertCurrent = await lockAccountTeamHistory(
              tx,
              host,
              f.a,
              grant,
              { returns: [history] },
              signal,
              { transactionLoginId: f.context.sessionId! },
            );
            assertCurrent();
            const [timeout] = await tx<{ milliseconds: number }[]>`
              select setting::int as milliseconds from pg_settings
              where name='transaction_timeout'`;
            expect(timeout?.milliseconds).toBeGreaterThan(0);
            expect(timeout?.milliseconds).toBeLessThanOrEqual(1_000);
            await tx`update allrice_d_entry_task_queue
              set input=input || '{"fixtureDeadlineWrite":true}'::jsonb where id=${first.id}`;
            stagedWrite();
            await tx`select pg_sleep(1.2)`;
          }),
        ).rejects.toSatisfy(
          (error: unknown) =>
            error instanceof Error &&
            'code' in error &&
            (error.code === '25P04' || error.code === 'CONNECTION_CLOSED'),
        );
        expect(stagedWrite).toHaveBeenCalledOnce();
        expect(
          await db`select input ? 'fixtureDeadlineWrite' as written
            from allrice_d_entry_task_queue where id=${first.id}`,
        ).toEqual([{ written: false }]);
      } finally {
        await db`update allrice_sessions set expires_at=${login!.expiresAt}
          where id=${f.context.sessionId!}`;
      }
      await db`update allrice_sessions set revoked_at=clock_timestamp()
        where id=${f.context.sessionId!}`;
      try {
        await expect(replay()).rejects.toMatchObject({
          code: 'authorization_denied',
        });
      } finally {
        await db`update allrice_sessions set revoked_at=null
          where id=${f.context.sessionId!}`;
      }
      await expect(replay([b.id, c.id])).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await db`update allrice_chat_sessions set archived_at=clock_timestamp()
        where id=${b.root.threadId}`;
      try {
        await expect(replay()).rejects.toMatchObject({
          code: 'authorization_denied',
        });
      } finally {
        await db`update allrice_chat_sessions set archived_at=null
          where id=${b.root.threadId}`;
      }
    }
    if (revocation === 'login-revoked') await revokeSession(f.login.token);
    if (revocation === 'lead-archived')
      await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${f.a.threadId}`;
    let successor = await f.takeover(true);
    const [candidate] = await f.hostStore.readRecoveryCandidates(successor);
    expect(candidate?.executionId).toBe(first.id);
    await expect(
      readAccountRecoveryPrompt(f.a, candidate!, signal),
    ).resolves.toEqual({ requestId: ticket.requestId, teamReturn: true });
    await f.hostStore.recordRecovery(successor, candidate!, {
      state: 'resume-native',
      cursor: received.cursor,
    });
    const checkpointId = 'a'.repeat(64);
    let cancelled = false;
    f.observe.mockImplementation(async (task) =>
      cancelled
        ? {
            ...witness(task),
            receiptId: received.receiptId,
            kind: 'failed',
            acceptance: received,
          }
        : {
            ...witness(task),
            kind: 'delegation-pending',
            receiptId: received.messageId,
            checkpointId,
          },
    );
    let preferenceRevision = 1;
    const readPreference = vi.fn(async () => ({
      enabled: true,
      revision: preferenceRevision,
    }));
    const discard: NonNullable<
      DEntryTaskNativeInbox['discardRevokedDelegation']
    > = async (task, checkpoint) => {
      expect(checkpoint.checkpointId).toBe(checkpointId);
      expect(checkpoint.source.messageId).toBe(received.messageId);
      return {
        ...witness(task),
        receiptId: received.receiptId,
        kind: 'failed',
        acceptance: received,
      };
    };
    const removePending = vi.fn(discard).mockImplementationOnce(async () => {
      cancelled = revocation === 'login-revoked';
      throw new PersonVmError('RUNTIME_NOT_READY');
    });
    if (revocation === 'second-host-takeover') {
      const adopted = await queue.recoverNext(successor);
      if (adopted?.kind !== 'reconcile') throw Error('Missing first recovery');
      expect(
        await queue.arm(successor, adopted.task, 'resume', {
          checkpointId,
          source: {
            ...dispatched.attempt!,
            receiptId: received.receiptId,
            messageId: received.messageId,
            cursor: received.cursor,
          },
          evidenceId: received.receiptId,
        }),
      ).toBeTruthy();
      successor = await f.takeover(true);
      const [interrupted] = await f.hostStore.readRecoveryCandidates(successor);
      expect(interrupted).toMatchObject({
        stage: 'dispatching',
        executionId: first.id,
      });
      await f.hostStore.recordRecovery(successor, interrupted!, {
        state: 'needs-reconciliation',
      });
      f.resume.mockImplementationOnce(async (task) => ({
        ...witness(task),
        kind: 'accepted',
        receiptId: received.receiptId,
        messageId: received.messageId,
        cursor: received.cursor,
      }));
    } else {
      f.observe.mockResolvedValueOnce({
        ...received,
        kind: 'checkpoint',
        checkpointId,
        acceptance: received,
      });
    }
    const worker = f.worker(
      successor,
      undefined,
      undefined,
      undefined,
      queue,
      createAccountRecoveryAuthority(f.hostStore, readPreference),
      removePending,
    );
    if (revocation === 'second-host-takeover') {
      await worker.recoverOne(signal);
      expect(f.resume).toHaveBeenCalledOnce();
      expect(removePending).not.toHaveBeenCalled();
      f.observe.mockImplementationOnce(async (task) => ({
        ...witness(task),
        kind: 'succeeded',
        receiptId: received.receiptId,
        acceptance: received,
      }));
      await worker.observeRunning(signal);
      expect(await f.state(first.id)).toBe('succeeded');
      return;
    }
    if (revocation === 'switch-changed') {
      // B was actually disclosed. A pending A2 freeze of B must hold the
      // report for another check without trying to erase it.
      await db`insert into allrice_d_entry_a2_revocation_freezes
      (organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
      values (${host.organizationId},'instance',${b.root.workspaceId},${b.root.employeeInstanceId},1,
        clock_timestamp()+interval '1 minute')`;
      await worker.recoverOne(signal);
      expect(readPreference).toHaveBeenCalledOnce();
      expect(await f.state(first.id)).toBe('uncertain');
      expect(removePending).not.toHaveBeenCalled();
      await db`delete from allrice_d_entry_a2_revocation_freezes
      where organization_id=${host.organizationId} and subject_id=${b.root.employeeInstanceId}`;
      preferenceRevision = 3;
      await worker.observeRunning(signal);
    } else {
      await worker.recoverOne(signal);
      expect(readPreference).not.toHaveBeenCalled();
    }
    expect(await f.state(first.id)).toBe('uncertain');
    expect(removePending).toHaveBeenCalledOnce();
    // A new dispatcher has no in-memory proof from the failed removal.
    await f
      .worker(
        successor,
        undefined,
        undefined,
        undefined,
        queue,
        createAccountRecoveryAuthority(f.hostStore, readPreference),
        removePending,
      )
      .observeRunning(signal);
    expect(removePending).toHaveBeenCalledTimes(cancelled ? 1 : 2);
    expect(f.resume).not.toHaveBeenCalled();
    expect(await f.state(first.id)).toBe('failed');
    expect(await queue.readHostActivity(successor)).toMatchObject({
      active: 0,
      uncertain: 0,
    });
    const login = await createSession(host.personId);
    const current = { ...f.context, sessionId: login.id };
    const nextPrompt = await queue.enqueuePrompt(
      current,
      revocation === 'lead-archived' ? f.b : f.a,
      { requestId: randomUUID(), input: { text: 'next prompt' } },
      signal,
    );
    expect(await queue.reserve(successor)).toMatchObject({
      id: nextPrompt.id,
      source: 'prompt',
    });
    await changeTeamTaskPlugin(
      current,
      employee,
      { operation: 'uninstall', revision: plugin.revision },
      signal,
      db,
    );
    await expect(
      queue.enqueueTeamReturn(
        successor,
        delivery,
        report,
        grant,
        [b.id, c.id],
        async () => true,
        signal,
      ),
    ).rejects.toMatchObject({
      code: 'authorization_denied',
    });
  }

  async function verifyDelegationRecovery(
    recovery: (typeof delegationRecoveryCases)[number],
    test: TestContext,
  ) {
    const pending =
      recovery === 'pending' ||
      recovery === 'lost-resume' ||
      recovery === 'read-retry' ||
      recovery === 'preflight-retry' ||
      recovery === 'before-offer-retry' ||
      recovery === 'abort-before-offer' ||
      recovery === 'abort-before-offer-write-retry' ||
      recovery === 'arm-commit-retry';
    const f = await setup(
      recovery === 'terminal' ? { thirdEmployee: 'Queue C' } : {},
    );
    await openModelGate(test);
    const { db } = isolated;
    const queue = createDEntryTaskQueue(db, f.hostStore);
    await queue.configureAccount(f.initial.personId, 1);
    const a = await f.prompt(f.a);
    const admit = async () => {
      const reserved = (await queue.reserve(f.initial))!;
      const armed = (await queue.arm(f.initial, reserved, 'dispatch'))!;
      const observed = acceptance(armed);
      expect(await queue.accepted(f.initial, armed, observed)).toBe(true);
      return { armed, observed };
    };
    const parent = await admit();
    expect(parent.armed.id).toBe(a.id);
    const issuer = {
      runId: a.id,
      nativeSessionId: f.a.nativeSessionId,
      callId: randomUUID(),
    };
    const instructions = '独立处理第一项';
    const ids = dEntryDelegationDeliveryIds(
      issuer.runId,
      f.b.employeeInstanceId,
      instructions,
    );
    const submit = {
      requestId: ids.requestId,
      input: { delegation: issuer, request: { content: [] } },
    };
    // A queue receipt alone cannot authorize a tool invocation.
    await expect(
      queue.enqueueDelegation(f.initial, f.b, submit, signal),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
    values (${a.id},${f.initial.organizationId},${f.a.workspaceId},${f.initial.personId},'running','{}')`;
    await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
    values (${a.id},${db.json({
      employee: { session: f.a, rootNativeSessionId: f.a.nativeSessionId },
      source: { kind: 'human', loginSessionId: f.context.sessionId },
    })})`;
    await expect(
      queue.enqueueDelegation(f.initial, f.a, submit, signal),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    const provisional = await openDEntryAccountThread(
      f.context,
      {
        workspaceId: f.b.workspaceId,
        employeeInstanceId: f.b.employeeInstanceId,
      },
      ids.operationId,
      signal,
      async () => {},
    );
    const b = await f.sessionAuthority.open(
      f.context,
      f.initial,
      {
        ...f.b,
        threadId: provisional.threadId,
      },
      signal,
    );
    const directory = () =>
      readDEntryAccountDirectory(
        f.context,
        {
          workspaceId: f.a.workspaceId,
          employeeInstanceId: f.a.employeeInstanceId,
          threadId: f.a.threadId,
        },
        f.initial.vmId,
        signal,
      );
    expect(
      (await directory()).workspace.sessions.some(
        ({ id }) => id === b.threadId,
      ),
    ).toBe(false);
    const ordinaryDirectory = () =>
      listChatSessions(f.context, b.workspaceId, {
        includeEmployeeGroups: true,
      });
    const groupSize = (
      directory: Awaited<ReturnType<typeof ordinaryDirectory>>,
    ) =>
      directory.employeeGroups?.find(
        ({ employeeInstanceId }) => employeeInstanceId === b.employeeInstanceId,
      )?.count;
    const beforePublication = await ordinaryDirectory();
    expect(beforePublication.sessions.some(({ id }) => id === b.threadId)).toBe(
      false,
    );
    expect(groupSize(beforePublication)).toBe(1);
    const retried = dEntryDelegationDeliveryIds(
      issuer.runId,
      f.b.employeeInstanceId,
      '  ' + instructions,
    );
    expect(retried).toEqual(ids);
    expect(
      dEntryDelegationDeliveryIds(
        issuer.runId,
        f.b.employeeInstanceId,
        '独立处理第二项',
      ),
    ).not.toEqual(ids);
    const employeeA = await requireEmployeePanelsAccess(
      f.context,
      {
        workspaceId: f.a.workspaceId,
        employeeInstanceId: f.a.employeeInstanceId,
      },
      db,
    );
    let preference = { enabled: false, revision: 0 };
    let epoch: string = randomUUID();
    const readPreference = vi.fn(async () => preference);
    const issue = vi.fn<
      Parameters<
        typeof withAccountTeamDelegationAuthority<
          Awaited<ReturnType<typeof queue.enqueueDelegation>>
        >
      >[3]
    >(async (_issuer, requireGrant) =>
      queue.enqueueDelegation(
        f.initial,
        b,
        submit,
        signal,
        async (tx, binding) => {
          await requireGrant(tx, binding);
        },
      ),
    );
    const authority = (preferenceRevision = preference.revision) => ({
      host: f.initial,
      id: f.a.nativeSessionId,
      callId: issuer.callId,
      messageId: parent.observed.messageId,
      grantEpoch: epoch,
      preferenceRevision,
    });
    const deliver = (revision?: number) =>
      withAccountTeamDelegationAuthority(
        authority(revision),
        signal,
        readPreference,
        issue,
      );
    await expect(deliver()).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    expect(readPreference).not.toHaveBeenCalled();
    const installed = await changeTeamTaskPlugin(
      f.context,
      employeeA,
      {
        operation: 'install',
        revision: 0,
        employeeIds: [f.a.employeeInstanceId],
      },
      signal,
      db,
    );
    const granted = await db.begin((tx) => readTeamTaskPluginGrant(tx, f.a));
    if (!granted) throw Error('Fixture missing delegation grant');
    epoch = granted;
    await expect(deliver()).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    expect(issue).not.toHaveBeenCalled();

    preference = { enabled: true, revision: 1 };
    const modelPinned = deferred();
    const releaseModelPin = deferred();
    const hold = db.begin(async (tx) => {
      await assertDEntryAccountHostWriter(tx, f.initial, true);
      modelPinned.resolve();
      await releaseModelPin.promise;
    });
    try {
      await Promise.race([modelPinned.promise, hold]);
      const colleagues = await withAccountTeamDelegationAuthority(
        authority(),
        signal,
        readPreference,
        async ({ context, binding }, verifyGrant) => {
          const employees = await readPersonAutomationRoster(context, signal);
          await db.begin((tx) => verifyGrant(tx, binding));
          return employees.filter(
            ({ id }) => id !== binding.employeeInstanceId,
          );
        },
      );
      expect(colleagues.map(({ id }) => id)).toContain(f.b.employeeInstanceId);
      expect(colleagues.map(({ id }) => id)).not.toContain(
        f.a.employeeInstanceId,
      );
    } finally {
      releaseModelPin.resolve();
      await hold;
    }
    // An OFF committed while the receiver is prepared must still win the
    // final queue transaction, even after the first Guest read proved ON.
    await expect(
      withAccountTeamDelegationAuthority(
        authority(),
        signal,
        readPreference,
        async (_issuer, requireGrant) => {
          await withTeamTaskEmployeeMutation(f.a, signal, async () => {
            preference = { enabled: false, revision: 2 };
          });
          return queue.enqueueDelegation(
            f.initial,
            b,
            submit,
            signal,
            async (tx, binding) => {
              await requireGrant(tx, binding);
            },
          );
        },
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    preference = { enabled: true, revision: 3 };
    if (f.c) {
      const historySubject = f.c.employeeInstanceId;
      await expect(
        withAccountTeamDelegationAuthority(
          { ...authority(), history: { teamSubjects: [historySubject] } },
          signal,
          readPreference,
          async (_issuer, requireGrant) => {
            await db`update allrice_employee_instances set archived_at=now()
              where id=${historySubject}`;
            try {
              return await queue.enqueueDelegation(
                f.initial,
                b,
                submit,
                signal,
                async (tx, binding) => {
                  await requireGrant(tx, binding);
                },
              );
            } finally {
              await db`update allrice_employee_instances set archived_at=null
                where id=${historySubject}`;
            }
          },
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });

      const sessionId = f.context.sessionId!;
      const [login] = await db<{ expiresAt: Date }[]>`
        select expires_at as "expiresAt" from allrice_sessions where id=${sessionId}`;
      await db`update allrice_sessions set expires_at=clock_timestamp()+interval '1500 milliseconds'
        where id=${sessionId}`;
      try {
        await expect(
          withAccountTeamDelegationAuthority(
            authority(),
            signal,
            readPreference,
            async (_issuer, requireGrant) =>
              queue.enqueueDelegation(
                f.initial,
                b,
                submit,
                signal,
                async (tx, binding) => {
                  await requireGrant(tx, binding);
                  await tx`select pg_sleep(1.6)`;
                },
              ),
          ),
        ).rejects.toMatchObject({
          code: expect.stringMatching(/^(25P04|CONNECTION_CLOSED)$/),
        });
        expect(
          await db`select id from allrice_d_entry_task_queue
            where person_id=${f.initial.personId} and request_id=${ids.requestId}`,
        ).toEqual([]);
      } finally {
        await db`update allrice_sessions set expires_at=${login!.expiresAt} where id=${sessionId}`;
      }
    }
    const target = await deliver();
    preference = { enabled: false, revision: 4 };
    await expect(deliver(3)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    preference = { enabled: true, revision: 5 };
    await expect(deliver(3)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    const uninstalled = await changeTeamTaskPlugin(
      f.context,
      employeeA,
      {
        operation: 'uninstall',
        revision: installed.revision,
      },
      signal,
      db,
    );
    await expect(deliver()).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    expect(issue).toHaveBeenCalledOnce();
    expect(target.state).toBe('queued');
    const afterPublication = await ordinaryDirectory();
    expect(afterPublication.sessions.some(({ id }) => id === b.threadId)).toBe(
      false,
    );
    expect(groupSize(afterPublication)).toBe(1);
    expect(
      (await directory()).workspace.sessions.some(
        ({ id }) => id === b.threadId,
      ),
    ).toBe(true);
    await expect(
      db`update allrice_d_entry_task_queue set login_session_id=null where id=${target.id}`,
    ).rejects.toMatchObject({
      constraint_name: 'allrice_d_entry_task_queue_login_source_check',
    });
    await expect(
      db`update allrice_d_entry_task_queue set dispatch_position=0 where id=${target.id}`,
    ).rejects.toMatchObject({
      constraint_name: 'allrice_d_entry_task_queue_check',
    });
    await db`update allrice_d_entry_task_queue set input=jsonb_set(
      input,'{nativeDispatchScopeId}',to_jsonb(${randomUUID()}::text)) where id=${target.id}`;
    expect(await queue.enqueueDelegation(f.initial, b, submit, signal)).toEqual(
      target,
    );
    expect(
      await queue.enqueueDelegation(
        f.initial,
        b,
        {
          ...submit,
          input: {
            ...submit.input,
            delegation: { ...issuer, callId: randomUUID() },
          },
        },
        signal,
      ),
    ).toEqual(target);
    await expect(
      queue.enqueueDelegation(
        f.initial,
        b,
        {
          ...submit,
          requestId: randomUUID(),
        },
        signal,
      ),
    ).rejects.toThrow('D_ENTRY_TASK_REQUEST_CONFLICT');

    await expect(
      queue.enqueueDelegation(
        f.initial,
        b,
        {
          ...submit,
          input: { ...submit.input, request: { content: ['different'] } },
        },
        signal,
      ),
    ).rejects.toThrow('D_ENTRY_TASK_REQUEST_CONFLICT');
    const laterRequestId = dEntryDelegationDeliveryIds(
      issuer.runId,
      b.employeeInstanceId,
      '独立处理第二项',
    ).requestId;
    const later = await queue.enqueueDelegation(
      f.initial,
      b,
      {
        ...submit,
        requestId: laterRequestId,
        input: {
          ...submit.input,
          request: {
            sessionId: b.nativeSessionId,
            requestId: laterRequestId,
            mode: 'queue',
            content: [{ type: 'text', text: '独立处理第二项' }],
          },
          delegation: { ...issuer, callId: randomUUID() },
        },
      },
      signal,
    );
    expect(await queue.reserve(f.initial)).toBeNull();
    expect(await f.state(a.id)).toBe('running');
    // A returns and settles before B can acquire the sole permit.
    await db`update allrice_runs set state='succeeded' where id=${a.id}`;
    expect(
      await queue.terminal(
        f.initial,
        parent.armed,
        'succeeded',
        parent.observed.receiptId,
        parent.observed,
      ),
    ).toBe(true);
    // The admitted delivery only needs its original login and B's authority
    // after A settles, even when the issuing conversation is archived.
    await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${f.a.threadId}`;
    let observed: ReturnType<typeof acceptance> | undefined;
    f.send.mockImplementationOnce(async (task) => {
      expect(task.input.nativeDispatchScopeId).toBe(task.attempt?.attemptId);
      observed = acceptance(task);
      throw Error(
        'Native joined the original dispatch but the receipt was lost',
      );
    });
    const dispatcher = f.worker(
      f.initial,
      f.sessionAuthority.dispatch,
      undefined,
      undefined,
      {
        ...queue,
        uncertain: vi
          .fn()
          .mockRejectedValueOnce(
            Object.assign(Error('fixture PostgreSQL connection lost'), {
              code: 'CONNECTION_CLOSED',
            }),
          )
          .mockImplementation(queue.uncertain),
      },
    );
    const interrupted = await dispatcher
      .dispatchOne(signal)
      .catch((error: unknown) => error);
    expect(retryableAccountQueueConnection(interrupted)).toBe(true);
    expect(retryableAccountQueueConnection(Error('bad receipt'))).toBe(false);
    expect(await f.state(target.id)).toBe('dispatching');
    expect(await queue.reserve(f.initial)).toBeNull();
    if (!observed) throw Error('Missing exact native fixture receipt');
    f.observe.mockResolvedValueOnce({
      ...observed,
      kind: 'delegation-receipt',
      terminal: false,
    });
    await dispatcher.observeRunning(signal);
    expect(await f.state(target.id)).toBe('running');
    const employeeB = await requireEmployeePanelsAccess(
      f.context,
      { workspaceId: b.workspaceId, employeeInstanceId: b.employeeInstanceId },
      db,
    );
    await changeTeamTaskPlugin(
      f.context,
      employeeB,
      {
        operation: 'install',
        revision: uninstalled.revision,
        employeeIds: [b.employeeInstanceId],
      },
      signal,
      db,
    );
    const receiverGrant = await readAccountGuestTeamGrant(b);
    expect(receiverGrant.epoch).toEqual(expect.any(String));
    expect(await readAccountGuestTeamGrant(b, true)).toEqual({
      ...receiverGrant,
      delegationActive: true,
    });
    expect(await readAccountGuestTeamGrant(f.b, true)).toEqual(receiverGrant);
    const child = {
      armed: (await queue.readActiveAttempts(f.initial)).find(
        ({ id }) => id === target.id,
      )!,
      observed,
    };
    expect(f.send).toHaveBeenCalledTimes(1);
    f.send.mockClear();
    expect(child.armed).toMatchObject({
      id: target.id,
      employeeInstanceId: b.employeeInstanceId,
      nativeSessionId: b.nativeSessionId,
      source: 'delegation',
      loginSessionId: f.context.sessionId,
    });
    expect(
      await queue.readModelAdmission(
        f.initial,
        b,
        'prompt',
        child.observed.messageId,
        child.observed.cursor,
      ),
    ).toBeNull();
    expect(
      await queue.readModelAdmission(
        f.initial,
        b,
        'delegation',
        child.observed.messageId,
        child.observed.cursor,
      ),
    ).toMatchObject({ id: target.id });

    const source = {
      kind: 'delegation',
      issuer,
      loginSessionId: f.context.sessionId,
      executionId: target.id,
    } as const;
    const request = { address: b, host: f.initial, source };
    await withDEntryBusinessAuthority(request, signal, async (scope, tx) => {
      expect(scope.origin.session.preset).toEqual(b.preset);
      expect(scope.memoryScope.instanceId).toBe(b.employeeInstanceId);
      await tx`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${target.id},${f.initial.organizationId},${b.workspaceId},${f.initial.personId},'running',${tx.json(
        {
          generation: '4.0',
          employeeInstanceId: b.employeeInstanceId,
          threadId: b.threadId,
          vmId: b.vmId,
          rootSessionId: b.nativeSessionId,
        },
      )})`;
      await recordDEntryBusinessRunOrigin(tx, scope, target.id, source);
    });
    expect(
      await db`select origin from allrice_d_entry_business_run_origins where run_id=${target.id}`,
    ).toMatchObject([
      {
        origin: {
          source,
          employee: { session: { employeeInstanceId: b.employeeInstanceId } },
        },
      },
    ]);
    await db`update allrice_runs set state='succeeded' where id=${target.id}`;
    expect(
      await queue.terminal(
        f.initial,
        child.armed,
        'succeeded',
        child.observed.receiptId,
        child.observed,
      ),
    ).toBe(true);
    expect(await readAccountGuestTeamGrant(b, true)).toEqual(receiverGrant);
    if (
      recovery === 'rejected-write-retry' ||
      recovery === 'rejected-commit-retry'
    ) {
      f.send.mockImplementationOnce(async (task) => ({
        ...witness(task),
        kind: 'not-accepted',
        retryable: false,
      }));
      const error = Object.assign(
        Error('Fixture PG refusal write disconnected'),
        {
          code: 'CONNECTION_CLOSED',
        },
      );
      const dispatch: typeof f.sessionAuthority.dispatch =
        recovery === 'rejected-commit-retry'
          ? async (...parameters) => {
              await f.sessionAuthority.dispatch(...parameters);
              throw error;
            }
          : f.sessionAuthority.dispatch;
      const dispatcher = f.worker(
        f.initial,
        dispatch,
        vi.fn(),
        undefined,
        recovery === 'rejected-write-retry'
          ? {
              ...queue,
              noteNoAcceptance: vi
                .fn()
                .mockRejectedValueOnce(error)
                .mockImplementation(queue.noteNoAcceptance),
            }
          : queue,
      );
      expect(await dispatcher.dispatchOne(signal)).toBe(true);
      expect(await f.state(later.id)).toBe('uncertain');
      expect(await dispatcher.dispatchOne(signal)).toBe(true);
      expect(await f.state(later.id)).toBe('failed');
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(await queue.reserve(f.initial)).toBeNull();
      return;
    }

    const next = await queue.reserve(f.initial);
    expect(next?.id).toBe(later.id);
    const armed = (await queue.arm(f.initial, next!, 'dispatch'))!;
    const originalReceipt = {
      ...acceptance(armed),
      receiptId: armed.attempt!.attemptId,
    };
    if (recovery === 'read-retry')
      expect(await queue.accepted(f.initial, armed, originalReceipt)).toBe(
        true,
      );
    let replacement = await f.takeover(true);
    const [candidate] = await f.hostStore.readRecoveryCandidates(replacement);
    expect(candidate?.executionId).toBe(later.id);
    await f.hostStore.recordRecovery(
      replacement,
      candidate!,
      recovery === 'read-retry'
        ? { state: 'resume-native', cursor: originalReceipt.cursor }
        : { state: 'needs-reconciliation' },
    );
    const checkpointId = 'a'.repeat(64);
    if (recovery === 'read-retry') {
      f.observe.mockRejectedValueOnce(
        Error('Native journal temporarily unavailable'),
      );
      f.observe.mockResolvedValueOnce({
        ...originalReceipt,
        kind: 'checkpoint',
        checkpointId,
        acceptance: originalReceipt,
      });
    } else {
      f.observe.mockResolvedValueOnce({
        ...originalReceipt,
        kind: 'delegation-receipt',
        terminal: recovery === 'terminal',
        ...(pending && { checkpointId }),
      });
    }
    const offered = vi.fn();
    let abortBeforeOffer = recovery === 'before-offer-retry';
    const loseShutdownEvidenceWrite =
      recovery === 'abort-before-offer-write-retry';
    const stop =
      recovery === 'abort-before-offer' || loseShutdownEvidenceWrite
        ? new AbortController()
        : null;
    const stopping = new DOMException('Fixture Host stopped', 'AbortError');
    f.resume.mockImplementation(
      async (resuming, checkpoint, _active, markOffered) => {
        expect(pending).toBe(true);
        expect(checkpoint).toBe(checkpointId);
        expect(resuming.checkpoint?.source).toMatchObject({
          generation: f.initial.generation,
          messageId: originalReceipt.messageId,
          attemptId: originalReceipt.attemptId,
        });
        if (abortBeforeOffer) {
          abortBeforeOffer = false;
          throw Object.assign(
            Error('Fixture origin query disconnected before offer'),
            {
              code: 'CONNECTION_CLOSED',
            },
          );
        }
        if (stop && !stop.signal.aborted) {
          stop.abort(stopping);
          _active.throwIfAborted();
        }
        markOffered();
        offered();
        if (recovery === 'lost-resume')
          throw Error('Native continuation acknowledgement lost');
        return {
          ...acceptance(resuming),
          receiptId: originalReceipt.receiptId,
          messageId: originalReceipt.messageId,
          cursor: originalReceipt.cursor,
        };
      },
    );
    const productionRecovery = createAccountRecoveryAuthority(f.hostStore);
    if (recovery === 'preflight-retry') {
      productionRecovery.withCurrent = vi
        .fn(productionRecovery.withCurrent)
        .mockRejectedValueOnce(
          Object.assign(Error('Fixture PG resume preflight disconnected'), {
            code: 'CONNECTION_CLOSED',
          }),
        ) as typeof productionRecovery.withCurrent;
    }
    const retryQueue =
      recovery === 'arm-commit-retry'
        ? {
            ...queue,
            arm: vi
              .fn(queue.arm)
              .mockImplementationOnce(async (...parameters) => {
                expect(await queue.arm(...parameters)).not.toBeNull();
                throw Object.assign(
                  Error('Fixture resume arm commit reply lost'),
                  {
                    code: 'CONNECTION_CLOSED',
                  },
                );
              }),
          }
        : queue;
    let successor = f.worker(
      replacement,
      f.sessionAuthority.dispatch,
      recovery === 'lost-resume' ? vi.fn() : undefined,
      undefined,
      retryQueue,
      productionRecovery,
    );
    if (stop) {
      const retiring = AbortSignal.any([signal, stop.signal]);
      if (loseShutdownEvidenceWrite) {
        const forbidden = async () => {
          throw Error('Fixture unexpected authorization');
        };
        const waitForPool = deferred();
        let poolStalled = false;
        let writeLost = false;
        const runtime = createAccountTaskRuntime({
          host: replacement,
          lifetime: retiring,
          store: {
            ...f.hostStore,
            async withEvidenceWriter<T>(
              key: typeof replacement,
              operation: (tx: TransactionSql) => Promise<T>,
              deadline?: AbortSignal,
            ) {
              if (!writeLost) {
                writeLost = true;
                throw Object.assign(Error('Fixture PG shutdown write lost'), {
                  code: 'CONNECTION_CLOSED',
                });
              }
              if (!poolStalled) {
                poolStalled = true;
                await waitForPool.promise;
              }
              return f.hostStore.withEvidenceWriter(key, operation, deadline);
            },
          },
          authorizePrompt: forbidden,
          businessProof: {
            assertSource: forbidden,
            assertBuiltinModule: forbidden,
            assertScheduleAdmission: forbidden,
          },
          ports: {
            sessionAuthority: f.sessionAuthority,
            sessionNative: f.sessionNative,
            recoveryAuthority: productionRecovery,
            nativeInbox: { send: f.send, observe: f.observe, resume: f.resume },
          },
        });
        try {
          await waitForPromptFact(runtime.done, signal);
          expect(writeLost).toBe(true);
          expect(stop.signal.reason).toBe(stopping);
          expect(await queue.readActiveAttempts(replacement)).toMatchObject([
            { state: 'dispatching', noAcceptance: null },
          ]);
          await expect(
            runtime.close(AbortSignal.timeout(200)),
          ).rejects.toMatchObject({
            code: 'CLEANUP_INCOMPLETE',
            cause: expect.objectContaining({ name: 'TimeoutError' }),
          });
          expect(poolStalled).toBe(true);
          waitForPool.resolve();
          await db.begin(async (tx) => {
            await tx`select person_id from allrice_d_entry_task_quotas
              where person_id=${replacement.personId} for update`;
            await expect(
              runtime.close(AbortSignal.timeout(200)),
            ).rejects.toMatchObject({
              code: 'CLEANUP_INCOMPLETE',
              cause: expect.objectContaining({ name: 'TimeoutError' }),
            });
          });
        } finally {
          waitForPool.resolve();
          await runtime.close(AbortSignal.timeout(3_000));
        }
      } else {
        await expect(successor.recoverOne(retiring)).rejects.toBe(stopping);
        await successor.flushDelegationEvidence(signal);
      }
      expect(offered).not.toHaveBeenCalled();
      expect(await queue.readActiveAttempts(replacement)).toMatchObject([
        {
          state: loseShutdownEvidenceWrite ? 'dispatching' : 'uncertain',
          noAcceptance: { retryable: true, receiptId: checkpointId },
        },
      ]);
      replacement = await f.takeover(true);
      const [retired] = await f.hostStore.readRecoveryCandidates(replacement);
      expect(retired?.executionId).toBe(later.id);
      await f.hostStore.recordRecovery(replacement, retired!, {
        state: 'needs-reconciliation',
      });
      successor = f.worker(
        replacement,
        undefined,
        undefined,
        undefined,
        queue,
        productionRecovery,
      );
      expect(await successor.recoverOne(signal)).toBe(true);
    } else if (recovery === 'arm-commit-retry') {
      await expect(successor.recoverOne(signal)).rejects.toThrow(
        'commit reply lost',
      );
      expect(await f.state(later.id)).toBe('dispatching');
      expect(offered).not.toHaveBeenCalled();
      expect(await successor.dispatchOne(signal)).toBe(false);
      await successor.observeRunning(signal);
    } else {
      expect(await successor.recoverOne(signal)).toBe(true);
    }
    if (recovery === 'preflight-retry' || recovery === 'before-offer-retry') {
      expect(await f.state(later.id)).toBe('uncertain');
      expect(offered).not.toHaveBeenCalled();
      const [notOffered] = await queue.readActiveAttempts(replacement);
      expect(notOffered?.noAcceptance?.receiptId).toBe(checkpointId);
      expect(
        await queue.recoverDelegationAcceptance(
          replacement,
          notOffered!,
          originalReceipt,
          { terminal: false, claimed: true },
        ),
      ).toBeNull();
      await successor.observeRunning(signal);
    }
    if (recovery === 'read-retry') {
      expect(await f.state(later.id)).toBe('recovering');
      await successor.observeRunning(signal);
    }
    if (recovery === 'lost-resume') {
      expect(await f.state(later.id)).toBe('uncertain');
      const [resuming] = await queue.readActiveAttempts(replacement);
      expect(resuming?.attempt?.messageId).toBeNull();
      expect(
        await queue.accepted(replacement, resuming!, originalReceipt),
      ).toBe(false);
      f.observe.mockResolvedValueOnce({
        ...originalReceipt,
        attemptId: resuming!.attempt!.attemptId,
        kind: 'delegation-receipt',
        terminal: false,
        claimed: true,
      });
      await successor.observeRunning(signal);
    }
    expect(await f.state(later.id)).toBe(
      recovery === 'uncertain' ? 'uncertain' : 'running',
    );
    const [continued] = await queue.readActiveAttempts(replacement);
    expect(continued).toMatchObject({
      id: later.id,
      generation: replacement.generation,
      attempt: {
        operation: pending ? 'resume' : 'dispatch',
        generation: pending ? replacement.generation : f.initial.generation,
        messageId: originalReceipt.messageId,
      },
    });
    expect(f.send).not.toHaveBeenCalled();
    expect(offered).toHaveBeenCalledTimes(pending ? 1 : 0);
    if (pending) {
      expect(
        await queue.readModelAdmission(
          replacement,
          b,
          'delegation',
          originalReceipt.messageId,
          originalReceipt.cursor,
        ),
      ).toMatchObject({ id: later.id, generation: replacement.generation });
    }
    const queued = await f.prompt(f.b);
    if (recovery !== 'uncertain') {
      f.observe.mockResolvedValueOnce({
        ...witness(continued!),
        kind: 'succeeded',
        receiptId: originalReceipt.receiptId,
        acceptance: originalReceipt,
      });
      await successor.observeRunning(signal);
      expect(await f.state(later.id)).toBe('succeeded');
      expect(await queue.reserve(replacement)).toMatchObject({
        id: queued.id,
      });
    } else {
      await successor.observeRunning(signal);
      expect(await f.state(later.id)).toBe('uncertain');
      expect(await queue.reserve(replacement)).toBeNull();
    }
    if (recovery === 'terminal') {
      const inventory = await db.begin((tx) =>
        inspectDEntryNativeSessions(tx, true, true),
      );
      expect(
        inventory.find(
          ({ nativeSessionId }) => nativeSessionId === b.nativeSessionId,
        )?.receipts,
      ).toContainEqual(
        expect.objectContaining({
          kind: 'queue',
          taskId: later.id,
          id: originalReceipt.messageId,
          cursor: originalReceipt.cursor,
          fenceMatched: true,
        }),
      );
      const authorized = deferred();
      const disconnected = deferred();
      const finish = deferred();
      const resume = vi.fn();
      let backendPid: number | undefined;
      const operation = withDEntryBusinessAuthority(
        { ...request, host: replacement },
        signal,
        async (_scope, _tx, active) => {
          active.addEventListener('abort', disconnected.resolve, {
            once: true,
          });
          authorized.resolve();
          await finish.promise;
          active.throwIfAborted();
          resume();
        },
        (use) =>
          f.hostStore.withWriter(replacement, async ({ tx }) => {
            const [backend] = await tx<
              { pid: number }[]
            >`select pg_backend_pid() as pid`;
            backendPid = backend!.pid;
            return use(tx);
          }),
      );
      const settled = operation.catch((error: unknown) => error);
      try {
        await Promise.race([authorized.promise, operation]);
        const [stopped] = await db<{ stopped: boolean }[]>`
          select pg_terminate_backend(${backendPid!}::int, 1000) as stopped`;
        expect(stopped?.stopped).toBe(true);
        await disconnected.promise;
      } finally {
        finish.resolve();
        await settled;
      }
      expect(await settled).toBeInstanceOf(Error);
      expect(resume).not.toHaveBeenCalled();
    }
    await revokeSession(f.login.token);
    await expect(
      withDEntryBusinessAuthority(
        { ...request, host: replacement },
        signal,
        async () => {},
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
  }

  it.for(delegationRecoveryCases)(
    'queues a colleague at quota one and reconciles %s delegation receipts after Host takeover',
    verifyDelegationRecovery,
  );

  it('returns only proven compatible colleague roots in single and batch Guest reads', async (test) => {
    const f = await setup({ productionFence: true, historicalEmployee: true });
    await openModelGate(test);
    const { db } = isolated;

    async function retainRoot(
      employee: DEntryEmployeeSessionBinding,
      birthGeneration: string,
    ) {
      const thread = await createChatSession(
        f.context,
        {
          workspaceId: employee.workspaceId,
          employeeInstanceId: employee.employeeInstanceId,
          title: 'Retained colleague fixture',
        },
        { executionGeneration: '4.0' },
      );
      const nativeSessionId = randomUUID();
      await db.begin(async (tx) => {
        await tx`insert into allrice_d_entry_employee_root_claims
          (thread_id,operation_id,vm_id,native_workspace_id,preset_id)
          values (${thread.id},${randomUUID()},${employee.vmId},${employee.nativeWorkspaceId},${employee.preset.agentPreset})`;
        await tx`insert into allrice_d_entry_employee_sessions
          (vm_id,native_session_id,organization_id,workspace_id,person_id,employee_instance_id,
            thread_id,native_workspace_id,cwd,preset_id,birth_artifact)
          values (${employee.vmId},${nativeSessionId},${employee.organizationId},${employee.workspaceId},
            ${employee.personId},${employee.employeeInstanceId},${thread.id},${employee.nativeWorkspaceId},
            ${employee.cwd},${employee.preset.agentPreset},${tx.json({
              birthGeneration,
              artifactId: 'sha256:' + 'a'.repeat(64),
            })})`;
      });
      return nativeSessionId;
    }

    const allowed = await retainRoot(
      f.a,
      DSH_INSTALLED_DISTRIBUTION.generation,
    );
    const incompatible = await retainRoot(f.b, 'dsh-9.0.0-9999999');
    const unproven = f.b.nativeSessionId;
    const ids = [unproven, allowed, incompatible, allowed];
    const reverse = await openBrandMediaControlFixture(
      f.initial,
      f.hostStore,
      db,
      f.jobId,
      { brandMediaOffline: true },
    );
    const previousRole = process.env.ALLRICE_SERVICE_ROLE;
    vi.stubEnv('ALLRICE_SERVICE_ROLE', 'worker');
    try {
      await expect(
        reverse.request('read-session', { id: allowed }, test.signal),
      ).resolves.toMatchObject({
        status: 200,
        body: { binding: { nativeSessionId: allowed } },
      });
      for (const id of [incompatible, unproven]) {
        await expect(
          reverse.request('read-session', { id }, test.signal),
        ).rejects.toThrow('DSH_NATIVE_D_ENTRY_CONTEXT_INCOMPATIBLE');
      }
      await expect(
        reverse.request('read-sessions', { ids }, test.signal),
      ).resolves.toEqual({
        status: 200,
        body: { allowedIds: [allowed], frozenIds: [] },
      });
      const roots = await db.begin((tx) =>
        readDEntryDelegationRoots(tx, f.initial, ids, 'team'),
      );
      expect([...roots.keys()]).toEqual([allowed]);
      expect(roots.get(allowed)).not.toHaveProperty('origin');
    } finally {
      vi.stubEnv('ALLRICE_SERVICE_ROLE', previousRole);
      await reverse.close();
    }
  }, 30_000);

  it(
    'reads the installed BrandMedia topic under the accepted account login until that employee grant is withdrawn',
    { timeout: 90_000 },
    async (test) => {
      brandFixture.published = true;
      test.onTestFinished(() => {
        brandFixture.published = false;
      });

      await openModelGate(test);
      const f = await setup({
        productionFence: true,
        historicalEmployee: true,
      });
      const { db } = isolated;
      const { a: root, context, initial: host, queue } = f;
      const scope = {
        workspaceId: root.workspaceId,
        instanceId: root.employeeInstanceId,
      };
      const identity = await requireEmployeePanelsAccess(
        context,
        {
          workspaceId: root.workspaceId,
          employeeInstanceId: root.employeeInstanceId,
          threadId: root.threadId,
        },
        db,
      );
      const { binding: module } = await addEmployeeInstanceModule(
        context,
        { ...scope, release: brandMediaRelease, requestId: randomUUID() },
        db,
        { identity, signal },
      );
      const enterprise = await publishBrandMediaReference(isolated, context);
      const { result } = await commandBrandMediaUser(
        context,
        {
          ...scope,
          requestId: randomUUID(),
          operation: 'topic.add',
          direction: 'Isolated BrandMedia proof',
          candidate: {
            title: 'Owned acceptance marker',
            summary: 'Synthetic only',
          },
          sourceRunId: f.historicalRunId,
          references: [enterprise.pin],
        },
        db,
        { identity, bindingRevision: module.revision, signal },
      );
      if (result.kind !== 'topic') throw Error('Missing fixture topic');
      const { result: manualTopic } = await commandBrandMediaUser(
        context,
        {
          ...scope,
          requestId: randomUUID(),
          operation: 'topic.add',
          candidate: {
            title: 'Manual workspace topic',
            summary: 'Synthetic only',
          },
          sourceRunId: null,
          publicationPlatform: 'xiaohongshu',
        },
        db,
        { identity, bindingRevision: module.revision, signal },
      );
      if (manualTopic.kind !== 'topic') throw Error('Missing manual topic');
      expect(manualTopic.topic.sourceRunId).toBeNull();
      // Newer manual topics must not crowd the Run-backed row off page one.
      await db`insert into allrice_brand_media_topics
        (id,organization_id,workspace_id,owner_id,instance_id,candidate,direction,publication_platform,created_at)
        select gen_random_uuid(),organization_id,workspace_id,owner_id,instance_id,
          candidate,direction,publication_platform,created_at + interval '1 second'
        from allrice_brand_media_topics cross join generate_series(1,101)
        where id=${manualTopic.topic.id}`;
      const reverse = await openBrandMediaControlFixture(
        host,
        f.hostStore,
        db,
        f.jobId,
      );
      let native:
        Awaited<ReturnType<typeof openBrandMediaNativeFixture>> | undefined;
      try {
        const readGrant = (binding: DEntryEmployeeSessionBinding) =>
          reverse.request('read-brand-media-grant', {
            id: binding.nativeSessionId,
          });
        const offered = await readGrant(root);
        expect(offered).toMatchObject({
          status: 200,
          body: { grant: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u) },
        });
        const { grant } = offered.body as { grant: string };
        await expect(readGrant(f.b)).resolves.toEqual({
          status: 200,
          body: { grant: null },
        });
        await expect(
          reverse.request('read-session', { id: randomUUID() }),
        ).rejects.toMatchObject({ code: 'DENIED' });
        native = await openBrandMediaNativeFixture({
          host,
          context,
          identity,
          relay: reverse,
          sessionId: root.nativeSessionId,
          title: result.topic.candidate.title,
          signal: AbortSignal.timeout(75_000),
        });
        async function prompt(enabled: boolean) {
          const requestId = randomUUID();
          await f.prompt(root, requestId, '请读取当前员工的品牌选题。');
          const held = await queue.reserve(host);
          if (!held) throw Error('Missing fixture reservation');
          const armed = await queue.arm(host, held, 'dispatch');
          if (!armed?.attempt) throw Error('Missing fixture attempt');
          const pinned = deferred();
          const release = deferred();
          let model: Promise<unknown> | undefined;
          const proof = await native!
            .prompt(requestId, enabled, async (messageId, cursor) => {
              expect(
                await queue.accepted(host, armed, {
                  receiptId: messageId,
                  messageId,
                  cursor,
                }),
              ).toBe(true);
              if (enabled) {
                model = db.begin((tx) =>
                  withDEntryAccountFirstModelDispatch(
                    context,
                    root,
                    signal,
                    async () => {
                      pinned.resolve();
                      await release.promise;
                    },
                    tx,
                    () => assertDEntryAccountHostWriter(tx, host, true),
                  ),
                );
                await Promise.race([pinned.promise, model]);
              }
            })
            .finally(async () => {
              release.resolve();
              await model;
            });
          const [active] = await queue.readActiveAttempts(host);
          if (!active) throw Error('Missing accepted native attempt');
          return { requestId, active, proof };
        }
        const { requestId, active, proof } = await prompt(true);
        const request = {
          id: root.nativeSessionId,
          requestId,
          messageId: proof.messageId,
          cursor: proof.cursor,
          read: { grant, input: { view: 'topics' } },
        };
        const readNative = () => reverse.request('brand-media', request);
        const history = [
          {
            kind: 'topic' as const,
            id: result.topic.id,
            revision: result.topic.revision,
          },
        ];
        const readHistory = () =>
          reverse.request('brand-media', {
            ...request,
            read: { grant, input: { history } },
          });
        const pinHistory = (
          selected: Parameters<
            typeof authorizeAccountBrandMediaHistory
          >[3] = history,
        ) =>
          db.begin(async (tx) => {
            let statements = 0;
            let principalReads = 0;
            const counted = new Proxy(tx, {
              apply(target, receiver, args) {
                const strings = args[0] as TemplateStringsArray | undefined;
                if (strings?.raw) {
                  statements++;
                  if (strings.join('').includes('as maintenance_level'))
                    principalReads++;
                }
                return Reflect.apply(target, receiver, args);
              },
            });
            let result:
              | Awaited<ReturnType<typeof authorizeAccountBrandMediaHistory>>
              | undefined;
            await withDEntryAccountFirstModelDispatch(
              context,
              root,
              signal,
              async (assertCurrent) => assertCurrent?.(),
              counted,
              async (locked, _, readLockedPrincipal) => {
                expect(locked).toBe(counted);
                expect(readLockedPrincipal).toBeDefined();
                result = await authorizeAccountBrandMediaHistory(
                  counted,
                  context,
                  root,
                  selected,
                  true,
                  readLockedPrincipal,
                );
                return result.assertCurrent;
              },
            );
            if (!result) throw Error('Missing isolated history source proof');
            expect(principalReads).toBe(1);
            return { ...result, statements };
          });
        const warnings = vi.spyOn(console, 'warn');
        try {
          await expect(
            reverse.request('brand-media', {
              ...request,
              requestId: randomUUID(),
            }),
          ).rejects.toMatchObject({ code: 'authorization_denied' });
          const rejected = [
            [
              { view: 'synthetic-private-view' },
              'args.read.input.view',
              'invalid_value',
            ],
            [{}, 'args.read.input.view', 'invalid_value'],
            [null, 'args.read.input', 'invalid_type'],
            [undefined, 'args.read.input', 'invalid_type'],
            [
              { view: 'topics', cursor: { createdAt: null, id: randomUUID() } },
              'args.read.input.cursor.createdAt',
              'invalid_type',
            ],
            [
              { view: 'topics', 'synthetic-private-key': null },
              'args.read.input',
              'unrecognized_keys',
            ],
          ] as const;
          for (const [input] of rejected)
            await expect(
              reverse.request('brand-media', {
                ...request,
                read: { grant, input },
              }),
            ).rejects.toThrow();
          await expect(
            reverse.request('brand-media', { ...request, cursor: null }),
          ).rejects.toThrow();
          expect(
            warnings.mock.calls.filter(
              ([label]) =>
                label === '[person-vm] account BrandMedia read rejected',
            ),
          ).toEqual([
            [
              '[person-vm] account BrandMedia read rejected',
              { stage: 'accepted-prompt', code: 'authorization_denied' },
            ],
            ...rejected.map(([, zodPath, issueCode]) => [
              '[person-vm] account BrandMedia read rejected',
              { stage: 'request-schema', zodPath, issueCode },
            ]),
            [
              '[person-vm] account BrandMedia read rejected',
              {
                stage: 'request-schema',
                zodPath: 'args.cursor',
                issueCode: 'invalid_type',
              },
            ],
          ]);
        } finally {
          warnings.mockRestore();
        }
        await expect(readNative()).resolves.toMatchObject({
          status: 200,
          body: {
            result: {
              view: 'topics',
              items: [
                {
                  id: result.topic.id,
                  candidate: { title: 'Owned acceptance marker' },
                  sourceRunId: f.historicalRunId,
                },
              ],
              nextCursor: null,
            },
          },
        });
        await expect(
          reverse.request('brand-media', {
            ...request,
            read: {
              grant,
              input: {
                view: 'topics',
                cursor: {
                  id: result.topic.id,
                  createdAt: '2001-01-01T00:00:00Z',
                },
              },
            },
          }),
        ).resolves.toMatchObject({
          status: 200,
          body: { result: { view: 'topics', items: [] } },
        });
        await expect(readHistory()).resolves.toMatchObject({
          status: 200,
          body: { result: history },
        });
        const materialHistory = [
          {
            kind: 'link',
            url:
              'https://example.test/chatflow?' +
              new URLSearchParams({
                referenceSource: enterprise.pin.sourceId,
                referenceRevision: enterprise.pin.revisionId,
                workspaceId: root.workspaceId,
              }),
          },
        ];
        const readMaterialHistory = () =>
          reverse.request('brand-media', {
            ...request,
            read: { input: { history: materialHistory } },
          });
        await expect(readMaterialHistory()).resolves.toMatchObject({
          status: 200,
          body: { result: materialHistory },
        });
        await expect(
          reverse.request('brand-media', {
            ...request,
            read: { input: { history } },
          }),
        ).rejects.toThrow();
        const one = await pinHistory();
        expect(one.allowed).toEqual(history);
        const many = [
          ...history,
          ...(
            await db<{ id: string; revision: number }[]>`
            insert into allrice_brand_media_topics
              (id,organization_id,workspace_id,owner_id,instance_id,candidate,direction,reference_pins,source_run_id)
            select gen_random_uuid(),organization_id,workspace_id,owner_id,instance_id,candidate,direction,reference_pins,source_run_id
            from allrice_brand_media_topics cross join generate_series(1,7) where id=${result.topic.id}
            returning id,revision
          `
          ).map((pin) => ({ kind: 'topic' as const, ...pin })),
        ];
        await expect(pinHistory(many)).resolves.toMatchObject({
          allowed: many,
          statements: one.statements,
        });
        const orphan = randomUUID();
        await db.begin(async (tx) => {
          await tx`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec,input)
          values (${orphan},${root.organizationId},${root.workspaceId},${root.personId},'succeeded','{}','{}')`;
          await tx`insert into allrice_brand_media_topics
          (id,organization_id,workspace_id,owner_id,instance_id,candidate,direction,source_run_id)
          values (${randomUUID()},${root.organizationId},${root.workspaceId},${root.personId},${root.employeeInstanceId},
            '{"title":"Orphan topic","summary":"Synthetic only"}','Missing employee Run',${orphan})`;
        });
        await expect(readNative()).rejects.toMatchObject({
          code: 'source_unavailable',
        });
        await db`delete from allrice_brand_media_topics where source_run_id=${orphan}`;
        await enterprise.revoke();
        await expect(readMaterialHistory()).resolves.toMatchObject({
          status: 200,
          body: { result: [] },
        });
        await expect(readGrant(root)).resolves.toEqual({
          status: 200,
          body: { grant },
        });
        await expect(readHistory()).resolves.toMatchObject({
          status: 200,
          body: { result: [] },
        });
        await expect(pinHistory()).resolves.toMatchObject({ allowed: [] });
        await expect(pinHistory(many)).resolves.toMatchObject({ allowed: [] });
        await expect(readNative()).rejects.toMatchObject({
          code: 'REFERENCE_UNAVAILABLE',
        });
        await db`update allrice_employee_module_bindings set revoked_at=clock_timestamp(),revision=revision+1
        where organization_id=${root.organizationId} and workspace_id=${root.workspaceId}
          and owner_id=${root.personId} and instance_id=${root.employeeInstanceId}
          and module_id=${brandMediaRelease.moduleId}`;
        expect(await readGrant(root)).toEqual({
          status: 200,
          body: { grant: null },
        });
        await expect(readNative()).rejects.toMatchObject({
          code: 'authorization_denied',
        });
        expect(
          await queue.terminal(host, active, 'succeeded', randomUUID()),
        ).toBe(true);
        const withdrawn = await prompt(false);
        expect(
          await queue.terminal(
            host,
            withdrawn.active,
            'succeeded',
            randomUUID(),
          ),
        ).toBe(true);
      } finally {
        try {
          await native?.close();
        } finally {
          await reverse.close();
        }
      }
    },
  );

  it('commits BrandMedia AI results only on the hidden accepted account Run', async (test) => {
    brandFixture.published = true;
    test.onTestFinished(() => {
      brandFixture.published = false;
    });

    await openModelGate(test);
    const f = await setup({ productionFence: true, historicalEmployee: true });
    const { a: root, context, initial: host, queue } = f;
    const { db, storageRoot } = isolated;
    const oldStorageRoot = process.env.ALLRICE_STORAGE_ROOT;
    process.env.ALLRICE_STORAGE_ROOT = storageRoot;
    const { configuration: imageConfiguration } =
      await readPlatformModelSettings(db);
    await db`update allrice_model_connections set status='ready' where id=${imageConfiguration.connectionId}`;
    const scope = {
      workspaceId: root.workspaceId,
      instanceId: root.employeeInstanceId,
    };
    const identity = await requireEmployeePanelsAccess(
      context,
      {
        workspaceId: root.workspaceId,
        employeeInstanceId: root.employeeInstanceId,
        threadId: root.threadId,
      },
      db,
    );
    const { binding: installed } = await addEmployeeInstanceModule(
      context,
      {
        ...scope,
        requestId: randomUUID(),
        release: brandMediaRelease,
      },
      db,
      { identity, signal },
    );
    const access = { identity, bindingRevision: installed.revision, signal };
    const relay = await openBrandMediaControlFixture(
      host,
      f.hostStore,
      db,
      f.jobId,
    );
    const imageProvider = await openBrandMediaImageFixture({
      requestId: 'fixture-image-response',
      outputTokens: 21,
    });
    const enterprise = await publishBrandMediaReference(isolated, context);
    const unselected = await publishBrandMediaReference(isolated, context, {
      fileName: '另一项活动资料.txt',
      text: '从未选中的企业资料：鹦鹉螺展品移交清单。',
    });
    const legacy = await saveLegacyBrandMediaReference(isolated, context);
    const readModelBrandMedia = (input: unknown) =>
      withDEntryBusinessAuthority(
        { address: root, host, source: { kind: 'human', context } },
        signal,
        async (business, tx) => {
          const grant = await readAccountBrandMediaGrant(
            tx,
            business.origin.session,
            true,
          );
          if (!grant) throw Error('Missing model BrandMedia grant');
          return readAccountBrandMediaTool(
            tx,
            business,
            context.requestId,
            grant,
            input,
          );
        },
      );
    async function enqueue(input: BrandMediaAiInput) {
      const ticket = BrandMediaAiTicketSchema.parse({
        identity,
        bindingRevision: installed.revision,
        input,
      });
      return enqueueBrandMediaFixture({
        context,
        host,
        store: f.hostStore,
        queue,
        ticket,
        signal,
        nativeWorkspaceId: root.nativeWorkspaceId,
      });
    }
    async function submit(
      input: BrandMediaAiInput,
      output: BrandMediaAiOutput,
      before?: () => Promise<void>,
    ) {
      const prepared = await enqueue(input);
      const { binding, task } = prepared;
      if (input.operation === 'topics') {
        const [queued] = await db<{ ticket: unknown }[]>`
          select input->'brandMediaAi' as ticket
          from allrice_d_entry_task_queue where id=${task.id}`;
        const assertQueuedTicket = () =>
          db.begin((tx) =>
            assertBrandMediaAiTicket(
              tx,
              context,
              queued?.ticket,
              signal,
              binding,
              task.id,
            ),
          );
        await expect(assertQueuedTicket()).resolves.toMatchObject({ input });
        brandFixture.published = false;
        try {
          await expect(assertQueuedTicket()).rejects.toMatchObject({
            code: 'authorization_denied',
          });
        } finally {
          brandFixture.published = true;
        }
      }
      if (input.operation === 'draft' && input.references?.length === 0)
        expect(prepared.text).not.toContain(enterprise.text);
      else if (input.operation !== 'image')
        expect(prepared.text).toContain(enterprise.text);
      const inbox = await prepared.reserve();
      const args = {
        id: binding.nativeSessionId,
        requestId: input.requestId,
        messageId: randomUUID(),
        cursor: 5,
      };
      await expect(
        relay.request('brand-media-ai', { ...args, output }),
      ).rejects.toThrow();
      const native = await openBrandMediaNativeFixture({
        relay,
        host,
        identity: { ...identity, threadId: binding.threadId },
        context,
        sessionId: binding.nativeSessionId,
        title: '',
        signal,
        meter: { binding, runId: task.id },
      });
      try {
        await native.prompt(
          input.requestId,
          true,
          async (id, cursor) => {
            await inbox.acceptObserved(native.watch, id, cursor);
            await before?.();
          },
          {
            text: prepared.text,
            output,
            expectedState: before ? 'conflict' : 'succeeded',
            attemptId: inbox.attemptId,
            wireMaterials: {
              include:
                input.operation !== 'image' &&
                (input.operation !== 'draft' || input.references?.length !== 0)
                  ? [enterprise.text]
                  : [],
              exclude:
                input.operation === 'image' ||
                (input.operation === 'draft' && input.references?.length === 0)
                  ? [enterprise.text, unselected.text, legacy.text]
                  : [unselected.text, legacy.text],
            },
          },
        );
        await prepared.finish(native.watch);
      } finally {
        await native.close();
      }
      const receipt = (await readBrandMediaAiRuns(context, access)).find(
        ({ id }) => id === task.id,
      );
      expect(receipt).toBeDefined();
      return { receipt: receipt!, binding };
    }
    try {
      const collision: BrandMediaAiInput = {
        operation: 'topics',
        direction: '冲突 ID 验证',
        requestId: randomUUID(),
      };
      const threadId = brandMediaAiThread({
        identity: { ...identity, threadId: root.threadId },
        bindingRevision: installed.revision,
        input: collision,
      });
      await openDEntryAccountThread(
        context,
        {
          workspaceId: root.workspaceId,
          employeeInstanceId: root.employeeInstanceId,
        },
        threadId,
        signal,
      );
      await expect(enqueue(collision)).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(
        (await listChatSessions(context, root.workspaceId)).sessions,
      ).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: threadId })]),
      );
      const topics = await submit(
        {
          operation: 'topics',
          direction: '门店冬季活动',
          requestId: randomUUID(),
          references: [enterprise.pin],
        },
        {
          candidates: [
            { title: '冬日门店与老顾客', summary: '围绕冬季茶饮写一篇纪实。' },
            { title: '冬日店员的准备', summary: '记录开门前的准备工作。' },
          ],
        },
      );
      expect(topics.receipt.state).toBe('succeeded');
      const [proof] = await db`select input->'referenceReads' as reads
        from allrice_d_entry_task_queue where id=${topics.receipt.id}`;
      expect(proof?.reads).toEqual([
        expect.objectContaining({
          sourceId: enterprise.pin.sourceId,
          revisionId: enterprise.pin.revisionId,
          documentId: expect.any(String),
          locator: expect.objectContaining({ start: expect.any(Number) }),
          contentChecksum: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
        }),
      ]);
      expect(
        (await listChatSessions(context, root.workspaceId)).sessions.some(
          ({ id }) => id === topics.binding.threadId,
        ),
      ).toBe(false);
      const list = await readBrandMedia(
        context,
        { ...scope, view: 'topics' },
        db,
        access,
      );
      if (list.view !== 'topics') throw Error('Missing fixture topics');
      const topic = list.items.find(
        ({ candidate }) => candidate.title === '冬日门店与老顾客',
      );
      const retainedTopic = list.items.find(
        ({ candidate }) => candidate.title === '冬日店员的准备',
      );
      if (!retainedTopic) throw Error('Missing retained-source topic');
      expect(topic).toMatchObject({
        sourceRunId: topics.receipt.id,
        references: [enterprise.pin],
      });
      await expect(
        commandBrandMediaUser(
          context,
          {
            ...scope,
            operation: 'topic.add',
            sourceRunId: topics.receipt.id,
            candidate: topic!.candidate,
            direction: topic!.direction,
            references: [],
            requestId: randomUUID(),
          },
          db,
          access,
        ),
      ).rejects.toMatchObject({ code: 'source_reference_invalid' });
      await expect(
        readBrandMedia(context, { ...scope, view: 'topics' }, db),
      ).resolves.toMatchObject({ items: [], nextCursor: null });
      const historical = await commandBrandMediaUser(
        context,
        {
          ...scope,
          operation: 'topic.add',
          sourceRunId: f.historicalRunId,
          candidate: { title: '历史选题', summary: '普通模型可读的原记录。' },
          direction: '历史读取',
          references: [],
          requestId: randomUUID(),
        },
        db,
        access,
      );
      if (historical.result.kind !== 'topic')
        throw Error('Missing historical topic fixture');
      await expect(
        readModelBrandMedia({ view: 'topics' }),
      ).resolves.toMatchObject({
        items: [{ id: historical.result.topic.id }],
        nextCursor: null,
      });
      await commandBrandMediaUser(
        context,
        {
          ...scope,
          operation: 'topic.delete',
          topicId: historical.result.topic.id,
          expectedRevision: historical.result.topic.revision,
          requestId: randomUUID(),
        },
        db,
        access,
      );
      const draft = await submit(
        {
          operation: 'draft',
          topicId: topic!.id,
          expectedRevision: topic!.revision,
          instructions: '保留客人采访的内容。',
          requestId: randomUUID(),
        },
        { draft: { title: '冬日慢茶', text: '冬天，客人们走进店里取暖。' } },
      );
      const articleId = draft.receipt.articleId!;
      await expect(
        readBrandMediaAiRuns(context, access, {
          articleId,
          receipts: true,
        }),
      ).resolves.toMatchObject([{ id: draft.receipt.id, state: 'succeeded' }]);
      async function article() {
        const record = await readBrandMedia(
          context,
          { ...scope, view: 'article', articleId },
          db,
          access,
        );
        if (record.view !== 'article') throw Error('Missing fixture draft');
        return record.article;
      }
      const original = await article();
      expect(original.references).toEqual([enterprise.pin]);
      await expect(
        readBrandMedia(context, { ...scope, view: 'article', articleId }, db),
      ).rejects.toMatchObject({ code: 'not_found' });
      await expect(
        readModelBrandMedia({ view: 'article', articleId }),
      ).rejects.toMatchObject({ code: 'not_found' });
      const omitted = await submit(
        {
          operation: 'draft',
          topicId: retainedTopic.id,
          expectedRevision: retainedTopic.revision,
          instructions: '只写这个选题，不附上原文。',
          references: [],
          requestId: randomUUID(),
        },
        { draft: { title: '开门前的准备', text: '开门前，店员先清点库存。' } },
      );
      const omittedArticle = await readBrandMedia(
        context,
        { ...scope, view: 'article', articleId: omitted.receipt.articleId! },
        db,
        access,
      );
      if (omittedArticle.view !== 'article' || !omittedArticle.article.body)
        throw Error('Missing retained-source draft');
      expect(omittedArticle.article.references).toEqual([]);
      const omittedObjectId = omittedArticle.article.body.objectId;
      await expect(
        commandBrandMediaUser(
          context,
          {
            ...scope,
            operation: 'article.references',
            articleId,
            expectedRevision: original.revision,
            references: original.references,
            requestId: randomUUID(),
          },
          db,
          access,
        ),
      ).resolves.toMatchObject({
        result: { article: { revision: original.revision } },
      });
      const rewrite = await submit(
        {
          operation: 'rewrite',
          articleId,
          expectedRevision: original.revision,
          instructions: '缩短开头',
          requestId: randomUUID(),
        },
        { draft: { title: '店里见', text: '天冷了，店里见。' } },
        async () => {
          await commandBrandMediaUser(
            context,
            {
              ...scope,
              operation: 'article.publication',
              articleId,
              expectedRevision: original.revision,
              requestId: randomUUID(),
              change: {
                action: 'schedule',
                schedule: {
                  plannedAt: new Date(Date.now() + 86_400_000).toISOString(),
                  timezone: 'UTC',
                },
              },
            },
            db,
            access,
          );
        },
      );
      expect(rewrite.receipt).toMatchObject({
        state: 'conflict',
        draft: { title: '店里见' },
      });
      expect(await article()).toMatchObject({
        revision: original.revision + 1,
        body: original.body,
      });
      const sourceId = original.body?.objectId;
      if (!sourceId) throw Error('Missing original BrandMedia draft file');
      const [derived] = await db<{ id: string; object_id: string }[]>`
        select v.id,v.object_id from allrice_workbench_artifacts a
        join allrice_deliverable_versions v on v.id=a.version_id
        where a.run_id=${rewrite.receipt.id}`;
      if (!derived) throw Error('Missing BrandMedia conflict file');
      const derivedFile = await readWorkbenchFile(
        context,
        derived.object_id,
        db,
      );
      expect(derivedFile.object.id).toBe(derived.object_id);
      await expect(
        readArtifact(
          db,
          context,
          rewrite.binding.threadId,
          derived.id,
          false,
          true,
        ),
      ).resolves.toMatchObject({ object: { id: derived.object_id } });
      await expect(
        readArtifact(db, context, rewrite.binding.threadId, derived.id),
      ).rejects.toMatchObject({ code: 'artifact_not_found' });
      const files = await listWorkspaceFiles(context, root.workspaceId);
      expect(files.some(({ id }) => id === derived.object_id)).toBe(false);
      const now = new Date();
      const ordinaryTool: ExecutionContext = {
        executionId: randomUUID(),
        runId: randomUUID(),
        jobId: f.jobId,
        worker: { type: 'worker', id: randomUUID() },
        delegatedBy: { type: 'user', id: root.personId },
        organizationId: root.organizationId,
        workspaceId: root.workspaceId,
        startedAt: now.toISOString(),
        policySnapshot: {
          id: randomUUID(),
          organizationId: root.organizationId,
          subjectId: root.personId,
          version: 1,
          issuedAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + 60_000).toISOString(),
          memberships: context.memberships,
          grants: [
            {
              resourceType: 'storage_object',
              action: 'resource:read',
              workspaceId: root.workspaceId,
            },
          ],
        },
      };
      await expect(
        getToolBrokerFile(ordinaryTool, derived.object_id, db),
      ).rejects.toMatchObject({ code: 'not_found' });
      await expect(
        db.begin((tx) =>
          assertToolBrokerSourceFile(tx, ordinaryTool, {
            objectId: derived.object_id,
            checksum: derivedFile.object.checksum,
          }),
        ),
      ).rejects.toMatchObject({ code: 'not_found' });
      expect(
        (await listToolBrokerFiles(ordinaryTool, 50)).map(({ id }) => id),
      ).not.toContain(derived.object_id);
      await expect(
        listDeliverableVersions({
          context,
          workspaceId: root.workspaceId,
          objectId: derived.object_id,
        }),
      ).rejects.toMatchObject({ code: 'not_found' });
      const imageInput = {
        operation: 'image',
        articleId,
        expectedRevision: original.revision + 1,
        description: '冬季门店画面',
        requestId: randomUUID(),
      } satisfies BrandMediaAiInput;
      await db`update allrice_platform_model_settings set configuration=jsonb_set(configuration,'{imagesEnabled}','true') where singleton`;
      await db`update allrice_storage_objects set retention_until=clock_timestamp()-interval '1 second' where id=${sourceId}`;
      try {
        const expired = (await readBrandMediaAiRuns(context, access)).find(
          ({ id }) => id === rewrite.receipt.id,
        );
        expect(expired).toMatchObject({ state: 'conflict' });
        expect(expired?.draft).toBeUndefined();
        await expect(
          readBrandMediaAiRuns(context, access, { articleId }),
        ).rejects.toMatchObject({ code: 'source_unavailable' });
        await expect(
          readWorkbenchFile(context, derived.object_id, db),
        ).rejects.toMatchObject({ code: 'not_found' });
        await expect(enqueue(imageInput)).rejects.toMatchObject({
          code: 'source_unavailable',
        });
      } finally {
        await db`update allrice_storage_objects set retention_until=null where id=${sourceId}`;
      }
      await db`update allrice_platform_model_settings set configuration=jsonb_set(configuration,'{imagesEnabled}','false') where singleton`;
      await expect(enqueue(imageInput)).rejects.toMatchObject({
        code: 'image_channel_unavailable',
      });
      expect(imageProvider.provider).not.toHaveBeenCalled();
      await db`update allrice_platform_model_settings set configuration=jsonb_set(configuration,'{imagesEnabled}','true') where singleton`;
      const selected = await commandBrandMediaUser(
        context,
        {
          ...scope,
          operation: 'article.references',
          articleId,
          expectedRevision: imageInput.expectedRevision,
          references: [...original.references, legacy.pin],
          requestId: randomUUID(),
        },
        db,
        access,
      );
      if (selected.result.kind !== 'article')
        throw Error('Missing legacy reference fixture');
      const image = await submit(
        { ...imageInput, expectedRevision: selected.result.article.revision },
        { image: true },
      );
      expect(image.receipt.state).toBe('succeeded');
      expect((await article()).images).toHaveLength(1);
      expect(
        await db`select provider_request_id,usage from allrice_image_operations where run_id=${image.receipt.id}`,
      ).toEqual([
        {
          provider_request_id: 'fixture-image-response',
          usage: { inputTokens: 12, cachedInputTokens: null, outputTokens: 21 },
        },
      ]);
      expect(
        await db`select a.receipt->'usage' as usage from allrice_model_gateway_attempts a
          join allrice_model_gateway_calls c on c.id=a.call_id
          where c.binding#>>'{execution,runId}'=${image.receipt.id}
            and c.binding->>'model'='gpt-image-2.5-flare'`,
      ).toEqual([
        {
          usage: {
            inputTokens: 12,
            outputTokens: 21,
            totalTokens: 33,
            cachedInputTokens: null,
            usageComplete: true,
            cacheUsageKnown: false,
          },
        },
      ]);
      expect(imageProvider.provider).toHaveBeenCalledExactlyOnceWith(
        '冬季门店画面',
      );
      const pending = await enqueue({
        operation: 'topics',
        direction: '取消',
        requestId: randomUUID(),
      });
      expect(
        await enqueue({ ...pending.task.input, requestId: randomUUID() }),
      ).toMatchObject({
        task: { id: pending.task.id },
      });
      await expect(
        enqueue({
          operation: 'topics',
          direction: '第二个不同选题同时提交',
          requestId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'generation_busy' });
      const stopped = await cancelBrandMediaAiRun(
        context,
        access,
        pending.task.id,
      );
      expect(stopped.state).toBe('cancelled');
      const requestId = randomUUID();
      const revoked = await enqueue({
        operation: 'topics',
        direction: '撤权',
        requestId,
      });
      const inbox = await revoked.reserve();
      const request = {
        id: revoked.binding.nativeSessionId,
        requestId,
        messageId: randomUUID(),
        cursor: 5,
      };
      await inbox.accept(request.messageId, request.cursor);
      expect(
        await cancelBrandMediaAiRun(context, access, revoked.task.id),
      ).toMatchObject({ state: 'cancelling', canCancel: false });
      await expect(
        enqueue({
          operation: 'topics',
          direction: '未结算时防止重复生成',
          requestId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: 'generation_busy' });
      const interrupted = await enqueue({
        ...imageInput,
        expectedRevision: (await article()).revision,
        requestId: randomUUID(),
      });
      const interruptedInbox = await interrupted.reserve();
      await interruptedInbox.accept(randomUUID(), 5);
      const [previousMeter] = await db<
        { binding: ModelCallBinding; owner_id: string }[]
      >`select c.binding,a.owner_id from allrice_model_gateway_calls c
        join allrice_model_gateway_attempts a on a.call_id=c.id
        where c.binding#>>'{execution,runId}'=${image.receipt.id}
          and c.binding->>'model'='gpt-image-2.5-flare'`;
      if (!previousMeter) throw Error('Missing BrandMedia meter fixture');
      const operationId = randomUUID();
      await db.begin(async (tx) => {
        await tx`insert into allrice_image_operations
          (id,organization_id,workspace_id,owner_id,run_id,session_id,call_id,input_digest,operation,work_model,image_model,status,error_code)
          values (${operationId},${root.organizationId},${root.workspaceId},${root.personId},
            ${interrupted.task.id},${interrupted.binding.threadId},'brand-media:ai-image',
            'fixture-interrupted-before-send','generate','gpt-6.2-sol','gpt-image-2.5-flare',
            'running',${brandMediaImageBeforeSend})`;
        await openBrandMediaImageMeter(
          {
            ...previousMeter.binding,
            ownerId: previousMeter.owner_id,
            allriceThreadRef: interrupted.binding.threadId,
            execution: {
              ...previousMeter.binding.execution!,
              runId: interrupted.task.id,
            },
            native: {
              ...previousMeter.binding.native,
              sessionId: interrupted.binding.nativeSessionId,
              rootSessionId: interrupted.binding.nativeSessionId,
            },
          },
          operationId,
          'gpt-image-2.5-flare',
          '未送出的配图',
          signal,
          tx,
        );
      });
      const personal = await commandBrandMediaUser(
        context,
        {
          ...scope,
          operation: 'topic.add',
          candidate: {
            title: '独立人工选题',
            summary: '来源权限变化不影响这条记录。',
          },
          sourceRunId: null,
          publicationPlatform: 'wechat',
          requestId: randomUUID(),
        },
        db,
        access,
      );
      if (personal.result.kind !== 'topic') throw Error('Missing manual topic');
      await enterprise.revoke();
      await expect(
        readBrandMedia(context, { ...scope, view: 'topics' }, db, access),
      ).resolves.toMatchObject({ items: [{ id: personal.result.topic.id }] });
      await expect(
        readBrandMedia(context, { ...scope, view: 'articles' }, db, access),
      ).resolves.toMatchObject({ items: [] });
      await expect(
        readWorkbenchFile(context, derived.object_id, db),
      ).rejects.toMatchObject({ code: 'not_found' });
      await expect(
        readWorkbenchFile(context, omittedObjectId, db),
      ).rejects.toMatchObject({ code: 'not_found' });
      await expect(
        db.begin((tx) =>
          readArtifact(
            tx,
            context,
            rewrite.binding.threadId,
            derived.id,
            true,
            true,
          ),
        ),
      ).rejects.toMatchObject({ code: 'artifact_not_found' });
      await expect(
        listWorkbenchArtifacts(
          context,
          rewrite.binding.threadId,
          undefined,
          db,
        ),
      ).resolves.toMatchObject({ artifacts: [] });
      await db`update allrice_employee_module_bindings set revoked_at=clock_timestamp(),revision=revision+1
        where instance_id=${root.employeeInstanceId} and module_id=${brandMediaRelease.moduleId}`;
      await expect(
        relay.request('brand-media-ai', {
          ...request,
          output: {
            candidates: [{ title: '不得保存', summary: '授权已撤回' }],
          },
        }),
      ).rejects.toThrow();
      expect(
        await db`select id from allrice_brand_media_topics where source_run_id=${revoked.task.id}`,
      ).toEqual([]);
      const predecessor = await db`
        select h.phase,h.generation,vm.phase as vm_phase,vm.lease_owner,q.state,q.claim_generation
        from allrice_d_entry_account_hosts h
        join person_virtual_machines vm on vm.person_id=h.person_id
        join allrice_d_entry_task_queue q on q.person_id=h.person_id
        where h.person_id=${host.personId} and q.id=${interrupted.task.id}`;
      expect(predecessor).toMatchObject([
        {
          phase: 'running',
          vm_phase: 'running',
          lease_owner: null,
          state: 'running',
          generation: host.generation,
          claim_generation: host.generation,
        },
      ]);
      const successor = await f.takeover(true);
      const recoveryCandidates =
        await f.hostStore.readRecoveryCandidates(successor);
      expect(
        recoveryCandidates.some(
          ({ executionId }) => executionId === interrupted.task.id,
        ),
      ).toBe(true);
      for (const candidate of recoveryCandidates)
        await f.hostStore.recordRecovery(successor, candidate, {
          state: 'needs-reconciliation',
        });
      let adopted = await queue.recoverNext(successor);
      while (
        adopted &&
        (adopted.kind !== 'reconcile' ||
          adopted.task.id !== interrupted.task.id)
      )
        adopted = await queue.recoverNext(successor);
      if (adopted?.kind !== 'reconcile')
        throw Error('Missing adopted BrandMedia image');
      expect(adopted.task.id).toBe(interrupted.task.id);
      await reconcileAdoptedBrandMediaImage(successor, adopted.task, signal);
      await reconcileAdoptedBrandMediaImage(successor, adopted.task, signal);
      expect(
        await db`select status,error_code from allrice_image_operations where id=${operationId}`,
      ).toEqual([{ status: 'failed', error_code: brandMediaImageBeforeSend }]);
      expect(
        await db`select a.receipt->>'dispatchObserved' as sent,s.attempt_id as slot
          from allrice_model_gateway_calls c
          join allrice_model_gateway_attempts a on a.call_id=c.id
          left join allrice_model_gateway_slots s on s.attempt_id=a.id
          where c.binding#>>'{native,callId}'=${operationId}`,
      ).toEqual([{ sent: 'false', slot: null }]);
      expect(imageProvider.provider).toHaveBeenCalledOnce();
    } finally {
      try {
        await Promise.all([imageProvider.close(), relay.close()]);
      } finally {
        await db`update allrice_platform_model_settings set configuration=${db.json(imageConfiguration)} where singleton`;
        if (oldStorageRoot === undefined)
          delete process.env.ALLRICE_STORAGE_ROOT;
        else process.env.ALLRICE_STORAGE_ROOT = oldStorageRoot;
      }
    }
  }, 75_000);

  it('requires exact A3/A4 native acceptance and applies A5 to the production account model', async (test) => {
    const f = await setup();
    await openModelGate(test);
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const login = f.context;
    const task = await queue.enqueuePrompt(
      login,
      f.a,
      { requestId: 'model-source', input: {} },
      signal,
    );
    const held = await queue.reserve(f.initial);
    if (!held) throw Error('Missing fixture reservation');
    const armed = await queue.arm(f.initial, held, 'dispatch');
    if (!armed?.attempt) throw Error('Missing fixture attempt');
    const accepted = acceptance(armed);
    await queue.accepted(f.initial, armed, accepted);

    const guest = {
      modelAdapterId: 'd'.repeat(64),
      nativeInstanceId: randomUUID(),
      revoked: signal,
      readNativeAttemptFor: vi.fn<
        AccountNativeModelGuest['readNativeAttemptFor']
      >(async () => ({
        kind: 'assistant' as const,
        id: randomUUID(),
        turn: 1,
        cursor: SessionSeq(accepted.cursor),
        sourceTurn: 1,
        rootSessionId: f.a.nativeSessionId,
        delegated: false,
        inheritedPromptIndexes: [],
        observation: null,
        recipient: 'e'.repeat(43),
        prompts: [
          {
            sessionId: f.a.nativeSessionId,
            messageId: accepted.messageId,
            requestId: task.id,
            scopeId: randomUUID(),
            turn: 1,
          },
        ],
        promptIds: ['model-source'],
        scheduled: undefined,
      })),
      readScheduleCatalog: vi.fn(async () => []),
      readScheduleDelivery: vi.fn(async () => undefined),
      readManagedModelImageFor: vi.fn(async () => {
        throw Error('No image in the fixture');
      }),
      withNativeModelFirstWrite: vi.fn<
        NonNullable<AccountNativeModelGuest['withNativeModelFirstWrite']>
      >(async (_address, opening, active, write) => {
        const current = await guest.readNativeAttemptFor(
          login,
          { kind: 'session', sessionId: SessionId(f.a.nativeSessionId) },
          active,
        );
        if (
          !current ||
          current.recipient !== (opening as { recipient?: string }).recipient
        )
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        await write(active);
      }),
      accountMemoryPrompt: vi.fn(async () => ({
        revoked: signal,
        register: vi.fn(),
      })),
    };
    const excludeTeamHistory = vi.fn();
    const currentModel = vi.fn<ProductionAccountModelOwner['currentModel']>(
      async () => ({
        key: f.initial,
        guest,
        sessions: f.sessionNative,
        excludeTeamHistory,
        readAcceptedMessage: async () => null,
      }),
    );
    const authorize = createProductionAccountModel({
      runJournalOwners: () => [],
      currentModel,
    });
    const selector = {
      sessionId: f.a.nativeSessionId,
      adapterId: guest.modelAdapterId,
      recipient: 'e'.repeat(43),
    };
    await expect(
      authorize(f.initial, selector, 'assistant', signal),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    const native = await guest.readNativeAttemptFor(
      login,
      { kind: 'session', sessionId: SessionId(f.a.nativeSessionId) },
      signal,
    );
    if (!native?.recipient || !native.prompts[0])
      throw Error('Missing original fixture prompt');
    const occurrence = { ...native.prompts[0]!, requestId: 'model-source' };
    guest.readNativeAttemptFor.mockResolvedValue({
      ...native,
      prompts: [occurrence],
    });
    await expect(
      authorize(
        f.initial,
        { ...selector, recipient: 'f'.repeat(43) },
        'assistant',
        signal,
      ),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    expect(guest.accountMemoryPrompt).not.toHaveBeenCalled();
    const wake = {
      ...native,
      sourceTurn: 2,
      delegated: true,
      inheritedPromptIndexes: [0],
      prompts: [occurrence],
    };
    const adoptedObservation = {
      request: null,
      human: {
        occurrence,
        kind: 'ordinary-human-message',
        sequence: 0,
        digest: 'sha256:' + '1'.repeat(64),
      },
      proofState: 'adopted',
    } as const;
    guest.readNativeAttemptFor.mockResolvedValue(wake);
    await expect(
      authorize(f.initial, selector, 'assistant', signal),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    const activeRelay = {
      ...wake,
      teamRootRelay: true as const,
      observation: adoptedObservation,
    };
    guest.readNativeAttemptFor.mockResolvedValue(activeRelay);
    // A native relay already adopted by the inbox cannot start another
    // billable model call after its Team permission disappears.
    await expect(
      authorize(f.initial, selector, 'assistant', signal),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    const teamEmployee = await requireEmployeePanelsAccess(
      login,
      {
        workspaceId: f.a.workspaceId,
        employeeInstanceId: f.a.employeeInstanceId,
      },
      isolated.db,
    );
    const plugin = await changeTeamTaskPlugin(
      login,
      teamEmployee,
      {
        operation: 'install',
        revision: 0,
        employeeIds: [f.a.employeeInstanceId],
      },
      signal,
      isolated.db,
    );
    const teamGrantEpoch = await isolated.db.begin((tx) =>
      readTeamTaskPluginGrant(tx, f.a),
    );
    if (!teamGrantEpoch) throw Error('Missing Team grant after installation');
    const teamSelector = { ...selector, teamGrantEpoch };
    const teamWake = await authorize(
      f.initial,
      teamSelector,
      'assistant',
      signal,
    );
    expect(teamWake.execution.runId).not.toBe(task.id);
    expect(teamWake.context.sessionId).toBe(login.sessionId);
    expect(teamWake.memoryPrompt).toBeUndefined();
    expect(guest.accountMemoryPrompt).not.toHaveBeenCalled();
    await expect(teamWake.assertAdmission(signal)).resolves.toBeUndefined();
    const writeTeamFrame = vi.fn(async () => {});
    const dispatchTeamFrame = (tx: TransactionSql, wake = teamWake) =>
      withDEntryAccountFirstModelDispatch(
        wake.context,
        f.a,
        signal,
        writeTeamFrame,
        tx,
        () => wake.lockAdmission(signal, tx),
      );
    const runTeamFrame = (wake = teamWake) =>
      wake.withTeamFirstWrite!(signal, () =>
        isolated.db.begin((tx) => dispatchTeamFrame(tx, wake)),
      );
    // Direct in-tx lockAdmission without withTeamFirstWrite fails closed with ZERO in-tx Guest RPCs.
    const readsBeforeUnprepared = guest.readNativeAttemptFor.mock.calls.length;
    await expect(isolated.db.begin(dispatchTeamFrame)).rejects.toMatchObject({
      code: 'LEASE_CONFLICT',
    });
    expect(guest.readNativeAttemptFor.mock.calls.length).toBe(
      readsBeforeUnprepared,
    );
    const ownerReadsBeforeWire = currentModel.mock.calls.length;
    await teamWake.withTeamFirstWrite!(signal, () =>
      isolated.db.begin(async (tx) => {
        await dispatchTeamFrame(tx);
        expect(currentModel.mock.calls.slice(ownerReadsBeforeWire)).toEqual([
          [f.initial, expect.any(AbortSignal), tx],
        ]);
      }),
    );

    guest.readNativeAttemptFor.mockResolvedValue({
      ...native,
      prompts: [occurrence],
    });
    const history = await authorize(
      f.initial,
      { ...teamSelector, teamHistorySubjects: [f.b.employeeInstanceId] },
      'assistant',
      signal,
    );
    const writeHistoryFrame = vi.fn(async () => {});
    const dispatchHistory = (tx: TransactionSql) =>
      withDEntryAccountFirstModelDispatch(
        history.context,
        f.a,
        signal,
        writeHistoryFrame,
        tx,
        () => history.lockAdmission(signal, tx),
      );
    const runHistory = () =>
      history.withTeamFirstWrite!(signal, () =>
        isolated.db.begin(dispatchHistory),
      );
    await runHistory();
    await isolated.db`insert into allrice_d_entry_a2_revocation_freezes
      (organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
      values (${f.initial.organizationId},'instance',${f.b.workspaceId},${f.b.employeeInstanceId},1,
        clock_timestamp()+interval '1 minute')`;
    try {
      await expect(runHistory()).rejects.toMatchObject({
        code: 'LEASE_CONFLICT',
      });
      expect(writeHistoryFrame).toHaveBeenCalledOnce();
      expect(excludeTeamHistory).not.toHaveBeenCalled();
    } finally {
      await isolated.db`delete from allrice_d_entry_a2_revocation_freezes
      where organization_id=${f.initial.organizationId} and scope_kind='instance'
        and workspace_id=${f.b.workspaceId} and subject_id=${f.b.employeeInstanceId}`;
    }
    await isolated.db`update allrice_employee_instances set archived_at=now()
      where id=${f.b.employeeInstanceId}`;
    try {
      // The root grant and recipient are still current. Only the already
      // disclosed colleague changed after the model reference was prepared.
      expect(
        await isolated.db.begin((tx) => readTeamTaskPluginGrant(tx, f.a)),
      ).toBe(teamGrantEpoch);
      await expect(runHistory()).rejects.toMatchObject({
        code: 'AUTHORIZATION_DENIED',
      });
      expect(writeHistoryFrame).toHaveBeenCalledOnce();
      expect(excludeTeamHistory).toHaveBeenCalledExactlyOnceWith(
        f.a.nativeSessionId,
        teamGrantEpoch,
        'subjects',
        f.b.employeeInstanceId,
      );
    } finally {
      await isolated.db`update allrice_employee_instances set archived_at=null
        where id=${f.b.employeeInstanceId}`;
      guest.readNativeAttemptFor.mockResolvedValue(activeRelay);
    }

    const toggleLocked = deferred();
    const allowToggleClose = deferred();
    const toggle = withTeamTaskEmployeeMutation(f.a, signal, async () => {
      toggleLocked.resolve();
      await allowToggleClose.promise;
      guest.readNativeAttemptFor.mockResolvedValue({
        ...activeRelay,
        recipient: 'f'.repeat(43),
      });
    });
    await Promise.race([toggleLocked.promise, toggle]);
    try {
      // PG-B04: while set-ant-collab is in flight, ZERO PG idle-in-tx connections
      // hold team-task-employee advisory locks, yet in-process dispatch is fenced.
      await expect(runTeamFrame()).rejects.toMatchObject({
        code: 'LEASE_CONFLICT',
      });
      await expect(isolated.db.begin(dispatchTeamFrame)).rejects.toMatchObject({
        code: 'AUTHORIZATION_DENIED',
      });
    } finally {
      allowToggleClose.resolve();
      await toggle;
    }
    // An ordinary memory receipt can settle after its model recipient closes.
    await expect(
      isolated.db.begin((tx) => teamWake.assertAdmission(signal, tx)),
    ).resolves.toBeUndefined();
    // The employee opted out while the installed grant still exists.
    expect(
      await isolated.db.begin((tx) => readTeamTaskPluginGrant(tx, f.a)),
    ).toBe(teamGrantEpoch);
    await expect(runTeamFrame()).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    await expect(
      isolated.db.begin((tx) => teamWake.lockVocationalAdmission(signal, tx)),
    ).resolves.toBeUndefined();
    expect(writeTeamFrame).toHaveBeenCalledOnce();
    guest.readNativeAttemptFor.mockResolvedValue({
      ...activeRelay,
      kind: 'compaction',
    });
    await expect(
      authorize(f.initial, teamSelector, 'compaction', signal),
    ).resolves.toMatchObject({ teamRootRelay: true });
    guest.readNativeAttemptFor.mockResolvedValue(activeRelay);

    const rollbackTeamClaim = Error('restore original Team task claim');
    await expect(
      teamWake.withTeamFirstWrite!(signal, () =>
        isolated.db.begin(async (tx) => {
          await tx`update allrice_d_entry_task_queue
            set claim_id=${randomUUID()} where id=${task.id}`;
          await expect(dispatchTeamFrame(tx)).rejects.toMatchObject({
            code: 'AUTHORIZATION_DENIED',
          });
          await expect(
            teamWake.lockVocationalAdmission(signal, tx),
          ).rejects.toMatchObject({
            code: 'AUTHORIZATION_DENIED',
          });
          throw rollbackTeamClaim;
        }),
      ),
    ).rejects.toBe(rollbackTeamClaim);
    expect(writeTeamFrame).toHaveBeenCalledOnce();
    const disabledTeam = await changeTeamTaskPlugin(
      login,
      teamEmployee,
      {
        operation: 'configure',
        revision: plugin.revision,
        employeeChanges: [
          { employeeId: f.a.employeeInstanceId, enabled: false },
        ],
      },
      signal,
      isolated.db,
    );
    await expect(
      authorize(f.initial, teamSelector, 'assistant', signal),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    await expect(runTeamFrame()).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    expect(writeTeamFrame).toHaveBeenCalledOnce();
    guest.readNativeAttemptFor.mockResolvedValue({
      ...native,
      prompts: [occurrence],
    });
    const admitted = await authorize(f.initial, selector, 'assistant', signal);
    expect(admitted.memoryPrompt).toBeUndefined();
    guest.readNativeAttemptFor.mockResolvedValue({
      ...native,
      prompts: [occurrence],
      observation: adoptedObservation,
    });
    const withMemory = await authorize(
      f.initial,
      selector,
      'assistant',
      signal,
    );
    expect(withMemory.memoryPrompt).toBeDefined();
    expect(withMemory.context).toMatchObject({
      actor: login.actor,
      sessionId: login.sessionId,
      workspaceId: f.a.workspaceId,
      memberships: expect.arrayContaining([
        expect.objectContaining({
          userId: login.actor.id,
          organizationId: f.a.organizationId,
          active: true,
        }),
      ]),
    });
    expect(guest.accountMemoryPrompt).toHaveBeenCalledExactlyOnceWith(
      occurrence,
      expect.any(AbortSignal),
    );
    expect(admitted.execution.runId).toBe(task.id);
    expect(admitted.context.sessionId).toBe(login.sessionId);
    const locked = deferred();
    const release = deferred();
    const blocker = isolated.db.begin(async (tx) => {
      await tx`select id from allrice_d_entry_task_queue where id=${task.id} for update`;
      locked.resolve();
      await release.promise;
    });
    try {
      await locked.promise;
      await expect(admitted.assertAdmission(signal)).rejects.toMatchObject({
        code: '55P03',
      });
      const arriving = expect(
        authorize(f.initial, selector, 'assistant', signal),
      ).resolves.toMatchObject({ execution: { runId: task.id } });
      // Hold past one lock budget while staying within original admission's
      // acceptance window. The eventual read must still be for this claim.
      await new Promise<void>((resolve) => setTimeout(resolve, 650));
      release.resolve();
      await arriving;
    } finally {
      release.resolve();
      await blocker;
    }
    await expect(admitted.assertAdmission(signal)).resolves.toBeUndefined();
    const unlockedReads = currentModel.mock.calls.length;
    await isolated.db.begin(async (tx) => {
      await admitted.assertAdmission(signal, tx);
      expect(currentModel.mock.calls.slice(unlockedReads)).toEqual([
        [f.initial, expect.any(AbortSignal), tx],
      ]);
    });
    const binding = await admitted.bind(
      {
        context: admitted.context,
        vm: f.initial,
        execution: admitted.execution,
        employeeInstanceId: f.a.employeeInstanceId,
        employeeRelease: admitted.identity.employeeVersionId,
        allriceThreadRef: f.a.threadId,
        native: {
          instanceId: guest.nativeInstanceId,
          profile: guest.modelAdapterId,
          sessionId: f.a.nativeSessionId,
          rootSessionId: f.a.nativeSessionId,
          parentSessionId: null,
          callId: randomUUID(),
        },
        executionGeneration: '4.0',
        gatewayRelease: 'fixture',
        provider: 'deepseek',
        model: 'fixture',
      },
      signal,
    );
    await binding.assertCanIssue(signal);
    const { db } = isolated;
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${task.id},${f.a.organizationId},${f.a.workspaceId},${f.a.personId},'running','{"generation":"4.0"}')
      on conflict do nothing`;
    await db`insert into allrice_organization_industry_packs
      (organization_id,pack_id,pack_version,release_digest,updated_by,reason)
      values (${f.a.organizationId},${MATERIALS_SCIENCE_PACK_ID},${MATERIALS_SCIENCE_PACK_VERSION},
        ${MATERIALS_SCIENCE_PACK_RELEASE_DIGEST},${f.a.personId},'Protected delivery fixture')`;
    const prepareDelivery = async () => {
      const fence = await readSkillDispatchFence(admitted.identity, signal, db);
      const selected = await authorize(
        f.initial,
        { ...selector, skillHistoryFence: fence + ':pack' },
        'assistant',
        signal,
      );
      if (!selected.withSourceDelivery)
        throw Error('Missing protected delivery fence');
      return selected.withSourceDelivery;
    };
    const firstOptOut = await prepareDelivery();

    const noWrite = vi.fn(async () => {});
    const loginDeadline = modelSelection.readDEntryLoginDispatchDeadline;
    const clock = vi.spyOn(performance, 'now');
    const loginProof = vi
      .spyOn(modelSelection, 'readDEntryLoginDispatchDeadline')
      .mockImplementationOnce(async (tx, context) => {
        const deadline = await loginDeadline(tx, context);
        clock.mockReturnValue(performance.now() + 5_001);
        return deadline;
      });
    try {
      await expect(firstOptOut(signal, noWrite)).rejects.toMatchObject({
        name: 'TimeoutError',
        message: 'Account authority read deadline',
      });
      expect(loginProof).toHaveBeenCalledOnce();
      expect(noWrite).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      loginProof.mockRestore();
    }

    const occupiedPool = database.createDedicatedDatabase(db, {
      max: 1,
      lockTimeoutMs: 500,
      statementTimeoutMs: 1500,
    });
    const occupied = deferred();
    const freeCheckout = deferred();
    const holding = occupiedPool.begin(async (tx) => {
      await tx`select 1`;
      occupied.resolve();
      await freeCheckout.promise;
    });
    const receiptHeld = deferred();
    const releaseReceipt = deferred();
    const begin = db.begin.bind(db);
    const delayedCommit = vi.spyOn(db, 'begin').mockImplementationOnce((async (
      run: (tx: TransactionSql) => Promise<unknown>,
    ) => {
      const result = await begin(run);
      receiptHeld.resolve();
      await releaseReceipt.promise;
      return result;
    }) as typeof db.begin);
    const sendOnce = vi.fn(async (active: AbortSignal) => {
      active.throwIfAborted();
    });
    let receiptSettled = false;
    const delivery = firstOptOut(signal, sendOnce).finally(() => {
      receiptSettled = true;
    });
    void delivery.catch(() => {});
    try {
      await Promise.race([receiptHeld.promise, delivery]);
      await Promise.race([occupied.promise, holding]);
      const statements: string[] = [];
      occupiedPool.options.debug = (_id, statement) =>
        statements.push(statement);
      vi.mocked(database.getDatabase).mockReturnValueOnce(occupiedPool);
      await expect(firstOptOut(signal, noWrite)).rejects.toMatchObject({
        name: 'TimeoutError',
        message: 'Account authority read deadline',
      });
      expect(noWrite).not.toHaveBeenCalled();
      expect(receiptSettled).toBe(false);
      expect(sendOnce).toHaveBeenCalledOnce();
      expect(sendOnce.mock.calls[0]![0].aborted).toBe(false);
      freeCheckout.resolve();
      await holding;
      await occupiedPool`select 2`;
      expect(statements.some((sql) => sql.includes('rollback'))).toBe(true);
      expect(
        statements.some((sql) => sql.includes('transaction_timeout')),
      ).toBe(false);
      releaseReceipt.resolve();
      await expect(delivery).resolves.toBeUndefined();
      expect(sendOnce).toHaveBeenCalledOnce();
    } finally {
      delayedCommit.mockRestore();
      releaseReceipt.resolve();
      freeCheckout.resolve();
      await Promise.allSettled([holding, delivery]);
      await occupiedPool.end({ timeout: 0 });
    }

    const lostReceipt = Object.assign(
      Error('Fixture lost the COMMIT receipt'),
      {
        code: 'CONNECTION_CLOSED',
      },
    );
    const missingCommit = vi.spyOn(db, 'begin').mockImplementationOnce((async (
      run: (tx: TransactionSql) => Promise<unknown>,
    ): Promise<unknown> => {
      await begin(run);
      throw lostReceipt;
    }) as typeof db.begin);
    sendOnce.mockClear();
    try {
      await expect(firstOptOut(signal, sendOnce)).rejects.toBe(lostReceipt);
      expect(sendOnce).toHaveBeenCalledOnce();
      expect(sendOnce.mock.calls[0]![0].reason).toBe(lostReceipt);
    } finally {
      missingCommit.mockRestore();
    }

    const responseText = '0123456789abcdef'.repeat(65);
    const upstream = createServer((req, reply) => {
      req.resume();
      req.once('end', () => {
        reply.writeHead(200, { 'content-type': 'text/event-stream' });
        reply.end(
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        );
      });
    });
    const upstreamUrl = await listen(upstream);
    const transport = createOwnedModelTransport('protected-delivery-fixture');
    const previousDebug = db.options.debug;
    const samples = [];
    try {
      const samplesToRun = [
        [false, 65],
        [true, 1],
        [true, 8],
        [true, 65],
        [true, 130],
        [true, 1_040],
      ] as const;
      for (const [coalesced, frameCount] of samplesToRun) {
        const width = responseText.length / frameCount;
        const deltas = Array.from({ length: frameCount }, (_, index) =>
          responseText.slice(index * width, (index + 1) * width),
        );
        const times: number[] = [];
        const backends = new Set<number>();
        const writeBackends = new Set<number>();
        let recording = false;
        let sql = 0;
        let lockStatements = 0;
        const locksPerWrite: number[] = [];
        const connectionsPerWrite: number[] = [];
        db.options.debug = (id, statement) => {
          if (recording) {
            sql++;
            backends.add(id);
            writeBackends.add(id);
            if (/for share|pg_try_advisory_xact_lock_shared/i.test(statement))
              lockStatements++;
          }
        };
        const fixture = await gatewayFixture({
          authority: {
            async assertCall(_binding, active) {
              active.throwIfAborted();
            },
            async authorizeUsage() {
              throw Error('Unexpected fixture usage request');
            },
            async confirmOwnerStopped() {
              throw Error('Unexpected fixture reconciliation');
            },
            openDelivery: () => ({
              signal,
              ...(coalesced && { coalescePayload: true }),
              async close() {},
              async deliver(active, write) {
                const started = performance.now();
                recording = true;
                lockStatements = 0;
                writeBackends.clear();
                try {
                  await firstOptOut(active, (current) =>
                    write(() => current.throwIfAborted(), current),
                  );
                } finally {
                  recording = false;
                  locksPerWrite.push(lockStatements);
                  connectionsPerWrite.push(writeBackends.size);
                  times.push(performance.now() - started);
                }
              },
            }),
          },
          provider: {
            classify: () => ({
              kind: 'model',
              protocol: 'openai-chat-completions',
            }),
            fetchOwned: transport.fetchOwned,
            requireTransportProof: true,
            async *stream(call, _input, active) {
              const response = await fetch(upstreamUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model: call.model }),
                signal: active,
              });
              await response.text();
              for (const text of deltas)
                yield { type: 'text-delta', index: 0, text };
              yield { type: 'finish', reason: { kind: 'stop' } };
            },
          },
        });
        try {
          const started = performance.now();
          let firstResult = 0;
          const frames: string[] = [];
          for await (const frame of fixture.adapter.stream(
            fixture.input(signal),
          )) {
            if (frame.type !== 'text-delta') continue;
            if (!frames.length) firstResult = performance.now() - started;
            frames.push(frame.text);
          }
          expect(frames).toEqual(deltas);
          expect(times).toHaveLength(
            coalesced ? Math.min(2, frameCount) : frameCount,
          );
          expect(connectionsPerWrite).toEqual(times.map(() => 1));
          times.sort((a, b) => a - b);
          samples.push({
            coalesced,
            frameCount,
            responseBytes: Buffer.byteLength(responseText),
            writes: times.length,
            sql,
            physicalConnections: backends.size,
            maxConnectionsPerWrite: Math.max(...connectionsPerWrite),
            maxLockStatementsPerWrite: Math.max(...locksPerWrite),
            firstResultMs: firstResult,
            authorizationAndWriteP50Ms:
              times[Math.ceil(times.length * 0.5) - 1],
            authorizationAndWriteP95Ms:
              times[Math.ceil(times.length * 0.95) - 1],
          });
        } finally {
          await fixture.close();
        }
      }
      const [baseline, single, ...bursts] = samples;
      for (const sample of bursts) {
        expect(sample.sql).toBe(single!.sql * 2);
        expect(sample.sql).toBeLessThan(baseline!.sql / 8);
      }
      console.info(
        'Protected skill response SQL and latency samples',
        JSON.stringify(samples),
      );
    } finally {
      db.options.debug = previousDebug;
      await transport.close();
      await closeServer(upstream);
    }
    const entered = deferred();
    const finishDrain = deferred();
    const write = vi.fn(async () => {
      entered.resolve();
      await finishDrain.promise;
    });
    const delivering = firstOptOut(signal, write);
    void delivering.catch(() => {});
    const setEmployeePack = (enabled: boolean) =>
      setMeIndustryPackEmployees(
        login,
        MATERIALS_SCIENCE_PACK_ID,
        {
          workspaceId: f.a.workspaceId,
          employeeIds: [f.a.employeeInstanceId],
          enabled,
        },
        db,
      );
    try {
      await Promise.race([entered.promise, delivering]);
      // The withdrawal can commit while a previously queued write is draining.
      await setEmployeePack(false);
    } finally {
      finishDrain.resolve();
      await delivering;
    }
    await expect(firstOptOut(signal, write)).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    expect(write).toHaveBeenCalledOnce();
    await setEmployeePack(true);
    const orgDisable = await prepareDelivery();
    await db`update allrice_organization_industry_packs set enabled=false,revision=revision+1
      where organization_id=${f.a.organizationId} and pack_id=${MATERIALS_SCIENCE_PACK_ID}`;
    await expect(orgDisable(signal, write)).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    expect(write).toHaveBeenCalledOnce();
    await changeTeamTaskPlugin(
      login,
      teamEmployee,
      {
        operation: 'configure',
        revision: disabledTeam.revision,
        employeeChanges: [
          { employeeId: f.a.employeeInstanceId, enabled: true },
        ],
      },
      signal,
      isolated.db,
    );
    const freshGrant = await isolated.db.begin((tx) =>
      readTeamTaskPluginGrant(tx, f.a),
    );
    expect(freshGrant).not.toBe(teamGrantEpoch);
    if (!freshGrant) throw Error('Missing reinstalled Team grant');
    guest.readNativeAttemptFor.mockResolvedValue({
      ...wake,
      teamRootRelay: true,
      observation: adoptedObservation,
    });
    const freshWake = await authorize(
      f.initial,
      { ...selector, teamGrantEpoch: freshGrant },
      'assistant',
      signal,
    );
    await revokeSession(f.login.token);
    await expect(binding.assertCanIssue(signal)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    await expect(runTeamFrame(freshWake)).rejects.toMatchObject({
      code: 'authorization_denied',
    });
    expect(writeTeamFrame).toHaveBeenCalledOnce();
  }, 30_000);

  it(
    'executes native recurring reminders with managed capabilities and writes BrandMedia topics for the same employee',
    { timeout: 120_000 },
    async (test) => {
      brandFixture.published = true;
      test.onTestFinished(() => {
        brandFixture.published = false;
      });

      const f = await setup({
        productionFence: true,
        historicalEmployee: true,
      });
      await openModelGate(test);
      const { db } = isolated;
      const context = f.context;
      const host = f.initial;
      const stop = new AbortController();
      const shutdown = new Error('Native schedule fixture is closing');
      const active = AbortSignal.any([
        stop.signal,
        AbortSignal.timeout(100_000),
      ]);
      const { generation, ...vm } = host;
      const queue = createDEntryTaskQueue(db, f.hostStore);
      await queue.configureAccount(host.personId, 1);
      const identity = await requireEmployeePanelsAccess(
        context,
        {
          workspaceId: f.a.workspaceId,
          employeeInstanceId: f.a.employeeInstanceId,
          threadId: f.a.threadId,
        },
        db,
      );
      const model = {
        provider: 'openai-codex',
        model: 'gpt-6.2-sol',
        reasoningEffort: 'high',
      } as const;
      const { connectionId } = (await readPlatformModelSettings(db))
        .configuration;
      await db`update allrice_model_connections set status='ready' where id=${connectionId}`;

      const [slot] = await db<
        { revision: string }[]
      >`select extract(epoch from updated_at)::text as revision
        from allrice_codex_subscriptions where slot=1 and enabled`;
      if (!slot) throw Error('Missing fixture Codex slot');
      const codex = { connectionId, slot: 1 as const, revision: slot.revision };
      const cleanup: (() => Promise<void>)[] = [];
      const roots: string[] = [];
      const assistantCalls: ModelCallBinding[] = [];
      const compactionCalls: ModelCallBinding[] = [];
      const scheduledTools: string[][] = [];
      const stepsByRun = new Map<string, number>();
      const scheduleListIds = new Map<string, string>();
      let summaryRunId: string | undefined;
      let backgroundRunId: string | undefined;
      let echoRunId: string | undefined;
      let followScheduleRunId: string | undefined;
      const diagnostics: Error[] = [];
      const scheduleWarnings: string[] = [];
      function recordDiagnostic(message: string, cause: unknown) {
        const seen = new Set<Error>();
        for (
          let error = cause;
          error instanceof Error && !seen.has(error);
          error = error.cause
        ) {
          if (error === shutdown) return;
          seen.add(error);
        }
        diagnostics.push(new Error(message, { cause }));
      }
      const accountReads: { command: string; id: string; vocational?: true }[] =
        [];
      const brandRoot: { binding?: DEntryEmployeeSessionBinding } = {};
      let titleReferences = 0;
      let brandRelay: Awaited<ReturnType<typeof openBrandMediaControlFixture>>;
      const candidate = {
        title: '隔离账号的原生选题',
        summary: '检查账号工具与自动轮次隔离。',
      };
      const historicalTopic = {
        title: '真人授权读取的历史选题',
        summary: '只在具备品牌读取授权的真人轮出现。',
      };
      const humanSteps = 9;
      const echoSteps = 3;
      const remembered = {
        summary: '隔离员工已确认的测试记忆',
        details: 'Exact body of the isolated employee memory. '
          .repeat(12)
          .trim(),
      };
      const publicReport = 'Report reference AR-7138';
      const compactedSummary = publicReport;
      const build = {
        sourceSha: 'a'.repeat(40),
        sourceTree: 'b'.repeat(40),
        manifestDigest: 'sha256:' + 'c'.repeat(64),
        webBuildId: 'schedule-capability-fixture',
      };
      const memory = selectNativeMemoryConfiguration(
        createProductionNativeMemorySource(),
        build,
      );
      const { skills } = await readOfficialSkillSources(
        active,
        vocationalManagedTools,
      );
      const market = skills.find(({ name }) => name === 'market-data');
      if (!market) throw Error('Missing official market-data Skill');
      const marketTools = vocationalTools.filter(({ ref }) =>
        market.requiredToolRefs.includes(ref),
      );
      expect(marketTools).toHaveLength(2);
      const quote = marketTools.find(({ ref }) => ref === 'market.quote');
      if (!quote) throw Error('Missing market quote declaration');
      const modelExecution = createProductionNativeModelExecution(
        undefined,
        undefined,
        { workerId: randomUUID(), storageRoot: isolated.storageRoot },
      );
      const store = createPostgresModelGatewayStore(db);
      const references = createNativeModelCallReferences(
        modelExecution.authority,
        active,
      );
      const transport = createOwnedModelTransport('scheduled-model-fixture');
      cleanup.push(() => transport.close());
      let origin: string;
      let bareScheduleWrites = 0;
      const reminder = 'Isolated automation reminder.';
      const recurringPrompt = 'Return the isolated automation reminder.';
      const gateway = createModelGateway({
        ownerId: randomUUID(),
        authority: {
          ...modelExecution.authority,
          async withAccountModelDispatch(
            call,
            signal,
            routeAuthority,
            _effort,
            send,
            existingTransaction,
          ) {
            if (!routeAuthority?.codex)
              throw Error('Missing exact Codex grant');
            const target = call.native.brandMediaAi
              ? brandRoot.binding
              : session;
            if (!target) throw Error('Missing model target');
            const scope = { ...target, codex: routeAuthority.codex };
            await withAccountModelDispatchTransaction(
              !!call.native.scheduledMessageIds,
              signal,
              existingTransaction,
              async (transaction, routeSignal) =>
                withDEntryAccountModelPoolDispatch(
                  scope,
                  {
                    connectionId,
                    model: call.model,
                    reasoningEffort: model.reasoningEffort,
                  },
                  routeSignal,
                  async (tx) => {
                    if (
                      call.native.scheduledMessageIds &&
                      !existingTransaction
                    ) {
                      if (!transaction)
                        throw Error('Schedule lost its route transaction');
                      const [route] = await tx<
                        { pid: number }[]
                      >`select pg_backend_pid() as pid`;
                      const [business] = await transaction<
                        { pid: number }[]
                      >`select pg_backend_pid() as pid`;
                      expect(route?.pid).toBe(business?.pid);
                      bareScheduleWrites += 1;
                    }
                    await withDEntryAccountFirstModelDispatch(
                      call.native.scheduledOnly ? undefined : call.context,
                      scope,
                      routeSignal,
                      (assertLoginCurrent) =>
                        send(
                          transaction as Parameters<typeof send>[0],
                          assertLoginCurrent,
                          routeSignal,
                        ),
                      tx,
                      call.native.scheduledMessageIds
                        ? undefined
                        : (modelExecution.authority.teamModelDispatchGuard?.(
                            call,
                            routeSignal,
                          ) ??
                            ((locked, writer, readLockedPrincipal) =>
                              modelExecution.authority.lockAccountExecution!(
                                call,
                                writer,
                                locked,
                                readLockedPrincipal,
                              ))),
                    );
                  },
                  transaction,
                ),
            );
          },
        },
        store,
        async readTrustedContext(...args) {
          if (!installedModel.readMemoryIndex)
            throw Error('Missing native memory context');
          return installedModel
            .readMemoryIndex(...args)
            .catch((cause: unknown) => {
              recordDiagnostic(
                'Seal the isolated native memory context',
                cause,
              );
              throw cause;
            });
        },
        async withTrustedContext(...args) {
          if (!installedModel.withMemoryIndex)
            throw Error('Missing native memory dispatch');
          return installedModel
            .withMemoryIndex(...args)
            .catch((cause: unknown) => {
              recordDiagnostic(
                'Dispatch with the isolated native memory context',
                cause,
              );
              throw cause;
            });
        },
        admission: new FixtureAdmission().injection,
        provider: {
          classify(input) {
            const url = new URL(
              input instanceof Request ? input.url : String(input),
            );
            return url.href === origin + '/fixture-upstream'
              ? { kind: 'model', protocol: 'openai-responses' }
              : null;
          },
          fetchOwned: transport.fetchOwned,
          async assertDispatchCurrent(signal) {
            signal.throwIfAborted();
            return { codex, assertCurrent: () => signal.throwIfAborted() };
          },
          async *stream(call, input, signal) {
            try {
              if (!call.native.brandMediaAi)
                expect(
                  input.tools?.map(({ name }) => name) ?? [],
                ).not.toContain(brandMediaAiTool);
              if (call.native.scheduledOnly || call.native.brandMediaAi)
                expect(input.system ?? '').not.toContain(remembered.summary);
              if (call.native.scheduledOnly) {
                scheduledTools.push(input.tools?.map(({ name }) => name) ?? []);
                expect(JSON.stringify(input.messages)).not.toContain(
                  historicalTopic.title,
                );
                expect(JSON.stringify(input.messages)).not.toContain(
                  remembered.details,
                );
                expect(JSON.stringify(input.messages)).not.toContain(
                  remembered.summary,
                );
              }
              const response = await fetch(origin + '/fixture-upstream', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ model: call.model }),
                signal,
              });
              expect(response.status).toBe(200);
              await response.text();
              if (call.native.attemptKind === 'compaction') {
                expect(input.purpose).toBe('compaction');
                expect(JSON.stringify(input.messages)).toContain(publicReport);
                expect(JSON.stringify(input.messages)).not.toContain(
                  remembered.summary,
                );
                compactionCalls.push(call);
                yield { type: 'text-delta', index: 0, text: compactedSummary };
                yield { type: 'finish', reason: { kind: 'stop' } };
                return;
              }
              let step = 0;
              if (call.native.attemptKind === 'assistant') {
                assistantCalls.push(call);
                const run = call.execution.runId;
                step = (stepsByRun.get(run) ?? 0) + 1;
                stepsByRun.set(run, step);
              }
              if (call.native.scheduledOnly && step === 1) {
                const previous = assistantCalls.findLast(
                  (earlier) =>
                    earlier.native.scheduledOnly &&
                    earlier.execution.runId !== call.execution.runId,
                );
                if (previous) {
                  expect(input.messages).toContainEqual(
                    expect.objectContaining({
                      role: 'tool',
                      toolCallId: scheduleListIds.get(previous.execution.runId),
                      isError: false,
                      content: [
                        {
                          type: 'text',
                          text: expect.stringContaining(
                            '当前上下文无法核对提醒正文的授权。',
                          ),
                        },
                      ],
                    }),
                  );
                  expect(input.messages).toContainEqual(
                    expect.objectContaining({
                      role: 'user',
                      id: call.native.scheduledMessageIds?.[0],
                      source: { kind: 'schedule' },
                      content: [
                        {
                          type: 'text',
                          text: expect.stringContaining(recurringPrompt),
                        },
                      ],
                    }),
                  );
                  expect(input.messages).not.toContainEqual(
                    expect.objectContaining({
                      role: 'assistant',
                      content: [{ type: 'text', text: reminder }],
                    }),
                  );
                }
              }
              if (call.native.brandMediaAi) {
                expect(JSON.stringify(input.messages)).not.toContain(
                  'workspace_brand_media_read',
                );
                expect(JSON.stringify(input.messages)).not.toContain(
                  '已授权读取品牌自媒体记录',
                );
                if (step === 1) {
                  expect(input.tools?.map(({ name }) => name)).toEqual([
                    brandMediaAiTool,
                  ]);
                  yield {
                    type: 'tool-call-delta',
                    index: 0,
                    id: ToolCallId(randomUUID()),
                    name: brandMediaAiTool,
                    argumentsDelta: JSON.stringify({
                      candidates: [candidate],
                      draft: null,
                      image: null,
                    }),
                  };
                } else {
                  expect(input.tools ?? []).toEqual([]);
                  expect(JSON.stringify(input.messages)).toContain('succeeded');
                  yield { type: 'text-delta', index: 0, text: 'Topics saved.' };
                }
                yield {
                  type: 'finish',
                  reason: { kind: step === 1 ? 'tool-calls' : 'stop' },
                };
                return;
              }
              if (call.execution.runId === summaryRunId && step) {
                expect(input.system).toContain(remembered.summary);
                yield {
                  type: 'text-delta',
                  index: 0,
                  text: `${remembered.summary}\n${publicReport}`,
                };
                yield { type: 'finish', reason: { kind: 'stop' } };
                return;
              }
              if (call.execution.runId === backgroundRunId && step) {
                yield {
                  type: 'text-delta',
                  index: 0,
                  text: 'Background read.',
                };
                yield { type: 'finish', reason: { kind: 'stop' } };
                return;
              }
              if (call.execution.runId === echoRunId && step) {
                expect(JSON.stringify(input.messages)).toContain(
                  remembered.details,
                );
                if (step === 1) {
                  yield {
                    type: 'tool-call-delta',
                    index: 0,
                    id: ToolCallId(randomUUID()),
                    name: 'workspace_brand_media_read',
                    argumentsDelta: '{"view":"topics"}',
                  };
                } else if (step === 2) {
                  expect(JSON.stringify(input.messages)).toContain(
                    historicalTopic.title,
                  );
                  yield {
                    type: 'tool-call-delta',
                    index: 0,
                    id: ToolCallId(randomUUID()),
                    name: 'schedule_list',
                    argumentsDelta: '{}',
                  };
                } else {
                  yield {
                    type: 'text-delta',
                    index: 0,
                    text:
                      'A later reply repeats the previous memory: ' +
                      remembered.details,
                  };
                }
                yield {
                  type: 'finish',
                  reason: { kind: step < echoSteps ? 'tool-calls' : 'stop' },
                };
                return;
              }
              if (call.execution.runId === followScheduleRunId && step) {
                const previous = assistantCalls.findLast(
                  ({ native }) => native.scheduledOnly,
                );
                if (!previous) throw Error('Missing earlier automation result');
                expect(JSON.stringify(input.messages)).not.toContain(
                  historicalTopic.title,
                );
                expect(input.messages).not.toContainEqual(
                  expect.objectContaining({
                    role: 'assistant',
                    content: [
                      {
                        type: 'text',
                        text:
                          'A later reply repeats the previous memory: ' +
                          remembered.details,
                      },
                    ],
                  }),
                );
                expect(input.messages).toContainEqual(
                  expect.objectContaining({
                    role: 'tool',
                    toolCallId: scheduleListIds.get(previous.execution.runId),
                    isError: false,
                  }),
                );
                yield {
                  type: 'text-delta',
                  index: 0,
                  text: 'Reminder delivered.',
                };
                yield { type: 'finish', reason: { kind: 'stop' } };
                return;
              }
              const human = !call.native.scheduledOnly && step > 0;
              if (human && step === 1) {
                const checkpoint = input.messages.find(
                  (message) =>
                    message.role === 'user' &&
                    message.source?.kind === 'compact-checkpoint',
                );
                expect(checkpoint?.content).toContainEqual(
                  expect.objectContaining({ text: compactedSummary }),
                );
              }
              const memoryRead = human && step === 4;
              const marketRead = human && step === 5;
              const create = human && step === 6;
              const read = human && step === 7;
              const list = call.native.scheduledOnly
                ? step === 1
                : human && (step <= 3 || step === 8);
              if (memoryRead) {
                expect(input.tools).toEqual(
                  expect.arrayContaining([
                    expect.objectContaining({ name: 'schedule_create' }),
                    expect.objectContaining({
                      name: 'workspace_brand_media_read',
                    }),
                    ...marketTools.map(({ name }) =>
                      expect.objectContaining({ name }),
                    ),
                    expect.objectContaining({
                      name: 'mcp__allrice__memory_read',
                    }),
                    expect.objectContaining({
                      name: 'mcp__allrice__memory_remember',
                    }),
                  ]),
                );
                expect(input.messages).toContainEqual(
                  expect.objectContaining({
                    source: expect.objectContaining({
                      kind: 'repeat-tool-reminder',
                      summary: 'schedule_list × 3',
                    }),
                  }),
                );
                yield {
                  type: 'tool-call-delta',
                  index: 0,
                  id: ToolCallId(randomUUID()),
                  name: 'mcp__allrice__memory_read',
                  argumentsDelta: '{"number":1}',
                };
              } else if (marketRead) {
                expect(JSON.stringify(input.messages)).toContain(
                  remembered.details,
                );
                yield {
                  type: 'tool-call-delta',
                  index: 0,
                  id: ToolCallId(randomUUID()),
                  name: quote.name,
                  argumentsDelta: '{"symbol":"AAPL"}',
                };
              } else if (read) {
                expect(JSON.stringify(input.messages)).toContain('123');
                yield {
                  type: 'tool-call-delta',
                  index: 0,
                  id: ToolCallId(randomUUID()),
                  name: 'workspace_brand_media_read',
                  argumentsDelta: JSON.stringify({ view: 'topics' }),
                };
              } else if (create) {
                expect(input.tools?.map(({ name }) => name)).toContain(
                  'schedule_create',
                );
                expect(JSON.stringify(input.messages)).not.toContain(
                  historicalTopic.title,
                );
                yield {
                  type: 'tool-call-delta',
                  index: 0,
                  id: ToolCallId(randomUUID()),
                  name: 'schedule_create',
                  argumentsDelta: JSON.stringify({
                    title: 'Isolated recurring reminder',
                    prompt: recurringPrompt,
                    every_seconds: 60,
                  }),
                };
              } else if (list) {
                expect(input.tools?.map(({ name }) => name)).toContain(
                  'schedule_list',
                );
                if (human && step === 8) {
                  expect(JSON.stringify(input.messages)).toContain(
                    historicalTopic.title,
                  );
                  const names = input.tools?.map(({ name }) => name);
                  expect(names).not.toContain('schedule_create');
                  expect(names).not.toContain('schedule_update');
                  expect(names).not.toContain('web_search');
                }
                // The native repeat-tool-reminder carries its chain over
                // scheduled inbox messages. The third list produces a notice.
                const id = ToolCallId(randomUUID());
                scheduleListIds.set(call.execution.runId, id);
                yield {
                  type: 'tool-call-delta',
                  index: 0,
                  id,
                  name: 'schedule_list',
                  argumentsDelta: '{}',
                };
              } else {
                if (call.native.scheduledOnly)
                  expect(input.messages).toContainEqual(
                    expect.objectContaining({
                      role: 'tool',
                      toolCallId: scheduleListIds.get(call.execution.runId),
                      isError: false,
                    }),
                  );
                yield {
                  type: 'text-delta',
                  index: 0,
                  text: call.native.scheduledOnly
                    ? reminder
                    : human
                      ? 'Reminder set. ' + remembered.details
                      : 'Isolated reminder',
                };
              }
              yield {
                type: 'finish',
                reason: {
                  kind:
                    memoryRead || marketRead || read || create || list
                      ? 'tool-calls'
                      : 'stop',
                },
              };
            } catch (cause) {
              recordDiagnostic('Isolated provider stream', cause);
              throw cause;
            }
          },
        },
      });
      cleanup.push(() => gateway.close());
      const egress = createProductionEgressAuthority({
        accountHost: true,
        startup: {
          catalog: () => {
            throw Error('Unexpected legacy catalog');
          },
        },
        modelRoute: model,
        modelAuthority: modelExecution.authority,
        lifetime: active,
      });
      type Attach = typeof modelExecution.attach;
      let installedModel: Awaited<ReturnType<Attach>>;
      let fixture: Awaited<ReturnType<typeof setupNativeWebFixture>>;
      async function control<T>(
        command: string,
        args: object,
        signal = active,
      ): Promise<T> {
        const result = await native.readAccountControl(
          '3'.repeat(64),
          JSON.stringify({ generation, command, args }),
          (checking) => fixture.current(context, host, checking),
          signal,
        );
        if (!result || typeof result !== 'object' || !('value' in result))
          throw Error('Missing native account control result: ' + command);
        return result.value as T;
      }
      type Inbox = {
        messageId: string;
        cursor: number;
        terminal: 'succeeded' | 'failed' | null;
      };
      function readInbox(
        id: string,
        wanted: NativeInboxLookup,
        signal: AbortSignal,
      ) {
        return control<Inbox | null>('read-inbox', { id, ...wanted }, signal);
      }
      let armed: DEntryTaskClaim | undefined;
      let native: NativeWebOwner;
      const capability = randomBytes(32).toString('base64url');
      const handlers = new Set<Promise<void>>();
      const server = createServer((request, response) => {
        let accountCommand: string | undefined;
        const handling = (async () => {
          active.throwIfAborted();
          addAbortSignal(active, request);
          if (request.url === '/fixture-upstream') {
            const end = once(request, 'end', { signal: active });
            request.resume();
            await end;
            response
              .writeHead(200, { 'content-type': 'text/event-stream' })
              .end(
                'data: ' +
                  JSON.stringify({
                    type: 'response.completed',
                    response: {
                      usage: {
                        input_tokens: 3,
                        output_tokens: 4,
                        total_tokens: 7,
                      },
                    },
                  }) +
                  '\n\n',
              );
            return;
          }
          const service = installedModel?.references?.find(
            ({ path }) => path === request.url,
          );
          if (service?.resolve) {
            if (request.url === '/v1/reference/session-title')
              titleReferences++;
            if (
              armed &&
              (request.url === '/v1/reference' ||
                request.url === '/v1/reference/compaction')
            ) {
              const pending = armed;
              const inbox = await readInbox(
                pending.nativeSessionId,
                {
                  source: 'prompt',
                  requestId: pending.requestId,
                  scopeId: pending.attempt!.attemptId,
                },
                active,
              );
              if (!inbox) throw Error('Missing native acceptance receipt');
              expect(
                await queue.accepted(host, pending, {
                  ...inbox,
                  receiptId: inbox.messageId,
                }),
              ).toBe(true);
              armed = undefined;
            }
            const resolved = await service.resolve(
              request,
              vm,
              active,
              () => {},
            );
            try {
              await egress.authority.allow(
                resolved.context,
                vm,
                'model-reference',
                active,
              );
              await resolved.dispatch(response, active);
            } finally {
              await resolved.close?.();
            }
            return;
          }
          if (request.url === '/v1/account-control') {
            const chunks: Buffer[] = [];
            for await (const chunk of request) {
              chunks.push(Buffer.from(chunk));
            }
            const { command, args } = JSON.parse(
              Buffer.concat(chunks).toString('utf8'),
            );
            accountCommand = command;
            accountReads.push({
              command,
              id: args.id,
              vocational: args.vocational,
            });
            if (
              command === 'read-brand-media-grant' ||
              command === 'brand-media-ai' ||
              command === 'brand-media'
            ) {
              const result = await brandRelay.request(command, args, active);
              response
                .writeHead(result.status, {
                  'content-type': 'application/json',
                })
                .end(JSON.stringify(result.body));
              return;
            }
            if (
              command === 'read-ant-collab-grant' ||
              command === 'read-subagent-grant'
            ) {
              response
                .writeHead(200, { 'content-type': 'application/json' })
                .end(JSON.stringify({ epoch: null }));
              return;
            }
            if (command !== 'read-session')
              throw Error('Unexpected Guest operation');
            const target = await readCurrentAccountGuestSessionOrigin(
              host,
              args.id,
              active,
            );
            if (!target) throw Error('Unknown native session');
            const value = await readAccountGuestSession({
              session: target.binding,
              request: args,
              adapter: { vocationalTools: marketTools },
              requestId: randomUUID(),
              signal: active,
            });
            response
              .writeHead(200, { 'content-type': 'application/json' })
              .end(JSON.stringify(value));
            return;
          }
          if (request.url !== '/v1/stream' || !installedModel?.redeem)
            throw Error('Unexpected isolated model operation');
          const call = await references.resolveCall(
            request.headers,
            vm,
            active,
          );
          installedModel.redeem(call, active);
          egress.bindModelCall(call, active);
          await egress.authority.allow(call.context, vm, 'model', active);
          await gateway.handle(request, response, call, active);
        })().catch((error: unknown) => {
          const command = accountCommand ? ` (${accountCommand})` : '';
          recordDiagnostic(
            `Isolated native endpoint ${request.url}${command}`,
            error,
          );
          if (stop.signal.aborted) {
            response.destroy();
            return;
          }
          if (!response.headersSent) response.writeHead(403).end();
          else response.destroy();
        });
        handlers.add(handling);
        const finished = () => handlers.delete(handling);
        void handling.then(finished, finished);
      });

      let session: DEntryEmployeeSessionBinding;
      const failures: unknown[] = [];
      const reported = new Set<unknown>();
      function addFailure(error: unknown) {
        if (error === shutdown || reported.has(error)) return;
        reported.add(error);
        if (error instanceof AggregateError && error.errors.length) {
          error.errors.forEach(addFailure);
        } else {
          failures.push(error);
        }
        if (error instanceof Error && error.cause !== undefined) {
          addFailure(error.cause);
        }
      }
      try {
        // This case owns and closes its own proof reader during cleanup.
        const source: ReturnType<typeof database.getDatabase> = db;
        const originalReader = source.shortRead;
        const proofs = createPostgresShortReadPool(db.options, {
          max: 4,
          retain: true,
        });
        const proofReader: NonNullable<
          ReturnType<typeof database.getDatabase>['shortRead']
        > = (signal, read, options) =>
          proofs.read(signal, read, undefined, options);
        Object.assign(db, { shortRead: proofReader });
        cleanup.push(async () => {
          Object.assign(db, { shortRead: originalReader });
          await proofs.close();
        });
        const seal = vi
          .spyOn(buildIdentity, 'readServiceBuildIdentity')
          .mockResolvedValue({
            ...build,
            schemaVersion: 1,
            environment: 'dev',
            repository: 'semiok/allrice-vm',
            repositoryId: 1469490636,
            service: 'worker',
            mode: 'production',
            artifactDigest: 'sha256:' + 'd'.repeat(64),
            runtimeGraphDigest: 'sha256:' + 'e'.repeat(64),
            bootId: randomUUID(),
            pid: 1,
            startedAt: new Date().toISOString(),
            nodeVersion: 'v22.23.2',
            protocols: {
              identity: 1,
              ordinaryConsumer: 1,
              releaseAdmission: 'disabled',
            },
          });
        cleanup.push(async () => {
          seal.mockRestore();
        });
        const fetchOutsideMarket = globalThis.fetch;
        const marketFetch = vi
          .spyOn(globalThis, 'fetch')
          .mockImplementation(async (input, init) => {
            const url = new URL(
              input instanceof Request ? input.url : String(input),
            );
            if (url.hostname !== 'query1.finance.yahoo.com')
              return fetchOutsideMarket(input, init);
            expect(url.pathname).toBe('/v8/finance/chart/AAPL');
            return Response.json({
              chart: {
                result: [
                  { meta: { currency: 'USD', regularMarketPrice: 123 } },
                ],
              },
            });
          });
        cleanup.push(async () => {
          marketFetch.mockRestore();
        });
        origin = await listen(server);
        cleanup.push(async () => {
          try {
            await closeServer(server);
          } finally {
            await Promise.allSettled(handlers);
          }
        });
        const installed = createRequire(
          new URL(
            '../../../../packages/dsh-web-composition/package.json',
            import.meta.url,
          ),
        ).resolve('@deepseek-ai/dsh/package.json');
        fixture = await setupNativeWebFixture(
          join(dirname(installed), 'lib/bin.js'),
          roots,
          cleanup,
          undefined,
          {
            accountHost: true,
            accountHostKey: host,
            accountVocationalControl: true,
            accountBrandMedia: 'production-control',
            nativeMemoryEnabled: true,
            scheduleClock: true,
            onScheduleDiagnostic: (warning) => scheduleWarnings.push(warning),
            identity,
            loginSessionId: context.sessionId,
            startupTimeoutMs: 20_000,
          },
          {
            ...model,
            origin,
            capability,
            vocationalTools,
            modelInfo: {
              provider: model.provider,
              id: model.model,
              name: model.model,
              defaultMaxTokens: 512,
              context: { contextWindow: 110_000 },
            },
          },
        );
        native = fixture.owner;

        const placement = await control<{ id: string; cwd: string }>(
          'fixture-enroll',
          { id: f.a.employeeInstanceId },
        );
        const sessions: DEntryEmployeeSessionNativePort = {
          ensurePreset: (preset, signal) =>
            control('ensure-preset', { preset }, signal),
          create: (args) => control('create-session', args),
          async inspect(id, workspaceId, signal, verify, liveModel) {
            await verify?.(signal);
            const fact = await control<
              Awaited<ReturnType<DEntryEmployeeSessionNativePort['inspect']>>
            >(
              'inspect-session',
              { id, workspaceId, ...(liveModel && { liveModel }) },
              signal,
            );
            expect(fact.cwd).toBe(placement.cwd);
            return { ...fact, cwd: f.a.cwd };
          },
          selectBlankPreset: (id, preset, signal) =>
            control('select-blank-preset', { id, preset }, signal),
        };
        const thread = await createChatSession(
          context,
          {
            title: 'Scheduled account model',
            workspaceId: f.a.workspaceId,
            employeeInstanceId: f.a.employeeInstanceId,
          },
          { executionGeneration: '4.0' },
        );
        session = await createEmployeeSessionAuthority(sessions).open(
          context,
          host,
          {
            ...f.a,
            threadId: thread.id,
            nativeWorkspaceId: placement.id,
          },
          active,
        );
        const [employee] = await db<{ employee_id: string }[]>`
          select a.employee_id from allrice_employee_instances i
          join allrice_employee_assignments a on a.id=i.assignment_id
          where i.id=${session.employeeInstanceId}
        `;
        if (!employee) throw Error('Missing employee for the memory fixture');
        await insertEmployeeMemoryPair(
          db,
          context,
          {
            organizationId: host.organizationId,
            workspaceId: session.workspaceId,
            ownerId: host.personId,
            instanceId: session.employeeInstanceId,
            employeeId: employee.employee_id,
          },
          remembered,
          {
            sourceType: 'user',
            sourceId: null,
            sourceLabel: 'fixture owner confirmed',
            trust: 'user_confirmed',
            lifecycleState: 'durable',
            confidence: 1,
            memoryClass: 'work_note',
          },
        );
        await saveDEntryAccountModelSelection(
          context,
          host,
          session,
          connectionId,
          model,
          active,
        );
        await db`update allrice_d_entry_account_hosts set job_id=${native.nativeInstanceId} where person_id=${host.personId}`;
        brandRelay = await openBrandMediaControlFixture(
          host,
          f.hostStore,
          db,
          native.nativeInstanceId,
          { reusePhysicalReads: true },
        );
        cleanup.push(() => brandRelay.close(shutdown));
        const brandSelection = {
          workspaceId: session.workspaceId,
          instanceId: session.employeeInstanceId,
        };
        const { binding: brand } = await addEmployeeInstanceModule(
          context,
          {
            ...brandSelection,
            requestId: randomUUID(),
            release: brandMediaRelease,
          },
          db,
          { identity, signal: active },
        );
        const brandAccess = {
          identity,
          bindingRevision: brand.revision,
          signal: active,
        };
        await commandBrandMediaUser(
          context,
          {
            ...brandSelection,
            operation: 'topic.add',
            sourceRunId: f.historicalRunId,
            candidate: historicalTopic,
            direction: '测试历史读取',
            references: [],
            requestId: randomUUID(),
          },
          db,
          brandAccess,
        );
        const current = createProductionPersonVmAuthority(
          fixture.lifetime.signal,
        );
        installedModel = await modelExecution.attach(
          {
            current,
            lifetime: fixture.lifetime.signal,
            providers: { applicationBuild: build },
            nativeExecutionBuild: build,
            nativeMemory: memory,
            account: {
              runJournalOwners: () => [],
              async currentModel() {
                return {
                  key: host,
                  guest: native,
                  sessions,
                  async readAcceptedMessage(
                    id: string,
                    messageId: string,
                    signal: AbortSignal,
                  ) {
                    if (
                      !(await readCurrentAccountGuestSessionOrigin(
                        host,
                        id,
                        signal,
                      ))
                    )
                      throw Error('Missing current account session origin');
                    return readInbox(
                      id,
                      { messageId, source: 'schedule' },
                      signal,
                    );
                  },
                };
              },
            },
            issueReference: gateway.issueReference!.bind(gateway),
            reserveNativeModelCall: store.reserveNativeCall,
          } as unknown as Parameters<Attach>[0],
          {
            route: { ...model, transport: 'sse', classify: () => null },
            routeRevoked: fixture.lifetime.signal,
            assertRouteCurrent: async () => fixture.lifetime.signal,
            bindReference: (call, signal) =>
              egress.bindModelCall(call, signal, 'model-reference'),
            issueCall: references.issue,
            readModelMetadata: vi.fn(),
            confirmTransportStopped: vi.fn(),
            scoped: {
              accountModelSelection: { connectionId, reasoningEffort: 'high' },
              allowsAccountSelection: () => true,
              offersOpenAiSolHigh: () => false,
              accountModelPin: () => undefined,
              select: () => model,
              assertCurrent: async () => fixture.lifetime.signal,
              async observeCurrent(_call, signal, observe) {
                await observe(signal, async () => {});
                return fixture.lifetime.signal;
              },
              guestCatalog: vi.fn(),
              applies: () => false,
            },
          },
        );
        const verify = (signal: AbortSignal) =>
          fixture.current(context, host, signal);
        const dispatcher = createEmployeeTaskDispatcher({
          host,
          queue,
          lifetime: fixture.lifetime.signal,
          sessionNative: sessions,
          sessionAuthority: createEmployeeSessionAuthority(sessions),
          nativeInbox: {
            send: () => {
              throw Error('Unexpected second native dispatch');
            },
            resume: () => {
              throw Error('Unexpected native replay');
            },
            observe: createAccountTaskObserver({
              host,
              readInbox,
              readCheckpoint: async () => null,
              readTeam: async () => ({ busy: false, revision: 0 }),
              readActivity: (id, signal, purpose) =>
                native.readNativeActivity(
                  verify,
                  signal,
                  SessionId(id),
                  purpose,
                ),
            }),
          },
          scheduleAuthority: {
            async withCurrent() {
              throw Error('The native timer already delivered');
            },
          },
          recoveryAuthority: createAccountRecoveryAuthority(f.hostStore),
        });
        cleanup.push(() => installedModel.close());
        // A valid account root cannot mint a reference without the native
        // attempt receipt. Assert the production diagnostic has only fixed fields.
        const warnings = vi.spyOn(console, 'warn');
        try {
          const response = await fetch(origin + '/v1/reference', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              provider: model.provider,
              model: model.model,
              sessionId: session.nativeSessionId,
              adapterId: native.modelAdapterId,
              recipient: randomBytes(32).toString('base64url'),
            }),
            signal: active,
          });
          expect(response.status).toBe(403);
          expect(warnings).toHaveBeenCalledWith(
            '[person-vm] native model reference refused',
            {
              stage: 'native_attempt',
              reasonCode: 'AUTHORIZATION_DENIED',
            },
          );
          expect(diagnostics.splice(0)).toHaveLength(1);
        } finally {
          warnings.mockRestore();
        }
        const builtin = await readAccountGuestSession({
          session,
          request: { id: session.nativeSessionId, vocational: true },
          adapter: { vocationalTools },
          requestId: randomUUID(),
          signal: active,
        });
        expect(builtin.vocational).toContain(employeeSkillAuthorRef);
        const management = {
          source: 'official',
          workspaceId: session.workspaceId,
          installationId: market.id,
        } as const;
        const verifySelection = async (
          candidate: typeof context,
          tx: TransactionSql,
        ) => {
          await requireEmployeePanelsAccess(
            candidate,
            {
              employeeInstanceId: identity.employeeInstanceId,
              workspaceId: identity.workspaceId,
              threadId: thread.id,
            },
            tx,
            { activeThread: true },
          );
        };
        const installation = await manageOfficialVocationalSkill(
          context,
          {
            ...management,
            requestId: randomUUID(),
            expectedRevision: 0,
            operation: 'install',
          },
          verifySelection,
          vocationalManagedTools,
        );
        const enabled = await manageOfficialVocationalSkill(
          context,
          {
            ...management,
            requestId: randomUUID(),
            expectedRevision: installation.revision,
            operation: 'enable',
            instanceId: session.employeeInstanceId,
          },
          verifySelection,
          vocationalManagedTools,
        );
        expect(enabled.enabledEmployeeIds).toContain(
          session.employeeInstanceId,
        );

        async function submitPrompt(
          taskId: string,
          target: DEntryEmployeeSessionBinding,
          requestId: string,
          input: unknown,
        ) {
          const claim = await queue.reserve(host);
          if (!claim) throw Error('Missing human claim');
          expect(claim.id).toBe(taskId);
          const dispatch = await queue.arm(host, claim, 'dispatch');
          if (!dispatch?.attempt) throw Error('Missing human dispatch');
          armed = dispatch;
          const scopeId = dispatch.attempt.attemptId;
          const principal = native.acquirePrincipal(
            {
              scopeId,
              access: 'execute',
              identity: { ...identity, threadId: target.threadId },
              root: {
                nativeSessionId: SessionId(target.nativeSessionId),
                rootOriginDigest: 'fixture-native-create-proof',
                rootBindingRef: 'fixture-owner-root',
              },
            },
            active,
            context,
          );
          cleanup.push(() => principal.close());
          const scope = await principal.run(active);
          if (!native.modelAdapterId)
            throw Error('Missing native model adapter');
          const observation = native.observeAccountPrompt(
            {
              adapterId: native.modelAdapterId,
              scopeId,
              requestId,
              sessionId: SessionId(target.nativeSessionId),
              ...(target.threadId !== brandRoot.binding?.threadId && {
                allowPreStepCompaction: true as const,
              }),
            },
            active,
            true,
            true,
          );
          cleanup.push(() => observation.close());
          await observation.ready;
          await expect(
            scope.invoke(
              {
                endpoint: 'session/prompt',
                scopeId,
                args: NativeSession.methods['session/prompt']
                  .input({ strict: true })
                  .create()
                  .parse(input),
              },
              active,
            ),
          ).resolves.toMatchObject({ value: { accepted: true } });
          await expect(observation.settled).resolves.toBe('ended');
          return { scope, scopeId };
        }
        const requestId = randomUUID();
        const input = {
          request: {
            sessionId: SessionId(session.nativeSessionId),
            requestId,
            mode: 'queue',
            content: [
              {
                type: 'text',
                text: '请参考我已确认的提醒偏好，每分钟提醒我一次。',
              },
            ],
          },
        };
        // With the native 65,536-token headroom, two inputs cross the route's
        // threshold. The newer one remains verbatim and the old reply compacts.
        const background = ' Batch A52 reports observation value 37.'.repeat(
          2400,
        );
        const summaryRequestId = randomUUID();
        const summaryInput = {
          request: {
            ...input.request,
            requestId: summaryRequestId,
            content: [
              {
                type: 'text',
                text:
                  `结合背景说出第一条记忆摘要。公开的报告号为 ${publicReport}。` +
                  background,
              },
            ],
          },
        };
        const summaryTask = await queue.enqueuePrompt(
          context,
          session,
          { requestId: summaryRequestId, input: summaryInput },
          active,
        );
        summaryRunId = summaryTask.id;
        await submitPrompt(
          summaryTask.id,
          session,
          summaryRequestId,
          summaryInput,
        );
        if (diagnostics.length)
          throw new AggregateError(
            diagnostics,
            'Trusted summary reference failed',
          );
        await finishRun(summaryTask.id);
        expect(stepsByRun.get(summaryTask.id)).toBe(1);

        const backgroundRequestId = randomUUID();
        const backgroundInput = {
          request: {
            ...input.request,
            requestId: backgroundRequestId,
            content: [
              { type: 'text', text: '继续读第二份背景。' + background },
            ],
          },
        };
        const backgroundTask = await queue.enqueuePrompt(
          context,
          session,
          { requestId: backgroundRequestId, input: backgroundInput },
          active,
        );
        backgroundRunId = backgroundTask.id;
        await submitPrompt(
          backgroundTask.id,
          session,
          backgroundRequestId,
          backgroundInput,
        );
        await finishRun(backgroundTask.id);
        expect(compactionCalls).toHaveLength(0);

        const task = await queue.enqueuePrompt(
          context,
          session,
          { requestId, input },
          active,
        );
        const { scope, scopeId } = await submitPrompt(
          task.id,
          session,
          requestId,
          input,
        );
        if (diagnostics.length)
          throw new AggregateError(diagnostics, 'Human reference failed');
        expect(compactionCalls).toEqual([
          expect.objectContaining({
            execution: expect.objectContaining({ runId: task.id }),
            native: expect.objectContaining({
              attemptKind: 'compaction',
              sessionId: session.nativeSessionId,
            }),
          }),
        ]);
        expect(assistantCalls).toHaveLength(2 + humanSteps);
        async function finishRun(id: string) {
          const journalOwner = {
            ...host,
            vmInstanceId: host.instanceId,
            workspaceId: session.workspaceId,
            employeeInstanceId: session.employeeInstanceId,
            employeeRelease: session.preset.employeeVersionId,
          };
          const { candidates } =
            await listDEntryNativeRunCandidates(journalOwner);
          const candidate = candidates.findLast(
            ({ runId, attempt }) =>
              runId === id && attempt.kind === 'assistant',
          );
          if (!candidate) throw Error('Missing scheduled Run');
          const readTerminal = () =>
            native.readPersistedRunTerminalFor(
              dEntryNativeRunJournalSelection(candidate),
              verify,
              active,
            );
          await expect.poll(readTerminal, { timeout: 5_000 }).not.toBeNull();
          const terminal = await readTerminal();
          if (!terminal) throw Error('Missing scheduled terminal');
          expect(terminal.reason).toBe('completed');
          await expect(
            publishDEntryNativeRunTerminal(candidate, terminal, active, {
              owner: journalOwner,
            }),
          ).resolves.toBe(true);
          expect(
            await db`select state from allrice_runs where id=${candidate.runId}`,
          ).toEqual([{ state: 'succeeded' }]);
          await expect
            .poll(
              async () => {
                await dispatcher.observeRunning(active);
                return f.state(id);
              },
              { timeout: 5_000 },
            )
            .toBe('succeeded');
        }
        await finishRun(task.id);
        expect(await f.state(task.id)).toBe('succeeded');
        const tools = await db`
          select payload from allrice_run_events where run_id=${task.id}
          and event_type='harness.native'
          and payload->>'kind' in ('memory-tool', 'witness')
        `;
        expect(tools.map(({ payload }) => payload)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: 'memory-tool',
              tool: expect.objectContaining({
                name: 'mcp__allrice__memory_read',
                dispatch: {
                  kind: 'sealed-handler',
                  version: memory.toolVersions.memory_read,
                },
              }),
            }),
            expect.objectContaining({
              kind: 'witness',
              tool: quote.ref,
              toolVersion: quote.version,
            }),
          ]),
        );
        const echoRequestId = randomUUID();
        const echoInput = {
          request: {
            ...input.request,
            requestId: echoRequestId,
            content: [{ type: 'text', text: '请复述一下刚才查到的记忆。' }],
          },
        };
        const echo = await queue.enqueuePrompt(
          context,
          session,
          { requestId: echoRequestId, input: echoInput },
          active,
        );
        echoRunId = echo.id;
        await submitPrompt(echo.id, session, echoRequestId, echoInput);
        if (diagnostics.length)
          throw new AggregateError(diagnostics, 'Later human reference failed');
        await finishRun(echo.id);
        expect(stepsByRun.get(echo.id)).toBe(echoSteps);
        const readsAfterHuman = accountReads.length;

        async function transcript() {
          const stream = scope.stream(
            {
              endpoint: 'session/follow',
              scopeId,
              args: {
                request: {
                  address: {
                    kind: 'session',
                    sessionId: SessionId(session.nativeSessionId),
                  },
                },
              },
            },
            active,
          );
          try {
            const first = await stream[Symbol.asyncIterator]().next();
            const snapshot = NativeSession.methods['session/follow'].result
              .create()
              .parse(first.value?.value);
            if (snapshot.type !== 'snapshot')
              throw Error('Missing native history');
            return snapshot.records.map(({ event }) => event as SessionEvent);
          } finally {
            await stream.close();
          }
        }
        const humanResults = (await transcript()).flatMap((event) =>
          event.type === 'tool/result' ? [event.data.message] : [],
        );
        expect(humanResults).toHaveLength(humanSteps + echoSteps - 2);
        expect(humanResults.every(({ isError }) => !isError)).toBe(true);
        const [scheduled] = await native.readScheduleCatalog(verify, active);
        expect(scheduled).toMatchObject({
          kind: 'every',
          everySeconds: 60,
          status: 'active',
          sessionId: session.nativeSessionId,
        });
        expect(scheduled?.lastDelivery).toBeUndefined();
        let delivered = scheduled!;
        const deliveryIds: string[] = [];
        const runIds = new Set<string>();
        async function advanceScheduleClock(scheduledAt: string) {
          const now = await control<number>('fixture-advance-schedule-clock', {
            scheduledAt,
          });
          expect(now).toBeGreaterThan(Date.parse(scheduledAt));
        }
        for (let count = 1; count <= 2; count++) {
          const previousDelivery = delivered.lastDelivery?.messageId;
          const due = delivered.scheduledAt;
          let observed: typeof delivered | undefined = delivered;
          await advanceScheduleClock(due);
          try {
            await expect
              .poll(
                async () => {
                  observed = (
                    await native.readScheduleCatalog(verify, active)
                  ).find(({ id }) => id === scheduled!.id);
                  const messageId = observed?.lastDelivery?.messageId;
                  return (
                    messageId !== undefined && messageId !== previousDelivery
                  );
                },
                { timeout: 10_000 },
              )
              .toBe(true);
          } catch (cause) {
            const warnings = scheduleWarnings.filter(
              (warning) =>
                warning.includes(scheduled!.id) ||
                warning.startsWith('schedule: dispatch stopped:'),
            );
            throw new AggregateError(
              [
                new Error(
                  `Native reminder ${scheduled!.id} did not deliver at ${due}. Last catalog: ${JSON.stringify(observed)}`,
                ),
                cause,
                ...warnings.map((warning) => new Error(warning)),
              ],
              'Native schedule delivery did not settle',
            );
          }
          delivered = observed!;
          expect(delivered.lastDelivery).toMatchObject({ scheduledAt: due });
          expect(Date.parse(delivered.scheduledAt) - Date.parse(due)).toBe(
            60_000,
          );
          const messageId = delivered.lastDelivery!.messageId;
          deliveryIds.push(messageId);
          const readScheduled = () =>
            readInbox(
              session.nativeSessionId,
              { source: 'schedule', messageId },
              active,
            );
          await expect
            .poll(async () => (await readScheduled())?.terminal ?? null, {
              timeout: 15_000,
            })
            .not.toBeNull();
          if (diagnostics.length)
            throw new AggregateError(diagnostics, 'Scheduled reference failed');
          expect(await readScheduled()).toMatchObject({
            terminal: 'succeeded',
          });
          expect(assistantCalls).toHaveLength(
            2 + humanSteps + echoSteps + 2 * count,
          );
          const call = assistantCalls.at(-1)!;
          expect(call).toMatchObject({
            provider: model.provider,
            model: model.model,
            accountModelSelection: { connectionId, reasoningEffort: 'high' },
            native: { scheduledOnly: true, scheduledMessageIds: [messageId] },
          });
          runIds.add(call.execution.runId);
          expect(
            await db`select source,state,login_session_id from allrice_d_entry_task_queue where id=${call.execution.runId}`,
          ).toEqual([
            { source: 'schedule', state: 'running', login_session_id: null },
          ]);
          await finishRun(call.execution.runId);
          const attempts = await db`select a.closed_at is not null as closed,
              a.receipt->>'outcome' as outcome, a.receipt->>'httpStatus' as status
            from allrice_model_gateway_attempts a join allrice_model_gateway_calls c on c.id=a.call_id
            where c.binding->'execution'->>'runId'=${call.execution.runId}`;
          expect(attempts).toEqual([
            { closed: true, outcome: 'closed', status: '200' },
            { closed: true, outcome: 'closed', status: '200' },
          ]);
        }
        expect(runIds.size).toBe(2);
        const events = await transcript();
        const secondInput = events.findIndex(
          (event) =>
            event.type === 'user/message' &&
            event.data.id === delivered.lastDelivery?.messageId,
        );
        const secondEnd = events.findIndex(
          (event, index) => index > secondInput && event.type === 'turn/end',
        );
        expect(secondInput).toBeGreaterThanOrEqual(0);
        expect(secondEnd).toBeGreaterThan(secondInput);
        expect(JSON.stringify(events)).not.toContain(
          'Native managed model call was denied',
        );
        expect(JSON.stringify(events)).not.toContain(
          'Native memory call unavailable',
        );
        expect(
          events.filter(
            ({ type, data }) =>
              type === 'assistant/message' &&
              JSON.stringify(data).includes(reminder),
          ),
        ).toHaveLength(2);
        expect(
          events
            .slice(secondInput + 1, secondEnd)
            .some(
              (event) =>
                event.type === 'user/message' &&
                event.data.source.kind === 'repeat-tool-reminder' &&
                event.data.source.form === 'notice' &&
                event.data.source.summary === 'schedule_list × 3',
            ),
        ).toBe(true);
        expect(bareScheduleWrites).toBeGreaterThan(0);
        expect(scheduledTools).toHaveLength(4);
        for (const tools of scheduledTools) {
          expect(
            tools.filter(
              (name) =>
                name === 'mcp__allrice__memory_read' ||
                name === 'mcp__allrice__memory_remember' ||
                name === 'workspace_brand_media_read' ||
                marketTools.some((tool) => tool.name === name),
            ),
          ).toEqual([]);
        }
        const brandDeltas = events.flatMap((event) =>
          event.type === 'developer/message' &&
          event.data.message.source.kind === 'tool-registry'
            ? event.data.message.content.filter(
                (part) =>
                  (part.type === 'tool-addition' ||
                    part.type === 'tool-removal') &&
                  part.toolName === 'workspace_brand_media_read',
              )
            : [],
        );
        expect(
          brandDeltas.filter(({ type }) => type === 'tool-removal'),
        ).toEqual([]);
        expect(brandDeltas.length).toBeLessThanOrEqual(1);
        expect(
          accountReads
            .slice(readsAfterHuman)
            .filter(
              ({ command, vocational }) =>
                vocational ||
                [
                  'read-ant-collab-grant',
                  'read-subagent-grant',
                  'read-brand-media-grant',
                ].includes(command),
            ),
        ).toEqual([]);
        const deleteReminder = () =>
          native.runSchedule(
            'schedule/delete',
            {
              request: {
                sessionId: session.nativeSessionId,
                id: scheduled!.id,
              },
            },
            verify,
            active,
          );
        await expect(deleteReminder()).resolves.toMatchObject({
          value: { deleted: true },
        });
        const followRequestId = randomUUID();
        const follow = {
          request: {
            ...input.request,
            requestId: followRequestId,
            content: [{ type: 'text', text: '上一次提醒的结果是什么？' }],
          },
        };
        const followTask = await queue.enqueuePrompt(
          context,
          session,
          { requestId: followRequestId, input: follow },
          active,
        );
        followScheduleRunId = followTask.id;
        await submitPrompt(followTask.id, session, followRequestId, follow);
        if (diagnostics.length)
          throw new AggregateError(diagnostics, 'Schedule follow-up failed');
        await finishRun(followTask.id);
        expect(stepsByRun.get(followTask.id)).toBe(1);
        const aiInput: BrandMediaAiInput = {
          operation: 'topics',
          direction: '生成一条隔离测试选题',
          requestId: randomUUID(),
        };
        const ai = await startAccountBrandMedia(
          {
            store: f.hostStore,
            service: {
              async resolve() {
                return host;
              },
              async assertCurrentBinding() {
                await db.begin((tx) =>
                  assertDEntryAccountHostWriter(tx, host, true),
                );
              },
            },
            async runningControl() {
              return { host, revoked: active };
            },
            async openWorkbenchRoot(_context, _binding, selected, signal) {
              const binding = await createEmployeeSessionAuthority(
                sessions,
              ).open(
                context,
                host,
                {
                  ...f.a,
                  nativeWorkspaceId: placement.id,
                  threadId: selected.threadId!,
                },
                signal,
              );
              await saveDEntryAccountModelSelection(
                context,
                host,
                binding,
                connectionId,
                model,
                signal,
              );
              brandRoot.binding = binding;
              return binding;
            },
          },
          context,
          BrandMediaAiTicketSchema.parse({
            identity,
            bindingRevision: brand.revision,
            input: aiInput,
          }),
          active,
        );
        const aiSession = brandRoot.binding;
        if (!aiSession) throw Error('Missing distinct BrandMedia root');
        expect(aiSession.nativeSessionId).not.toBe(session.nativeSessionId);
        const [pendingAi] = await db<{ input: { request: unknown } }[]>`
          select input from allrice_d_entry_task_queue where id=${ai.id}
        `;
        if (!pendingAi) throw Error('Missing BrandMedia A4 input');
        const previousTitleReferences = titleReferences;
        await submitPrompt(ai.id, aiSession, aiInput.requestId, {
          request: pendingAi.input.request,
        });
        await finishRun(ai.id);
        expect(titleReferences).toBe(previousTitleReferences);
        expect(diagnostics).toEqual([]);
        expect(stepsByRun.get(ai.id)).toBe(2);
        expect(
          accountReads.filter(
            ({ id, command, vocational }) =>
              id === aiSession.nativeSessionId &&
              (vocational ||
                ['read-ant-collab-grant', 'read-subagent-grant'].includes(
                  command,
                )),
          ),
        ).toEqual([]);
        await expect(
          readBrandMedia(
            context,
            { ...brandSelection, view: 'topics' },
            db,
            brandAccess,
          ),
        ).resolves.toMatchObject({
          items: expect.arrayContaining([
            expect.objectContaining({ candidate, sourceRunId: ai.id }),
            expect.objectContaining({ candidate: historicalTopic }),
          ]),
        });
        // Cross the deleted record's actual next deadline inside the Guest.
        await advanceScheduleClock(delivered.scheduledAt);
        // The second delete serializes behind any native delivery that woke.
        await expect(deleteReminder()).resolves.toMatchObject({
          value: { deleted: false },
        });
        await delay(500, undefined, { signal: active });
        await expect(
          native.readScheduleCatalog(verify, active),
        ).resolves.toEqual([]);
        const finalHistory = await transcript();
        // The loaded Schedule plugin extends the native source discriminator.
        expect(
          finalHistory.flatMap((event) =>
            event.type === 'agent/inbox/spliced'
              ? event.data.inserted
                  .filter(({ source }) => String(source.kind) === 'schedule')
                  .map(({ id }) => id)
              : [],
          ),
        ).toEqual(deliveryIds);
        expect(
          finalHistory.flatMap((event) =>
            event.type === 'user/message' &&
            String(event.data.source.kind) === 'schedule'
              ? [event.data.id]
              : [],
          ),
        ).toEqual(deliveryIds);
        expect(assistantCalls).toHaveLength(2 + humanSteps + echoSteps + 7);
        expect(diagnostics).toHaveLength(0);
        expect(
          await db`select count(*)::int as count from allrice_d_entry_task_queue
          where person_id=${host.personId} and source='schedule'`,
        ).toEqual([{ count: 2 }]);
      } catch (error) {
        addFailure(error);
      }
      stop.abort(shutdown);
      // Direct relay requests share active. Drain them before retiring control.
      await Promise.allSettled(handlers);
      for (const close of cleanup.reverse()) {
        try {
          await close();
        } catch (error) {
          addFailure(error);
        }
      }
      for (const root of roots) {
        try {
          await rm(root, { recursive: true, force: true });
        } catch (error) {
          addFailure(error);
        }
      }
      diagnostics.forEach(addFailure);
      if (failures.length === 1) throw failures[0];
      if (failures.length)
        throw new AggregateError(failures, 'Native schedule fixture failed');
    },
  );

  it.for(['schedule', 'mixed'] as const)(
    'admits every accepted schedule contributor on one A4 slot for a %s turn',
    { timeout: 30_000 },
    async (mode, test) => {
      const f = await setup();
      await openModelGate(test);
      const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
      await queue.configureAccount(f.initial.personId, 1);
      let teamGrantEpoch: string | undefined;
      if (mode === 'schedule') {
        const employee = await requireEmployeePanelsAccess(
          f.context,
          {
            workspaceId: f.a.workspaceId,
            employeeInstanceId: f.a.employeeInstanceId,
          },
          isolated.db,
        );
        await changeTeamTaskPlugin(
          f.context,
          employee,
          {
            operation: 'install',
            revision: 0,
            employeeIds: [f.a.employeeInstanceId],
          },
          signal,
          isolated.db,
        );
        teamGrantEpoch =
          (await isolated.db.begin((tx) => readTeamTaskPluginGrant(tx, f.a))) ??
          undefined;
        if (!teamGrantEpoch) throw Error('Missing scheduled Team grant');
      }
      const requestId = 'mixed-source';
      const human =
        mode === 'mixed'
          ? await queue.enqueuePrompt(
              f.context,
              f.a,
              { requestId, input: {} },
              signal,
            )
          : undefined;
      let promptMessage: ReturnType<typeof acceptance> | undefined;
      if (human) {
        const reserved = (await queue.reserve(f.initial))!;
        const armed = (await queue.arm(f.initial, reserved, 'dispatch'))!;
        promptMessage = acceptance(armed);
        await queue.accepted(f.initial, armed, promptMessage);
      }
      const makeScheduleMessage = (cursor: number, batch: number) =>
        scheduleModelMessage(f.a, cursor, batch);
      const first = makeScheduleMessage(23, 2);
      const second = makeScheduleMessage(25, 1);
      const schedule = { turn: 1, messages: [first.receipt, second.receipt] };
      const acceptedMessages = new Map([
        [first.receipt.messageId, first.receipt],
      ]);
      let adopted = [first.native, second.native];
      const lifetime = new AbortController();
      const scopeId = randomUUID();
      let nativeTurn = 1;
      let attemptId = randomUUID();
      const closeSearchProof = vi.fn(async () => {});
      const guest = {
        modelAdapterId: 'd'.repeat(64),
        nativeInstanceId: randomUUID(),
        revoked: lifetime.signal,
        async observeNativeSearchCallFor() {
          if (!promptMessage) throw Error('Missing real prompt receipt');
          return {
            proof: {
              sessionId: f.a.nativeSessionId,
              rootSessionId: f.a.nativeSessionId,
              callId: 'native-search-call',
              cursor: 44,
              turn: 1,
              claims: [
                {
                  messageId: promptMessage.messageId,
                  sessionId: f.a.nativeSessionId,
                  requestId,
                  scopeId,
                  turn: 1,
                },
              ],
            },
            signal: lifetime.signal,
            close: closeSearchProof,
          };
        },
        readNativeAttemptFor: vi.fn(async () => ({
          kind: 'assistant' as const,
          id: attemptId,
          turn: nativeTurn,
          cursor: SessionSeq(44),
          sourceTurn: nativeTurn,
          rootSessionId: f.a.nativeSessionId,
          delegated: false,
          inheritedPromptIndexes: [],
          observation: null,
          recipient: 'e'.repeat(43),
          prompts: promptMessage
            ? [
                {
                  messageId: promptMessage.messageId,
                  sessionId: f.a.nativeSessionId,
                  requestId,
                  scopeId,
                  turn: nativeTurn,
                },
              ]
            : [],
          promptIds: promptMessage ? [requestId] : [],
          scheduled: adopted,
        })),
        readScheduleCatalog: vi.fn(
          async (): Promise<ScheduleCatalogEntry[]> => [
            ...first.catalog,
            ...second.catalog,
          ],
        ),
        withNativeModelFirstWrite: vi.fn(
          async (
            _address: unknown,
            _opening: unknown,
            checking: AbortSignal,
            write: (fenced?: AbortSignal) => Promise<void>,
          ) => {
            checking.throwIfAborted();
            await write(checking);
          },
        ),
        scheduleWriteGuard: () => () => true,
        readScheduleDelivery: vi.fn(async () => undefined),
        readManagedModelImageFor: vi.fn(async () => {
          throw Error('No image in the fixture');
        }),
      };
      const readAcceptedMessage = vi.fn(
        async (_id: string, messageId: string) =>
          [...acceptedMessages.values()].find(
            (receipt) => receipt.messageId === messageId,
          ) ?? null,
      );
      const current = createProductionPersonVmAuthority(lifetime.signal);
      const execution = createProductionNativeModelExecution();
      type Attach = typeof execution.attach;
      const reserveNativeModelCall =
        vi.fn<Parameters<Attach>[0]['reserveNativeModelCall']>();
      const issueReference: Parameters<Attach>[0]['issueReference'] = async (
        call,
        active,
        issue,
      ) => {
        await current.authority.authorize(call.context, 'read', active);
        return issue(active);
      };
      const issueCall = vi.fn(async () => 'fixture-reference');
      const bindSearch =
        vi.fn<NonNullable<Parameters<Attach>[1]['webSearch']>['bind']>();
      const fallback = { provider: 'deepseek' as const, model: 'fixture' };
      const connectionId = human
        ? (await readPlatformModelSettings(isolated.db)).configuration
            .connectionId
        : undefined;
      const selection = connectionId
        ? {
            provider: 'openai-codex',
            model: 'gpt-6.2-sol',
            reasoningEffort: 'high',
          }
        : fallback;
      if (connectionId) {
        await isolated.db`update allrice_model_connections set status='ready' where id=${connectionId}`;
        await saveDEntryAccountModelSelection(
          f.context,
          f.initial,
          f.a,
          connectionId,
          selection,
          signal,
        );
      }
      const attached = await execution.attach(
        {
          lifetime: lifetime.signal,
          current,
          issueReference,
          reserveNativeModelCall,
          providers: { applicationBuild: { manifestDigest: 'fixture-build' } },
          account: {
            runJournalOwners: () => [],
            currentModel: async () => ({
              key: f.initial,
              guest,
              sessions: f.sessionNative,
              readAcceptedMessage,
            }),
          },
        } as unknown as Parameters<Attach>[0],
        {
          routeRevoked: lifetime.signal,
          route: {
            ...fallback,
            transport: 'sse',
            classify: () => null,
          },
          assertRouteCurrent: async () => lifetime.signal,
          bindReference() {},
          issueCall,
          confirmTransportStopped: vi.fn(),
          readModelMetadata: vi.fn(),
          ...(human && {
            webSearch: { provider: { search: vi.fn() }, bind: bindSearch },
          }),
          ...(connectionId && {
            scoped: {
              accountModelSelection: { connectionId, reasoningEffort: 'high' },
              allowsAccountSelection: () => true,
              offersOpenAiSolHigh: () => false,
              accountModelPin: () => undefined,

              select: () => fallback,
              assertCurrent: async () => lifetime.signal,
              async observeCurrent(
                _call: unknown,
                signal: AbortSignal,
                observe: ReadModelRouteSnapshot,
              ) {
                await observe(signal, async () => {});
                return lifetime.signal;
              },
              guestCatalog: vi.fn(),
              applies: () => false,
            },
          }),
        },
      );

      async function verifySearch(
        nativeSessionId = f.a.nativeSessionId,
        renewal?: 'recover' | 'expire',
      ) {
        const service = attached.references?.find(
          ({ path }) => path === '/v1/web/search',
        );
        if (!service?.resolve) throw Error('Missing account search ingress');
        const bytes = Buffer.from(
          JSON.stringify({
            adapterId: guest.modelAdapterId,
            sessionId: nativeSessionId,
            ticket: randomUUID(),
            query: 'Find an IANA reserved domain',
            maxResults: 2,
          }),
        );
        const request = Object.assign(Readable.from([bytes]), {
          headers: {
            'content-type': 'application/json',
            'content-length': String(bytes.length),
          },
        }) as IncomingMessage;
        const resolved = await service.resolve(
          request,
          f.initial,
          signal,
          () => {},
        );
        try {
          const bound = bindSearch.mock.lastCall!;
          expect(bound[0]).toBe(resolved.context);
          expect(bound[0].sessionId).toBe(f.context.sessionId);
          if (!renewal) {
            await bound[3](signal);
            return;
          }

          const release = deferred();
          const blocked = deferred();
          // Keep the original seven-second search window and observe each
          // renewal instead of banking on arbitrarily timed I/O.
          const renewals = Array.from({ length: 7 }, deferred);
          const completion = new EventEmitter();
          const finished = new AbortController();
          const active = AbortSignal.any([
            signal,
            finished.signal,
            AbortSignal.timeout(12_000),
          ]);
          const transient: unknown[] = [];
          let renewed = 0;
          const waitOnRealClock = delay;
          // Advance the search lease between real PG replies. Wall time spent
          // scheduling this test cannot expire the two-second virtual lease.
          vi.useFakeTimers({
            toFake: ['performance', 'setTimeout', 'clearTimeout'],
          });
          syncBuiltinESMExports();
          // The Host search ingress imports its clock from node:perf_hooks,
          // while the lease watchdog reads global performance.
          const leaseClock = performance;
          const hostClock = vi
            .spyOn(nodePerformance, 'now')
            .mockImplementation(() => leaseClock.now());
          try {
            const checkedAt = performance.now();
            await bound[3](active);
            const locked = once(completion, 'locked', { signal: active });
            let blockerPid: number | undefined;
            const locker = isolated.db.begin(async (tx) => {
              await tx`select id from allrice_chat_sessions
                where id=${f.a.threadId} for update`;
              const [holder] = await tx<
                { pid: number }[]
              >`select pg_backend_pid() as pid`;
              blockerPid = holder?.pid;
              completion.emit('locked');
              await release.promise;
            });
            // Surface a failed lock acquisition without waiting for the lease.
            const lockedOrFailed = Promise.race([locked, locker]);
            let search: Promise<unknown> | undefined;
            let retryBlocked: Promise<{ pid: number }[]> | undefined;
            let retryFailed: (() => void) | undefined;
            try {
              await lockedOrFailed;
              search = searchWhileAuthorized(
                (running) => once(completion, 'result', { signal: running }),
                active,
                async (running) => {
                  try {
                    await bound[3](running);
                    renewals[renewed++]?.resolve();
                  } catch (error) {
                    if (!running.aborted) {
                      transient.push(error);
                      blocked.resolve();
                      retryFailed?.();
                    }
                    throw error;
                  }
                },
                checkedAt,
              );
              const ended = search.then(() => {
                throw Error(
                  'Search finished before grant renewal was verified',
                );
              });
              // The test can fail before reaching its first Promise.race.
              void ended.catch(() => {});
              await vi.advanceTimersByTimeAsync(1_000);
              await Promise.race([blocked.promise, ended]);
              expect(transient).toMatchObject([{ code: '55P03' }]);
              if (renewal === 'expire') {
                expect(blockerPid).toBeTypeOf('number');
                retryBlocked = (async () => {
                  // Sample the real waiter while advancing only the lease clock.
                  for (;;) {
                    active.throwIfAborted();
                    const rows = await isolated.db<
                      { pid: number }[]
                    >`select pid from pg_stat_activity
                      where datname=current_database() and wait_event_type='Lock'
                        and ${blockerPid!}=any(pg_blocking_pids(pid))
                        and query like '%from allrice_chat_sessions%for share%'`;
                    if (rows.length) return rows;
                    await waitOnRealClock(10, undefined, { signal: active });
                  }
                })();
                for (let elapsed = 100; elapsed < 1_000; elapsed += 100) {
                  const failed = deferred();
                  retryFailed = failed.resolve;
                  // A completed 55P03 can fall between PG samples. Advance
                  // only its scheduled retry while the original lease lasts.
                  const [waiters] = await Promise.all([
                    Promise.race([retryBlocked, failed.promise, ended]),
                    vi.advanceTimersByTimeAsync(100),
                  ]);
                  if (!waiters) continue;
                  expect(waiters).toHaveLength(1);
                  await vi.advanceTimersByTimeAsync(1_000 - elapsed);
                  await expect(search).rejects.toMatchObject({
                    name: 'AbortError',
                    cause: {
                      message: 'D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE',
                    },
                  });
                  expect(renewed).toBe(0);
                  return;
                }
                throw Error(
                  'No search renewal waiter observed behind the exact PG blocker',
                );
              }
              release.resolve();
              await locker;
              await vi.advanceTimersByTimeAsync(100);
              await Promise.race([renewals[0]!.promise, ended]);
              for (const [index, witness] of renewals.slice(1).entries()) {
                await vi.advanceTimersByTimeAsync(index === 0 ? 900 : 1_000);
                await Promise.race([witness.promise, ended]);
              }
              completion.emit('result');
              await search;
              expect(transient).toMatchObject([{ code: '55P03' }]);
              expect(renewed).toBeGreaterThanOrEqual(5);
            } finally {
              release.resolve();
              finished.abort();
              await Promise.allSettled([locker, search, retryBlocked]);
            }
          } finally {
            hostClock.mockRestore();
            vi.useRealTimers();
            syncBuiltinESMExports();
          }
        } finally {
          await resolved.close?.();
        }
      }

      async function issue(
        route: { provider: string; model: string } = selection,
      ) {
        const content = Buffer.from(
          JSON.stringify({
            sessionId: f.a.nativeSessionId,
            adapterId: guest.modelAdapterId,
            recipient: 'e'.repeat(43),
            ...(teamGrantEpoch && { teamGrantEpoch }),
            provider: route.provider,
            model: route.model,
          }),
        );
        const request = Object.assign(Readable.from([content]), {
          headers: {
            'content-length': String(content.length),
            'content-type': 'application/json',
          },
          method: 'POST',
          httpVersionMajor: 1,
          httpVersionMinor: 1,
        }) as IncomingMessage;
        const response = new ServerResponse(request);
        const ref = await attached.references![0]!.resolve!(
          request,
          f.initial,
          signal,
        );
        await ref.dispatch(response, signal);
        return response.statusCode;
      }
      try {
        // The first native receipt alone must not open a paid call.
        if (human) await expect(verifySearch()).rejects.toBeDefined();
        await expect(issue()).rejects.toMatchObject({
          code: 'AUTHORIZATION_DENIED',
        });
        expect(reserveNativeModelCall).not.toHaveBeenCalled();
        expect(await queue.readHostActivity(f.initial)).toEqual({
          queued: 0,
          active: human ? 1 : 0,
          uncertain: 0,
        });
        adopted = [first.native];
        if (connectionId) {
          await expect(issue(fallback)).rejects.toMatchObject({
            code: 'AUTHORIZATION_DENIED',
          });
        }
        await expect(issue()).resolves.toBe(200);
        expect(reserveNativeModelCall.mock.calls[0]?.[0]).toMatchObject({
          provider: selection.provider,
          model: selection.model,
          employeeInstanceId: f.a.employeeInstanceId,
          allriceThreadRef: f.a.threadId,
          ...(connectionId && {
            accountModelSelection: { connectionId, reasoningEffort: 'high' },
          }),
        });
        const modelCall = reserveNativeModelCall.mock.calls[0]![0];
        const runId = modelCall.execution.runId;
        if (human) expect(runId).toBe(human.id);
        if (human) {
          await expect(
            verifySearch(f.a.nativeSessionId, 'recover'),
          ).resolves.toBeUndefined();
          await expect(verifySearch(f.b.nativeSessionId)).rejects.toMatchObject(
            { code: 'DENIED' },
          );
          expect(closeSearchProof).toHaveBeenCalledTimes(3);
          await expect(
            verifySearch(f.a.nativeSessionId, 'expire'),
          ).resolves.toBeUndefined();
          expect(closeSearchProof).toHaveBeenCalledTimes(4);
        }
        const redeemed = new AbortController();
        attached.redeem!(modelCall, redeemed.signal);
        try {
          const write = vi.fn(async () => {});
          const grant = (tx: TransactionSql) =>
            withDEntryAccountFirstModelDispatch(
              human ? f.context : undefined,
              f.a,
              redeemed.signal,
              write,
              tx,
              (locked) =>
                execution.authority.lockAccountExecution!(
                  modelCall,
                  redeemed.signal,
                  locked,
                ),
            );
          await execution.authority.withFirstWritePreparation!(
            modelCall,
            redeemed.signal,
            () => isolated.db.begin(grant),
          );
          expect(write).toHaveBeenCalledOnce();
          if (teamGrantEpoch) {
            const firstWire = vi.fn(async () => {
              const key = JSON.stringify([
                'team-task-employee',
                f.a.organizationId,
                f.a.personId,
                f.a.workspaceId,
                f.a.employeeInstanceId,
              ]);
              const [probe] = await isolated.db<{ acquired: boolean }[]>`
                select pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) as acquired`;
              expect(probe?.acquired).toBe(false);
            });
            await execution.authority.withScheduledDispatch!(
              modelCall,
              redeemed.signal,
              firstWire,
            );
            expect(firstWire).toHaveBeenCalledOnce();
          }
          const rollback = Error('restore the exact fixture fence');
          await expect(
            execution.authority.withFirstWritePreparation!(
              modelCall,
              redeemed.signal,
              () =>
                isolated.db.begin(async (tx) => {
                  await tx`delete from allrice_d_entry_account_execution_fences
                    where execution_id=${runId}`;
                  await expect(grant(tx)).rejects.toMatchObject({
                    code: 'AUTHORIZATION_DENIED',
                  });
                  throw rollback;
                }),
            ),
          ).rejects.toBe(rollback);
          expect(write).toHaveBeenCalledOnce();
        } finally {
          redeemed.abort();
        }
        const found = await queue.readModelAdmission(
          f.initial,
          f.a,
          human ? 'prompt' : 'schedule',
          promptMessage?.messageId ?? first.receipt.messageId,
          44,
          undefined,
          { ...schedule, messages: [first.receipt] },
        );
        expect(found?.id).toBe(runId);

        // A later step can adopt another schedule without changing the Run
        // anchor. Both original exact receipts survive in its durable ledger.
        acceptedMessages.set(second.receipt.messageId, second.receipt);
        adopted = [first.native, second.native];
        attemptId = randomUUID();
        await expect(issue()).resolves.toBe(200);
        expect(issueCall).toHaveBeenCalledTimes(2);
        expect(reserveNativeModelCall).toHaveBeenCalledTimes(2);
        expect(reserveNativeModelCall.mock.calls[1]![0].execution.runId).toBe(
          runId,
        );
        expect(
          await isolated.db`select execution_spec from allrice_runs where id=${runId}`,
        ).toEqual([
          {
            execution_spec: expect.objectContaining(
              human
                ? {
                    source: 'dsh-native-prompt',
                    loginSessionId: f.context.sessionId,
                  }
                : {
                    source: 'dsh-native-schedule',
                    scheduledMessageIds: [first.receipt.messageId],
                  },
            ),
          },
        ]);
        expect(await queue.readHostActivity(f.initial)).toEqual({
          queued: 0,
          active: 1,
          uncertain: 0,
        });
        expect(
          await isolated.db`select payload from allrice_run_events
          where run_id=${runId} and event_type='step.started' order by sequence`,
        ).toEqual([
          {
            payload: expect.objectContaining({
              accountScheduleTurn: 1,
              accountScheduleContributors: [first.receipt],
            }),
          },
          {
            payload: expect.objectContaining({
              accountScheduleTurn: 1,
              accountScheduleContributors: schedule.messages,
            }),
          },
        ]);

        nativeTurn = 2;
        attemptId = randomUUID();
        await expect(issue()).rejects.toMatchObject({
          code: 'authorization_denied',
        });
        nativeTurn = 1;
        acceptedMessages.set(second.receipt.messageId, {
          ...second.receipt,
          cursor: 27,
        });
        await expect(issue()).rejects.toMatchObject({
          code: 'authorization_denied',
        });
        acceptedMessages.set(second.receipt.messageId, second.receipt);
        guest.readScheduleCatalog.mockResolvedValue([
          ...first.catalog,
          { ...second.catalog[0]!, status: 'inactive' },
        ]);
        await expect(issue()).rejects.toMatchObject({
          code: 'AUTHORIZATION_DENIED',
        });
        expect(reserveNativeModelCall).toHaveBeenCalledTimes(2);
        expect(issueCall).toHaveBeenCalledTimes(2);
        await expect(
          queue.readModelAdmission(
            f.initial,
            f.b,
            human ? 'prompt' : 'schedule',
            promptMessage?.messageId ?? first.receipt.messageId,
            44,
            undefined,
            schedule,
          ),
        ).resolves.toBeNull();
        const other = makeScheduleMessage(26, 1);
        await expect(
          queue.adoptDeliveredSchedule(
            f.initial,
            f.b,
            { turn: 1, messages: [other.receipt] },
            44,
            async () => {},
            signal,
          ),
        ).rejects.toMatchObject({ code: 'authorization_denied' });
        expect(await queue.reserve(f.initial)).toBeNull();
        f.observe.mockResolvedValue({
          ...witness(found!),
          kind: 'succeeded',
          acceptance: promptMessage ?? first.receipt,
        });
        await f.worker().observeRunning(signal);
        expect(await f.state(runId)).toBe('running');
        // The real A5 origin is already written. Settle its journal projection
        // in this fixture, then observe the same exact native terminal again.
        await isolated.db`update allrice_runs set state='succeeded' where id=${runId}`;
        await f.worker().observeRunning(signal);
        expect(await f.state(runId)).toBe('succeeded');
        expect(await queue.readHostActivity(f.initial)).toEqual({
          queued: 0,
          active: 0,
          uncertain: 0,
        });
      } finally {
        await attached.close();
        await current.close();
      }
    },
  );

  it(
    'writes four scheduled turns without personal memory with all four business connections occupied',
    (test) =>
      joinTestWork(test, async (active, openGate) => {
        await openGate();
        await verifyScheduledWriters(active);
      }),
    35_000,
  );

  async function verifyScheduledWriters(caller: AbortSignal) {
    const { db } = isolated;
    const poolSize = 4;
    const accounts = [];
    for (let index = 0; index < poolSize; index++) {
      caller.throwIfAborted();
      const f = await setup();
      await f.queue.configureAccount(f.initial.personId, 1);
      const summary = `Reminder preference ${index + 1}`;
      await db`insert into allrice_memories
        (id,organization_id,workspace_id,employee_id,owner_id,instance_id,
         content,summary,source_type,lifecycle_state,trust_level)
        select ${randomUUID()},i.organization_id,i.workspace_id,a.employee_id,i.owner_id,i.id,
          ${summary},${summary},'user','durable','user_confirmed'
        from allrice_employee_instances i
        join allrice_employee_assignments a on a.id=i.assignment_id
        where i.id=${f.a.employeeInstanceId}`;
      accounts.push(f);
    }
    caller.throwIfAborted();
    const foreign = await setup();
    caller.throwIfAborted();

    const pool = database.createDedicatedDatabase(db, {
      max: poolSize,
      lockTimeoutMs: 500,
      statementTimeoutMs: 1500,
    });
    const lifetime = new AbortController();
    const active = AbortSignal.any([caller, lifetime.signal]);
    const close: (() => Promise<void>)[] = [];
    const writes: Promise<void>[] = [];
    const occupied = new Set<number>();
    const allOccupied = deferred();
    const delivered: string[] = [];
    const entries = new Map<string, Entry>();
    const readers = createAccountUpgradeReaders(
      pool,
      new PostgresPersonVmStore(() => database.createDedicatedDatabase(pool)),
      createDEntryAccountHostStore(pool),
    );
    const carrier = createAccountHostNative(
      { store: readers.account, vmStore: readers.vm } as AccountHostInput,
      entries,
    );
    const route = {
      provider: 'deepseek',
      model: 'fixture',
      transport: 'sse',
    } as const;
    const getDatabase = vi.mocked(database.getDatabase);
    try {
      getDatabase.mockReturnValue(pool);
      const turns = [];
      for (const f of accounts) {
        const entry = {
          host: f.initial,
          job: { jobId: f.jobId },
          stop: lifetime,
        } as Entry;
        entries.set(f.initial.personId, entry);
        const execution = createProductionNativeModelExecution();
        type Attach = typeof execution.attach;
        const current = createProductionPersonVmAuthority(active);
        close.push(() => current.close());
        const { catalog, receipt, native } = scheduleModelMessage(f.a, 23, 1);
        const savedDelivery = {
          ...catalog[0]!.lastDelivery!,
          prompt: catalog[0]!.prompt,
        };
        const newerDelivery = {
          ...savedDelivery,
          messageId: MessageId(randomUUID()),
        };
        let waitForHistory: (() => Promise<void>) | undefined;
        let waitForCatalog: (() => Promise<void>) | undefined;
        let waitForInspect: (() => Promise<void>) | undefined;
        let waitForFirstWrite: (() => Promise<void>) | undefined;
        let fenceFirstWrite = true;
        let scheduleRemoved = false;
        let pendingEdit = false;
        let scheduleRevision = 0;
        let historyReads = 0;
        let catalogReads = 0;
        let attemptReads = 0;
        let inspectCalls = 0;
        let firstWriteCalls = 0;
        let inTxCurrentModelCalls = 0;
        let attemptKind: 'assistant' | 'compaction' = 'assistant';
        const attempt = {
          kind: 'assistant' as const,
          id: randomUUID(),
          turn: 1,
          cursor: SessionSeq(44),
          sourceTurn: 1,
          rootSessionId: f.a.nativeSessionId,
          delegated: false,
          inheritedPromptIndexes: [],
          observation: null,
          recipient: 'e'.repeat(43),
          prompts: [],
          promptIds: [],
          scheduled: [native],
        };
        const guest = {
          modelAdapterId: 'd'.repeat(64),
          nativeInstanceId: randomUUID(),
          revoked: active,
          async readNativeAttemptFor(
            _context: unknown,
            _target: unknown,
            signal: AbortSignal,
            kind?: 'assistant' | 'compaction' | 'session-title',
            verify?: (signal: AbortSignal) => Promise<void>,
          ) {
            if (!verify) throw Error('Missing fixture Guest authority');
            attemptReads += 1;
            await verify(signal);
            const resolved = kind ?? attemptKind;
            if (resolved === 'compaction')
              return { ...attempt, kind: 'compaction' as const };
            return { ...attempt, kind: 'assistant' as const };
          },
          async withNativeModelFirstWrite(
            address: unknown,
            _opening: unknown,
            signal: AbortSignal,
            write: (fenced?: AbortSignal) => Promise<void>,
          ) {
            expect(address).toEqual({
              kind: 'session',
              sessionId: f.a.nativeSessionId,
            });
            firstWriteCalls += 1;
            await waitForFirstWrite?.();
            signal.throwIfAborted();
            await write(fenceFirstWrite ? signal : undefined);
          },
          async readScheduleCatalog(
            verify: (signal: AbortSignal) => Promise<void>,
            signal: AbortSignal,
          ) {
            catalogReads += 1;
            await waitForCatalog?.();
            await verify(signal);
            if (scheduleRemoved) return [];
            return waitForHistory
              ? catalog.map((row) => ({ ...row, lastDelivery: newerDelivery }))
              : catalog;
          },
          scheduleWriteGuard() {
            const seen = scheduleRevision;
            return () => !pendingEdit && scheduleRevision === seen;
          },
          async readScheduleDelivery() {
            historyReads += 1;
            await waitForHistory?.();
            return savedDelivery;
          },
          async readManagedModelImageFor() {
            throw Error('No image in the fixture');
          },
        };
        const reserve =
          vi.fn<Parameters<Attach>[0]['reserveNativeModelCall']>();
        const runtimeStop = new AbortController();
        const carrierReads = new Set<TransactionSql>();
        const currentModel: ProductionAccountModelOwner['currentModel'] =
          async (_binding, signal, transaction) => {
            runtimeStop.signal.throwIfAborted();
            await carrier.assertExact(
              entry,
              signal,
              false,
              undefined,
              transaction ? { transaction } : { shortRead: true },
            );
            if (transaction) {
              carrierReads.add(transaction);
              inTxCurrentModelCalls += 1;
            }
            return {
              key: f.initial,
              guest,
              taskRuntimeRevoked: runtimeStop.signal,
              sessions: {
                ...f.sessionNative,
                async inspect(id, workspace, active, verify, liveModel) {
                  inspectCalls += 1;
                  if (verify) expect(liveModel).toBe(true);
                  await waitForInspect?.();
                  await verify?.(active);
                  return f.sessionNative.inspect(id, workspace, active);
                },
              },
              readAcceptedMessage: async (_id: string, id: string) =>
                id === receipt.messageId ? receipt : null,
            };
          };
        const issueReference: Parameters<Attach>[0]['issueReference'] = async (
          _call,
          signal,
          issue,
        ) => issue(signal);
        const attached = await execution.attach(
          {
            lifetime: active,
            current,
            issueReference,
            reserveNativeModelCall: reserve,
            nativeMemory: {
              ...createProductionNativeMemorySource(),
              moduleConfigRevisionRef: 'sha256:' + 'a'.repeat(64),
            },
            providers: {
              applicationBuild: { manifestDigest: 'fixture-build' },
            },
            account: {
              runJournalOwners: () => [],
              currentModel,
            },
          } as unknown as Parameters<Attach>[0],
          {
            routeRevoked: active,
            route: { ...route, classify: () => null },
            assertRouteCurrent: async () => active,
            bindReference() {},
            issueCall: async () => 'fixture-reference',
            confirmTransportStopped: vi.fn(),
            readModelMetadata: vi.fn(),
          },
        );
        close.unshift(() => attached.close());
        const content = Buffer.from(
          JSON.stringify({
            sessionId: f.a.nativeSessionId,
            adapterId: guest.modelAdapterId,
            recipient: attempt.recipient,
            provider: route.provider,
            model: route.model,
          }),
        );
        const request = Object.assign(Readable.from([content]), {
          headers: {
            'content-length': String(content.length),
            'content-type': 'application/json',
          },
          method: 'POST',
          httpVersionMajor: 1,
          httpVersionMinor: 1,
        }) as IncomingMessage;
        const response = new ServerResponse(request);
        const reference = await attached.references![0]!.resolve!(
          request,
          f.initial,
          active,
        );
        await reference.dispatch(response, active);
        expect(response.statusCode).toBe(200);
        expect(reserve).toHaveBeenCalledOnce();
        const [call] = reserve.mock.calls[0]!;
        attached.redeem!(call, active);
        await expect(
          attached.readMemoryIndex!(call, active, 'seal'),
        ).resolves.toBeUndefined();
        turns.push({
          fixture: f,
          scheduleId: String(catalog[0]!.id),
          execution,
          call,
          attached,
          reserve,
          guest,
          attempt,
          route,
          runtimeStop,
          carrierReads,
          waitForHistory(block: (() => Promise<void>) | undefined) {
            waitForHistory = block;
          },
          waitForCatalog(block: (() => Promise<void>) | undefined) {
            waitForCatalog = block;
          },
          waitForInspect(block: (() => Promise<void>) | undefined) {
            waitForInspect = block;
          },
          waitForFirstWrite(block: (() => Promise<void>) | undefined) {
            waitForFirstWrite = block;
          },
          setFenceFirstWrite(enabled: boolean) {
            fenceFirstWrite = enabled;
          },
          removeSchedule(removed: boolean) {
            scheduleRemoved = removed;
            scheduleRevision += 1;
          },
          markScheduleEdit(pending: boolean) {
            pendingEdit = pending;
          },
          setAttemptKind(kind: 'assistant' | 'compaction') {
            attemptKind = kind;
          },
          historyReads: () => historyReads,
          catalogReads: () => catalogReads,
          attemptReads: () => attemptReads,
          inspectCalls: () => inspectCalls,
          firstWriteCalls: () => firstWriteCalls,
          inTxCurrentModelCalls: () => inTxCurrentModelCalls,
        });
      }
      const slow = turns[0]!;
      getDatabase.mockReturnValue(db);
      const withPeers = await independentFirstWrites(
        slow.fixture,
        foreign,
        pool,
        active,
      );
      active.throwIfAborted();
      getDatabase.mockReturnValue(pool);
      async function provePoolFree() {
        const entered = deferred();
        const release = deferred();
        const backends = new Set<number>();
        const readers = Array.from({ length: poolSize }, () =>
          pool.begin(async (tx) => {
            const [row] = await tx<
              { pid: number }[]
            >`select pg_backend_pid() as pid`;
            backends.add(row!.pid);
            if (backends.size === poolSize) entered.resolve();
            await release.promise;
          }),
        );
        try {
          await waitForPromptFact(
            Promise.race([entered.promise, Promise.all(readers)]),
            AbortSignal.timeout(1_800),
          );
          expect(backends.size).toBe(poolSize);
        } finally {
          release.resolve();
          await Promise.allSettled(readers);
        }
      }
      const writeSchedule = vi.fn(async () => {});
      const dispatchSchedule = (
        write = writeSchedule as () => Promise<void>,
        checking = active,
      ) =>
        pool.begin((tx) =>
          slow.execution.authority.withScheduledDispatch!(
            slow.call,
            checking,
            write,
            tx as unknown as Parameters<
              NonNullable<typeof slow.execution.authority.withScheduledDispatch>
            >[3],
          ),
        );
      const prepareSchedule =
        slow.execution.authority.withFirstWritePreparation!;
      await withPeers((write) =>
        whileGuestIsSlow(
          active,
          async (block, checking) => {
            slow.waitForHistory(block);
            await prepareSchedule(slow.call, checking, () =>
              dispatchSchedule(writeSchedule, checking),
            );
          },
          async (checking) => {
            await provePoolFree();
            await write(checking);
          },
        ),
      );
      expect(writeSchedule).toHaveBeenCalledOnce();
      expect(slow.historyReads()).toBe(1);

      // MET-304 real-PG quantification: remote Guest schedule/catalog, inspect-session,
      // and begin-first-write I/O ALL run completely outside PG transactions and locks.
      async function assertZeroPgLocksAndIdleTx() {
        await provePoolFree();
        const appNames = [
          String(db.options.connection.application_name),
          String(pool.options.connection.application_name),
        ];
        const [txStats] = await db<{ idle_in_tx: string }[]>`
          select count(*)::text as idle_in_tx
          from pg_stat_activity
          where datname = current_database()
            and application_name = any(${appNames}::text[])
            and state = 'idle in transaction'
            and pid <> pg_backend_pid()`;
        expect(Number(txStats!.idle_in_tx)).toBe(0);
        const [lockStats] = await db<{ advisory: string }[]>`
          select count(*)::text as advisory
          from pg_locks l
          join pg_stat_activity a on a.pid = l.pid
          where l.locktype = 'advisory'
            and l.granted = true
            and a.datname = current_database()
            and a.application_name = any(${appNames}::text[])
            and l.pid <> pg_backend_pid()`;
        expect(Number(lockStats!.advisory)).toBe(0);
        // Concurrent exclusive schedule lock acquires immediately with 0 wait.
        await db.begin(async (tx) => {
          await tx`set local lock_timeout = '50ms'`;
          await lockAccountSchedule(
            tx,
            slow.call.vm,
            slow.call.native.sessionId,
            slow.scheduleId,
            true,
          );
        });
      }
      slow.waitForHistory(undefined);
      const catalogBeforeDecoupled = slow.catalogReads();
      const inspectBeforeDecoupled = slow.inspectCalls();
      const attemptBeforeDecoupled = slow.attemptReads();
      await withPeers((write) =>
        whileGuestIsSlow(
          active,
          async (block, checking) => {
            slow.waitForCatalog(block);
            await prepareSchedule(slow.call, checking, () =>
              dispatchSchedule(writeSchedule, checking),
            );
          },
          async (checking) => {
            await assertZeroPgLocksAndIdleTx();
            await write(checking);
          },
        ),
      );
      slow.waitForCatalog(undefined);
      expect(writeSchedule).toHaveBeenCalledTimes(2);
      // Exactly 1 schedule/catalog RPC and 1 inspect-session RPC (both outside PG),
      // and 0 readNativeAttemptFor RPCs inside PG tx.
      expect(slow.catalogReads() - catalogBeforeDecoupled).toBe(1);
      expect(slow.inspectCalls() - inspectBeforeDecoupled).toBe(1);
      expect(slow.attemptReads() - attemptBeforeDecoupled).toBe(0);

      // MET-304 P1-2 & P2-5: slow remote Guest inspect-session runs completely
      // outside PG tx; in-tx currentModel/Host auth reads stay strictly bounded
      // (deduped in sessionForDispatch & proof.assertSource) and tx latency stays O(1).
      const inspectBeforeSlow = slow.inspectCalls();
      const attemptBeforeSlowInspect = slow.attemptReads();
      const inTxModelBeforeSlow = slow.inTxCurrentModelCalls();
      let pgTxElapsedMs = 0;
      await withPeers((write) =>
        whileGuestIsSlow(
          active,
          async (block, checking) => {
            slow.waitForInspect(block);
            await prepareSchedule(slow.call, checking, async () => {
              const started = performance.now();
              await dispatchSchedule(writeSchedule, checking);
              pgTxElapsedMs = performance.now() - started;
            });
          },
          async (checking) => {
            await assertZeroPgLocksAndIdleTx();
            await write(checking);
          },
        ),
      );
      slow.waitForInspect(undefined);
      expect(writeSchedule).toHaveBeenCalledTimes(3);
      expect(slow.inspectCalls() - inspectBeforeSlow).toBe(1);
      expect(slow.attemptReads() - attemptBeforeSlowInspect).toBe(0);
      // Exact constant O(1) in-tx Host proof reads (1 per PG transaction via
      // FOR SHARE row-lock reuse across the same tx, down from 12 before MET-304
      // dedup) and bounded PG transaction duration (< 250ms) despite slow Guest I/O.
      expect(slow.inTxCurrentModelCalls() - inTxModelBeforeSlow).toBe(1);
      expect(pgTxElapsedMs).toBeLessThan(250);
      // Round 12 [P1-内-1]: Pure scheduled root turns seal emptyMemoryDigest so
      // BrandMedia compaction retains scheduled replies & tool results.
      expect(slow.execution.authority.recordsPersonalMemory?.(slow.call)).toBe(
        true,
      );

      // MET-304 P1-2: slow remote Guest begin-first-write runs completely outside PG tx.
      const firstWriteBeforeSlow = slow.firstWriteCalls();
      const attemptBeforeSlowFirstWrite = slow.attemptReads();
      await withPeers((write) =>
        whileGuestIsSlow(
          active,
          async (block, checking) => {
            slow.waitForFirstWrite(block);
            await prepareSchedule(slow.call, checking, () =>
              dispatchSchedule(writeSchedule, checking),
            );
          },
          async (checking) => {
            await assertZeroPgLocksAndIdleTx();
            await write(checking);
          },
        ),
      );
      slow.waitForFirstWrite(undefined);
      expect(writeSchedule).toHaveBeenCalledTimes(4);
      expect(slow.firstWriteCalls() - firstWriteBeforeSlow).toBe(1);
      expect(slow.attemptReads() - attemptBeforeSlowFirstWrite).toBe(0);

      // MET-304 P1-2 & P2-4: permanently unfenced Guest (no firstWrite pin)
      // fails fast with AUTHORIZATION_DENIED BEFORE opening PG tx (no 100ms
      // retry spin) and makes 0 in-tx readNativeAttemptFor RPCs.
      const attemptBeforeUnfenced = slow.attemptReads();
      slow.setFenceFirstWrite(false);
      await expect(
        prepareSchedule(slow.call, active, () =>
          dispatchSchedule(writeSchedule, active),
        ),
      ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
      slow.setFenceFirstWrite(true);
      expect(slow.attemptReads() - attemptBeforeUnfenced).toBe(0);

      // MET-304 P1-2: mixed human + schedule + Team first-write runs remote
      // readTeamReturnPreference & pinWritePreference outside PG, with ZERO
      // remote Guest RPCs while holding PG tx / lockAccountSchedule / lockTeamTaskEmployee.
      {
        getDatabase.mockReturnValue(db);
        const mixedHost = await setup();
        const mixedQueue = createDEntryTaskQueue(db, mixedHost.hostStore);
        await mixedQueue.configureAccount(mixedHost.initial.personId, 1);
        const mixedEmployee = await requireEmployeePanelsAccess(
          mixedHost.context,
          {
            workspaceId: mixedHost.a.workspaceId,
            employeeInstanceId: mixedHost.a.employeeInstanceId,
          },
          db,
        );
        await changeTeamTaskPlugin(
          mixedHost.context,
          mixedEmployee,
          {
            operation: 'install',
            revision: 0,
            employeeIds: [mixedHost.a.employeeInstanceId],
          },
          active,
          db,
        );
        const mixedTeamEpoch = await db.begin((tx) =>
          readTeamTaskPluginGrant(tx, mixedHost.a),
        );
        if (!mixedTeamEpoch) throw Error('Missing mixed Team grant');
        const mixedPromptRequestId = randomUUID();
        const mixedPrompt = await mixedQueue.enqueuePrompt(
          mixedHost.context,
          mixedHost.a,
          {
            requestId: mixedPromptRequestId,
            input: { text: 'Run mixed human+schedule with Team' },
          },
          active,
        );
        const mixedClaim = await mixedQueue.reserve(mixedHost.initial);
        expect(mixedClaim?.id).toBe(mixedPrompt.id);
        const mixedArmed = (await mixedQueue.arm(
          mixedHost.initial,
          mixedClaim!,
          'dispatch',
        ))!;
        const mixedAccepted = acceptance(mixedArmed);
        expect(
          await mixedQueue.accepted(
            mixedHost.initial,
            mixedArmed,
            mixedAccepted,
          ),
        ).toBe(true);
        const mixedSchedule = scheduleModelMessage(mixedHost.a, 24, 1);
        getDatabase.mockReturnValue(pool);

        const mixedEntry = {
          host: mixedHost.initial,
          job: { jobId: mixedHost.jobId },
          stop: lifetime,
        } as Entry;
        entries.set(mixedHost.initial.personId, mixedEntry);
        const mixedExec = createProductionNativeModelExecution();
        const mixedCurrent = createProductionPersonVmAuthority(active);
        close.push(() => mixedCurrent.close());

        let prefState = { enabled: true, revision: 1 };
        let waitForPref: (() => Promise<void>) | undefined;
        let prefReadCalls = 0;
        let prefCheckReadyCalls = 0;
        let mixedInspectCalls = 0;
        let mixedAttemptReads = 0;
        let pinnedTeamPreference: unknown;
        const mixedAttempt = {
          kind: 'assistant' as const,
          id: randomUUID(),
          turn: 1,
          cursor: SessionSeq(44),
          sourceTurn: 1,
          rootSessionId: mixedHost.a.nativeSessionId,
          delegated: false,
          inheritedPromptIndexes: [],
          observation: null,
          recipient: 'c'.repeat(43),
          prompts: [
            {
              sessionId: mixedHost.a.nativeSessionId,
              messageId: mixedAccepted.messageId,
              requestId: mixedPromptRequestId,
              scopeId: randomUUID(),
              turn: 1,
            },
          ],
          promptIds: [mixedPromptRequestId],
          scheduled: [mixedSchedule.native],
        };
        const mixedGuest = {
          modelAdapterId: 'a'.repeat(64),
          nativeInstanceId: randomUUID(),
          revoked: active,
          async readNativeAttemptFor(
            _context: unknown,
            _target: unknown,
            signal: AbortSignal,
            _kind?: 'assistant' | 'compaction' | 'session-title',
            verify?: (signal: AbortSignal) => Promise<void>,
          ) {
            mixedAttemptReads += 1;
            await verify?.(signal);
            return mixedAttempt;
          },
          async withNativeModelFirstWrite(
            _address: unknown,
            _opening: unknown,
            signal: AbortSignal,
            write: (fenced?: AbortSignal) => Promise<void>,
            teamPreference?: {
              rootSessionId: string;
              grantEpoch: string;
              revision: number;
              legacy: boolean;
            },
          ) {
            pinnedTeamPreference = teamPreference;
            if (
              teamPreference &&
              (!prefState.enabled ||
                prefState.revision !== teamPreference.revision)
            )
              throw new ModelGatewayError('AUTHORIZATION_DENIED');
            signal.throwIfAborted();
            await write(signal);
          },
          async readScheduleCatalog(
            verify: (signal: AbortSignal) => Promise<void>,
            signal: AbortSignal,
          ) {
            await verify(signal);
            return mixedSchedule.catalog;
          },
          scheduleWriteGuard: () => () => true,
          async readScheduleDelivery() {
            return undefined;
          },
          async readManagedModelImageFor() {
            throw Error('No image in the fixture');
          },
        };
        const readPref = Object.assign(
          async () => {
            prefReadCalls += 1;
            await waitForPref?.();
            return prefState;
          },
          {
            checkReady: async () => {
              prefCheckReadyCalls += 1;
              return prefState;
            },
          },
        );
        const mixedReserve = vi.fn();
        const mixedCurrentModel: ProductionAccountModelOwner['currentModel'] =
          async (_binding, signal, transaction) => {
            await carrier.assertExact(
              mixedEntry,
              signal,
              false,
              undefined,
              transaction ? { transaction } : { shortRead: true },
            );
            return {
              key: mixedHost.initial,
              guest: mixedGuest,
              readTeamReturnPreference: readPref,
              sessions: {
                ...mixedHost.sessionNative,
                async inspect(id, workspace, checking, verify, liveModel) {
                  mixedInspectCalls += 1;
                  if (verify) expect(liveModel).toBe(true);
                  await verify?.(checking);
                  return mixedHost.sessionNative.inspect(
                    id,
                    workspace,
                    checking,
                  );
                },
              },
              readAcceptedMessage: async (_id: string, id: string) =>
                id === mixedSchedule.receipt.messageId
                  ? mixedSchedule.receipt
                  : null,
            };
          };
        const mixedAttached = await mixedExec.attach(
          {
            lifetime: active,
            current: mixedCurrent,
            issueReference: async (
              _call: unknown,
              signal: AbortSignal,
              issue: (checking: AbortSignal) => Promise<string>,
            ) => issue(signal),
            reserveNativeModelCall: mixedReserve,
            nativeMemory: {
              ...createProductionNativeMemorySource(),
              moduleConfigRevisionRef: 'sha256:' + 'c'.repeat(64),
            },
            providers: {
              applicationBuild: { manifestDigest: 'fixture-build' },
            },
            account: {
              runJournalOwners: () => [],
              currentModel: mixedCurrentModel,
            },
          } as unknown as Parameters<typeof mixedExec.attach>[0],
          {
            routeRevoked: active,
            route: { ...route, classify: () => null },
            assertRouteCurrent: async () => active,
            bindReference() {},
            issueCall: async () => 'mixed-team-reference',
            confirmTransportStopped: vi.fn(),
            readModelMetadata: vi.fn(),
          },
        );
        close.unshift(() => mixedAttached.close());
        const mixedBody = Buffer.from(
          JSON.stringify({
            sessionId: mixedHost.a.nativeSessionId,
            adapterId: mixedGuest.modelAdapterId,
            recipient: mixedAttempt.recipient,
            teamGrantEpoch: mixedTeamEpoch,
            provider: route.provider,
            model: route.model,
          }),
        );
        const mixedReq = Object.assign(Readable.from([mixedBody]), {
          headers: {
            'content-length': String(mixedBody.length),
            'content-type': 'application/json',
          },
          method: 'POST',
          httpVersionMajor: 1,
          httpVersionMinor: 1,
        }) as IncomingMessage;
        const mixedRes = new ServerResponse(mixedReq);
        const mixedRef = await mixedAttached.references![0]!.resolve!(
          mixedReq,
          mixedHost.initial,
          active,
        );
        await mixedRef.dispatch(mixedRes, active);
        expect(mixedRes.statusCode).toBe(200);
        const [mixedCall] = mixedReserve.mock.calls[0]!;
        mixedAttached.redeem!(mixedCall, active);

        const mixedWrite = vi.fn(async () => {});
        const mixedPrepare = mixedExec.authority.withFirstWritePreparation!;
        const mixedDispatch = (checking = active) =>
          pool.begin((tx) =>
            mixedExec.authority.withScheduledDispatch!(
              mixedCall,
              checking,
              mixedWrite,
              tx as unknown as Parameters<
                NonNullable<typeof mixedExec.authority.withScheduledDispatch>
              >[3],
            ),
          );
        const inspectBeforeMixed = mixedInspectCalls;
        const attemptBeforeMixed = mixedAttemptReads;
        await withPeers((write) =>
          whileGuestIsSlow(
            active,
            async (block, checking) => {
              waitForPref = block;
              await mixedPrepare(mixedCall, checking, () =>
                mixedDispatch(checking),
              );
            },
            async (checking) => {
              await assertZeroPgLocksAndIdleTx();
              await write(checking);
            },
          ),
        );
        waitForPref = undefined;
        expect(mixedWrite).toHaveBeenCalledOnce();
        // Zero in-tx checkReady RPCs under lockAccountSchedule + lockTeamTaskEmployee!
        expect(prefReadCalls).toBe(1);
        expect(prefCheckReadyCalls).toBe(0);
        expect(mixedInspectCalls - inspectBeforeMixed).toBe(1);
        expect(mixedAttemptReads - attemptBeforeMixed).toBe(0);
        expect(pinnedTeamPreference).toEqual({
          rootSessionId: mixedHost.a.nativeSessionId,
          grantEpoch: mixedTeamEpoch,
          revision: 1,
          legacy: false,
        });
        // Negative: Team preference toggled OFF rejects outside PG before opening tx.
        prefState = { enabled: false, revision: 2 };
        await expect(
          mixedPrepare(mixedCall, active, () => mixedDispatch(active)),
        ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
        expect(mixedWrite).toHaveBeenCalledOnce();
        expect(prefCheckReadyCalls).toBe(0);
        // Round 12 [P1-内-1]: Mixed human+schedule root turns also seal emptyMemoryDigest.
        expect(mixedExec.authority.recordsPersonalMemory?.(mixedCall)).toBe(
          true,
        );
      }

      // MET-304 P2-5: direct non-transactional fallback (`!tx && !preparedSchedule`)
      // runs readAuthorizedCall (1 out-of-tx inspect + 1 out-of-tx readAttempt) +
      // withPreparedScheduleWrite (1 out-of-tx inspect), and withDispatch reuses
      // the prepared inspect snapshot (2 inspect RPCs total instead of 3; 0 in-tx
      // Guest RPCs; production withFirstWritePreparation + tx runs 1 inspect total).
      {
        const inspectBeforeDirect = slow.inspectCalls();
        const attemptBeforeDirect = slow.attemptReads();
        const directWrite = vi.fn(async () => {});
        await slow.execution.authority.withScheduledDispatch!(
          slow.call,
          active,
          directWrite,
        );
        expect(directWrite).toHaveBeenCalledOnce();
        expect(slow.inspectCalls() - inspectBeforeDirect).toBe(2);
        expect(slow.attemptReads() - attemptBeforeDirect).toBe(1);
      }

      // MET-304 scale check (8 scheduleIds vs 1 scheduleId):
      // Out-of-PG Guest RPCs (1 catalog + 1 inspect, 0 in-tx Guest RPCs) and
      // in-tx Host proof reads (8) stay strictly O(1) regardless of schedule
      // count, with 0 idle_in_tx, 0 advisory locks during slow Guest I/O, and
      // pgTx < 250ms. (Existing out-of-boundary single-row `lockAccountSchedule`
      // in `production-account-schedules.ts` executes N <= 64 bounded advisory
      // lock statements inside PG and is tracked for follow-up batching.)
      {
        getDatabase.mockReturnValue(db);
        const scaleHost = await setup();
        const scaleSchedule = scheduleModelMessage(scaleHost.a, 25, 8);
        getDatabase.mockReturnValue(pool);
        const scaleEntry = {
          host: scaleHost.initial,
          job: { jobId: scaleHost.jobId },
          stop: lifetime,
        } as Entry;
        entries.set(scaleHost.initial.personId, scaleEntry);
        const scaleExec = createProductionNativeModelExecution();
        const scaleCurrent = createProductionPersonVmAuthority(active);
        close.push(() => scaleCurrent.close());
        let scaleWaitCatalog: (() => Promise<void>) | undefined;
        let scaleCatalogReads = 0;
        let scaleInspectCalls = 0;
        let scaleAttemptReads = 0;
        let scaleInTxCurrentModelCalls = 0;
        const scaleAttempt = {
          kind: 'assistant' as const,
          id: randomUUID(),
          turn: 1,
          cursor: SessionSeq(45),
          sourceTurn: 1,
          rootSessionId: scaleHost.a.nativeSessionId,
          delegated: false,
          inheritedPromptIndexes: [],
          observation: null,
          recipient: 'f'.repeat(43),
          prompts: [],
          promptIds: [],
          scheduled: [scaleSchedule.native],
        };
        const scaleGuest = {
          modelAdapterId: 'b'.repeat(64),
          nativeInstanceId: randomUUID(),
          revoked: active,
          async readNativeAttemptFor(
            _context: unknown,
            _target: unknown,
            signal: AbortSignal,
            _kind?: 'assistant' | 'compaction' | 'session-title',
            verify?: (signal: AbortSignal) => Promise<void>,
          ) {
            scaleAttemptReads += 1;
            await verify?.(signal);
            return scaleAttempt;
          },
          async withNativeModelFirstWrite(
            _address: unknown,
            _opening: unknown,
            signal: AbortSignal,
            write: (fenced?: AbortSignal) => Promise<void>,
          ) {
            signal.throwIfAborted();
            await write(signal);
          },
          async readScheduleCatalog(
            verify: (signal: AbortSignal) => Promise<void>,
            signal: AbortSignal,
          ) {
            scaleCatalogReads += 1;
            await scaleWaitCatalog?.();
            await verify(signal);
            return scaleSchedule.catalog;
          },
          scheduleWriteGuard: () => () => true,
          async readScheduleDelivery() {
            return {
              ...scaleSchedule.catalog[0]!.lastDelivery!,
              prompt: scaleSchedule.catalog[0]!.prompt,
            };
          },
          async readManagedModelImageFor() {
            throw Error('No image in scale fixture');
          },
        };
        const scaleReserve =
          vi.fn<
            Parameters<typeof scaleExec.attach>[0]['reserveNativeModelCall']
          >();
        const scaleIssueReference: Parameters<
          typeof scaleExec.attach
        >[0]['issueReference'] = async (_call, signal, issue) => issue(signal);
        const scaleCurrentModel: ProductionAccountModelOwner['currentModel'] =
          async (_binding, signal, transaction) => {
            await carrier.assertExact(
              scaleEntry,
              signal,
              false,
              undefined,
              transaction ? { transaction } : { shortRead: true },
            );
            if (transaction) scaleInTxCurrentModelCalls += 1;
            return {
              key: scaleHost.initial,
              guest: scaleGuest,
              taskRuntimeRevoked: active,
              sessions: {
                ...scaleHost.sessionNative,
                async inspect(id, workspace, checking, verify) {
                  scaleInspectCalls += 1;
                  await verify?.(checking);
                  return scaleHost.sessionNative.inspect(
                    id,
                    workspace,
                    checking,
                  );
                },
              },
              readAcceptedMessage: async (_id: string, id: string) =>
                id === scaleSchedule.receipt.messageId
                  ? scaleSchedule.receipt
                  : null,
            };
          };
        const scaleAttached = await scaleExec.attach(
          {
            lifetime: active,
            current: scaleCurrent,
            issueReference: scaleIssueReference,
            reserveNativeModelCall: scaleReserve,
            nativeMemory: {
              ...createProductionNativeMemorySource(),
              moduleConfigRevisionRef: 'sha256:' + 'a'.repeat(64),
            },
            providers: {
              applicationBuild: { manifestDigest: 'scale-build' },
            },
            account: {
              runJournalOwners: () => [],
              currentModel: scaleCurrentModel,
            },
          } as unknown as Parameters<typeof scaleExec.attach>[0],
          {
            routeRevoked: active,
            route: { ...route, classify: () => null },
            assertRouteCurrent: async () => active,
            bindReference() {},
            issueCall: async () => 'scale-schedule-reference',
            confirmTransportStopped: vi.fn(),
            readModelMetadata: vi.fn(),
          },
        );
        close.unshift(() => scaleAttached.close());
        const scaleBody = Buffer.from(
          JSON.stringify({
            sessionId: scaleHost.a.nativeSessionId,
            adapterId: scaleGuest.modelAdapterId,
            recipient: scaleAttempt.recipient,
            provider: route.provider,
            model: route.model,
          }),
        );
        const scaleReq = Object.assign(Readable.from([scaleBody]), {
          headers: {
            'content-length': String(scaleBody.length),
            'content-type': 'application/json',
          },
          method: 'POST',
          httpVersionMajor: 1,
          httpVersionMinor: 1,
        }) as IncomingMessage;
        const scaleRes = new ServerResponse(scaleReq);
        const scaleRef = await scaleAttached.references![0]!.resolve!(
          scaleReq,
          scaleHost.initial,
          active,
        );
        await scaleRef.dispatch(scaleRes, active);
        expect(scaleRes.statusCode).toBe(200);
        const [scaleCall] = scaleReserve.mock.calls[0]!;
        scaleAttached.redeem!(scaleCall, active);

        const scaleWrite = vi.fn(async () => {});
        const catalogBeforeScale = scaleCatalogReads;
        const inspectBeforeScale = scaleInspectCalls;
        const attemptBeforeScale = scaleAttemptReads;
        const inTxBeforeScale = scaleInTxCurrentModelCalls;
        let scalePgTxMs = 0;
        await withPeers((write) =>
          whileGuestIsSlow(
            active,
            async (block, checking) => {
              scaleWaitCatalog = block;
              await scaleExec.authority.withFirstWritePreparation!(
                scaleCall,
                checking,
                async () => {
                  const started = performance.now();
                  await pool.begin((tx) =>
                    scaleExec.authority.withScheduledDispatch!(
                      scaleCall,
                      checking,
                      scaleWrite,
                      tx as unknown as Parameters<
                        NonNullable<
                          typeof scaleExec.authority.withScheduledDispatch
                        >
                      >[3],
                    ),
                  );
                  scalePgTxMs = performance.now() - started;
                },
              );
            },
            async (checking) => {
              await assertZeroPgLocksAndIdleTx();
              // All 8 schedule advisory locks remain completely uncontested while
              // Guest schedule/catalog I/O is slow outside PG.
              await db.begin(async (tx) => {
                await tx`set local lock_timeout = '50ms'`;
                for (const id of [...scaleSchedule.native.scheduleIds].sort()) {
                  await lockAccountSchedule(
                    tx,
                    scaleCall.vm,
                    scaleCall.native.sessionId,
                    id,
                    true,
                  );
                }
              });
              await write(checking);
            },
          ),
        );
        scaleWaitCatalog = undefined;
        expect(scaleWrite).toHaveBeenCalledOnce();
        expect(scaleCatalogReads - catalogBeforeScale).toBe(1);
        expect(scaleInspectCalls - inspectBeforeScale).toBe(1);
        expect(scaleAttemptReads - attemptBeforeScale).toBe(0);
        // Constant O(1) in-tx Host proof reads (1 for 8 schedules === 1 for 1 schedule).
        expect(scaleInTxCurrentModelCalls - inTxBeforeScale).toBe(1);
        expect(scalePgTxMs).toBeLessThan(250);
      }

      // Cancellation while blocked in remote Guest schedule/catalog leaves 0 locks.
      const cancelCatalog = new AbortController();
      const catalogBlocked = deferred();
      slow.waitForCatalog(async () => {
        catalogBlocked.resolve();
        await new Promise<never>((_resolve, reject) => {
          cancelCatalog.signal.addEventListener(
            'abort',
            () => reject(cancelCatalog.signal.reason),
            { once: true },
          );
        });
      });
      const cancelledDispatch = prepareSchedule(
        slow.call,
        cancelCatalog.signal,
        () => dispatchSchedule(writeSchedule, cancelCatalog.signal),
      );
      await waitForPromptFact(catalogBlocked.promise, active);
      const cancelReason = Error(
        'cancelled while awaiting remote schedule/catalog',
      );
      cancelCatalog.abort(cancelReason);
      await expect(cancelledDispatch).rejects.toBe(cancelReason);
      slow.waitForCatalog(undefined);
      await provePoolFree();

      // P1-17 real-PG scheduled compaction check: pre-step compaction resolves
      // /v1/reference/compaction under live schedule authority and fails closed on deletion.
      const compactionService = slow.attached.references!.find(({ path }) =>
        path.endsWith('/compaction'),
      )!;
      const makeCompactionReq = () => {
        const body = Buffer.from(
          JSON.stringify({
            sessionId: slow.fixture.a.nativeSessionId,
            adapterId: slow.guest.modelAdapterId,
            recipient: slow.attempt.recipient,
            provider: slow.route.provider,
            model: slow.route.model,
          }),
        );
        const req = Object.assign(Readable.from([body]), {
          headers: {
            'content-length': String(body.length),
            'content-type': 'application/json',
          },
          method: 'POST',
          httpVersionMajor: 1,
          httpVersionMinor: 1,
        }) as IncomingMessage;
        return { req, res: new ServerResponse(req) };
      };
      slow.setAttemptKind('compaction');
      const prevReserveCount = slow.reserve.mock.calls.length;
      const compactionCallReq = makeCompactionReq();
      const compactionRef = await compactionService.resolve!(
        compactionCallReq.req,
        slow.fixture.initial,
        active,
      );
      await compactionRef.dispatch(compactionCallReq.res, active);
      expect(compactionCallReq.res.statusCode).toBe(200);
      expect(slow.reserve.mock.calls.length).toBe(prevReserveCount + 1);
      const [compactionCall] = slow.reserve.mock.calls.at(-1)!;
      slow.attached.redeem!(compactionCall, active);
      const compactionWrite = vi.fn(async () => {});
      await prepareSchedule(compactionCall, active, () =>
        pool.begin((tx) =>
          slow.execution.authority.withScheduledDispatch!(
            compactionCall,
            active,
            compactionWrite,
            tx as unknown as Parameters<
              NonNullable<typeof slow.execution.authority.withScheduledDispatch>
            >[3],
          ),
        ),
      );
      expect(compactionWrite).toHaveBeenCalledOnce();
      // Negative: deleted/revoked schedule rejects compaction reference with AUTHORIZATION_DENIED.
      slow.removeSchedule(true);
      await expect(
        compactionService.resolve!(
          makeCompactionReq().req,
          slow.fixture.initial,
          active,
        ),
      ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
      slow.removeSchedule(false);
      slow.setAttemptKind('assistant');

      // Concurrent deletion after prepareSchedule invalidates scheduleWriteGuard
      // before first-write without re-reading schedule/catalog inside PG tx.
      const catalogBeforeRace = slow.catalogReads();
      await expect(
        prepareSchedule(slow.call, active, async () => {
          await db.begin(async (tx) => {
            await lockAccountSchedule(
              tx,
              slow.call.vm,
              slow.call.native.sessionId,
              slow.scheduleId,
              true,
            );
            slow.removeSchedule(true);
          });
          return dispatchSchedule();
        }),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(slow.catalogReads() - catalogBeforeRace).toBe(1);
      // Retry outside PG immediately rejects with AUTHORIZATION_DENIED.
      await expect(
        prepareSchedule(slow.call, active, () => dispatchSchedule()),
      ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
      expect(writeSchedule).toHaveBeenCalledTimes(4);
      expect(slow.historyReads()).toBe(1);
      slow.removeSchedule(false);
      slow.waitForHistory(undefined);
      const editing = gatewayDeferred<number>();
      const releaseEdit = deferred();
      const edit = pool.begin(async (tx) => {
        await lockAccountSchedule(
          tx,
          slow.call.vm,
          slow.call.native.sessionId,
          slow.scheduleId,
          true,
        );
        const [row] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        slow.markScheduleEdit(true);
        editing.resolve(row!.pid);
        await releaseEdit.promise;
      });
      void edit.catch(() => {});
      try {
        const pid = await waitForPromptFact(editing.promise, active);
        await db`select pg_terminate_backend(${pid})`;
        await expect(edit).rejects.toMatchObject({
          code: expect.stringMatching(/^(57P01|CONNECTION_CLOSED)$/),
        });
        // The Guest has yet to report the outcome even though PG released
        // the edit lock. An otherwise valid catalog cannot authorize write.
        await expect(
          prepareSchedule(slow.call, active, () => dispatchSchedule()),
        ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
        expect(writeSchedule).toHaveBeenCalledTimes(4);
      } finally {
        slow.markScheduleEdit(false);
        releaseEdit.resolve();
      }
      const atWire = deferred();
      const written = deferred();
      const fenced = prepareSchedule(slow.call, active, () =>
        dispatchSchedule(async () => {
          atWire.resolve();
          await written.promise;
        }),
      );
      void fenced.catch(() => {});
      try {
        await waitForPromptFact(
          Promise.race([atWire.promise, fenced]),
          AbortSignal.timeout(2_000),
        );
        // The catalog and exact grants have returned. A concurrent editor
        // cannot commit deletion while first bytes still belong to this tx.
        await db
          .begin(async (tx) => {
            await tx`set local lock_timeout = '50ms'`;
            await expect(
              lockAccountSchedule(
                tx,
                slow.call.vm,
                slow.call.native.sessionId,
                slow.scheduleId,
                true,
              ),
            ).rejects.toMatchObject({ code: '55P03' });
          })
          .catch((error: unknown) => {
            expect(error).toMatchObject({ code: '55P03' });
          });
      } finally {
        written.resolve();
      }
      await fenced;

      // Direct withScheduledDispatch(..., tx) without prior withFirstWritePreparation
      // must fail closed immediately with LEASE_CONFLICT and ZERO in-tx Guest I/O
      // (both readScheduleCatalog AND readNativeAttemptFor === 0).
      const catalogBeforeDirectTx = slow.catalogReads();
      const attemptBeforeDirectTx = slow.attemptReads();
      await expect(
        pool.begin((tx) =>
          slow.execution.authority.withScheduledDispatch!(
            slow.call,
            active,
            writeSchedule,
            tx as unknown as Parameters<
              NonNullable<typeof slow.execution.authority.withScheduledDispatch>
            >[3],
          ),
        ),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(slow.catalogReads() - catalogBeforeDirectTx).toBe(0);
      expect(slow.attemptReads() - attemptBeforeDirectTx).toBe(0);

      // Round 5 P1-2: owned.business without owned.account MUST fail closed
      // (AUTHORIZATION_DENIED) in withScheduledDispatch both with and without
      // an open PG transaction so scheduled dispatch can never bypass
      // assertOwnerSchedule or lockAccountSchedule.
      {
        const f = accounts[0]!;
        const businessOnlyDispatch = vi.fn(async () => {});
        const businessOnlyExecution = createProductionNativeModelExecution(
          undefined,
          {
            interactiveRoot: async () => null,
            scheduledRoot: async () => ({
              identity: {
                organizationId: f.initial.organizationId,
                personId: f.initial.personId,
                vmId: f.initial.vmId,
                workspaceId: f.a.workspaceId,
                employeeInstanceId: f.a.employeeInstanceId,
                employeeVersionId: f.a.preset.employeeVersionId,
                threadId: f.a.threadId,
                nativeSessionId: f.a.nativeSessionId,
              },
              forkedFromNativeSessionId: undefined,
              rootOriginDigest: 'biz-only-root-digest',
            }),
            scheduledEmployee: async () => f.a.employeeInstanceId,
            recover: async () => null,
            child: async () => null,
            async bind(call: unknown) {
              return {
                call,
                recovering: false,
                assertInherited() {},
                root: {
                  vmId: f.initial.vmId,
                  rootNativeSessionId: f.a.nativeSessionId,
                  rootOriginDigest: 'biz-only-root-digest',
                },
                persist: async (
                  signal: AbortSignal,
                  write: (tx: unknown, active: AbortSignal) => Promise<unknown>,
                ) => pool.begin((innerTx) => write(innerTx, signal)),
                assertCanIssue: async () => {},
                assertCurrent: async () => {},
                withDispatch: async (
                  signal: AbortSignal,
                  run: (tx: unknown, current: AbortSignal) => Promise<void>,
                  existingTx?: unknown,
                ) => {
                  if (existingTx) {
                    await run(existingTx, signal);
                    return;
                  }
                  await pool.begin((innerTx) => run(innerTx, signal));
                },
                withReferences: async () => {
                  throw Error('unused');
                },
              } as never;
            },
          } as never,
        );
        const businessCurrent = createProductionPersonVmAuthority(active);
        close.push(() => businessCurrent.close());
        const { catalog: bizCatalog, native: bizNative } = scheduleModelMessage(
          f.a,
          24,
          1,
        );
        const bizAttempt = {
          kind: 'assistant' as const,
          id: randomUUID(),
          turn: 1,
          cursor: SessionSeq(45),
          sourceTurn: 1,
          rootSessionId: f.a.nativeSessionId,
          delegated: false,
          inheritedPromptIndexes: [],
          observation: null,
          recipient: 'f'.repeat(43),
          prompts: [],
          promptIds: [],
          scheduled: [bizNative],
        };
        let capturedBizCall: typeof slow.call | undefined;
        const bizReserve = vi.fn(async (call: typeof slow.call) => {
          capturedBizCall = call;
          return {
            permit: { release: async () => {} },
          };
        });
        const bizRoute = {
          provider: 'openai-codex',
          model: 'gpt-5.4',
          transport: 'sse' as const,
          classify: () => null,
        };
        const bizProfile = {
          receipt: { binding: f.initial },
          owner: {
            modelAdapterId: 'b'.repeat(64),
            nativeInstanceId: randomUUID(),
            readScheduleCatalog: async () => bizCatalog,
            readNativeAttemptFor: async () => bizAttempt,
            readNativeDeliveryHistory: async () => [],
          },
          bindingRef: 'biz-only-binding',
          revoked: active,
          endpoint: {
            employeeInstanceId: f.a.employeeInstanceId,
            employeeRelease: f.a.preset.employeeVersionId,
          },
        };
        const bizAttached = await businessOnlyExecution.attach(
          {
            lifetime: active,
            current: businessCurrent,
            issueReference: async (
              _call: unknown,
              signal: AbortSignal,
              issue: (active: AbortSignal) => Promise<string>,
            ) => issue(signal),
            reserveNativeModelCall: bizReserve,
            nativeMemory: {
              ...createProductionNativeMemorySource(),
              moduleConfigRevisionRef: 'sha256:' + 'b'.repeat(64),
            },
            providers: {
              applicationBuild: { manifestDigest: 'fixture-build' },
            },
            startup: {
              installModelAdapter: () => () => {},
              installModelPromptObserver: () => () => {},
              catalog: () => bizProfile,
              runJournalOwners: () => [bizProfile],
              hasLocalOwner: () => false,
            },
          } as unknown as Parameters<typeof businessOnlyExecution.attach>[0],
          {
            routeRevoked: active,
            route: bizRoute,
            assertRouteCurrent: async () => active,
            bindReference() {},
            issueCall: async () => 'biz-only-reference',
            confirmTransportStopped: vi.fn(),
            readModelMetadata: vi.fn(),
          },
        );
        close.unshift(() => bizAttached.close());
        const bizBody = Buffer.from(
          JSON.stringify({
            sessionId: f.a.nativeSessionId,
            adapterId: 'b'.repeat(64),
            recipient: bizAttempt.recipient,
            provider: bizRoute.provider,
            model: bizRoute.model,
          }),
        );
        const bizReq = Object.assign(Readable.from([bizBody]), {
          headers: {
            'content-length': String(bizBody.length),
            'content-type': 'application/json',
          },
          method: 'POST',
          httpVersionMajor: 1,
          httpVersionMinor: 1,
        }) as IncomingMessage;
        const bizRes = new ServerResponse(bizReq);
        const bizRef = await bizAttached.references![0]!.resolve!(
          bizReq,
          f.initial,
          active,
        );
        await bizRef.dispatch(bizRes, active);
        expect(bizRes.statusCode).toBe(200);
        expect(bizReserve).toHaveBeenCalledOnce();
        const bizCall = capturedBizCall!;
        bizAttached.redeem!(bizCall, active);
        await expect(
          businessOnlyExecution.authority.withScheduledDispatch!(
            bizCall,
            active,
            businessOnlyDispatch,
          ),
        ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
        await expect(
          pool.begin((tx) =>
            businessOnlyExecution.authority.withScheduledDispatch!(
              bizCall,
              active,
              businessOnlyDispatch,
              tx as unknown as Parameters<
                NonNullable<
                  typeof businessOnlyExecution.authority.withScheduledDispatch
                >
              >[3],
            ),
          ),
        ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
        expect(businessOnlyDispatch).not.toHaveBeenCalled();
      }

      for (const { execution, call, carrierReads } of turns) {
        const scheduledDispatch = execution.authority.withScheduledDispatch!;
        const prepareTurn = execution.authority.withFirstWritePreparation!;
        writes.push(
          prepareTurn(call, active, () =>
            pool.begin(async (tx) => {
              const [connection] = await tx<
                { pid: number }[]
              >`select pg_backend_pid() as pid`;
              occupied.add(connection!.pid);
              if (occupied.size === poolSize) allOccupied.resolve();
              // Every first write must reuse its held transaction, even when
              // there are no spare connections for the Run and A4 reads.
              await allOccupied.promise;
              active.throwIfAborted();
              await scheduledDispatch(
                call,
                active,
                async (allowed) => {
                  allowed.throwIfAborted();
                  expect(carrierReads.has(tx)).toBe(true);
                  delivered.push(call.execution.runId);
                },
                tx as unknown as Parameters<typeof scheduledDispatch>[3],
              );
            }),
          ),
        );
      }
      await Promise.race([
        Promise.all(writes),
        delay(8_000, undefined, { signal: active }).then(() => {
          throw Error(
            `Scheduled first writes stalled with ${occupied.size} occupied connections`,
          );
        }),
      ]);
      expect(occupied.size).toBe(poolSize);
      expect(delivered.toSorted()).toEqual(
        turns.map(({ call }) => call.execution.runId).sort(),
      );
      const runs = await db`select id,state,execution_spec->>'source' as source
        from allrice_runs where id in ${db(delivered)} order by id`;
      expect(runs).toEqual(
        delivered.toSorted().map((id) => ({
          id,
          state: 'running',
          source: 'dsh-native-schedule',
        })),
      );

      const { execution, call, runtimeStop } = turns[0]!;
      const write = vi.fn(async () => {});
      const scheduledDispatch = execution.authority.withScheduledDispatch!;
      const prepareFirst = execution.authority.withFirstWritePreparation!;

      const rollback = Error('restore the persisted evidence');
      const dispatchWith = (tx: TransactionSql) =>
        scheduledDispatch(
          call,
          active,
          write,
          tx as unknown as Parameters<typeof scheduledDispatch>[3],
        );
      await expect(
        prepareFirst(call, active, () =>
          db.begin(async (tx) => {
            await tx`update allrice_runs
              set execution_spec=execution_spec || ${tx.json({ rootSessionId: randomUUID() })}
              where id=${call.execution.runId}`;
            await expect(dispatchWith(tx)).rejects.toMatchObject({
              code: 'AUTHORIZATION_DENIED',
            });
            throw rollback;
          }),
        ),
      ).rejects.toBe(rollback);
      await expect(
        prepareFirst(call, active, () =>
          db.begin(async (tx) => {
            await tx`update allrice_run_events
              set payload=payload || ${tx.json({ cursor: 45 })}
              where run_id=${call.execution.runId} and id=${call.execution.executionId}`;
            await expect(dispatchWith(tx)).rejects.toMatchObject({
              code: 'AUTHORIZATION_DENIED',
            });
            throw rollback;
          }),
        ),
      ).rejects.toBe(rollback);
      await expect(
        prepareFirst(call, active, () =>
          db.begin(async (tx) => {
            await tx`update allrice_d_entry_account_hosts set job_id=${randomUUID()}
              where person_id=${call.vm.personId}`;
            await expect(dispatchWith(tx)).rejects.toMatchObject({
              code: 'RUNTIME_NOT_READY',
            });
            throw rollback;
          }),
        ),
      ).rejects.toBe(rollback);

      const stopped = Error('fixture account runtime stopped');
      await expect(
        prepareFirst(call, active, () =>
          pool.begin(async (tx) => {
            await scheduledDispatch(
              call,
              active,
              async (beforeWire) => {
                // The SQL and native proof are complete. The task runtime can
                // still stop while transport is about to write its first bytes.
                runtimeStop.abort(stopped);
                expect(active.aborted).toBe(false);
                beforeWire.throwIfAborted();
                await write();
              },
              tx as unknown as Parameters<typeof scheduledDispatch>[3],
            );
          }),
        ),
      ).rejects.toBe(stopped);
      expect(write).not.toHaveBeenCalled();
    } finally {
      lifetime.abort();
      allOccupied.resolve();
      try {
        await pool.end({ timeout: 0 });
      } finally {
        await Promise.allSettled(writes);
        getDatabase.mockReturnValue(db);
        for (const release of close) await release();
      }
    }
  }

  it('projects live Team, returnSubagent, and vocational tools only during teamReturnToLead while fencing execution and regular delegations', async (test) => {
    const f = await setup();
    await openModelGate(test);
    const signal = AbortSignal.any([test.signal, AbortSignal.timeout(25_000)]);
    const db = isolated.db;
    const employeeA = await requireEmployeePanelsAccess(
      f.context,
      {
        workspaceId: f.a.workspaceId,
        employeeInstanceId: f.a.employeeInstanceId,
      },
      db,
    );
    const installedTeam = await changeTeamTaskPlugin(
      f.context,
      employeeA,
      {
        operation: 'install',
        revision: 0,
        employeeIds: [f.a.employeeInstanceId],
      },
      signal,
      db,
    );
    const currentSubagent = await readSubagentPlugin(f.context, employeeA, db);
    const installedSubagent = currentSubagent.installed
      ? currentSubagent
      : await changeSubagentPlugin(
          f.context,
          employeeA,
          {
            operation: 'install',
            revision: currentSubagent.revision,
            employeeIds: [f.a.employeeInstanceId],
          },
          signal,
          db,
        );
    const teamEpoch = await db.begin((tx) => readTeamTaskPluginGrant(tx, f.a));
    expect(teamEpoch).toEqual(expect.any(String));
    const subagentBaseline = await readAccountGuestSubagentGrant(f.a);
    expect(subagentBaseline.epoch).toEqual(expect.any(String));
    expect(installedTeam.revision).toBeGreaterThan(0);

    // Seed an active teamReturnToLead delegation row in PostgreSQL.
    const returnTask = await f.prompt(f.a, randomUUID(), '团队回递汇总');
    const claimId = randomUUID();
    const attemptId = randomUUID();
    await db`update allrice_d_entry_task_queue
      set source='delegation',
          state='running',
          claim_id=${claimId},
          claim_instance_id=${f.initial.instanceId},
          claim_epoch=${f.initial.leaseEpoch},
          claim_generation=${f.initial.generation},
          native_attempt_id=${attemptId},
          native_instance_id=${f.initial.instanceId},
          native_operation='dispatch',
          native_epoch=${f.initial.leaseEpoch},
          native_generation=${f.initial.generation},
          native_receipt_id=${randomUUID()},
          native_message_id=${randomUUID()},
          native_cursor=1,
          input=${db.json({ teamReturnToLead: true })}
      where id=${returnTask.id}`;

    expect(await db.begin((tx) => readActiveDelegationState(tx, f.a))).toEqual({
      taskId: returnTask.id,
      teamReturnOnly: true,
    });

    // Execution subagent grant remains fenced (null), while returnProjection
    // confirms the live subagent epoch.
    expect(await readAccountGuestSubagentGrant(f.a)).toEqual({ epoch: null });
    expect(
      await readAccountGuestSubagentGrant(f.a, undefined, signal, true),
    ).toEqual({ epoch: subagentBaseline.epoch });

    // Vocational execution read remains fenced ([]), while projection mode
    // returns enabled vocational tools during teamReturnToLead.
    const vocationalFixture = {
      session: f.a,
      adapter: {
        vocationalTools: [
          { ref: employeeSkillAuthorRef, tool: employeeSkillAuthorTool },
        ],
      } as unknown as NativeWebModelAdapter,
      requestId: randomUUID(),
      signal,
      readVocational: async () => ({
        skills: [
          {
            source: {
              name: 'skill-author',
              requiredToolRefs: [employeeSkillAuthorRef],
            },
          },
        ],
      }),
    } as unknown as Parameters<typeof readAccountGuestVocational>[0];
    expect(
      await db.begin((tx) =>
        readAccountGuestVocational(
          { ...vocationalFixture, projection: false },
          tx,
        ),
      ),
    ).toEqual([]);
    expect(
      await db.begin((tx) =>
        readAccountGuestVocational(
          { ...vocationalFixture, projection: true },
          tx,
        ),
      ),
    ).toEqual([employeeSkillAuthorRef]);

    // Real Host watch-tool-grants snapshot carries delegationActive: true,
    // team: teamEpoch, subagent: null, returnSubagent: subagentEpoch.
    const [hostRow] = await db<
      { job_id: string }[]
    >`select job_id from allrice_d_entry_account_hosts where person_id=${f.initial.personId}`;
    const hostJobId = hostRow!.job_id;
    async function readFirstSnapshot(): Promise<Record<string, unknown>> {
      const stop = new AbortController();
      const chunks: string[] = [];
      let resolveFrame!: (frame: Record<string, unknown>) => void;
      let rejectFrame!: (error: unknown) => void;
      const firstFrame = new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          resolveFrame = resolve;
          rejectFrame = reject;
        },
      );
      const socket = new Socket();
      const fakeRes = new ServerResponse(new IncomingMessage(socket));
      vi.spyOn(fakeRes, 'write').mockImplementation((chunk) => {
        chunks.push(String(chunk));
        for (const line of chunks.join('').split('\n')) {
          if (!line.trim()) continue;
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed.type === 'snapshot') {
            resolveFrame(parsed);
            stop.abort();
            break;
          }
        }
        return true;
      });
      const entryStop = new AbortController();
      const job = { jobId: hostJobId };
      const entry = {
        host: f.initial,
        job,
        stop: entryStop,
        unpublished: false,
      } as unknown as Entry;
      const streaming = streamAccountToolGrants(
        {
          entry,
          job,
          origin: { binding: f.a },
          id: f.a.nativeSessionId,
          receivedAt: performance.now(),
          verify: async () => {},
        } as unknown as Parameters<typeof streamAccountToolGrants>[0],
        fakeRes,
        AbortSignal.any([signal, stop.signal]),
      );
      void streaming.catch((error) => {
        if (!stop.signal.aborted) rejectFrame(error);
      });
      try {
        return await firstFrame;
      } finally {
        stop.abort();
        entryStop.abort();
        await streaming.catch(() => {});
        socket.destroy();
      }
    }

    const returnFrame = await readFirstSnapshot();
    expect(returnFrame).toMatchObject({
      type: 'snapshot',
      delegationActive: true,
      team: teamEpoch,
      subagent: null,
      returnSubagent: subagentBaseline.epoch,
    });

    // Switching the active delegation to a regular colleague delegation
    // forces teamReturnOnly = false and omits returnSubagent / vocational.
    await db`update allrice_d_entry_task_queue
      set input=${db.json({ request: { content: [] } })}
      where id=${returnTask.id}`;

    expect(await db.begin((tx) => readActiveDelegationState(tx, f.a))).toEqual({
      taskId: returnTask.id,
      teamReturnOnly: false,
    });
    expect(
      await readAccountGuestSubagentGrant(f.a, undefined, signal, true),
    ).toEqual({ epoch: null });
    expect(
      await db.begin((tx) =>
        readAccountGuestVocational(
          { ...vocationalFixture, projection: true },
          tx,
        ),
      ),
    ).toEqual([]);
    const regularFrame = await readFirstSnapshot();
    expect(regularFrame).toMatchObject({
      type: 'snapshot',
      delegationActive: true,
      team: teamEpoch,
      subagent: null,
    });
    expect(regularFrame.returnSubagent).toBeUndefined();

    // Returning to teamReturnToLead and genuinely disabling Subagent must
    // emit returnSubagent: null immediately.
    await db`update allrice_d_entry_task_queue
      set input=${db.json({ teamReturnToLead: true })}
      where id=${returnTask.id}`;
    await changeSubagentPlugin(
      f.context,
      employeeA,
      {
        operation: 'uninstall',
        revision: installedSubagent.revision,
      },
      signal,
      db,
    );
    expect(
      await readAccountGuestSubagentGrant(f.a, undefined, signal, true),
    ).toEqual({ epoch: null });
    const revokedSubagentFrame = await readFirstSnapshot();
    expect(revokedSubagentFrame).toMatchObject({
      type: 'snapshot',
      delegationActive: true,
      team: teamEpoch,
      subagent: null,
      returnSubagent: null,
    });
  });

  it.for([
    { stage: 'preset preparation', grant: 'revoked' },
    { stage: 'preset preparation', grant: 'regranted' },
    { stage: 'native write', grant: 'revoked' },
    { stage: 'native write', grant: 'regranted' },
  ] as const)(
    'blocks a delegated root when the sender grant is $grant during $stage',
    { timeout: 30_000 },
    async ({ stage, grant }, test) => {
      const beforeNativeWrite = stage === 'native write';
      const f = await setup({
        productionFence: true,
        crossWorkspaceColleague: true,
      });
      await openModelGate(test);
      const { db } = isolated;
      const host = f.initial;
      const active = test.signal;
      const sender = await requireEmployeePanelsAccess(
        f.context,
        {
          workspaceId: f.a.workspaceId,
          employeeInstanceId: f.a.employeeInstanceId,
        },
        db,
      );
      const installed = await changeTeamTaskPlugin(
        f.context,
        sender,
        {
          operation: 'install',
          revision: 0,
          employeeIds: [f.a.employeeInstanceId],
        },
        active,
        db,
      );
      const grantEpoch = await db.begin((tx) =>
        readTeamTaskPluginGrant(tx, f.a),
      );
      if (!grantEpoch) throw Error('Missing sender Team grant');

      const lead = await f.prompt(f.a);
      const scheduled = (await f.queue.reserve(host))!;
      const armed = (await f.queue.arm(host, scheduled, 'dispatch'))!;
      const receipt = acceptance(armed);
      expect(await f.queue.accepted(host, armed, receipt)).toBe(true);
      await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
        values (${lead.id},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
      await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
        values (${lead.id},${db.json({
          employee: { session: f.a, rootNativeSessionId: f.a.nativeSessionId },
          source: { kind: 'human', loginSessionId: f.context.sessionId },
        })})`;
      await db`update allrice_d_entry_task_queue set input=input || ${db.json({
        [dEntryAdmittedTeamIntentKey]: {
          rootSessionId: f.a.nativeSessionId,
          enabled: true,
          preferenceRevision: 1,
          grantEpoch,
        },
      })} where id=${lead.id}`;

      const instructions =
        'Verify the delegated root sender at the Claim commit';
      const { operationId, requestId } = dEntryDelegationDeliveryIds(
        lead.id,
        f.b.employeeInstanceId,
        instructions,
      );
      const preparing = deferred();
      const resume = deferred();
      const create = vi.fn(f.sessionNative.create);
      const enqueue = vi.fn(async () => ({
        id: randomUUID(),
        state: 'queued' as const,
      }));
      const opening = new Set<string>();
      const pending = runAccountTeamDelegation(
        {
          host,
          id: f.a.nativeSessionId,
          callId: randomUUID(),
          messageId: receipt.messageId,
          grantEpoch,
          preferenceRevision: 1,
          request: {
            operation: 'delegate',
            employeeInstanceId: f.b.employeeInstanceId,
            instructions,
          },
        },
        active,
        {
          receiver: {
            enrollEmployee: async () => f.b.nativeWorkspaceId,
            sessions: {
              ...f.sessionNative,
              runtimeArtifact: {
                runtimeGeneration: DSH_INSTALLED_DISTRIBUTION.generation,
                artifactId: 'sha256:' + 'a'.repeat(64),
              },
              async ensurePreset() {
                if (!beforeNativeWrite) {
                  preparing.resolve();
                  await resume.promise;
                }
              },
              async createAuthorized(args, active, authorizeSend) {
                if (beforeNativeWrite) {
                  preparing.resolve();
                  await resume.promise;
                }
                return offerNativeCreation.call(
                  this,
                  args,
                  active,
                  authorizeSend,
                );
              },
              create,
            },
            opening,
          },
          enqueue,
        },
      );
      try {
        await Promise.race([
          preparing.promise,
          pending.then(() => {
            throw Error('Delegation finished before preset preparation');
          }),
        ]);
        expect(
          await db`select id from allrice_chat_sessions
          where id=${operationId} and workspace_id=${f.b.workspaceId}
            and employee_instance_id=${f.b.employeeInstanceId}`,
        ).toEqual([{ id: operationId }]);
        const revoked = await changeTeamTaskPlugin(
          f.context,
          sender,
          {
            operation: 'configure',
            revision: installed.revision,
            employeeChanges: [
              { employeeId: f.a.employeeInstanceId, enabled: false },
            ],
          },
          active,
          db,
        );
        if (grant === 'regranted') {
          await changeTeamTaskPlugin(
            f.context,
            sender,
            {
              operation: 'configure',
              revision: revoked.revision,
              employeeChanges: [
                { employeeId: f.a.employeeInstanceId, enabled: true },
              ],
            },
            active,
            db,
          );
        }
        const currentGrant = await db.begin((tx) =>
          readTeamTaskPluginGrant(tx, f.a),
        );
        if (grant === 'revoked') expect(currentGrant).toBeNull();
        else expect(currentGrant).toBeTypeOf('string');
        expect(currentGrant).not.toBe(grantEpoch);
        resume.resolve();
        await expect(pending).rejects.toMatchObject({
          code: 'authorization_denied',
        });
        expect(create).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
        expect(opening.size).toBe(0);
        expect(
          await db`select
          exists (select 1 from allrice_d_entry_employee_root_claims where thread_id=${operationId}) as claimed,
          exists (select 1 from allrice_d_entry_employee_sessions where thread_id=${operationId}) as pinned,
          exists (select 1 from allrice_audit_events where resource_id=${operationId}
            and action='d_entry_root.dispatch') as authorized,
          exists (select 1 from allrice_audit_events where resource_id=${operationId}
            and action='d_entry_root.unsent') as unsent,
          exists (select 1 from allrice_d_entry_task_queue where request_id=${requestId}
            and person_id=${host.personId}) as queued`,
        ).toEqual([
          {
            claimed: beforeNativeWrite,
            pinned: false,
            authorized: beforeNativeWrite,
            unsent: beforeNativeWrite,
            queued: false,
          },
        ]);
        const unresolved = await db.begin((tx) =>
          inspectUnconfirmedDEntryRoots(tx, true, false),
        );
        expect(unresolved).not.toContainEqual(
          expect.objectContaining({ thread_id: operationId }),
        );
      } finally {
        resume.resolve();
        await pending.catch(() => {});
      }
    },
  );

  it('keeps PG zero-lock during Guest RPCs across interactive Team, Team-Return, recovery, Team toggle, and delegation (PG-B01, PG-B04, PR-2)', async (test) => {
    const f = await setup({ thirdEmployee: 'Queue C' });
    await openModelGate(test);
    const active = test.signal;
    const db = isolated.db;
    const host = f.initial;
    const queue = createDEntryTaskQueue(db, f.hostStore);
    await queue.configureAccount(host.personId, 2);

    const appName = String(db.options.connection.application_name);
    const assertNoIdleTxOrAdvisoryLocks = async () => {
      const [idle] = await db<{ n: number }[]>`
          select count(*)::int as n from pg_stat_activity
          where datname = current_database()
            and application_name = ${appName}
            and state = 'idle in transaction'
            and pid <> pg_backend_pid()`;
      expect(idle?.n).toBe(0);
      const [advisory] = await db<{ n: number }[]>`
          select count(*)::int as n
          from pg_locks l
          join pg_stat_activity a on a.pid = l.pid
          where l.locktype = 'advisory'
            and l.granted = true
            and a.datname = current_database()
            and a.application_name = ${appName}
            and l.pid <> pg_backend_pid()`;
      expect(advisory?.n).toBe(0);
    };

    const employeeA = await requireEmployeePanelsAccess(
      f.context,
      {
        workspaceId: f.a.workspaceId,
        employeeInstanceId: f.a.employeeInstanceId,
      },
      db,
    );
    await changeTeamTaskPlugin(
      f.context,
      employeeA,
      {
        operation: 'install',
        revision: 0,
        employeeIds: [f.a.employeeInstanceId],
      },
      active,
      db,
    );
    const grant = await db.begin((tx) => readTeamTaskPluginGrant(tx, f.a));
    if (!grant) throw Error('Missing Team grant');

    // 1. PG-B04: withTeamTaskEmployeeMutation drains in-flight PG reader, then
    //    commits BEFORE invoking Guest RPC so ZERO PG tx or advisory locks are held.
    const readerHeld = deferred();
    const releaseReader = deferred();
    const readerTx = db.begin(async (tx) => {
      expect(await lockTeamTaskEmployee(tx, f.a, false)).toBe(true);
      readerHeld.resolve();
      await releaseReader.promise;
    });
    await readerHeld.promise;
    let toggleEntered = false;
    const toggleReady = deferred();
    const finishToggle = deferred();
    const togglePromise = withTeamTaskEmployeeMutation(
      f.a,
      active,
      async () => {
        toggleEntered = true;
        toggleReady.resolve();
        await finishToggle.promise;
        return 'toggled';
      },
    );
    await delay(80, undefined, { signal: active });
    // Still waiting on the PG reader barrier before entering Guest RPC.
    expect(toggleEntered).toBe(false);
    releaseReader.resolve();
    await readerTx;
    await toggleReady.promise;
    // Now inside slow Guest set-ant-collab RPC: ZERO PG idle-in-tx, ZERO PG advisory locks!
    await assertNoIdleTxOrAdvisoryLocks();
    // Yet in-process try-shared is fenced while toggle is in flight!
    expect(await db.begin((tx) => lockTeamTaskEmployee(tx, f.a, false))).toBe(
      false,
    );
    // Readback waits for in-process mutation with ZERO PG tx/connections!
    let readbackEntered = false;
    const readbackPromise = withTeamTaskEmployeeReadback(
      f.a,
      active,
      async () => {
        readbackEntered = true;
        await assertNoIdleTxOrAdvisoryLocks();
        expect(
          await db.begin((tx) => lockTeamTaskEmployee(tx, f.a, false)),
        ).toBe(true);
        return 'readback-ok';
      },
    );
    await delay(50, undefined, { signal: active });
    expect(readbackEntered).toBe(false);
    finishToggle.resolve();
    expect(await togglePromise).toBe('toggled');
    expect(await readbackPromise).toBe('readback-ok');

    // 2. PG-B01: Interactive Team (!messages) first-write — slow preference RPC
    //    runs strictly outside PG with 0 in-tx checkReady & 0 in-tx readNativeAttemptFor.
    let inTxDepth = 0;
    let prefReads = 0;
    let prefCheckReadyCalls = 0;
    let inTxRpcCalls = 0;
    const prefState = { enabled: true, revision: 1 };
    const slowPrefEntered = deferred();
    const releaseSlowPref = deferred();
    let stallPref = false;
    const readPreference: ReadTeamReturnPreference = Object.assign(
      async () => {
        prefReads += 1;
        if (inTxDepth > 0) {
          inTxRpcCalls += 1;
          throw Error('IN_TX_PREF_RPC_VIOLATION');
        }
        if (stallPref) {
          slowPrefEntered.resolve();
          await releaseSlowPref.promise;
        }
        return prefState;
      },
      {
        checkReady: async () => {
          prefCheckReadyCalls += 1;
          if (inTxDepth > 0) {
            inTxRpcCalls += 1;
            throw Error('IN_TX_CHECK_READY_VIOLATION');
          }
          return prefState;
        },
      },
    );
    const leadPromptReqId = randomUUID();
    const leadPrompt = await queue.enqueuePrompt(
      f.context,
      f.a,
      { requestId: leadPromptReqId, input: { text: '请和同事协作完成任务' } },
      active,
    );
    const leadClaim = (await queue.reserve(host))!;
    const leadArmed = (await queue.arm(host, leadClaim, 'dispatch'))!;
    const leadAccepted = acceptance(leadArmed);
    expect(await queue.accepted(host, leadArmed, leadAccepted)).toBe(true);
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${leadPrompt.id},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
    await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
      values (${leadPrompt.id},${db.json({
        employee: { session: f.a, rootNativeSessionId: f.a.nativeSessionId },
        source: { kind: 'human', loginSessionId: f.context.sessionId },
      })})`;

    const teamAttempt = {
      kind: 'assistant' as const,
      id: randomUUID(),
      turn: 1,
      cursor: SessionSeq(leadAccepted.cursor),
      sourceTurn: 1,
      rootSessionId: f.a.nativeSessionId,
      delegated: false,
      inheritedPromptIndexes: [],
      observation: null,
      recipient: 'e'.repeat(43),
      prompts: [
        {
          sessionId: f.a.nativeSessionId,
          messageId: leadAccepted.messageId,
          requestId: leadPromptReqId,
          scopeId: randomUUID(),
          turn: 1,
        },
      ],
      promptIds: [leadPromptReqId],
      scheduled: undefined,
    };
    let attemptCalls = 0;
    const teamGuest: AccountNativeModelGuest = {
      nativeInstanceId: randomUUID(),
      modelAdapterId: 'e'.repeat(64),
      revoked: active,
      async readNativeAttemptFor() {
        attemptCalls += 1;
        if (inTxDepth > 0) {
          inTxRpcCalls += 1;
          throw Error('IN_TX_ATTEMPT_RPC_VIOLATION');
        }
        return teamAttempt;
      },
      async withNativeModelFirstWrite(
        _address,
        _proof,
        checking,
        write,
        pinnedPref,
      ) {
        if (inTxDepth > 0) {
          inTxRpcCalls += 1;
          throw Error('IN_TX_FIRST_WRITE_RPC_VIOLATION');
        }
        expect(pinnedPref).toEqual({
          rootSessionId: f.a.nativeSessionId,
          grantEpoch: grant,
          revision: 1,
          legacy: false,
        });
        await write(checking);
      },
      readScheduleCatalog: vi.fn(async () => []),
      readScheduleDelivery: vi.fn(async () => undefined),
      readManagedModelImageFor: vi.fn(async () => {
        throw Error('unused');
      }),
    };
    const authorizeTeam = createProductionAccountModel({
      runJournalOwners: () => [],
      async currentModel() {
        return {
          key: host,
          guest: teamGuest,
          sessions: f.sessionNative,
          readTeamReturnPreference: readPreference,
          readAcceptedMessage: async () => null,
        };
      },
    });
    const teamAdmission = await authorizeTeam(
      host,
      {
        sessionId: f.a.nativeSessionId,
        adapterId: teamGuest.modelAdapterId!,
        recipient: teamAttempt.recipient,
        teamGrantEpoch: grant,
      },
      'assistant',
      active,
    );
    const attemptBeforeInteractive = attemptCalls;
    stallPref = true;
    const interactiveRun = teamAdmission.withTeamFirstWrite!(active, () =>
      db.begin(async (tx) => {
        inTxDepth += 1;
        try {
          await teamAdmission.lockAdmission(active, tx);
        } finally {
          inTxDepth -= 1;
        }
      }),
    );
    await slowPrefEntered.promise;
    await assertNoIdleTxOrAdvisoryLocks();
    releaseSlowPref.resolve();
    await interactiveRun;
    expect(inTxRpcCalls).toBe(0);
    expect(prefReads).toBe(1);
    expect(prefCheckReadyCalls).toBe(0);
    expect(attemptCalls - attemptBeforeInteractive).toBe(0);

    // 3. PR-2 Handoff (delegation.ts):
    //    (a) readPreference runs outside PG (0 Quotas/Host/Queue locks held);
    //    (b) list & openDEntryAccountThread acquire Host BEFORE Queue (no Host<->Queue cycle).
    const delegationCallId = randomUUID();
    const delegPrefEntered = deferred();
    const releaseDelegPref = deferred();
    let delegPrefCalls = 0;
    const readDelegPref = async () => {
      delegPrefCalls += 1;
      if (inTxDepth > 0) {
        inTxRpcCalls += 1;
        throw Error('IN_TX_DELEGATION_PREF_VIOLATION');
      }
      delegPrefEntered.resolve();
      await releaseDelegPref.promise;
      return { enabled: true, revision: 1 };
    };
    const delegRequestId = randomUUID();
    const delegInput = {
      requestId: delegRequestId,
      input: {
        delegation: {
          runId: leadPrompt.id,
          nativeSessionId: f.a.nativeSessionId,
          callId: delegationCallId,
        },
        teamReturnAuthorization: { grantEpoch: grant, preferenceRevision: 1 },
        request: {
          sessionId: f.b.nativeSessionId,
          requestId: delegRequestId,
          mode: 'queue',
          content: [{ type: 'text', text: '核对季度台账' }],
        },
      },
    };
    const delegPending = withAccountTeamDelegationAuthority(
      {
        host,
        id: f.a.nativeSessionId,
        callId: delegationCallId,
        messageId: leadAccepted.messageId,
        grantEpoch: grant,
        preferenceRevision: 1,
      },
      active,
      readDelegPref,
      async (_issuer, requireGrant) =>
        queue.enqueueDelegation(
          host,
          f.b,
          delegInput,
          active,
          async (tx, binding) => {
            inTxDepth += 1;
            try {
              await requireGrant(tx, binding);
            } finally {
              inTxDepth -= 1;
            }
          },
        ),
    );
    await Promise.race([
      delegPrefEntered.promise,
      delegPending.then(() => {
        throw Error('delegPending resolved before entering readDelegPref');
      }),
    ]);
    // While read-ant-collab-preference is slow, Quotas, Host, and Queue are ALL unlocked!
    await assertNoIdleTxOrAdvisoryLocks();
    await db.begin(async (tx) => {
      await tx`set local lock_timeout = '50ms'`;
      const [qRow] =
        await tx`select person_id from allrice_d_entry_task_quotas where person_id=${host.personId} for update nowait`;
      const [hRow] =
        await tx`select generation from allrice_d_entry_account_hosts where person_id=${host.personId} for update nowait`;
      expect(qRow?.person_id).toBe(host.personId);
      expect(hRow?.generation).toBe(host.generation);
    });
    releaseDelegPref.resolve();
    const delegatedTask = await delegPending;
    expect(delegatedTask.state).toBe('queued');
    expect(delegPrefCalls).toBe(1);
    expect(inTxRpcCalls).toBe(0);

    // Verify BOTH runAccountTeamDelegation('list') (delegation.ts:740) AND
    // runAccountTeamDelegation('delegate') -> openDEntryAccountThread (delegation.ts:811)
    // acquire Host BEFORE Queue (canonical VM -> Host -> Queue order):
    // Pause after the first transaction has committed, hold Host FOR UPDATE,
    // and wait until the second transaction is actively blocked
    // on Host via pg_blocking_pids, and assert ZERO locks on allrice_d_entry_task_queue
    // (both via pg_locks and via Queue FOR UPDATE NOWAIT). Reverting either line 740 or
    // line 811 causes Tx #2 to lock Queue FOR SHARE before blocking on Host and fails!
    async function proveTx2LocksHostBeforeQueue(runOp: () => Promise<unknown>) {
      const admitted = deferred();
      const continueIssue = deferred();
      const begin = db.begin.bind(db);
      const pause = vi.spyOn(db, 'begin').mockImplementationOnce((async (
        read: (tx: EmployeeInboxTransaction) => Promise<unknown>,
      ) => {
        const result = await begin(read);
        admitted.resolve();
        await continueIssue.promise;
        return result;
      }) as typeof db.begin);
      const pending = runOp();
      pause.mockRestore();
      await Promise.race([
        admitted.promise,
        pending.then(() => {
          throw Error(
            'Delegation resolved before leaving its first transaction',
          );
        }),
      ]);
      const hostLockHeld = gatewayDeferred<number>();
      const releaseHostLock = deferred();
      const hostWriter = db.begin(async (tx) => {
        await tx`select generation from allrice_d_entry_account_hosts where person_id=${host.personId} for update`;
        const [me] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        hostLockHeld.resolve(me!.pid);
        await releaseHostLock.promise;
      });
      const hostWriterPid = await hostLockHeld.promise;
      continueIssue.resolve();
      try {
        let blockedPid = 0;
        await vi.waitFor(
          async () => {
            const [blocked] = await db<{ pid: number }[]>`
              select pid from pg_stat_activity
              where datname = current_database()
                and ${hostWriterPid} = any(pg_blocking_pids(pid))`;
            expect(blocked?.pid).toBeTypeOf('number');
            blockedPid = blocked!.pid;
          },
          { timeout: 350, interval: 10 },
        );
        const [queueLocks] = await db<{ n: number }[]>`
          select count(*)::int as n from pg_locks l
          join pg_class c on c.oid = l.relation
          where l.pid = ${blockedPid}
            and c.relname = 'allrice_d_entry_task_queue'`;
        expect(queueLocks?.n).toBe(0);
        await db.begin(async (tx) => {
          await tx`set local lock_timeout = '50ms'`;
          const [qRow] =
            await tx`select id from allrice_d_entry_task_queue where id=${leadPrompt.id} for update nowait`;
          expect(qRow?.id).toBe(leadPrompt.id);
        });
      } finally {
        releaseHostLock.resolve();
      }
      await hostWriter;
      return pending;
    }

    // Seed the Host metadata for the current dispatcher. The preceding legacy
    // and subsequent replay cases still exercise their original stored input.
    const legacyEvidence = {
      rootSessionId: f.a.nativeSessionId,
      enabled: true,
      preferenceRevision: 1,
      grantEpoch: grant,
    };
    await db`update allrice_d_entry_task_queue set input=input || ${db.json({
      [dEntryAdmittedTeamIntentKey]: legacyEvidence,
    })} where id=${leadPrompt.id}`;
    const prep = (brandMedia = false) =>
      readAccountTurnContext(
        { host, stop: new AbortController() },
        f.a,
        {
          command: 'read-turn-prep',
          generation: host.generation,
          args: { id: f.a.nativeSessionId, brandMedia, model: false },
        },
        randomUUID(),
        active,
        async (checking, tx) => {
          checking.throwIfAborted();
          expect(await f.hostStore.read(host.personId, tx)).toMatchObject({
            key: host,
            jobId: f.jobId,
            phase: 'running',
          });
        },
      );
    const samples = [];
    try {
      for (const legacyGuestRequestsBrand of [true, false]) {
        const statements: string[] = [];
        turnReadStatements = statements;
        const started = performance.now();
        await expect(prep(legacyGuestRequestsBrand)).resolves.toMatchObject({
          teamIntent: legacyEvidence,
          brandMediaGrant: null,
          sessionBinding: { vocational: [] },
        });
        expect(statements.length).toBeGreaterThan(0);
        expect(
          statements.filter((sql) =>
            /brand_media|brand.media|employee_module_bindings/u.test(sql),
          ),
        ).toEqual([]);
        samples.push({ statements, elapsedMs: performance.now() - started });
      }
      expect(samples[0]?.statements).toEqual(samples[1]?.statements);
      console.info(
        'Turn preparation with the BrandMedia plugin unpublished',
        samples.map(({ statements, elapsedMs }) => ({
          queries: statements.length,
          elapsedMs,
        })),
      );
    } finally {
      turnReadStatements = undefined;
    }
    const dispatchLegacy = teamListHttp(f);
    const reverse = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const parsed = reverseRequest.safeParse(
          JSON.parse(Buffer.concat(chunks).toString('utf8')),
        );
        if (!parsed.success || parsed.data.command !== 'delegate') {
          response.writeHead(400).end();
          return;
        }
        try {
          await dispatchLegacy(parsed.data.args, response, active);
        } catch (error) {
          if (
            error instanceof DataAccessError &&
            error.code === 'authorization_denied'
          )
            response.writeHead(403).end();
          else response.destroy(error as Error);
        }
      })().catch((error: unknown) => response.destroy(error as Error));
    });
    const reverseOrigin = await listen(reverse);
    const httpList = (preferenceRevision: number) =>
      fetch(reverseOrigin + '/v1/account-control', {
        method: 'POST',
        signal: active,
        body: JSON.stringify({
          command: 'delegate',
          generation: host.generation,
          args: {
            id: f.a.nativeSessionId,
            callId: randomUUID(),
            messageId: leadAccepted.messageId,
            grantEpoch: grant,
            preferenceRevision,
            request: { operation: 'list' },
          },
        }),
      });
    try {
      const response = await httpList(legacyEvidence.preferenceRevision);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        colleagues: expect.arrayContaining([
          expect.objectContaining({ id: f.b.employeeInstanceId }),
        ]),
      });
      for (const [revision, status] of [
        [2, 403],
        [-1, 400],
      ] as const) {
        const denied = await httpList(revision);
        expect(denied.status).toBe(status);
        await denied.body?.cancel();
      }
    } finally {
      await closeServer(reverse);
    }
    const legacyModel = await modelInbox(f, f.a, {
      accepted: { requestId: leadArmed.requestId, receipt: leadAccepted },
      teamGrantEpoch: grant,
      teamDelegationOffered: true,
      active,
    });
    await legacyModel.admission.withTeamFirstWrite!(active, () =>
      db.begin(async (tx) => {
        const assertCurrent = await legacyModel.admission.lockAdmission(
          active,
          tx,
        );
        assertCurrent?.();
      }),
    );
    expect(legacyModel.pin).toHaveBeenCalledOnce();

    const listed = await proveTx2LocksHostBeforeQueue(() =>
      runAccountTeamDelegation(
        {
          host,
          id: f.a.nativeSessionId,
          callId: randomUUID(),
          messageId: leadAccepted.messageId,
          grantEpoch: grant,
          preferenceRevision: 1,
          request: {
            operation: 'list',
            employeeInstanceId: undefined,
            instructions: undefined,
          },
        },
        active,
        {
          enqueue: async () => {
            throw Error('unused');
          },
        },
      ),
    );
    expect(listed).toMatchObject({
      colleagues: expect.arrayContaining([
        expect.objectContaining({ id: f.b.employeeInstanceId }),
      ]),
    });

    const delegatedSessions = new Map<
      string,
      Awaited<ReturnType<DEntryEmployeeSessionNativePort['inspect']>>
    >();
    const receiverSessions: EmployeeSessionNativePort = {
      ...f.sessionNative,
      createAuthorized: offerNativeCreation,
      runtimeArtifact: {
        runtimeGeneration: DSH_INSTALLED_DISTRIBUTION.generation,
        artifactId: 'sha256:' + 'a'.repeat(64),
      },
      async create({ workspaceId, agentPreset, sessionId }) {
        const id = sessionId ?? randomUUID();
        delegatedSessions.set(id, {
          nativeSessionId: id,
          parentNativeSessionId: null,
          nativeWorkspaceId: workspaceId,
          cwd: '/work/employees/' + f.c!.employeeInstanceId,
          agentPreset,
          liveAgentPreset: agentPreset,
          started: false,
          subagent: false,
        });
        return { sessionId: id, agentPreset };
      },
      async inspect(id, workspaceId, checking, verify, liveModel) {
        return (
          delegatedSessions.get(id) ??
          f.sessionNative.inspect(id, workspaceId, checking, verify, liveModel)
        );
      },
    };
    const delegatedViaOpenThread = await proveTx2LocksHostBeforeQueue(() =>
      runAccountTeamDelegation(
        {
          host,
          id: f.a.nativeSessionId,
          callId: randomUUID(),
          messageId: leadAccepted.messageId,
          grantEpoch: grant,
          preferenceRevision: 1,
          request: {
            operation: 'delegate',
            employeeInstanceId: f.c!.employeeInstanceId,
            instructions: '核对开放线程锁序',
          },
        },
        active,
        {
          enqueue: async () => ({ id: randomUUID(), state: 'queued' }),
          receiver: {
            enrollEmployee: async () => f.c!.nativeWorkspaceId,
            sessions: receiverSessions,
            opening: new Set(),
          },
        },
      ),
    );
    expect(delegatedViaOpenThread).toEqual({
      delegationId: expect.any(String),
      state: 'queued',
    });
    await db`update allrice_d_entry_task_queue set input=input - ${dEntryAdmittedTeamIntentKey}::text
      where id=${leadPrompt.id}`;
    await expect(prep()).resolves.not.toHaveProperty('teamIntent');

    // 4. PG-B01: enqueueTeamReturn, prepareAccountTeamReturn (seal + assertBeforeOffer),
    //    and createAccountRecoveryAuthority all keep Guest RPCs strictly outside PG.
    const memberClaim = (await queue.reserve(host))!;
    expect(memberClaim.id).toBe(delegatedTask.id);
    const memberArmed = (await queue.arm(host, memberClaim, 'dispatch'))!;
    const memberAccepted = acceptance(memberArmed);
    expect(await queue.accepted(host, memberArmed, memberAccepted)).toBe(true);
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${delegatedTask.id},${host.organizationId},${f.b.workspaceId},${host.personId},'succeeded','{}')`;
    await db`update allrice_runs set state='succeeded' where id=${leadPrompt.id}`;
    expect(
      await queue.terminal(
        host,
        memberArmed,
        'succeeded',
        memberAccepted.receiptId,
        memberAccepted,
      ),
    ).toBe(true);
    expect(
      await queue.terminal(
        host,
        leadArmed,
        'succeeded',
        leadAccepted.receiptId,
        leadAccepted,
      ),
    ).toBe(true);

    const [delivery] = await readDEntryTeamReturns(db, host, leadPrompt.id);
    expect(delivery).toBeDefined();
    const returnText =
      teamReturnInstruction +
      '\n' +
      JSON.stringify({
        originatingRunId: leadPrompt.id,
        reports: [
          {
            delegationId: delegatedTask.id,
            employee: 'Queue B',
            status: 'succeeded',
            task: '核对季度台账',
            result: '已核对无误',
          },
        ],
      });
    const enqueuePrefEntered = deferred();
    const releaseEnqueuePref = deferred();
    const enqueueReturnPending = queue.enqueueTeamReturn(
      host,
      delivery!,
      returnText,
      grant,
      [delegatedTask.id],
      async () => {
        enqueuePrefEntered.resolve();
        await releaseEnqueuePref.promise;
        return true;
      },
      active,
    );
    await enqueuePrefEntered.promise;
    await assertNoIdleTxOrAdvisoryLocks();
    // Host, Quotas, and lead rows remain completely unlocked during confirmPreference!
    await db.begin(async (tx) => {
      await tx`set local lock_timeout = '50ms'`;
      const [qRow] =
        await tx`select person_id from allrice_d_entry_task_quotas where person_id=${host.personId} for update nowait`;
      expect(qRow?.person_id).toBe(host.personId);
    });
    releaseEnqueuePref.resolve();
    const returnTask = await enqueueReturnPending;
    expect(returnTask.state).toBe('queued');

    // Concurrent Team toggle during enqueueTeamReturn confirmPreference fails closed with TeamTaskPluginConflict!
    const raceEntered = deferred();
    const releaseRace = deferred();
    const racedEnqueue = queue
      .enqueueTeamReturn(
        host,
        delivery!,
        returnText,
        grant,
        [delegatedTask.id],
        async () => {
          raceEntered.resolve();
          await releaseRace.promise;
          return true;
        },
        active,
      )
      .catch((error: unknown) => error);
    await raceEntered.promise;
    await withTeamTaskEmployeeMutation(f.a, active, async () => {});
    releaseRace.resolve();
    expect(await racedEnqueue).toBeInstanceOf(TeamTaskPluginConflict);

    // prepareAccountTeamReturn (seal + assertBeforeOffer): ZERO Guest RPC inside PG tx!
    const returnClaim = (await queue.reserve(host))!;
    const returnArmed = (await queue.arm(host, returnClaim, 'dispatch'))!;
    let preparePrefCalls = 0;
    const preparePrefEntered = deferred();
    const releasePreparePref = deferred();
    const preparePref: ReadTeamReturnPreference = Object.assign(
      async () => {
        preparePrefCalls += 1;
        if (inTxDepth > 0) {
          inTxRpcCalls += 1;
          throw Error('IN_TX_PREPARE_RETURN_VIOLATION');
        }
        preparePrefEntered.resolve();
        await releasePreparePref.promise;
        return { enabled: true, revision: 1 };
      },
      {
        checkReady: async () => {
          preparePrefCalls += 1;
          if (inTxDepth > 0) {
            inTxRpcCalls += 1;
            throw Error('IN_TX_PREPARE_READY_VIOLATION');
          }
          return { enabled: true, revision: 1 };
        },
      },
    );
    const preparedPending = prepareAccountTeamReturn(
      async <T>(
        use: (sig: AbortSignal, tx: EmployeeInboxTransaction) => Promise<T>,
      ): Promise<T> => {
        let result!: T;
        await db.begin(async (tx) => {
          inTxDepth += 1;
          try {
            result = await use(active, tx);
          } finally {
            inTxDepth -= 1;
          }
        });
        return result;
      },
      host,
      f.a,
      returnArmed,
      preparePref,
      active,
    );
    await preparePrefEntered.promise;
    await assertNoIdleTxOrAdvisoryLocks();
    releasePreparePref.resolve();
    const prepared = await preparedPending;
    expect(prepared).toBeDefined();
    expect(preparePrefCalls).toBe(1);
    expect(inTxRpcCalls).toBe(0);
    // assertBeforeOffer executes with ZERO Guest RPC inside PG tx!
    await db.begin(async (tx) => {
      inTxDepth += 1;
      try {
        await prepared!.assertBeforeOffer(tx, active);
      } finally {
        inTxDepth -= 1;
      }
    });
    expect(preparePrefCalls).toBe(1);
    expect(inTxRpcCalls).toBe(0);
    // If a Team toggle commits after prepareAccountTeamReturn, assertBeforeOffer
    // detects the seqlock version bump and throws NativePromptReprepare without any in-tx RPC!
    await withTeamTaskEmployeeMutation(f.a, active, async () => {});
    await expect(
      db.begin(async (tx) => {
        inTxDepth += 1;
        try {
          await prepared!.assertBeforeOffer(tx, active);
        } finally {
          inTxDepth -= 1;
        }
      }),
    ).rejects.toBeInstanceOf(NativePromptReprepare);
    expect(preparePrefCalls).toBe(1);
    expect(inTxRpcCalls).toBe(0);

    // Recovery authority (production-account-recovery.ts): ZERO Guest RPC inside PG tx!
    const returnMessageId = randomUUID();
    const returnAccepted = {
      ...acceptance(returnArmed),
      messageId: returnMessageId,
      receiptId: returnMessageId,
    };
    expect(await queue.accepted(host, returnArmed, returnAccepted)).toBe(true);

    // P2-2 regression: session-title on a teamReturnTask rechecks live attempt recipient
    // strictly outside PG before entering firstWrite (0 in-tx RPCs, rejects changed recipient).
    let titleRecipient = 't'.repeat(43);
    const titleAttemptId = randomUUID();
    const titleGuest: AccountNativeModelGuest = {
      ...teamGuest,
      async readNativeAttemptFor() {
        if (inTxDepth > 0) {
          inTxRpcCalls += 1;
          throw Error('IN_TX_TITLE_ATTEMPT_VIOLATION');
        }
        return {
          kind: 'session-title' as const,
          id: titleAttemptId,
          turn: null,
          cursor: SessionSeq(returnAccepted.cursor),
          sourceTurn: 2,
          rootSessionId: f.a.nativeSessionId,
          delegated: false,
          inheritedPromptIndexes: [],
          observation: null,
          recipient: titleRecipient,
          prompts: [
            {
              sessionId: f.a.nativeSessionId,
              messageId: returnAccepted.messageId,
              requestId: returnArmed.requestId,
              scopeId: randomUUID(),
              turn: 2,
            },
          ],
          promptIds: [returnArmed.requestId],
          scheduled: undefined,
        };
      },
    };
    const authorizeTitle = createProductionAccountModel({
      runJournalOwners: () => [],
      async currentModel() {
        return {
          key: host,
          guest: titleGuest,
          sessions: f.sessionNative,
          readTeamReturnPreference: Object.assign(
            async () => ({ enabled: true, revision: 1 }),
            { checkReady: async () => ({ enabled: true, revision: 1 }) },
          ),
          readAcceptedMessage: async () => null,
        };
      },
    });
    const titleAdmission = await authorizeTitle(
      host,
      {
        sessionId: f.a.nativeSessionId,
        adapterId: titleGuest.modelAdapterId!,
        recipient: titleRecipient,
      },
      'session-title',
      active,
    );
    await titleAdmission.withTeamFirstWrite!(active, () =>
      db.begin(async (tx) => {
        inTxDepth += 1;
        try {
          await titleAdmission.lockAdmission(active, tx);
        } finally {
          inTxDepth -= 1;
        }
      }),
    );
    expect(inTxRpcCalls).toBe(0);
    titleRecipient = 'z'.repeat(43);
    await expect(
      titleAdmission.withTeamFirstWrite!(active, async () => {}),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    expect(inTxRpcCalls).toBe(0);

    const successor = await f.takeover(true);
    const [prior] = await f.hostStore.readRecoveryCandidates(successor);
    expect(prior?.executionId).toBe(returnTask.id);
    await f.hostStore.recordRecovery(successor, prior!, {
      state: 'resume-native',
      cursor: returnAccepted.cursor,
    });
    const recovered = (await queue.recoverNext(successor))!;
    expect(recovered.kind).toBe('reconcile');
    if (recovered.kind !== 'reconcile') throw Error('Expected reconcile');
    const recovering = recovered.task;
    expect(recovering.id).toBe(returnTask.id);
    const checkpoint = {
      checkpointId: 'a'.repeat(64),
      evidenceId: returnMessageId,
      source: recovering.attempt!,
    };
    const resumed = (await queue.arm(
      successor,
      recovering,
      'resume',
      checkpoint,
    ))!;
    let recoveryPrefCalls = 0;
    const recoveryPrefEntered = deferred();
    const releaseRecoveryPref = deferred();
    const recoveryPref: ReadTeamReturnPreference = Object.assign(
      async () => {
        recoveryPrefCalls += 1;
        if (inTxDepth > 0) {
          inTxRpcCalls += 1;
          throw Error('IN_TX_RECOVERY_PREF_VIOLATION');
        }
        recoveryPrefEntered.resolve();
        await releaseRecoveryPref.promise;
        return { enabled: true, revision: 1 };
      },
      {
        checkReady: async () => {
          recoveryPrefCalls += 1;
          if (inTxDepth > 0) {
            inTxRpcCalls += 1;
            throw Error('IN_TX_RECOVERY_READY_VIOLATION');
          }
          return { enabled: true, revision: 1 };
        },
      },
    );
    const recoveryAuthority = createAccountRecoveryAuthority(
      f.hostStore,
      recoveryPref,
    );
    const recoveryPending = recoveryAuthority.withCurrent(
      successor,
      f.a,
      resumed,
      checkpoint,
      active,
      async (_sig, tx) => {
        expect(tx).toBeDefined();
        return 'recovered-cleanly';
      },
    );
    await Promise.race([
      recoveryPrefEntered.promise,
      recoveryPending.then(() => {
        throw Error('recoveryPending resolved before entering recoveryPref');
      }),
    ]);
    await assertNoIdleTxOrAdvisoryLocks();
    releaseRecoveryPref.resolve();
    expect(await recoveryPending).toBe('recovered-cleanly');
    expect(recoveryPrefCalls).toBe(1);
    expect(inTxRpcCalls).toBe(0);
  }, 60_000);

  it('keeps the automation roster and Team list within a fixed PostgreSQL budget across workspaces', async (test) => {
    const f = await setup();
    await openModelGate(test);
    const { db } = isolated;
    const host = f.initial;
    const signal = test.signal;
    // A live Team tool always has an issuer in one workspace. Measure zero
    // through fifty additional workspaces, both empty and with real employees.
    const workspaces: string[] = Array.from({ length: 50 }, () => randomUUID());
    await db`insert into allrice_workspaces (id,organization_id,slug,name)
      select w.id,${host.organizationId},'roster-'||w.id,'Roster workspace'
      from unnest(${workspaces}::uuid[]) w(id)`;
    await db`insert into allrice_memberships (organization_id,workspace_id,user_id,role)
      select ${host.organizationId},w.id,${host.personId},'member'
      from unnest(${workspaces}::uuid[]) w(id)`;
    const rows = await db<{ id: string; workspaceId: string; name: string }[]>`
      with employees as (
        insert into allrice_employees (organization_id,workspace_id,employee_key,name)
        select ${host.organizationId},w.id,'colleague','Colleague '||w.ordinality
        from unnest(${workspaces}::uuid[]) with ordinality w(id,ordinality)
        returning id,organization_id,workspace_id,name
      ), versions as (
        insert into allrice_employee_versions
          (organization_id,workspace_id,employee_id,version,name,model,system_prompt,capabilities,config_checksum)
        select organization_id,workspace_id,id,1,name,'fixture','Fixture','[]','sha256:'||repeat('a',64)
        from employees returning id,organization_id,workspace_id,employee_id,name
      ), assignments as (
        insert into allrice_employee_assignments
          (organization_id,workspace_id,employee_id,employee_version_id,user_id)
        select organization_id,workspace_id,employee_id,id,${host.personId} from versions
        returning id,organization_id,workspace_id,user_id,employee_version_id
      ), instances as (
        insert into allrice_employee_instances
          (id,organization_id,workspace_id,owner_id,assignment_id,kind,creation_version_id,archived_at)
        select id,organization_id,workspace_id,user_id,id,'general',employee_version_id,clock_timestamp()
        from assignments returning id,workspace_id,creation_version_id
      )
      select i.id,i.workspace_id as "workspaceId",v.name
      from instances i join versions v on v.id=i.creation_version_id`;
    await db`update allrice_employee_instances set archived_at=clock_timestamp()
      where id=${f.b.employeeInstanceId}`;

    const capture = async <T>(operation: () => Promise<T>) => {
      const queries: { connection: number; statement: string }[] = [];
      const start = performance.now();
      const previous = db.options.debug;
      db.options.debug = (connection, statement, parameters, types) => {
        queries.push({ connection, statement });
        if (typeof previous === 'function')
          previous(connection, statement, parameters, types);
        expect(parameters).not.toContain(
          'employee-content:' + host.organizationId,
        );
      };
      try {
        const value = await operation();
        // The pool may rotate idle backends between the sequential issuer,
        // roster and final authorization transactions. Every statement must
        // stay on the one physical connection holding the current transaction.
        let inTransaction: number | undefined;
        for (const { connection, statement } of queries) {
          if (statement.startsWith('begin ')) {
            expect(inTransaction).toBeUndefined();
            inTransaction = connection;
          }
          expect(connection).toBe(inTransaction);
          if (statement === 'commit' || statement === 'rollback')
            inTransaction = undefined;
        }
        expect(inTransaction).toBeUndefined();
        return {
          value,
          sql: queries.length,
          ms: Math.round(performance.now() - start),
        };
      } finally {
        db.options.debug = previous;
      }
    };

    await db`update allrice_memberships set active=false where user_id=${host.personId}`;
    const noWorkspace = await capture(() =>
      expect(
        readPersonAutomationRoster(f.context, signal),
      ).rejects.toMatchObject({
        code: 'authorization_denied',
      }),
    );
    await db`update allrice_memberships set active=true where user_id=${host.personId}
      and workspace_id=${f.a.workspaceId}`;

    const grantEpoch = await db.begin((tx) => readDEntryTeamEpoch(tx, f.a));
    const lead = await f.queue.enqueuePrompt(
      f.context,
      f.a,
      {
        requestId: randomUUID(),
        input: { text: '列出同事' },
      },
      signal,
      undefined,
      { guardFirstPrompt: true },
    );
    const claim = (await f.queue.reserve(host))!;
    const armed = (await f.queue.arm(host, claim, 'dispatch'))!;
    const receipt = acceptance(armed);
    expect(await f.queue.accepted(host, armed, receipt)).toBe(true);
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${lead.id},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
    await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
      values (${lead.id},${db.json({
        employee: { session: f.a, rootNativeSessionId: f.a.nativeSessionId },
        source: { kind: 'human', loginSessionId: f.context.sessionId },
      })})`;
    const list = (
      publishRoster?: Parameters<
        typeof runAccountTeamDelegation
      >[2]['publishRoster'],
    ) =>
      runAccountTeamDelegation(
        {
          host,
          id: f.a.nativeSessionId,
          callId: randomUUID(),
          messageId: receipt.messageId,
          grantEpoch,
          request: {
            operation: 'list',
            employeeInstanceId: undefined,
            instructions: undefined,
          },
        },
        signal,
        {
          publishRoster,
          enqueue: async () => {
            throw Error('Unexpected delegation');
          },
        },
      );

    const counts: {
      workspaces: number;
      colleagues: number;
      rosterSql: number;
      listSql: number;
      rosterMs: number;
      listMs: number;
    }[] = [];
    // The issuer adds one workspace and one employee to every sample.
    for (const size of [0, 1, 7, 8, 49, 50]) {
      const allowed = workspaces.slice(0, size);
      await db`update allrice_memberships set active=workspace_id=any(${allowed}::uuid[])
        where user_id=${host.personId} and workspace_id<>${f.a.workspaceId}`;
      for (const populated of size === 0 ? [false] : [false, true]) {
        await db`update allrice_employee_instances
          set archived_at=${populated ? null : new Date()}::timestamptz
          where workspace_id=any(${workspaces}::uuid[])`;
        const colleagues = populated
          ? rows
              .filter(({ workspaceId }) => allowed.includes(workspaceId))
              .sort((a, b) => a.workspaceId.localeCompare(b.workspaceId))
          : [];
        const roster = await capture(() =>
          readPersonAutomationRoster(f.context, signal),
        );
        let commits = 0;
        const debug = db.options.debug;
        db.options.debug = (...args) => {
          if (args[1] === 'commit') commits++;
          if (typeof debug === 'function') debug(...args);
        };
        let published = false;
        const result = await capture(() =>
          list((reply) => {
            published = true;
            expect(commits).toBe(2);
            expect(reply.colleagues).toEqual(
              colleagues.map(({ id, name }) => ({ id, name })),
            );
          }),
        ).finally(() => {
          db.options.debug = debug;
        });
        expect(published).toBe(true);
        expect(commits).toBe(3);
        expect(
          roster.value.filter(({ id }) => id !== f.a.employeeInstanceId),
        ).toEqual(colleagues);
        expect(result.value).toEqual({
          colleagues: colleagues.map(({ id, name }) => ({ id, name })),
        });
        counts.push({
          workspaces: size + 1,
          colleagues: colleagues.length,
          rosterSql: roster.sql,
          listSql: result.sql,
          rosterMs: roster.ms,
          listMs: result.ms,
        });
      }
    }
    expect(noWorkspace.sql).toBeLessThanOrEqual(3);
    for (const row of counts) {
      expect(row.rosterSql).toBeLessThanOrEqual(4);
      expect(row.listSql).toBeLessThanOrEqual(85);
    }

    // Commit a rename and access losses after the candidate
    // snapshot and before the final Host/Queue/Grant/roster transaction.
    const renamed = rows[0]!;
    const viewer = rows[1]!;
    const archived = rows[2]!;
    const unassigned = rows[3]!;
    const retired = rows[4]!;
    const emptied = rows[5]!;
    const [version] = await db<{ name: string }[]>`
      select v.name from allrice_employee_instances i
      join allrice_employee_assignments a on a.id=i.assignment_id
      join allrice_employee_versions v on v.id=a.employee_version_id
      where i.id=${emptied.id}`;
    if (!version)
      throw Error('Missing the colleague version for name fallback');
    const snapshot = deferred();
    const resume = deferred();
    const begin = db.begin.bind(db);
    const pause = vi.spyOn(db, 'begin').mockImplementation((async (
      options: string | ((tx: TransactionSql) => Promise<unknown>),
      read?: (tx: TransactionSql) => Promise<unknown>,
    ) => {
      if (typeof options !== 'string') return begin(options);
      const result = await begin(options, read!);
      if (options === 'isolation level repeatable read read only') {
        snapshot.resolve();
        await resume.promise;
      }
      return result;
    }) as typeof db.begin);
    const pending = list();
    try {
      await Promise.race([
        snapshot.promise,
        pending.then(() => {
          throw Error('Team list skipped its candidate snapshot');
        }),
      ]);
      pause.mockRestore();
      await db.begin(async (tx) => {
        await tx`update allrice_employee_instances set profile='{"name":"Latest colleague"}'
          where id=${renamed.id}`;
        await tx`update allrice_employee_instances set profile='{"name":""}'
          where id=${emptied.id}`;
        await tx`update allrice_memberships set role='viewer'
          where user_id=${host.personId} and workspace_id=${viewer.workspaceId}`;
        await tx`update allrice_workspaces set archived_at=clock_timestamp()
          where id=${archived.workspaceId}`;
        await tx`update allrice_employee_assignments set active=false where id=${unassigned.id}`;
        await tx`update allrice_employees set status='archived' where id=(
          select employee_id from allrice_employee_assignments where id=${retired.id}
        )`;
      });
      resume.resolve();
      const withdrawn = new Set([
        viewer.id,
        archived.id,
        unassigned.id,
        retired.id,
      ]);
      const kept = rows.filter(({ id }) => !withdrawn.has(id));
      expect(await pending).toEqual({
        colleagues: kept
          .sort((a, b) => a.workspaceId.localeCompare(b.workspaceId))
          .map(({ id, name }) => ({
            id,
            name:
              id === renamed.id
                ? 'Latest colleague'
                : id === emptied.id
                  ? version.name
                  : name,
          })),
      });
    } finally {
      pause.mockRestore();
      resume.resolve();
      await Promise.allSettled([pending]);
    }
    // Workspace viewer alone is read-only. The same workspace becomes
    // writable again with a current organization-level member role.
    await db`insert into allrice_memberships (organization_id,user_id,role)
      values (${host.organizationId},${host.personId},'member')`;
    expect(await list()).toMatchObject({
      colleagues: expect.arrayContaining([
        { id: viewer.id, name: viewer.name },
      ]),
    });

    // The final ordered roster query has already locked the colleague when
    // a competing writer tries to change the name. Hold the result in the
    // test until the writer has made its NOWAIT attempt.
    const locked = deferred();
    const releaseLock = deferred();
    const pauseAfterLock = vi.spyOn(db, 'begin').mockImplementation((async (
      option: string | ((tx: TransactionSql) => Promise<unknown>),
      use?: (tx: TransactionSql) => Promise<unknown>,
    ) => {
      if (typeof option === 'string') return begin(option, use!);
      return begin((tx) =>
        option(
          new Proxy(tx, {
            apply(target, receiver, args) {
              const result = Reflect.apply(target, receiver, args);
              if (
                Array.isArray(args[0]) &&
                args[0]
                  .join('')
                  .includes(
                    'order by i.id\n    for share of i,a,u,o,ws,e nowait',
                  )
              )
                return Promise.resolve(result).then(async (rows) => {
                  locked.resolve();
                  await releaseLock.promise;
                  return rows;
                });
              return result;
            },
          }),
        ),
      );
    }) as typeof db.begin);
    let beforeWrite = false;
    const writeTeamList = teamListHttp(f, (assertCurrent) => {
      beforeWrite = true;
      const clock = vi
        .spyOn(performance, 'now')
        .mockReturnValue(performance.now() + 1e12);
      try {
        assertCurrent();
      } finally {
        clock.mockRestore();
      }
    });
    const reverse = createServer((_request, response) => {
      void writeTeamList(
        {
          id: f.a.nativeSessionId,
          callId: randomUUID(),
          messageId: receipt.messageId,
          grantEpoch,
          request: {
            operation: 'list',
            employeeInstanceId: undefined,
            instructions: undefined,
          },
        },
        response,
        signal,
      ).catch((error: unknown) => {
        if (
          error instanceof DataAccessError &&
          error.code === 'authorization_denied'
        )
          response.writeHead(403).end();
        else response.destroy(error as Error);
      });
    });
    const origin = await listen(reverse);
    const expiring = fetch(origin + '/v1/account-control', {
      method: 'POST',
      signal,
    });
    try {
      await Promise.race([
        locked.promise,
        expiring.then(() => {
          throw Error('Team list skipped the final colleague lock');
        }),
      ]);
      await expect(
        db`select id from allrice_employee_instances where id=${renamed.id} for update nowait`,
      ).rejects.toMatchObject({ code: '55P03' });
      releaseLock.resolve();
      const denied = await expiring;
      expect(beforeWrite).toBe(true);
      expect(denied.status).toBe(403);
      expect(await denied.text()).toBe('');
    } finally {
      pauseAfterLock.mockRestore();
      releaseLock.resolve();
      await Promise.allSettled([expiring]);
      await closeServer(reverse);
    }
  }, 45_000);

  it('batches schedule advisory locks and Team employee roster locks with O(1) sorted unnest SQL (PG-C04)', async (test) => {
    const f = await setup();
    await openModelGate(test);
    const active = test.signal;
    const db = isolated.db;
    const host = f.initial;

    function countSqlProxy(tx: EmployeeInboxTransaction) {
      let count = 0;
      const wrapped = new Proxy(tx, {
        apply(target, thisArg, args) {
          const query = Reflect.apply(target, thisArg, args) as {
            then?: (...thenArgs: unknown[]) => unknown;
          } | null;
          if (
            query &&
            typeof query === 'object' &&
            typeof query.then === 'function'
          ) {
            const origThen = query.then.bind(query);
            let counted = false;
            Object.defineProperty(query, 'then', {
              configurable: true,
              value(...thenArgs: unknown[]) {
                if (!counted) {
                  counted = true;
                  count += 1;
                }
                return origThen(...thenArgs);
              },
            });
          }
          return query;
        },
      });
      return { tx: wrapped, count: () => count };
    }

    // 1. lockAccountSchedules: 1 single SQL RTT for N=1, N=8, N=20 scheduleIds,
    //    deterministic sorted ordering under reversed inputs, and fail-fast on contention.
    const scheduleIds20 = Array.from(
      { length: 20 },
      (_, i) => `sched-${String(i).padStart(2, '0')}-${randomUUID()}`,
    );
    const countsBySize: Record<number, number> = {};
    for (const size of [1, 8, 20]) {
      const subset = scheduleIds20.slice(0, size).reverse();
      await db.begin(async (tx) => {
        const probe = countSqlProxy(tx);
        expect(
          await lockAccountSchedules(
            probe.tx,
            host,
            f.a.nativeSessionId,
            subset,
            false,
          ),
        ).toBe(true);
        countsBySize[size] = probe.count();
      });
    }
    expect(countsBySize).toEqual({ 1: 1, 8: 1, 20: 1 });

    // Contention on any single schedule in a 20-schedule batch returns false in 1 SQL.
    await db.begin(async (holder) => {
      await lockAccountSchedule(
        holder,
        host,
        f.a.nativeSessionId,
        scheduleIds20[13]!,
        true,
      );
      await db.begin(async (reader) => {
        const probe = countSqlProxy(reader);
        expect(
          await lockAccountSchedules(
            probe.tx,
            host,
            f.a.nativeSessionId,
            scheduleIds20,
            false,
          ),
        ).toBe(false);
        expect(probe.count()).toBe(1);
      });
    });

    // Concurrent exclusive batch locks with opposite input order never deadlock (0 40P01).
    const [lockA, lockB] = await Promise.all([
      db.begin((tx) =>
        lockAccountSchedules(
          tx,
          host,
          f.a.nativeSessionId,
          scheduleIds20,
          true,
        ),
      ),
      db.begin((tx) =>
        lockAccountSchedules(
          tx,
          host,
          f.a.nativeSessionId,
          [...scheduleIds20].reverse(),
          true,
        ),
      ),
    ]);
    expect(lockA).toBe(true);
    expect(lockB).toBe(true);

    // 2. lockCurrentTeamEmployees: O(1) constant SQL for N=1 vs N=8 unsorted memberIds
    //    and clean partial redaction when 1 of 8 is archived.
    const extraEmployeeIds: string[] = [f.b.employeeInstanceId];
    await db`update person_virtual_machines set phase='stopped' where vm_id=${host.vmId}`;
    try {
      for (let i = 0; i < 7; i += 1) {
        const created = await createEmployeeInstance(f.context, {
          expectedOwnerId: host.personId,
          workspaceId: f.a.workspaceId,
          requestId: randomUUID(),
          profile: { name: 'Colleague ' + i },
        });
        extraEmployeeIds.push(created.id);
      }
    } finally {
      await db`update person_virtual_machines set phase='running' where vm_id=${host.vmId}`;
    }
    expect(extraEmployeeIds).toHaveLength(8);
    const unsorted8 = [...extraEmployeeIds].sort().reverse();
    let sqlFor1 = 0;
    let sqlFor2 = 0;
    let sqlFor8 = 0;
    await db.begin(async (tx) => {
      const probe = countSqlProxy(tx);
      const locked1 = await lockCurrentTeamEmployees(
        probe.tx,
        host,
        [unsorted8[0]!],
        active,
        false,
      );
      sqlFor1 = probe.count();
      expect(locked1.size).toBe(1);
    });
    await db.begin(async (tx) => {
      const probe = countSqlProxy(tx);
      const locked2 = await lockCurrentTeamEmployees(
        probe.tx,
        host,
        unsorted8.slice(0, 2),
        active,
        false,
      );
      sqlFor2 = probe.count();
      expect(locked2.size).toBe(2);
    });
    await db.begin(async (tx) => {
      const probe = countSqlProxy(tx);
      const locked8 = await lockCurrentTeamEmployees(
        probe.tx,
        host,
        unsorted8,
        active,
        false,
      );
      sqlFor8 = probe.count();
      expect(locked8.size).toBe(8);
      for (const id of extraEmployeeIds)
        expect(locked8.get(id)).toBe(f.a.workspaceId);
    });
    expect(sqlFor1).toBe(sqlFor2);
    expect(sqlFor1).toBeLessThanOrEqual(4);
    expect(sqlFor8).toBe(sqlFor2);
    expect(sqlFor8).toBeLessThanOrEqual(5);

    // In partial mode, validate both real recipients and oversized sets
    // containing inaccessible IDs with the same SQL budget.
    const partialCounts = new Map<number, number>();
    for (const size of [0, 1, 8, 50]) {
      const ids = unsorted8.slice(0, size);
      while (ids.length < size) ids.push(randomUUID());
      await db.begin(async (tx) => {
        const probe = countSqlProxy(tx);
        const result = await lockCurrentTeamEmployees(
          probe.tx,
          host,
          ids,
          active,
          true,
        );
        expect([...result.keys()].sort()).toEqual(
          unsorted8.slice(0, size).sort(),
        );
        partialCounts.set(size, probe.count());
      });
    }
    expect(partialCounts.get(0)).toBe(0);
    for (const size of [1, 8, 50])
      expect(partialCounts.get(size)).toBe(sqlFor1);

    // Partial redaction retains the 7 active colleagues when 1 is archived.
    const deactivatedId = extraEmployeeIds[4]!;
    await db`update allrice_employee_instances set archived_at=clock_timestamp()
        where id=${deactivatedId}`;
    try {
      await db.begin(async (tx) => {
        const partial = await lockCurrentTeamEmployees(
          tx,
          host,
          unsorted8,
          active,
          true,
        );
        expect(partial.size).toBe(7);
        expect(partial.has(deactivatedId)).toBe(false);
        const strict = await lockCurrentTeamEmployees(
          tx,
          host,
          unsorted8,
          active,
          false,
        );
        expect(strict.size).toBe(0);
      });
    } finally {
      await db`update allrice_employee_instances set archived_at=null
          where id=${deactivatedId}`;
    }
  }, 45_000);

  const protectedTeamResult = 'QA42_PEER_OK';

  async function seedHistoryFile(
    f: Awaited<ReturnType<typeof setup>>,
    runId: string,
  ) {
    const { db } = isolated;
    const { organizationId, personId } = f.initial;
    const file = randomUUID();
    const fileProof = randomUUID();
    const checksum = 'sha256:' + 'a'.repeat(64);
    await db`insert into allrice_storage_objects
      (id,organization_id,workspace_id,owner_id,object_key,category,media_type,size_bytes,checksum,immutable,state)
      values (${file},${organizationId},${f.a.workspaceId},${personId},${'fixture/' + file},
        'uploads','text/plain',12,${checksum},true,'ready')`;
    await db`insert into allrice_file_references
      (organization_id,workspace_id,object_id,session_id,owner_id,file_name)
      values (${organizationId},${f.a.workspaceId},${file},${f.a.threadId},${personId},'sealed.txt')`;
    await db`insert into allrice_run_events (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
      values (${fileProof},${organizationId},${f.a.workspaceId},${runId},1,'harness.native',${db.json(
        {
          source: 'dsh-native-tool-operation-v1',
          kind: 'return-document',
          ownerId: personId,
          threadId: f.a.threadId,
          nativeSessionId: f.a.nativeSessionId,
          objectId: file,
          checksum,
          fileThreadId: f.a.threadId,
        },
      )})`;
    return { file, fileProof };
  }

  async function seedHistoricalTeamReturn(
    f: Awaited<ReturnType<typeof setup>>,
    active: AbortSignal,
    keepReturnOpen = false,
  ) {
    const db = isolated.db;
    const host = f.initial;
    const queue = createDEntryTaskQueue(db, f.hostStore);
    await queue.configureAccount(host.personId, 2);
    const employeeA = await requireEmployeePanelsAccess(
      f.context,
      {
        workspaceId: f.a.workspaceId,
        employeeInstanceId: f.a.employeeInstanceId,
      },
      db,
    );
    const plugin = await changeTeamTaskPlugin(
      f.context,
      employeeA,
      {
        operation: 'install',
        revision: 0,
        employeeIds: [f.a.employeeInstanceId],
      },
      active,
      db,
    );
    const grant = await db.begin((tx) => readTeamTaskPluginGrant(tx, f.a));
    if (!grant) throw Error('Missing Team grant');

    const leadPrompt = await queue.enqueuePrompt(
      f.context,
      f.a,
      { requestId: randomUUID(), input: { text: '让同事B报一个数' } },
      active,
    );
    const leadClaim = (await queue.reserve(host))!;
    const leadArmed = (await queue.arm(host, leadClaim, 'dispatch'))!;
    const leadAccepted = acceptance(leadArmed);
    expect(await queue.accepted(host, leadArmed, leadAccepted)).toBe(true);
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${leadPrompt.id},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
    await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
      values (${leadPrompt.id},${db.json({
        employee: { session: f.a, rootNativeSessionId: f.a.nativeSessionId },
        source: { kind: 'human', loginSessionId: f.context.sessionId },
      })})`;

    const memberReqId = randomUUID();
    const memberTask = await queue.enqueueDelegation(
      host,
      f.b,
      {
        requestId: memberReqId,
        input: {
          delegation: {
            runId: leadPrompt.id,
            nativeSessionId: f.a.nativeSessionId,
            callId: randomUUID(),
          },
          teamReturnAuthorization: {
            grantEpoch: grant,
            preferenceRevision: 1,
          },
          request: {
            sessionId: f.b.nativeSessionId,
            requestId: memberReqId,
            mode: 'queue',
            content: [{ type: 'text', text: '报一个数' }],
          },
        },
      },
      active,
    );
    const memberClaim = (await queue.reserve(host))!;
    const memberArmed = (await queue.arm(host, memberClaim, 'dispatch'))!;
    const memberAccepted = acceptance(memberArmed);
    expect(await queue.accepted(host, memberArmed, memberAccepted)).toBe(true);
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${memberTask.id},${host.organizationId},${f.b.workspaceId},${host.personId},'succeeded','{}')`;
    await db`update allrice_runs set state='succeeded' where id=${leadPrompt.id}`;
    expect(
      await queue.terminal(
        host,
        memberArmed,
        'succeeded',
        memberAccepted.receiptId,
        memberAccepted,
      ),
    ).toBe(true);
    expect(
      await queue.terminal(
        host,
        leadArmed,
        'succeeded',
        leadAccepted.receiptId,
        leadAccepted,
      ),
    ).toBe(true);

    const [delivery] = await readDEntryTeamReturns(db, host, leadPrompt.id);
    const returnText =
      teamReturnInstruction +
      '\n' +
      JSON.stringify({
        originatingRunId: leadPrompt.id,
        reports: [
          {
            delegationId: memberTask.id,
            employee: 'Queue B',
            status: 'succeeded',
            task: '报一个数',
            result: protectedTeamResult,
          },
        ],
      });
    const returnTask = await queue.enqueueTeamReturn(
      host,
      delivery!,
      returnText,
      grant,
      [memberTask.id],
      async () => true,
      active,
    );
    expect(returnTask.state).toBe('queued');
    const returnClaim = (await queue.reserve(host))!;
    const returnArmed = (await queue.arm(host, returnClaim, 'dispatch'))!;
    await prepareAccountTeamReturn(
      async <T>(
        use: (sig: AbortSignal, tx: EmployeeInboxTransaction) => Promise<T>,
      ): Promise<T> => {
        let result!: T;
        await db.begin(async (tx) => {
          result = await use(active, tx);
        });
        return result;
      },
      host,
      f.a,
      returnArmed,
      async () => ({ enabled: true, revision: 1 }),
    );
    const returnAccepted = acceptance(returnArmed);
    expect(await queue.accepted(host, returnArmed, returnAccepted)).toBe(true);
    if (!keepReturnOpen)
      expect(
        await queue.terminal(
          host,
          returnArmed,
          'succeeded',
          returnAccepted.receiptId,
          returnAccepted,
        ),
      ).toBe(true);

    const historyReturn = {
      runId: leadPrompt.id,
      preferenceRevision: 1,
      memberIds: [memberTask.id],
    };

    return {
      queue,
      grant,
      plugin,
      employeeA,
      leadPrompt,
      historyReturn,
      returnText,
      returnAccepted,
      returnRequestId: returnArmed.requestId,
    };
  }

  const modelGateStreamId = 'a5-follow';

  async function followModelInWorkbench(
    f: Awaited<ReturnType<typeof setup>>,
    read: () => AsyncIterable<unknown>,
    active: AbortSignal,
    wire: string[],
    options?: {
      assistantStream?: true;
      catalogReplies?: string[];
      control?: true;
      projectionReplies?: string[];
      nativeClaim?: {
        baseline?: Pick<
          Extract<SessionFollowFrame, { type: 'snapshot' }>,
          'records' | 'projections'
        >;
      };
      observe(
        frame: unknown,
        active: AbortSignal,
        cursor: DEntryModelFollowCursor,
      ): Promise<DEntryModelDisclosure | undefined>;
      finalGate?(
        frame: string,
        disclosure: DEntryModelDisclosure | undefined,
        active: AbortSignal,
      ): Promise<void>;
    },
  ) {
    const host = f.initial;
    const realPrincipal =
      options?.nativeClaim &&
      (await (async () => {
        const facts = await requireDEntryAccountSessionChangeRoot(
          f.context,
          f.a,
          host,
        );
        if (!facts) throw Error('Missing PostgreSQL root for the Guest claim');
        const fixture = await principalFixture(
          {
            scopeId: randomUUID(),
            access: 'history',
            identity: facts.identity,
            root: {
              nativeSessionId: facts.rootNativeSessionId,
              rootOriginDigest: facts.rootOriginDigest,
              rootBindingRef: facts.rootBindingRef,
            },
          },
          false,
        );
        const { baseline } = options.nativeClaim!;
        const root = SessionId(f.a.nativeSessionId);
        fixture.catalog.items = [principalSessionSummary(root)];
        fixture.catalog.finishFollow = root;
        fixture.catalog.beforeFollow = async (request) => {
          expect(request.assistantStream === true).toBe(
            Boolean(options.assistantStream),
          );
        };
        fixture.catalog.followFrames = () =>
          read() as AsyncIterable<SessionFollowFrame>;
        if (options.control)
          fixture.catalog.controlFrames = () =>
            read() as AsyncIterable<SessionControlFrame>;
        if (baseline) {
          fixture.catalog.snapshotRecords = () => baseline.records;
          fixture.catalog.readProjections = () => ({
            kind: 'sequenced',
            ...baseline.projections,
          });
          fixture.catalog.items = [
            {
              ...principalSessionSummary(root),
              projections: { kind: 'sequenced', ...baseline.projections },
            },
          ];
        }
        let storage = {
          initialized: true,
          workspaceIds: [],
          archivedSessionIds: [] as SessionId[],
          pinnedSessionIds: [],
        };
        fixture.host.provide('storageDomain', {
          open: async () => ({
            table: () => new Map(),
            global: {
              get: () => storage,
              set: async (state: typeof storage) => {
                storage = state;
              },
            },
            close: async () => {},
          }),
        });
        fixture.host.provide('sessionPersistence', {
          list: async () => [
            { header: { id: root, cwd: f.a.cwd, createdAt: 1 } },
          ],
        });
        await fixture.host.plugin(WorkspaceRegistry);
        fixture.host.provide('allriceAccountWorkspaceScope', {
          permits: async () => true,
        });
        await fixture.host.plugin(PrincipalHost, {
          ...fixture.config,
          profile: [fixture.config.profile],
        });
        const profiles = fixture.host.allricePrincipal.observeProfileGraph({
          graph: () => ({ rev: 'staged-follow-test' }),
          onGraphChanged: () => () => {},
        });
        fixture.host.effect(() => profiles.close);
        await profiles.ready;
        fixture.host.provide('allriceAccountGuestReady', {
          readModelDisclosure(
            id: string,
            frame: unknown,
            signal: AbortSignal,
            cursor: DEntryModelFollowCursor,
          ) {
            expect(id).toBe(root);
            return options.observe(frame, signal, cursor);
          },
        });
        const control = createDEntryPrincipalControl(fixture.node, {
          carrier: active,
          cleanupTimeoutMs: 3000,
        });
        return {
          acquire: control.acquire,
          async close() {
            try {
              await control.close();
            } finally {
              await fixture.close();
            }
          },
        };
      })());
    // Only the Guest transport and released asset reads are fixtures.
    // Run the real follow carrier, pin protocol and PostgreSQL Web publisher.
    const seal = vi
      .spyOn(releasedProfile, 'readWorkerEmployeeWebSeal')
      .mockResolvedValue({
        directory: 'fixture',
        manifestSha256: 'a'.repeat(64),
      });
    const asset = vi
      .spyOn(releasedProfile, 'holdReleasedProfile')
      .mockResolvedValue({ injections: [] } as unknown as Awaited<
        ReturnType<typeof releasedProfile.holdReleasedProfile>
      >);
    const closed = deferred();
    const browserScope = {
      organizationId: host.organizationId,
      personId: host.personId,
      workspaceId: f.a.workspaceId,
      loginSessionId: f.context.sessionId,
      owner: {
        vmId: host.vmId,
        instanceId: host.instanceId,
        leaseEpoch: host.leaseEpoch,
        generation: host.generation,
        accountId: randomUUID(),
        jobId: f.jobId,
      },
    };
    let closeEdge: (() => Promise<void>) | undefined;
    const streamId = modelGateStreamId;
    let detached: string | undefined;
    let publicationError: unknown;
    const openBrowser = async () => {
      const route = new URL(
        '../../../web/server/d-entry-native.mjs',
        import.meta.url,
      );
      const { createDEntryNativeGateway } = (await import(route.href)) as {
        createDEntryNativeGateway(settings: {
          port: number;
          probe(): Promise<Response>;
          connect(target: URL, options: ClientOptions): WebSocket;
          publishAccount: typeof publishDEntryAccountOutput;
        }): {
          upgrade(
            request: IncomingMessage,
            socket: Socket,
            head: Buffer,
          ): Promise<void>;
          close(): Promise<void>;
        };
      };
      const workerServer = createServer();
      const browserServer = createServer();
      const workerWire = new WebSocketServer({ server: workerServer });
      const edge: {
        browser?: WebSocket;
        gateway?: ReturnType<typeof createDEntryNativeGateway>;
      } = {};
      closeEdge = async () => {
        edge.browser?.terminate();
        for (const socket of workerWire.clients) socket.terminate();
        await edge.gateway?.close();
        await new Promise<void>((resolve) => workerWire.close(() => resolve()));
        await Promise.all([
          closeServer(workerServer),
          closeServer(browserServer),
        ]);
      };
      const workerOrigin = await listen(workerServer);
      const origin = await listen(browserServer);
      const gateway = (edge.gateway = createDEntryNativeGateway({
        port: Number(new URL(origin).port),
        probe: async () => new Response(null, { status: 204 }),
        connect: (_target, socketOptions) =>
          new WebSocket(workerOrigin.replace('http:', 'ws:'), socketOptions),
        async publishAccount(scope, token, signal, write) {
          try {
            if (!detached) throw Error('Missing detached Web follow item');
            expect(token).toBe(f.login.token);
            await options?.finalGate?.(detached, scope.modelDisclosure, signal);
            await publishDEntryAccountOutput(
              scope,
              token,
              signal,
              write,
              isolated.db,
            );
          } catch (error) {
            publicationError = error;
            throw error;
          }
        },
      }));
      browserServer.on('upgrade', (request, socket, head) => {
        void gateway.upgrade(request, socket as Socket, head);
      });
      const connected = once(workerWire, 'connection', { signal: active });
      const { organizationId, workspaceId, owner } = browserScope;
      const browser = (edge.browser = new WebSocket(
        origin.replace('http:', 'ws:') +
          '/api/v1/d-entry/account-mux?' +
          new URLSearchParams({
            accountId: owner.accountId,
            organizationId,
            workspaceId,
          }),
        {
          headers: { origin, cookie: `allrice_session=${f.login.token}` },
        },
      ));
      const [connection] = await Promise.all([
        connected,
        once(browser, 'open', { signal: active }),
      ]);
      const disconnected = once(browser, 'close').then(([code]) => {
        throw Error('Browser fixture closed during native output: ' + code, {
          cause: publicationError,
        });
      });
      void disconnected.catch(() => {});
      return {
        browser,
        disconnected,
        worker: connection[0] as WebSocket,
        peer: (connection[1] as IncomingMessage).headers[
          accountPublicationPeerHeader
        ],
      };
    };
    const publish = (
      sources: DEntryAccountPublicationSource[],
      signal: AbortSignal,
      write: () => void,
      terminal?: true,
    ) =>
      publishDEntryAccountSocketOutput(
        publishDEntryAccountOutput,
        { ...browserScope, sources },
        f.login.token,
        signal,
        write,
        terminal,
        { pinned: true },
      );
    type Open = Parameters<typeof createProductionAccountCarrier>[0];
    const openCarrier = createProductionAccountCarrier(
      async () =>
        ({
          host,
          jobId: f.jobId,
          revoked: active,
          assertCurrent: async (_context: unknown, signal: AbortSignal) =>
            signal.throwIfAborted(),
          owner: realPrincipal
            ? { acquirePrincipal: realPrincipal.acquire }
            : {
                acquirePrincipal({ scopeId }: { scopeId: string }) {
                  const frames = new Map<string, unknown>();
                  const disclosureCursor: DEntryModelFollowCursor = {};
                  return {
                    async run() {
                      return {
                        revoked: active,
                        opened: { followWithdrawals: true },
                        async *streamPage() {
                          for await (const frame of read()) {
                            const frameId = randomUUID();
                            frames.set(frameId, frame);
                            yield {
                              scopeId,
                              value: { allriceFollowFrame: frameId },
                            };
                          }
                        },
                        async invokePage(
                          {
                            endpoint,
                            args,
                          }: {
                            endpoint: string;
                            args: { frameId: string };
                          },
                          calling: AbortSignal,
                        ) {
                          expect(endpoint).toBe('allrice/follow-publication');
                          const frame = frames.get(args.frameId);
                          if (!frame)
                            throw Error('Missing fixture follow frame');
                          frames.delete(args.frameId);
                          const history = await options?.observe(
                            frame,
                            calling,
                            disclosureCursor,
                          );
                          return {
                            endpoint,
                            attachments: [],
                            value: {
                              observedMs: 0,
                              validForMs: 1_000,
                              value: frame,
                              ...(history && { history }),
                            },
                          };
                        },
                      };
                    },
                    async close() {},
                  };
                },
              },
        }) as unknown as Awaited<ReturnType<Open>>,
    );
    try {
      const web = options ? await openBrowser() : undefined;
      const carrier = await openCarrier({
        host,
        jobId: f.jobId,
        context: f.context,
        workspaceId: f.a.workspaceId,
        signal: active,
        initial: f.a,
      });
      try {
        if (options?.catalogReplies)
          options.catalogReplies.push(
            await readWorkbenchHistoryRpc(f, carrier, browserScope, active),
          );
        if (options?.projectionReplies)
          options.projectionReplies.push(
            await readWorkbenchHistoryRpc(
              f,
              carrier,
              browserScope,
              active,
              'session/projections',
            ),
          );
        let finished = false;
        await carrier
          .mux({
            signal: active,
            publication: true,
            current: async () => f.context,
            publish: async () => {},
            send: async (
              frame,
              check,
              caller,
              _publish,
              sources,
              _stream,
              modelDisclosure,
            ) => {
              check?.();
              if (web && options?.control) {
                if (JSON.parse(frame).type === 'item') {
                  const response = once(web.browser, 'message', {
                    signal: caller,
                  });
                  detached = frame;
                  web.worker.send(
                    JSON.stringify({
                      peer: web.peer,
                      proof: {
                        ...browserScope,
                        sources: sources ?? [],
                        modelDisclosure,
                      },
                      frame,
                    }),
                  );
                  wire.push(
                    String(
                      (await Promise.race([response, web.disconnected]))[0],
                    ),
                  );
                  detached = undefined;
                  return;
                }
                finished = true;
                closed.resolve();
              }
              wire.push(frame);
            },
            async sendPinned(sources, caller, claim) {
              if (web) {
                const id = randomUUID();
                const claimed = deferred();
                const onPing = (data: Buffer) => {
                  if (String(data) === accountPublicationClaimPrefix + id)
                    claimed.resolve();
                };
                web.worker.on('ping', onPing);
                try {
                  web.worker.send(
                    JSON.stringify({
                      type: 'follow-publication-offer',
                      peer: web.peer,
                      id,
                      streamId,
                    }),
                  );
                  await waitForPromptFact(claimed.promise, caller);
                } finally {
                  web.worker.off('ping', onPing);
                }
                const pin = await claim(caller);
                if (!pin || typeof pin.frame !== 'string')
                  throw Error('Missing pinned browser item');
                detached = pin.frame;
                const proof: DEntryAccountPublication = {
                  ...browserScope,
                  sources,
                };
                const delivered = once(web.browser, 'message', {
                  signal: caller,
                });
                web.worker.send(
                  JSON.stringify({
                    peer: web.peer,
                    proof,
                    frame: detached,
                    pin: {
                      id,
                      streamId,
                      observedMs: pin.observedMs,
                      remainingMs: Math.min(
                        750,
                        Math.floor(pin.deadline - performance.now()),
                      ),
                      modelDisclosure: pin.modelDisclosure,
                    },
                  }),
                );
                wire.push(
                  String(
                    (await Promise.race([delivered, web.disconnected]))[0],
                  ),
                );
                detached = undefined;
                return;
              }
              const pin = await claim(caller);
              if (!pin || typeof pin.frame !== 'string')
                throw Error('Missing pinned browser item');
              const body = pin.frame;
              await publish(sources, caller, () => {
                expect(performance.now()).toBeLessThan(pin.deadline);
                wire.push(body);
              });
            },
            async finishFollow(frame, caller) {
              try {
                await publish([], caller, () => wire.push(frame), true);
                finished = true;
              } finally {
                closed.resolve();
              }
            },
            incoming: (async function* () {
              yield {
                type: 'open' as const,
                streamId,
                endpoint: options?.control
                  ? 'session/control'
                  : 'session/follow',
                payload: {
                  args: options?.control
                    ? {}
                    : {
                        request: {
                          address: {
                            kind: 'session',
                            sessionId: f.a.nativeSessionId,
                          },
                          ...(options?.assistantStream && {
                            assistantStream: true,
                          }),
                        },
                      },
                },
              };
              await waitForPromptFact(closed.promise, active);
            })(),
          })
          .catch((error: unknown) => {
            if (
              active.aborted ||
              !finished ||
              !(error instanceof DOMException && error.name === 'AbortError')
            )
              throw error;
          });
      } finally {
        closed.resolve();
        await carrier.close();
      }
    } finally {
      seal.mockRestore();
      asset.mockRestore();
      try {
        await closeEdge?.();
      } finally {
        await realPrincipal?.close();
      }
    }
  }

  async function readWorkbenchHistoryRpc(
    f: Awaited<ReturnType<typeof setup>>,
    carrier: Pick<
      DEntryAccountDocument,
      'rpc' | 'bundle' | 'mux' | 'assertCurrent'
    >,
    scope: {
      organizationId: string;
      personId: string;
      workspaceId: string;
      owner: { accountId: string; vmId: string };
    },
    active: AbortSignal,
    endpoint: 'session/list' | 'session/projections' = 'session/list',
  ) {
    const { organizationId, personId, workspaceId, owner } = scope;
    const { accountId, vmId } = owner;
    const document: DEntryAccountDocument = {
      ...carrier,
      scope: { organizationId, workspaceId, accountId },
      personId,
      vmId,
      loginSessionId: f.context.sessionId,
      revoked: active,
      async directory(context, signal, query) {
        return {
          revision: 1,
          ...(await readDEntryAccountDirectory(context, f.a, vmId, signal, {
            allowArchivedAnchor: true,
            nativeSessionIds: query?.nativeSessionIds,
          })),
        };
      },
      async select() {
        throw Error('Catalog request must not switch the selected session');
      },
    };
    const accountOwner = {
      lookup: (id: string) => (id === accountId ? document : undefined),
      async bootstrap() {
        throw Error('Catalog request must not start a Host');
      },
    };
    const handlers = createDEntryAccountWorkbenchHandlers(active, {
      owner: () => accountOwner,
      authenticate: authenticateSession,
      assertOpen: async () => {},
    });
    const worker = createServer((request, response) => {
      void handlers.handle(request, response);
    });
    const { handleDEntryBrowserHttp } = (await import(
      new URL('../../../web/server.mjs', import.meta.url).href
    )) as {
      handleDEntryBrowserHttp(
        request: IncomingMessage,
        response: ServerResponse,
        handle: () => Promise<void>,
        publish: typeof publishDEntryAccountOutput,
      ): Promise<void>;
    };
    const workerOrigin = await listen(worker);
    const browser = createServer((request, response) => {
      void handleDEntryBrowserHttp(
        request,
        response,
        async () => {
          const upstream = await fetch(
            workerOrigin + '/internal/d-entry/account/rpc',
            {
              method: 'POST',
              headers: {
                authorization: 'Bearer ' + f.login.token,
                'content-type': 'application/json',
                [accountPublicationHeader]:
                  endpoint === 'session/list' ? 'catalog' : '1',
              },
              body: JSON.stringify({
                organizationId,
                accountId,
                endpoint,
                envelope: JSON.stringify({
                  type: 'client-request',
                  rpcId: 'protected-catalog',
                  method: endpoint,
                  payload: {
                    args:
                      endpoint === 'session/list'
                        ? { _request: {} }
                        : { request: { sessionId: f.a.nativeSessionId } },
                  },
                }),
              }),
              signal: active,
            },
          );
          const kind = upstream.headers.get(accountPublicationHeader);
          if (
            !upstream.ok ||
            kind !== (endpoint === 'session/list' ? 'catalog' : 'history')
          ) {
            response.writeHead(upstream.ok ? 500 : upstream.status);
            response.end(await upstream.text());
            return;
          }
          const { publication, frame } = (await upstream.json()) as {
            publication: DEntryAccountPublication;
            frame: unknown;
          };
          bindDEntryAccountHttpPublication(publication);
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(frame));
        },
        (scope, token, signal, write) =>
          publishDEntryAccountOutput(scope, token, signal, write, isolated.db),
      ).catch((error: unknown) => {
        if (response.headersSent) response.destroy(error as Error);
        else response.writeHead(500).end(String(error));
      });
    });
    try {
      const origin = await listen(browser);
      const response = await fetch(origin + '/api/v1/d-entry/account/rpc', {
        method: 'POST',
        headers: { cookie: 'allrice_session=' + f.login.token },
        signal: active,
      });
      const bytes = await response.text();
      expect(response.status, bytes).toBe(200);
      return bytes;
    } finally {
      await handlers.close();
      await Promise.all([closeServer(worker), closeServer(browser)]);
    }
  }

  it('clips real native projection entries and deferred records at the Web write gate (MET-309 Neon)', async (test) => {
    const f = await setup({
      thirdEmployee: 'Queue C',
      crossWorkspaceColleague: true,
    });
    await openModelGate(test);
    const { signal } = test;
    const { grant, historyReturn, leadPrompt } = await seedHistoricalTeamReturn(
      f,
      signal,
    );
    const ctx = new Context();
    const require = createRequire(import.meta.url);
    const webRequire = createRequire(
      require.resolve('@deepseek-ai/dsh-web-app'),
    );
    const outline = await import(
      webRequire.resolve('@deepseek-ai/dsh-session-turn-outline')
    );
    const id = SessionId(f.a.nativeSessionId);
    const restricted = 'withdrawn B source';
    const retained = 'authorized C source';
    const ordinary = 'ordinary human history';
    const keys = [
      'turnOutline',
      'subagentCatalog',
      'userQuestions',
      'inbox',
    ] as const;
    const entered = deferred();
    const release = deferred();
    const browser: string[] = [];
    let inFlight: Promise<void> | undefined;
    try {
      await ctx.plugin(AgentRegistry);
      await ctx.plugin(SessionStore);
      await ctx.plugin(SessionProjectionRegistry);
      await ctx.plugin(SystemPrompt, {});
      await ctx.plugin(ToolRuntime, {});
      await ctx.plugin(LlmRuntime);
      await ctx.plugin(AgentLoop, {});
      ctx.provide('workingDirectory', {
        ensure: async () => f.a.cwd,
      } as unknown as Context['workingDirectory']);
      await ctx.plugin(Subagents, {});
      await ctx.plugin(UserQuestions, {});
      await ctx.plugin(RepeatToolReminder, {
        include: ['ask_user_question'],
        thresholds: [3, 5, 8, 12],
      });
      await ctx.plugin(outline);

      const session = await createFixtureSession(ctx, id, {});
      const history = installModelDisclosureHistory(ctx, z, {
        appendPluginRecord,
        pluginRecordOf,
      });
      const read = (
        frame: unknown,
        active: AbortSignal,
        cursor?: DEntryModelFollowCursor,
      ) => history.read(id, frame, active, cursor);
      const source = { provider: 'deepseek', model: 'fixture' };
      const initialCompaction = CompactionId(randomUUID());
      session.append('compaction/start', {
        compactionId: initialCompaction,
        turn: 0,
      });
      const beforeOrdinaryCompaction = session.seq;
      history.record(id, {}, 'compaction');
      expect(session.seq).toBe(beforeOrdinaryCompaction);
      session.append('compaction/end', {
        compactionId: initialCompaction,
        turn: 0,
      });
      const tell = (marker: string) =>
        createUserMessage({
          source: { kind: 'user' as const },
          content: [{ type: 'text' as const, text: marker }],
        });
      const modelEvents = [] as SessionEvent[];
      const jobs: Array<{ id: string; owner: SessionId; label: string }> = [];
      let protectedChild: SessionId | undefined;
      let protectedCall: ToolCallId | undefined;
      for (const [index, marker] of [
        ordinary,
        retained,
        restricted,
      ].entries()) {
        const turn = index + 1;
        const step = 1;
        session.append('turn/start', { turn });
        session.append('user/message', tell('human question'), {
          surfaceOp: 'append',
        });
        session.append('step/start', { turn, step });
        if (index > 0) {
          history.record(
            id,
            {
              teamGrantEpoch: grant,
              ...(index === 1
                ? { teamHistorySubjects: [f.c!.employeeInstanceId] }
                : {
                    teamHistoryReturns: [historyReturn],
                  }),
            },
            'assistant',
            { id: randomUUID(), cursor: session.seq - 1 },
          );
        }
        session.append('request/header', {
          header: {
            config: source,
            tools: [
              {
                name: 'ask_user_question',
                description: 'Open a native timed question',
                parameters: {
                  type: 'object',
                  properties: { timeout: { type: 'integer' } },
                },
              },
            ],
          },
          reason: 'initial',
        });
        session.append(
          'assistant/message',
          {
            turn,
            step,
            stream: [],
            message: createAssistantMessage({
              source,
              content: [{ type: 'text', text: marker }],
            }),
          },
          { surfaceOp: 'append' },
        );
        const childId = SessionId(randomUUID());
        session.append('subagent/catalog', {
          version: 0,
          childId,
          childCreatedAt: turn,
          mode: 'one-shot',
          label: marker,
        });
        const callId = ToolCallId(randomUUID());
        session.append('tool/call', {
          turn,
          step,
          callId,
          name: 'ask_user_question',
          arguments: JSON.stringify({
            questions: [
              {
                id: '1',
                question: marker,
                options: [{ label: marker + ' option' }],
              },
            ],
          }),
        });
        const nativeAppend = session.append.bind(session) as unknown as (
          type:
            | 'job/registered'
            | 'job/settled'
            | 'deliverables/presented'
            | 'approval/asked',
          data: unknown,
        ) => SessionEvent;
        const registered = {
          jobId: randomUUID(),
          owner: id,
          kind: 'fixture',
          label: marker + ' job',
          startedAt: 1,
          toolCall: { callId, rootCallId: callId },
        };
        const jobStart = nativeAppend('job/registered', registered);
        jobs.push({ id: registered.jobId, owner: id, label: registered.label });
        if (index === 2) {
          protectedChild = childId;
          protectedCall = callId;
          const ptc = {
            rootCallId: callId,
            parentCallId: callId,
            subCallId: ToolCallId(randomUUID()),
            name: 'ask_user_question',
            arguments: {
              questions: [{ id: 'ptc', question: marker + ' PTC' }],
            },
          };
          modelEvents.push(session.append('tool/ptc-dispatch-start', ptc));
          session.append('tool/ptc-dispatch', {
            ...ptc,
            isError: false,
            content: [{ type: 'text', text: '{"pending":true}' }],
          });
          modelEvents.push(
            jobStart,
            nativeAppend('deliverables/presented', {
              turn,
              callId,
              files: [{ path: 'note.txt', description: marker }],
            }),
            nativeAppend('approval/asked', {
              id: randomUUID(),
              toolName: 'ask_user_question',
              callId,
              reason: marker,
            }),
          );
          session.append('step/end', { turn, step });
          modelEvents.push(
            nativeAppend('job/settled', {
              ...registered,
              finishedAt: 2,
              status: 'completed',
              cause: 'producer',
              producerReported: true,
            }),
          );
          const completion = createUserMessage({
            source: {
              kind: 'tool-jobs',
              form: 'notice',
              summary: registered.label,
            } as unknown as UserMessage['source'],
            content: [
              {
                type: 'text',
                text:
                  'background job ' +
                  registered.jobId +
                  ' (' +
                  registered.label +
                  ') finished',
              },
            ],
          });
          modelEvents.push(
            session.append('agent/inbox/spliced', {
              target: 'next-step',
              start: 0,
              removedCount: 0,
              inserted: [completion],
            }),
            session.append('user/message', completion, { surfaceOp: 'append' }),
          );
        } else {
          session.append('step/end', { turn, step });
        }
        if (index === 2) {
          const repeat = {
            agent: { session } as Agent,
            name: 'ask_user_question',
            arguments: { questions: marker },
            signal,
          } as ToolDispatchExecution;
          for (let repetition = 1; repetition <= 12; repetition++) {
            const result = await ctx.waterfall(
              'tools/post-execute',
              repeat,
              { isError: false, content: [], value: null },
              async () => ({ kind: 'accept' as const }),
            );
            if (![5, 8, 12].includes(repetition)) continue;
            const reminder = result.additionalContexts?.[0];
            if (!reminder)
              throw Error(
                'The native repeat guard did not produce its detailed notice',
              );
            expect(JSON.stringify(reminder)).toContain(marker);
            const target = repetition === 8 ? 'next-turn' : 'next-step';
            modelEvents.push(
              session.append('agent/inbox/spliced', {
                target,
                start: 0,
                removedCount: 0,
                inserted: [reminder],
              }),
            );
            if (repetition !== 8) {
              session.append('agent/inbox/spliced', {
                target,
                start: 0,
                removedCount: 1,
                inserted: [],
              });
              if (repetition === 5)
                modelEvents.push(
                  session.append('user/message', reminder, {
                    surfaceOp: 'append',
                  }),
                );
            }
          }
        }
        session.append('turn/end', { turn, reason: { kind: 'completed' } });
      }
      if (!protectedChild || !protectedCall)
        throw Error('Missing the protected tool call');
      modelEvents.push(
        session.append(
          'user/message',
          createUserMessage({
            source: {
              kind: 'user-question-reply',
              callId: protectedCall,
              outcome: 'answered',
            },
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  answers: [
                    { id: '1', selected: [], custom: restricted + ' reply' },
                  ],
                }),
              },
            ],
          }),
          { surfaceOp: 'append' },
        ),
      );
      const modelDisclosure = history.relay(session);
      const legalLater = 'ordinary latest response and reused question';
      session.append('turn/start', { turn: 4 });
      const first = session.append('step/start', { turn: 4, step: 1 });
      history.record(
        id,
        { teamGrantEpoch: grant, teamHistoryReturns: [historyReturn] },
        'assistant',
        { id: randomUUID(), cursor: first.seq },
      );
      const response = (text: string) =>
        createAssistantMessage({
          source,
          content: [{ type: 'text', text }],
        });
      session.append(
        'assistant/message',
        {
          turn: 4,
          step: 1,
          message: response(restricted),
          stream: [],
        },
        { surfaceOp: 'append' },
      );
      session.append('step/end', { turn: 4, step: 1 });
      session.append('step/start', { turn: 4, step: 2 });
      session.append(
        'assistant/message',
        {
          turn: 4,
          step: 2,
          message: response(legalLater),
          stream: [],
        },
        { surfaceOp: 'append' },
      );
      session.append('tool/call', {
        turn: 4,
        step: 2,
        callId: protectedCall,
        name: 'ask_user_question',
        arguments: JSON.stringify({
          questions: [{ id: '2', question: legalLater }],
        }),
      });
      session.append('step/end', { turn: 4, step: 2 });
      session.append('turn/end', { turn: 4, reason: { kind: 'completed' } });
      const relay = createUserMessage({
        source: {
          kind: 'agent-message',
          form: 'relay',
          senderSessionId: protectedChild,
        },
        content: [{ type: 'text', text: restricted + ' relay' }],
      });
      const queued = session.append('agent/inbox/spliced', {
        target: 'next-turn',
        start: 0,
        removedCount: 0,
        inserted: [tell(ordinary + ' inbox'), relay],
      });
      modelEvents.push(queued);
      appendPluginRecord(session, accountHistoryRecord, {
        phase: 'relay',
        anchor: queued.seq,
        messageId: relay.id,
        claims: { teamEpoch: grant, teamReturns: [historyReturn] },
        modelDisclosure: null,
      });
      modelEvents.push(
        session.append('user/message', relay, { surfaceOp: 'append' }),
      );
      const child = await createFixtureSession(ctx, protectedChild, {
        meta: { parentSession: id, origin: 'subagent' },
      });
      const initial = tell(restricted + ' child prompt');
      child.append('subagent/descriptor', {
        version: 3,
        mode: 'one-shot',
        provider: 'spawn',
        label: restricted,
      });
      const received = child.append('agent/inbox/spliced', {
        target: 'next-turn',
        start: 0,
        removedCount: 0,
        inserted: [initial],
      });
      expect(modelDisclosure?.teamHistoryReturns).toEqual([historyReturn]);
      appendPluginRecord(child, accountHistoryRecord, {
        phase: 'relay',
        anchor: received.seq,
        messageId: initial.id,
        claims: { subagentEpoch: randomUUID() },
        modelDisclosure,
      });
      child.append('user/message', initial, { surfaceOp: 'append' });
      const childPage = {
        records: child
          .snapshotEvents()
          .map((event) => ({ type: 'event', event })),
      };
      const childProof = await history.read(protectedChild, childPage, signal);
      if (!childProof) throw Error('Child journal lost the forwarding proof');
      expect(childProof.records).toHaveLength(3);
      expect(
        JSON.stringify(
          projectDEntryModelHistory(
            childPage,
            childProof,
            childProof.proofs.map(() => false),
          ),
        ),
      ).not.toContain(restricted);
      const relayFile = await seedHistoryFile(f, leadPrompt.id);
      const relayFileProofId = relayFile.fileProof;
      const fileSender = await createFixtureSession(
        ctx,
        SessionId(randomUUID()),
        {},
      );
      fileSender.append('turn/start', { turn: 1 });
      const fileStep = fileSender.append('step/start', { turn: 1, step: 1 });
      history.record(
        fileSender.id,
        { returnFileProofIds: [relayFileProofId] },
        'assistant',
        { id: randomUUID(), cursor: fileStep.seq },
      );
      const fileChild = await createFixtureSession(
        ctx,
        SessionId(randomUUID()),
        {
          meta: { parentSession: fileSender.id, origin: 'subagent' },
        },
      );
      const filePrompt = tell('forwarded file-only text');
      const splice = fileChild.append('agent/inbox/spliced', {
        target: 'next-turn',
        start: 0,
        removedCount: 0,
        inserted: [filePrompt],
      });
      const fileProof = history.relay(fileSender);
      expect(fileProof).toMatchObject({
        returnFileProofIds: [relayFileProofId],
      });
      expect(fileProof).not.toHaveProperty('teamGrantEpoch');
      appendPluginRecord(fileChild, accountHistoryRecord, {
        phase: 'relay',
        anchor: splice.seq,
        messageId: filePrompt.id,
        claims: { subagentEpoch: randomUUID() },
        modelDisclosure: fileProof,
      });
      fileChild.append('user/message', filePrompt, { surfaceOp: 'append' });
      const inherited = readSkillHistory(
        fileChild.snapshotEvents(),
        fileChild.id,
        fileChild.inheritedEventCount,
      );
      const request: GenerateOptions = { ...source, messages: [filePrompt] };
      const pin = returnFileHistoryPrefix + relayFileProofId;
      const childBinding = await isolated.db.begin((tx) =>
        pinDEntryEmployeeSession(tx, {
          ...f.a,
          nativeSessionId: fileChild.id,
          parentNativeSessionId: id,
        }),
      );
      const { returnFileProofIds: activeFiles } = await isolated.db.begin(
        (tx) =>
          readAccountGuestSession(
            {
              session: childBinding,
              request: {
                id: fileChild.id,
                returnFileProofIds: [relayFileProofId],
              },
              requestId: randomUUID(),
              signal,
            },
            tx,
          ),
      );
      expect(activeFiles).toEqual([relayFileProofId]);
      const projected = projectSkillHistory(
        request,
        inherited,
        new Set(activeFiles?.map((file) => returnFileHistoryPrefix + file)),
        undefined,
      );
      expect(projected.sources).toContain(pin);
      fileChild.append('turn/start', { turn: 1 });
      const outputStep = fileChild.append('step/start', { turn: 1, step: 1 });
      history.record(
        fileChild.id,
        {
          returnFileProofIds: [...projected.sources].map((source) =>
            source.slice(returnFileHistoryPrefix.length),
          ),
        },
        'assistant',
        { id: randomUUID(), cursor: outputStep.seq },
      );
      const output = fileChild.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          stream: [],
          message: response('forwarded file-only text'),
        },
        { surfaceOp: 'append' },
      );
      const childReply = { type: 'event', event: output };
      const replyProof = await history.read(fileChild.id, childReply, signal);
      if (!replyProof)
        throw Error(
          'No proof for the child output that consumed a returned file',
        );
      expect(replyProof.proofs[replyProof.frame!]?.returnFileProofIds).toEqual([
        relayFileProofId,
      ]);
      await isolated.db`delete from allrice_file_references where object_id=${relayFile.file}`;
      const visibilityFor = (disclosure: DEntryModelDisclosure) =>
        isolated.db.begin(async (tx) => {
          const deadline = await modelSelection.readDEntryLoginDispatchDeadline(
            tx,
            f.context,
          );
          const verdict = await lockDEntryModelDisclosure(
            tx,
            f.initial,
            f.context.sessionId!,
            {
              nativeSessionId: id,
              workspaceId: f.a.workspaceId,
              threadId: f.a.threadId,
              employeeInstanceId: f.a.employeeInstanceId,
            },
            disclosure,
            signal,
            deadline,
          );
          return verdict();
        });
      const visible = await visibilityFor(replyProof);
      expect(
        JSON.stringify(
          projectDEntryModelHistory(childReply, replyProof, visible),
        ),
      ).not.toContain('forwarded file-only text');
      expect(
        projectSkillHistory(request, inherited, new Set(), undefined).request
          .messages,
      ).toEqual([]);
      for (const legacyStamp of [true, false]) {
        const legacyChild = await createFixtureSession(
          ctx,
          SessionId(randomUUID()),
          {
            meta: { parentSession: fileSender.id, origin: 'subagent' },
          },
        );
        const legacyPrompt = tell('relay without a durable source witness');
        const legacyOutput = 'legacy relay derived output';
        const newOutput = 'ordinary after dropping the legacy relay';
        const revision = 'sha256:' + 'a'.repeat(64);
        const authorizedSkill = skillHistorySource('live', revision, 'model');
        const catalog = createUserMessage({
          source: {
            kind: 'skill-catalog',
            form: 'catalog',
            entries: [{ name: 'live', description: 'Authorized Skill' }],
            ...{ allriceCatalogRevisions: [revision] },
          },
          content: [
            {
              type: 'text',
              text: '<available_skills>\n- `live`: Authorized Skill\n</available_skills>',
            },
          ],
        });
        legacyChild.append('subagent/descriptor', {
          version: 3,
          mode: 'one-shot',
          provider: 'spawn',
          label: restricted,
        });
        const legacySplice = legacyChild.append('agent/inbox/spliced', {
          target: 'next-turn',
          start: 0,
          removedCount: 0,
          inserted: [legacyPrompt],
        });
        if (legacyStamp)
          appendPluginRecord(legacyChild, accountHistoryRecord, {
            phase: 'relay',
            anchor: legacySplice.seq,
            messageId: legacyPrompt.id,
            claims: { subagentEpoch: randomUUID(), teamEpoch: grant },
          });
        legacyChild.append('turn/start', { turn: 1 });
        const step = legacyChild.append('step/start', { turn: 1, step: 1 });
        legacyChild.append('user/message', legacyPrompt, {
          surfaceOp: 'append',
        });
        legacyChild.append('user/message', catalog, { surfaceOp: 'append' });
        appendPluginRecord(legacyChild, skillHistoryRecord, {
          version: 1,
          phase: 'assistant',
          anchor: step.seq,
          sources: [authorizedSkill],
        });
        appendPluginRecord(legacyChild, 'plugin:allrice/model-disclosure', {
          kind: 'assistant',
          anchor: step.seq,
          attemptId: randomUUID(),
          startedAfterSeq: step.seq,
          proof: {
            teamGrantEpoch: grant,
            teamHistorySubjects: [f.c!.employeeInstanceId],
          },
        });
        const say = (text: string, turn: number) =>
          legacyChild.append(
            'assistant/message',
            { turn, step: 1, stream: [], message: response(text) },
            { surfaceOp: 'append' },
          );
        say(legacyOutput, 1);
        legacyChild.append('step/end', { turn: 1, step: 1 });
        legacyChild.append('turn/end', {
          turn: 1,
          reason: { kind: 'completed' },
        });
        legacyChild.append('turn/start', { turn: 2 });
        legacyChild.append('step/start', { turn: 2, step: 1 });
        const human = tell('Independent human prompt');
        legacyChild.append('user/message', human, { surfaceOp: 'append' });
        const endpoint = 'http://model-fixture.invalid/v1/stream';
        const adapter = new GatewayLlmAdapter(endpoint, undefined, {
          ...source,
          async prepareSkillHistory(request) {
            return projectSkillHistory(
              request,
              readSkillHistory(
                legacyChild.snapshotEvents(),
                legacyChild.id,
                legacyChild.inheritedEventCount,
              ),
              new Set([authorizedSkill]),
              (receipt) =>
                appendPluginRecord(legacyChild, skillHistoryRecord, receipt),
            );
          },
          async resolveCallReference(selection) {
            expect(selection.returnFileProofIds).toBeUndefined();
            return { managedSelection: 'fixture', release() {} };
          },
        });
        const transport = vi
          .spyOn(globalThis, 'fetch')
          .mockImplementation(async (url, init) => {
            expect(url).toBe(endpoint);
            const body = JSON.parse(String(init?.body));
            const echoed = JSON.stringify(body.messages).includes(legacyOutput)
              ? legacyOutput
              : newOutput;
            return new Response(
              [
                JSON.stringify({ type: 'text-delta', index: 0, text: echoed }),
                JSON.stringify({ type: 'finish', reason: { kind: 'stop' } }),
                '',
              ].join('\n'),
            );
          });
        let answer = '';
        try {
          const messages = [...legacyChild.surface.nodes].flatMap((seq) => {
            const message = legacyChild.deriveEventMessage(
              legacyChild.eventAt(seq)!,
            );
            return message ? [message] : [];
          });
          for await (const chunk of adapter.stream({
            ...source,
            sessionId: legacyChild.id,
            messages,
            signal,
          }))
            if (chunk.type === 'text-delta') answer += chunk.text;
          expect(transport).toHaveBeenCalledTimes(1);
          expect(
            JSON.parse(String(transport.mock.calls[0]![1]?.body)).messages,
          ).toEqual([catalog, human]);
        } finally {
          transport.mockRestore();
        }
        const callId = ToolCallId(randomUUID());
        const name = 'ordinary_lookup';
        const args = '{"query":"Ordinary request"}';
        legacyChild.append(
          'assistant/message',
          {
            turn: 2,
            step: 1,
            stream: [],
            message: createAssistantMessage({
              source,
              content: [
                { type: 'text', text: answer },
                { type: 'tool-call', id: callId, name, arguments: args },
              ],
            }),
          },
          { surfaceOp: 'append' },
        );
        const legalCall = legacyChild.append('tool/call', {
          turn: 2,
          step: 1,
          callId,
          name,
          arguments: args,
        });
        const legalResult = legacyChild.append(
          'tool/result',
          {
            turn: 2,
            step: 1,
            message: createToolResultMessage({
              callId,
              isError: false,
              content: [{ type: 'text', text: 'Ordinary lookup result' }],
            }),
          },
          { surfaceOp: 'append', sourceEventSeqs: [legalCall.seq] },
        );
        expect(history.relay(legacyChild)).toBeUndefined();
        legacyChild.append('step/end', { turn: 2, step: 1 });
        legacyChild.append('turn/end', {
          turn: 2,
          reason: { kind: 'completed' },
        });
        const legacySnapshot = {
          type: 'snapshot',
          cursor: legacyChild.seq - 1,
          records: legacyChild
            .snapshotEvents()
            .map((event) => ({ type: 'event', event })),
          projections: ctx.sessionProjections.snapshot(legacyChild),
        };
        const legacyProof = await history.read(
          legacyChild.id,
          legacySnapshot,
          signal,
        );
        if (!legacyProof) throw Error('Missing retained relay provenance');
        const projectedFrame = projectDEntryModelHistory(
          legacySnapshot,
          legacyProof,
          legacyProof.proofs.map(({ unconfirmed }) => !unconfirmed),
        ) as typeof legacySnapshot;
        const projected = JSON.stringify(projectedFrame);
        expect(projected).not.toContain(legacyOutput);
        expect(projected).not.toContain(
          'relay without a durable source witness',
        );
        expect(projected).toContain(newOutput);
        expect(projectedFrame.records).toEqual(
          expect.arrayContaining([
            { type: 'event', event: legalCall },
            { type: 'event', event: legalResult },
          ]),
        );
        const { turnOutline } = z
          .object({ turnOutline: z.json() })
          .parse(projectedFrame.projections.values);
        expect(JSON.stringify(turnOutline)).toContain(newOutput);
      }
      const snapshotValues = ctx.sessionProjections.snapshot(session);
      const projections = {
        asOfSeq: snapshotValues.asOfSeq,
        values: z.record(z.string(), z.json()).parse(snapshotValues.values),
      };
      const root = projectAccountCatalog(
        '$events',
        {
          type: 'emit',
          event: 'api-session/added',
          args: [
            {
              ...principalSessionSummary(id),
              projections: { kind: 'sequenced', ...projections },
            },
          ],
        },
        {
          roots: [
            {
              ...f.a,
              nativeSessionId: id,
              personId: f.initial.personId,
              vmId: f.initial.vmId,
            },
          ],
        },
      );
      expect(JSON.stringify(root)).not.toContain(restricted);
      expect(JSON.stringify(root)).toContain(id);
      for (const key of keys)
        expect(JSON.stringify(projections.values[key])).toContain(restricted);
      const { records } = NativeSession.methods['session/events'].result
        .create()
        .parse({
          records: session
            .snapshotEvents()
            .map((event) => ({ type: 'event', event })),
          hasMore: false,
        });
      const baseline = { records, projections };
      async function* changes() {
        for (const key of keys)
          yield {
            type: 'projection',
            sessionId: id,
            key,
            seq: projections.asOfSeq,
            value: projections.values[key],
          };
        yield {
          type: 'projection',
          sessionId: id,
          key: 'title',
          seq: projections.asOfSeq + 1,
          value: 'Native control remains live',
        };
      }
      inFlight = followModelInWorkbench(f, changes, signal, browser, {
        control: true,
        nativeClaim: { baseline },
        observe: read,
        async finalGate(frame, disclosure, active) {
          const payload = JSON.parse(frame).value;
          if (payload?.type !== 'projection' || !frame.includes(restricted))
            return;
          expect(frame).toContain(restricted);
          expect(disclosure?.projections?.length).toBeGreaterThan(0);
          entered.resolve();
          await waitForPromptFact(release.promise, active);
        },
      });
      await Promise.race([
        entered.promise,
        inFlight.then(() => {
          throw Error(
            'The real native control feed skipped the Web write gate',
          );
        }),
      ]);
      await isolated.db`update allrice_memberships set active=false
        where organization_id=${f.initial.organizationId} and user_id=${f.initial.personId}
          and workspace_id=${f.b.workspaceId}`;
      release.resolve();
      await inFlight;
      expect(browser.join('')).not.toContain(restricted);
      expect(browser.join('')).toContain(ordinary);
      expect(browser.join('')).toContain(retained);
      expect(browser.join('')).toContain(legalLater);
      const controls: SessionControlFrame[] = browser.flatMap((frame) => {
        const item = JSON.parse(frame);
        return item.type === 'item' && item.streamId === modelGateStreamId
          ? [item.value]
          : [];
      });
      expect(controls.filter(({ type }) => type === 'baseline')).toHaveLength(
        1,
      );
      expect(controls[0]).toMatchObject({ type: 'baseline' });
      expect(
        controls.map((item) => item.type === 'projection' && item.key),
      ).toEqual(expect.arrayContaining([...keys]));
      const jobFrame = { type: 'rows', jobs };
      const jobDisclosure = await read(jobFrame, signal);
      if (!jobDisclosure) throw Error('Missing the live job source proof');
      let publishedJobs: unknown;
      await publishDEntryAccountOutput(
        {
          organizationId: f.initial.organizationId,
          personId: f.initial.personId,
          workspaceId: f.a.workspaceId,
          loginSessionId: f.context.sessionId!,
          owner: {
            vmId: f.initial.vmId,
            instanceId: f.initial.instanceId,
            leaseEpoch: f.initial.leaseEpoch,
            generation: f.initial.generation,
            accountId: randomUUID(),
            jobId: f.jobId,
          },
          sources: [
            {
              nativeSessionId: id,
              threadId: f.a.threadId,
              employeeInstanceId: f.a.employeeInstanceId,
            },
          ],
          modelDisclosure: jobDisclosure,
        },
        f.login.token,
        signal,
        (visibility) => {
          publishedJobs = projectDEntryModelHistory(
            jobFrame,
            jobDisclosure,
            visibility!,
          );
        },
        isolated.db,
      );
      expect(publishedJobs).toEqual({ type: 'rows', jobs: jobs.slice(0, 2) });
      const restored: string[] = [];
      const directory: string[] = [];
      const http: string[] = [];
      await followModelInWorkbench(f, async function* () {}, signal, restored, {
        nativeClaim: { baseline },
        observe: read,
        catalogReplies: directory,
        projectionReplies: http,
      });
      for (const bytes of [...restored, ...directory, ...http])
        expect(bytes).not.toContain(restricted);
      expect(directory).toHaveLength(1);
      expect(http).toHaveLength(1);
      for (const bytes of [restored.join(''), http[0]!]) {
        expect(bytes).toContain(ordinary);
        expect(bytes).toContain(retained);
        expect(bytes).toContain(legalLater);
      }
      const snapshot = restored
        .map((frame) => JSON.parse(frame).value)
        .find((value) => value?.type === 'snapshot');
      const { ProjectionValueStore } = await import(
        new URL(
          'types/client/sessions/projection-store.js',
          pathToFileURL(
            require.resolve('@deepseek-ai/dsh-api-session-controller'),
          ),
        ).href
      );
      const { createSessionControlStream } = (await import(
        new URL(
          'types/client/transport.js',
          pathToFileURL(
            require.resolve('@deepseek-ai/dsh-api-session-controller'),
          ),
        ).href
      )) as {
        createSessionControlStream: typeof createNativeSessionControlStream;
      };
      for (const followFirst of [false, true]) {
        const store = new ProjectionValueStore();
        if (followFirst) store.seed(snapshot.projections);
        const failures: unknown[] = [];
        const accepted: SessionControlFrame[] = [];
        const drained = deferred();
        const client = createSessionControlStream(
          {
            $stream: () => ({
              async *[Symbol.asyncIterator]() {
                for (const value of controls)
                  yield { generation: 1, value, accept() {} };
                drained.resolve();
              },
              async dispose() {},
            }),
          } as unknown as Parameters<typeof createSessionControlStream>[0],
          {
            accept(frame) {
              accepted.push(frame);
              if (frame.type === 'baseline') {
                expect(frame.value.projections[id]).toBeDefined();
                store.seed(frame.value.projections[id]!);
              } else store.apply(frame.key, frame.value, frame.seq);
            },
            failed(error) {
              failures.push(error);
              drained.resolve();
            },
          },
        );
        try {
          client.start();
          await waitForPromptFact(drained.promise, signal);
        } finally {
          await client.dispose();
        }
        expect(failures).toEqual([]);
        expect(accepted).toEqual(controls);
        if (!followFirst) store.seed(snapshot.projections);
        expect(store.get('title')).toBe('Native control remains live');
        expect(JSON.stringify(store.values())).not.toContain(restricted);
        expect(JSON.stringify(store.get('turnOutline'))).toContain(legalLater);
        expect(JSON.stringify(store.get('userQuestions'))).toContain(
          legalLater,
        );
        expect(JSON.stringify(store.get('subagentCatalog'))).toContain(
          retained,
        );
      }
      for (const { seq } of modelEvents)
        expect(
          snapshot.records.find(
            ({ event }: { event: SessionEvent }) => event.seq === seq,
          )?.event,
        ).toMatchObject({
          type: 'plugin:allrice/history-unavailable',
          data: null,
        });
      const reusedQuestion = ToolCallId('forked-question');
      function settleQuestion(
        target: typeof session,
        turn: number,
        marker: string,
        protect: boolean,
        malformed = false,
      ) {
        target.append('turn/start', { turn });
        const step = target.append('step/start', { turn, step: 1 });
        if (protect)
          history.record(
            target.id,
            { returnFileProofIds: [relayFileProofId] },
            'assistant',
            { id: randomUUID(), cursor: step.seq },
          );
        target.append('request/header', {
          header: {
            config: source,
            tools: [
              {
                name: 'ask_user_question',
                description: 'Timed user question',
                parameters: {
                  type: 'object',
                  properties: { timeout: { type: 'integer' } },
                },
              },
            ],
          },
          reason: 'initial',
        });
        target.append(
          'assistant/message',
          {
            turn,
            step: 1,
            stream: [],
            message: response(marker),
          },
          { surfaceOp: 'append' },
        );
        const call = target.append('tool/call', {
          turn,
          step: 1,
          name: 'ask_user_question',
          callId: reusedQuestion,
          arguments: JSON.stringify({
            questions: [{ id: 'prompt', question: marker }],
          }),
        });
        target.append(
          'tool/result',
          {
            turn,
            step: 1,
            message: createToolResultMessage({
              callId: reusedQuestion,
              isError: false,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    answers: [
                      {
                        id: 'prompt',
                        selected: [],
                        custom: marker,
                        ...(malformed && { extraAnswerField: true }),
                      },
                    ],
                  }),
                },
              ],
            }),
          },
          { surfaceOp: 'append', sourceEventSeqs: [call.seq] },
        );
        target.append('step/end', { turn, step: 1 });
        target.append('turn/end', { turn, reason: { kind: 'completed' } });
      }
      for (const localRestricted of [true, false]) {
        const prefix = await createFixtureSession(
          ctx,
          SessionId(randomUUID()),
          {},
        );
        settleQuestion(prefix, 1, 'Inherited settled answer', !localRestricted);
        const fork = ctx.sessions.fork(
          prefix,
          undefined,
          SessionId(randomUUID()),
        );
        settleQuestion(
          fork,
          2,
          'Malformed answer ignored by DSH',
          !localRestricted,
          true,
        );
        const ownAnswer = localRestricted
          ? 'Withdrawn fork answer'
          : 'Legal fork answer';
        settleQuestion(fork, 3, ownAnswer, localRestricted);
        const projected = ctx.sessionProjections.snapshot(fork);
        expect(projected.values.userQuestions).toMatchObject({
          active: [],
          settled: [
            { callId: reusedQuestion, answers: [{ custom: ownAnswer }] },
          ],
        });
        expect(projected.values.userQuestions?.settled).toHaveLength(1);
        const frame = {
          type: 'projection',
          seq: projected.asOfSeq,
          key: 'userQuestions',
          value: projected.values.userQuestions,
        };
        const proof = await history.read(fork.id, frame, signal);
        const result = proof
          ? projectDEntryModelHistory(frame, proof, await visibilityFor(proof))
          : frame;
        expect(result).toMatchObject({
          value: {
            active: [],
            settled: localRestricted
              ? []
              : [
                  {
                    callId: reusedQuestion,
                    answers: [{ custom: ownAnswer }],
                  },
                ],
          },
        });
        expect((result as typeof frame).value?.settled).toHaveLength(
          localRestricted ? 0 : 1,
        );
      }
    } finally {
      release.resolve();
      await Promise.allSettled([inFlight]);
      await ctx.fiber.dispose();
    }
  }, 60_000);

  function claimNativeInbox(
    agent: Agent,
    target: 'next-turn' | 'next-step',
    turn: number,
  ) {
    // Drive the native AgentLoop inbox at its actual claim boundary while the
    // fixture controls when each model step begins.
    return (
      agent.inbox as Agent['inbox'] & {
        claim(target: 'next-turn' | 'next-step', turn: number): UserMessage[];
      }
    ).claim(target, turn);
  }

  it('clips native PTC repeat notices at the write gate while retaining a later ordinary same-tool notice', async (test) => {
    const f = await setup({ crossWorkspaceColleague: true });
    await openModelGate(test);
    const { signal } = test;
    const { leadPrompt } = await seedHistoricalTeamReturn(f, signal);
    const { fileProof, file } = await seedHistoryFile(f, leadPrompt.id);
    const id = SessionId(f.a.nativeSessionId);
    const ctx = new Context();
    const restricted = 'Restricted PTC lookup argument';
    const ordinary = 'Ordinary reused lookup argument';
    const text = (value: string) => [{ type: 'text' as const, text: value }];
    const source = { provider: 'deepseek', model: 'fixture' };
    const entered = deferred();
    const release = deferred();
    let inFlight: Promise<void> | undefined;
    try {
      await ctx.plugin(AgentRegistry);
      await ctx.plugin(SessionStore);
      await ctx.plugin(SessionProjectionRegistry);
      await ctx.plugin(SystemPrompt, {});
      await ctx.plugin(ToolRuntime, {});
      await ctx.plugin(LlmRuntime);
      await ctx.plugin(AgentLoop, {});
      await ctx.plugin(RepeatToolReminder, {
        include: ['lookup'],
        thresholds: [3, 5, 8, 12],
      });
      ctx.provide('workingDirectory', {
        ensure: async () => f.a.cwd,
      } as unknown as Context['workingDirectory']);
      const runtime = {
        language: 'typescript',
        async release() {},
        resolve: (request: unknown) => request,
        async run(spec: Parameters<Context['ptcRuntime']['run']>[0]) {
          const lookup = spec.bindings?.[0]?.functions.lookup;
          if (!lookup) throw Error('Missing native PTC dispatch binding');
          for (let i = 0; i < 12; i++) await lookup({ query: restricted });
          return { logs: [], value: 'Fixture finished' };
        },
      };
      ctx.provide('ptcRuntime', runtime as unknown as Context['ptcRuntime']);
      ctx.tools.register(
        defineTool({
          name: 'lookup',
          description: 'Look up a fixture input',
          parameters: { query: { type: 'string', required: true } },
          output: {
            schema: { type: 'string' },
            render: (_exec, value) => text(value),
          },
          async execute() {
            return 'Fixture response';
          },
        }),
      );
      const handle = await ctx.agents.create({ sessionId: id });
      const agent = handle.agent;
      const session = agent.session;
      const history = installModelDisclosureHistory(ctx, z, {
        appendPluginRecord,
        pluginRecordOf,
      });
      function say(step: number) {
        session.append(
          'assistant/message',
          {
            turn: 1,
            step,
            stream: [],
            message: createAssistantMessage({
              source,
              content: text('Lookup'),
            }),
          },
          { surfaceOp: 'append' },
        );
      }
      async function execute(
        step: number,
        name: string,
        args: Record<string, string>,
      ) {
        const callId = ToolCallId(randomUUID());
        const call = session.append('tool/call', {
          turn: 1,
          step,
          callId,
          name,
          arguments: JSON.stringify(args),
        });
        const result = await executeNativeTool(ctx.tools, {
          name,
          arguments: args,
          callId,
          agent,
          signal,
        });
        expect(result.isError, JSON.stringify(result.error)).toBe(false);
        session.append(
          'tool/result',
          {
            turn: 1,
            step,
            message: createToolResultMessage({
              callId,
              isError: false,
              content: result.content,
            }),
          },
          { surfaceOp: 'append', sourceEventSeqs: [call.seq] },
        );
        return result.additionalContexts ?? [];
      }
      session.append('turn/start', { turn: 1 });
      session.append('step/start', { turn: 1, step: 1 });
      say(1);
      for (let i = 0; i < 5; i++)
        await execute(1, 'lookup', { query: 'Earlier ordinary argument' });
      expect(
        session
          .snapshotEvents()
          .some(
            (event) =>
              pluginRecordOf(event)?.type ===
              'plugin:allrice/repeat-reminder-source',
          ),
      ).toBe(false);
      session.append('step/end', { turn: 1, step: 1 });
      const restorePresentation = agent.ctx.tools.presentAs('ptc');
      const protectedStep = session.append('step/start', { turn: 1, step: 2 });
      history.record(id, { returnFileProofIds: [fileProof] }, 'assistant', {
        id: randomUUID(),
        cursor: protectedStep.seq,
      });
      say(2);
      const notices = await execute(2, 'run_code', {
        code: 'fixture',
        description: 'fixture',
      });
      expect(
        session
          .snapshotEvents()
          .filter(({ type }) => type === 'tool/ptc-dispatch'),
      ).toHaveLength(12);
      const detailed = notices.filter((notice) =>
        JSON.stringify(notice).includes(restricted),
      );
      expect(detailed).toHaveLength(3);
      expect(
        session
          .snapshotEvents()
          .filter(
            (event) =>
              pluginRecordOf(event)?.type ===
              'plugin:allrice/repeat-reminder-source',
          ),
      ).toHaveLength(notices.length);
      agent.inbox.splice('next-step', 0, 0, [detailed[0]!]);
      for (const message of claimNativeInbox(agent, 'next-step', 1))
        session.append('user/message', message, { surfaceOp: 'append' });
      agent.inbox.splice('next-turn', 0, 0, [detailed[1]!]);
      agent.inbox.splice('next-turn', 0, 1, []);
      agent.inbox.splice('next-step', 0, 0, [detailed[2]!]);
      session.append('step/end', { turn: 1, step: 2 });
      await restorePresentation();
      session.append('step/start', { turn: 1, step: 3 });
      say(3);
      for (let i = 0; i < 5; i++) {
        const extra = await execute(3, 'lookup', { query: ordinary });
        if (extra.length) agent.inbox.splice('next-step', 0, 0, extra);
      }
      session.append('step/end', { turn: 1, step: 3 });
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
      const snapshot = ctx.sessionProjections.snapshot(session);
      const projections = {
        asOfSeq: snapshot.asOfSeq,
        values: z.record(z.string(), z.json()).parse(snapshot.values),
      };
      const { records } = NativeSession.methods['session/events'].result
        .create()
        .parse({
          records: session
            .snapshotEvents()
            .map((event) => ({ type: 'event', event })),
          hasMore: false,
        });
      const read = (
        frame: unknown,
        active: AbortSignal,
        cursor?: DEntryModelFollowCursor,
      ) => history.read(id, frame, active, cursor);
      expect(JSON.stringify(projections.values.inbox)).toContain(restricted);
      expect(JSON.stringify(projections.values.inbox)).toContain(ordinary);
      const wire: string[] = [];
      inFlight = followModelInWorkbench(
        f,
        async function* () {},
        signal,
        wire,
        {
          nativeClaim: { baseline: { records, projections } },
          observe: read,
          async finalGate(frame, disclosure, active) {
            if (JSON.parse(frame).value?.type !== 'snapshot') return;
            expect(frame).toContain(restricted);
            expect(
              disclosure?.projections?.some(([[key]]) => key === 'inbox'),
            ).toBe(true);
            entered.resolve();
            await waitForPromptFact(release.promise, active);
          },
        },
      );
      await Promise.race([
        entered.promise,
        inFlight.then(() => {
          throw Error('The native PTC snapshot missed the final write gate');
        }),
      ]);
      await isolated.db`delete from allrice_file_references where object_id=${file}`;
      release.resolve();
      await inFlight;
      expect(wire.join('')).not.toContain(restricted);
      expect(wire.join('')).toContain(ordinary);
      const control: string[] = [];
      await followModelInWorkbench(f, async function* () {}, signal, control, {
        control: true,
        nativeClaim: { baseline: { records, projections } },
        observe: read,
      });
      expect(control.join('')).not.toContain(restricted);
      expect(control.join('')).toContain(ordinary);
      await handle.dispose();
    } finally {
      release.resolve();
      await Promise.allSettled([inFlight]);
      await ctx.fiber.dispose();
    }
  }, 60_000);

  it('keeps returned-file authority on actual subagent messages consumed by the root model', async (test) => {
    const f = await setup({ crossWorkspaceColleague: true });
    await openModelGate(test);
    const signal = test.signal;
    const { leadPrompt } = await seedHistoricalTeamReturn(f, signal);
    const { fileProof, file } = await seedHistoryFile(f, leadPrompt.id);
    const id = SessionId(f.a.nativeSessionId);
    const epoch = randomUUID();
    const model = { provider: 'deepseek', model: 'fixture' };
    const privateText = 'Subagent output from a returned file';
    const ordinaryText = 'Independent ordinary user prompt';
    const text = (value: string) => [{ type: 'text' as const, text: value }];
    const ownerModule = (await import(
      new URL('../../dsh/allrice-native-web-owner.mjs', import.meta.url).href
    )) as {
      observeDelegatedInputs(ctx: Context): unknown;
      readSkillInputAdmission(
        ctx: Context,
        session: Agent['session'],
        request: GenerateOptions,
        delegations: unknown,
        signal: AbortSignal,
      ): Promise<SkillInputAdmission | undefined>;
    };
    const require = createRequire(import.meta.url);
    const { createAgentMessage, createSettlementMessage } = (await import(
      new URL(
        'types/continuation-messages.js',
        pathToFileURL(require.resolve('@deepseek-ai/dsh-subagent')),
      ).href
    )) as {
      createAgentMessage(
        agent: Agent,
        content: ReturnType<typeof text>,
      ): UserMessage;
      createSettlementMessage(
        id: SessionId,
        result: SubagentResult,
      ): UserMessage;
    };
    const ctx = new Context();
    try {
      await ctx.plugin(AgentRegistry);
      await ctx.plugin(SessionStore);
      await ctx.plugin(SessionQuery, []);
      await ctx.plugin(SessionProjectionRegistry);
      await ctx.plugin(SystemPrompt, {});
      await ctx.plugin(ToolRuntime, {});
      await ctx.plugin(LlmRuntime);
      await ctx.plugin(AgentLoop, {});
      const history = installModelDisclosureHistory(ctx, z, {
        appendPluginRecord,
        pluginRecordOf,
      });
      const authority = createAccountSubagentAuthority(ctx, async () => epoch);
      ctx.provide('allriceAccountGuestReady', {
        subagentChildEpoch: authority.childEpoch,
      });
      const delegations = ownerModule.observeDelegatedInputs(ctx);
      observeAccountTeamHistory(
        ctx,
        (session, proof) =>
          appendPluginRecord(session, accountHistoryRecord, proof),
        (recipient, sender, settlement) =>
          sender === undefined
            ? authority.initialPrompt(recipient)
            : authority.relay(recipient, sender, settlement),
        undefined,
        history.relay,
      );
      const guard = installSkillLoadGuard(
        ctx,
        () => {
          throw Error('Unexpected skill render');
        },
        (session, proof) =>
          appendPluginRecord(session, skillHistoryRecord, proof),
      );
      const parentHandle = await ctx.agents.create({ sessionId: id });
      const parent = parentHandle.agent;
      const childId = SessionId(randomUUID());
      const runId = SubagentRunId(randomUUID());
      const childHandle = await ctx.agents.create({
        sessionId: childId,
        parentAgent: parent,
        meta: { parentSession: id, origin: 'subagent' },
        setup(_ctx, agent) {
          agent.session.append('subagent/descriptor', {
            version: 3,
            mode: 'continuable',
            provider: 'spawn',
            label: 'File relay child',
          });
        },
      });
      const child = childHandle.agent;
      const childBinding = await isolated.db.begin((tx) =>
        pinDEntryEmployeeSession(tx, {
          ...f.a,
          nativeSessionId: childId,
          parentNativeSessionId: id,
        }),
      );
      const readFilePins = (
        session: DEntryEmployeeSessionBinding,
        ids: readonly string[],
      ) =>
        isolated.db.begin(async (tx) => {
          const result = await readAccountGuestSession(
            {
              session,
              request: {
                id: session.nativeSessionId,
                returnFileProofIds: [...ids],
              },
              requestId: randomUUID(),
              signal,
            },
            tx,
          );
          return result.returnFileProofIds ?? [];
        });
      function claim(agent: Agent, turn: number) {
        agent.session.append('turn/start', { turn });
        const messages = claimNativeInbox(agent, 'next-turn', turn);
        const step = agent.session.append('step/start', { turn, step: 1 });
        for (const message of messages)
          agent.session.append('user/message', message, {
            surfaceOp: 'append',
          });
        return step;
      }
      function end(agent: Agent, turn: number) {
        agent.session.append('step/end', { turn, step: 1 });
        agent.session.append('turn/end', {
          turn,
          reason: { kind: 'completed' },
        });
      }
      function reply(agent: Agent, turn: number, value: string) {
        return agent.session.append(
          'assistant/message',
          {
            turn,
            step: 1,
            stream: [],
            message: createAssistantMessage({
              source: model,
              content: text(value),
            }),
          },
          { surfaceOp: 'append' },
        );
      }
      async function prepare(
        agent: Agent,
        binding: DEntryEmployeeSessionBinding,
      ) {
        const session = agent.session;
        const request: GenerateOptions = {
          ...model,
          sessionId: session.id,
          messages: [...session.surface.nodes].flatMap((seq) => {
            const message = session.deriveEventMessage(session.eventAt(seq)!);
            return message ? [message] : [];
          }),
        };
        let admitted: SkillInputAdmission | undefined;
        const prepared = await guard.prepareHistory(
          request,
          signal,
          async () =>
            (admitted = await ownerModule.readSkillInputAdmission(
              ctx,
              session,
              request,
              delegations,
              signal,
            )),
          (ids) => readFilePins(binding, ids),
        );
        return { ...prepared, admitted };
      }
      const human = createUserMessage({
        content: text(ordinaryText),
        source: {
          kind: 'user',
          rpcId: randomUUID() as SessionRequestId,
          principal: { kind: 'allrice-d-entry', scopeId: randomUUID() },
        },
      });
      parent.inbox.splice('next-turn', 0, 0, [human]);
      const parentStep = claim(parent, 1);
      history.record(id, { returnFileProofIds: [fileProof] }, 'assistant', {
        id: randomUUID(),
        cursor: parentStep.seq,
      });
      reply(parent, 1, 'Start the child');
      await authority.execute(parent, epoch, 'subagent', async () => {
        ctx.emit('subagent/start', {
          id: childId,
          runId,
          provider: 'spawn',
          local: true,
        });
        child.inbox.splice('next-turn', 0, 0, [
          createUserMessage({
            source: { kind: 'user' },
            content: text(privateText),
          }),
        ]);
        parent.session.append('subagent/catalog', {
          version: 0,
          mode: 'continuable',
          childId,
          childCreatedAt: child.session.header.createdAt,
          label: 'File relay child',
        });
      });
      end(parent, 1);
      const childStep = claim(child, 1);
      const childRequest = await prepare(child, childBinding);
      expect(childRequest.returnFileProofIds).toEqual([fileProof]);
      history.record(childId, childRequest, 'assistant', {
        id: randomUUID(),
        cursor: childStep.seq,
      });
      reply(child, 1, privateText);
      const agentMessage = createAgentMessage(child, text(privateText));
      const settled = createSettlementMessage(childId, {
        stopReason: 'completed',
        output: text(privateText),
      });
      parent.inbox.append('next-turn', agentMessage);
      end(child, 1);
      await childHandle.dispose();
      parent.inbox.append('next-step', settled);
      ctx.emit('subagent/end', {
        id: childId,
        runId,
        provider: 'spawn',
        local: true,
        stopReason: 'completed',
        lastAssistantMessage: text(privateText),
      });
      const rootStep = claim(parent, 2);
      const permitted = await prepare(parent, f.a);
      expect(permitted.admitted?.ids).toEqual(
        new Set([agentMessage.id, settled.id]),
      );
      expect(permitted.returnFileProofIds).toEqual([fileProof]);
      expect(permitted.request.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: agentMessage.id }),
          expect.objectContaining({ id: settled.id }),
        ]),
      );
      history.record(id, permitted, 'assistant', {
        id: randomUUID(),
        cursor: rootStep.seq,
      });
      await isolated.db`delete from allrice_file_references where object_id=${file}`;
      // A provider already admitted above can still yield this buffered output.
      const output = reply(parent, 2, privateText);
      parent.session.append('step/end', { turn: 2, step: 1 });
      parent.session.append('step/start', { turn: 2, step: 2 });
      const denied = await prepare(parent, f.a);
      expect(denied.admitted?.ids).toEqual(permitted.admitted?.ids);
      expect(denied.returnFileProofIds).toEqual([]);
      expect(JSON.stringify(denied.request.messages)).not.toContain(
        privateText,
      );
      expect(JSON.stringify(denied.request.messages)).toContain(ordinaryText);
      const name = 'ordinary_lookup';
      const callId = ToolCallId(randomUUID());
      const args = '{}';
      parent.session.append(
        'assistant/message',
        {
          turn: 2,
          step: 2,
          stream: [],
          message: createAssistantMessage({
            source: model,
            content: [
              ...text(ordinaryText),
              { type: 'tool-call', id: callId, name, arguments: args },
            ],
          }),
        },
        { surfaceOp: 'append' },
      );
      const allowedCall = parent.session.append('tool/call', {
        turn: 2,
        step: 2,
        callId,
        name,
        arguments: args,
      });
      const allowedResult = parent.session.append(
        'tool/result',
        {
          turn: 2,
          step: 2,
          message: createToolResultMessage({
            callId,
            isError: false,
            content: text('Ordinary result'),
          }),
        },
        { surfaceOp: 'append', sourceEventSeqs: [allowedCall.seq] },
      );
      expect(
        await history.read(
          id,
          {
            records: [{ event: allowedCall }, { event: allowedResult }],
          },
          signal,
        ),
      ).toBeUndefined();
      expect(history.relay(parent.session)).toBeUndefined();
      const proof = await history.read(id, { event: output }, signal);
      if (!proof) throw Error('Missing root relay output publication proof');
      expect(proof.proofs[proof.frame!]?.returnFileProofIds).toEqual([
        fileProof,
      ]);
      await isolated.db.begin(async (tx) => {
        const deadline = await modelSelection.readDEntryLoginDispatchDeadline(
          tx,
          f.context,
        );
        const verdict = await lockDEntryModelDisclosure(
          tx,
          f.initial,
          f.context.sessionId!,
          {
            employeeInstanceId: f.a.employeeInstanceId,
            workspaceId: f.a.workspaceId,
            threadId: f.a.threadId,
            nativeSessionId: id,
          },
          proof,
          signal,
          deadline,
        );
        expect(verdict()).toEqual([false]);
      });
      await parentHandle.dispose();
    } finally {
      await ctx.fiber.dispose();
    }
  }, 60_000);

  it.for(['revoked', 'rotated'] as const)(
    'keeps fresh parent and child output after pure Team relay authority is %s',
    async (mode, test) => {
      const f = await setup({
        thirdEmployee: 'Queue C',
        crossWorkspaceColleague: true,
      });
      await openModelGate(test);
      const { signal } = test;
      const identity = await requireEmployeePanelsAccess(
        f.context,
        {
          workspaceId: f.a.workspaceId,
          employeeInstanceId: f.a.employeeInstanceId,
        },
        isolated.db,
      );
      const configure = (
        operation: 'install' | 'uninstall',
        revision: number,
      ) =>
        changeTeamTaskPlugin(
          f.context,
          identity,
          operation === 'install'
            ? { operation, revision, employeeIds: [f.a.employeeInstanceId] }
            : { operation, revision },
          signal,
          isolated.db,
        );
      const currentGrant = () =>
        isolated.db.begin((tx) => readTeamTaskPluginGrant(tx, f.a));
      const installed = await configure('install', 0);
      const oldEpoch = await currentGrant();
      if (!oldEpoch) throw Error('Missing initial Team epoch');
      const ctx = new Context();
      const model = { provider: 'deepseek', model: 'fixture' };
      const text = (value: string) => [{ type: 'text' as const, text: value }];
      try {
        await ctx.plugin(AgentRegistry);
        await ctx.plugin(SessionStore);
        await ctx.plugin(SessionProjectionRegistry);
        ctx.provide('tokenMeter', { estimateMessage: () => 1 });
        const pruner = new ToolResultPruner(ctx, {
          thresholdChars: 160,
          headChars: 64,
          tailChars: 25,
        });
        const oldToolText = 'Old Team tool result';
        const require = createRequire(import.meta.url);
        const web = createRequire(require.resolve('@deepseek-ai/dsh-web-app'));
        await ctx.plugin(
          await import(web.resolve('@deepseek-ai/dsh-session-turn-outline')),
        );
        const history = installModelDisclosureHistory(ctx, z, {
          appendPluginRecord,
          pluginRecordOf,
        });
        const parent = await createFixtureSession(
          ctx,
          SessionId(f.a.nativeSessionId),
          {},
        );
        const child = await createFixtureSession(ctx, SessionId(randomUUID()), {
          meta: { parentSession: parent.id, origin: 'subagent' },
        });
        const oldSelection = {
          teamGrantEpoch: oldEpoch,
          teamHistorySubjects: [f.b.employeeInstanceId],
        };
        function queueRelay(
          session: typeof parent,
          message: UserMessage,
          teamEpoch?: string,
          modelDisclosure:
            DEntryModelDisclosure['proofs'][number] | null = null,
        ) {
          const splice = session.append('agent/inbox/spliced', {
            target: 'next-turn',
            start: 0,
            removedCount: 0,
            inserted: [message],
          });
          appendPluginRecord(session, accountHistoryRecord, {
            phase: 'relay',
            anchor: splice.seq,
            messageId: message.id,
            claims: {
              subagentEpoch: randomUUID(),
              ...(teamEpoch && { teamEpoch }),
            },
            modelDisclosure,
          });
        }
        function start(
          session: typeof parent,
          turn: number,
          message: UserMessage,
        ) {
          session.append('turn/start', { turn });
          const step = session.append('step/start', { turn, step: 1 });
          session.append('user/message', message, { surfaceOp: 'append' });
          return step;
        }
        function finish(
          session: typeof parent,
          turn: number,
          value: string,
          longResult?: string,
        ) {
          const tool = longResult && {
            type: 'tool-call' as const,
            id: ToolCallId(randomUUID()),
            name: 'ordinary_tool',
            arguments: '{}',
          };
          session.append(
            'assistant/message',
            {
              turn,
              step: 1,
              stream: [],
              message: createAssistantMessage({
                source: model,
                content: tool ? [...text(value), tool] : text(value),
              }),
            },
            { surfaceOp: 'append' },
          );
          let result;
          if (tool && longResult) {
            const call = session.append('tool/call', {
              turn,
              step: 1,
              callId: tool.id,
              name: tool.name,
              arguments: tool.arguments,
            });
            result = session.append(
              'tool/result',
              {
                turn,
                step: 1,
                message: createToolResultMessage({
                  callId: tool.id,
                  isError: false,
                  content: text(longResult),
                }),
              },
              { surfaceOp: 'append', sourceEventSeqs: [call.seq] },
            );
          }
          session.append('step/end', { turn, step: 1 });
          session.append('turn/end', { turn, reason: { kind: 'completed' } });
          return result;
        }
        const settledMessage = (value: string) =>
          createUserMessage({
            source: {
              kind: 'subagent-settled',
              form: 'notice',
              summary: value,
              senderSessionId: child.id,
            },
            content: text(value),
          });
        const human = (value: string) =>
          createUserMessage({
            source: { kind: 'user', rpcId: randomUUID() as SessionRequestId },
            content: text(value),
          });
        const oldChild = createUserMessage({
          source: { kind: 'user' },
          content: text('Old child input'),
        });
        let originalTool: SessionSeq | undefined;
        for (const [session, message] of [
          [child, oldChild],
          [parent, settledMessage('Old settlement')],
        ] as const) {
          queueRelay(session, message, oldEpoch, oldSelection);
          const step = start(session, 1, message);
          history.record(session.id, oldSelection, 'assistant', {
            id: randomUUID(),
            cursor: step.seq,
          });
          const result = finish(
            session,
            1,
            'Old Team reply',
            session === child
              ? oldToolText + ' long content'.repeat(70)
              : undefined,
          );
          if (result) originalTool = result.seq;
        }
        const removed = await configure('uninstall', installed.revision);
        expect(await currentGrant()).toBeNull();
        if (mode === 'rotated') await configure('install', removed.revision);
        const epoch = await currentGrant();
        expect(epoch).not.toBe(oldEpoch);
        if (mode === 'rotated') expect(epoch).toEqual(expect.any(String));
        const fresh = epoch
          ? {
              teamGrantEpoch: epoch,
              teamHistorySubjects: [f.c!.employeeInstanceId],
            }
          : {};
        for (const [session, answer] of [
          [child, 'Fresh child reply'],
          [parent, 'Fresh parent reply'],
        ] as const) {
          // A continuable child opens its activation before the native pre-step prune.
          const outputStart = session.seq;
          if (session === child) {
            if (originalTool === undefined)
              throw Error('Missing old tool result');
            const { pruned } = pruner.pruneSession(session);
            expect(pruned).toHaveLength(1);
            expect(pruned[0]?.originalSeq).toBe(originalTool);
            expect(pruned[0]?.replacementSeq).toBeGreaterThanOrEqual(
              outputStart,
            );
            const replacement = child
              .snapshotEvents()
              .find((event) => event.seq === pruned[0]?.replacementSeq);
            expect(JSON.stringify(replacement)).toContain(oldToolText);
          }
          const shadowed = session
            .snapshotEvents()
            .findLast((event) => event.type === 'assistant/message');
          if (!shadowed) throw Error('Missing earlier assistant output');
          const compactionId = CompactionId(randomUUID());
          session.append('compaction/start', { turn: 2, compactionId });
          history.record(session.id, fresh, 'compaction');
          session.append('compaction/summary', {
            ...model,
            compactionId,
            llmStreamCall: true,
            summary: text('Fresh checkpoint'),
            rawOutput: text('Fresh checkpoint'),
            shadowedRange: { start: shadowed.seq, end: shadowed.seq },
            shadowedSeqs: [shadowed.seq],
            shadowedTokenCount: 1,
          });
          session.append('compaction/end', { turn: 2, compactionId });
          const next = start(session, 2, human('Fresh request'));
          history.record(session.id, fresh, 'assistant', {
            id: randomUUID(),
            cursor: next.seq,
          });
          finish(session, 2, answer);
          if (session === child) {
            const forwarding = history.relay(child, outputStart);
            if (epoch) {
              expect(forwarding).toMatchObject({
                teamGrantEpoch: epoch,
                returnFileProofIds: [],
              });
              expect(forwarding?.unconfirmed).toBeUndefined();
            } else expect(forwarding).toBeUndefined();
            const settled = settledMessage('Fresh continued settlement');
            queueRelay(parent, settled, epoch ?? undefined, forwarding ?? null);
            parent.append('user/message', settled, { surfaceOp: 'append' });
          }
          const frame = {
            type: 'snapshot',
            cursor: session.seq - 1,
            records: session
              .snapshotEvents()
              .map((event) => ({ type: 'event', event })),
            projections: ctx.sessionProjections.snapshot(session),
          };
          const proof = await history.read(session.id, frame, signal);
          if (!proof) throw Error('Missing original Team proof');
          const visible = await isolated.db.begin(async (tx) => {
            const deadline =
              await modelSelection.readDEntryLoginDispatchDeadline(
                tx,
                f.context,
              );
            const verdict = await lockDEntryModelDisclosure(
              tx,
              f.initial,
              f.context.sessionId!,
              {
                nativeSessionId: parent.id,
                workspaceId: f.a.workspaceId,
                threadId: f.a.threadId,
                employeeInstanceId: f.a.employeeInstanceId,
              },
              proof,
              signal,
              deadline,
            );
            return verdict();
          });
          const result = JSON.stringify(
            projectDEntryModelHistory(frame, proof, visible),
          );
          expect(result).not.toContain('Old Team reply');
          expect(result).not.toContain(oldToolText);
          expect(result).toContain('Fresh checkpoint');
          expect(result).toContain(answer);
          if (session === parent)
            expect(result).toContain('Fresh continued settlement');
        }
      } finally {
        await ctx.fiber.dispose();
      }
    },
  );

  it.for(['team return', 'file only', 'Team follow-up'] as const)(
    'withholds buffered %s frames from a second login after the dispatch login is revoked without steer',
    { timeout: 35_000 },
    async (mode, test) => {
      const f = await setup({ crossWorkspaceColleague: true });
      await openModelGate(test);
      const active = test.signal;
      const firstLogin = f.context.sessionId!;
      const { db } = isolated;
      const {
        grant,
        leadPrompt,
        historyReturn,
        returnText,
        returnAccepted,
        returnRequestId,
      } = await seedHistoricalTeamReturn(f, active, mode === 'team return');
      const file =
        mode === 'file only'
          ? await seedHistoryFile(f, leadPrompt.id)
          : undefined;
      const model = await modelInbox(f, f.a, {
        active,
        ...(mode === 'team return' && {
          accepted: { requestId: returnRequestId, receipt: returnAccepted },
          readTeamReturnPreference: Object.assign(
            async () => ({ enabled: true, revision: 1 }),
            { checkReady: async () => ({ enabled: true, revision: 1 }) },
          ),
        }),
        ...(mode !== 'file only' && { teamGrantEpoch: grant }),
        ...(mode === 'Team follow-up' && {
          history: { teamHistoryReturns: [historyReturn] },
        }),
        ...(file && { history: { returnFileProofIds: [file.fileProof] } }),
      });
      expect(model.admission.liveDisclosureLoginIds).toEqual([firstLogin]);
      const second = await createSession(f.initial.personId);
      const context = await authenticateSession(second.token, {
        organizationId: f.initial.organizationId,
        workspaceId: f.a.workspaceId,
      });
      if (!context || context.sessionId === firstLogin)
        throw Error('Missing the independent browser login');

      const protectedText =
        'Authorized at first write, sealed on the second login';
      const note = createUserMessage({
        source: { kind: 'user' },
        content: [
          {
            type: 'text',
            text: mode === 'file only' ? 'Use the authorized file' : returnText,
          },
        ],
      });
      const human =
        mode === 'team return'
          ? { ...note, id: MessageId(returnAccepted.messageId) }
          : note;
      const gateway = await openModelInboxGateway(model, undefined, undefined, {
        messages: [human],
        text: protectedText,
      });
      const ctx = new Context();
      const entered = deferred();
      const release = deferred();
      let delivery: Promise<void> | undefined;
      try {
        const dispatch = await gateway.prepare(active);
        const liveLogins = JSON.parse(String(dispatch.liveLogins));
        expect(liveLogins).toEqual([firstLogin]);
        const report =
          dispatch.teamReturn && JSON.parse(String(dispatch.teamReturn));
        if (mode === 'team return')
          expect(report).toEqual({ teamEpoch: grant, ...historyReturn });
        else expect(report).toBeUndefined();
        const output = (await Readable.from(
          gateway.stream(active),
        ).toArray()) as StreamChunk[];
        const chunk = output.find((item) => item.type === 'text-delta');
        expect(chunk?.text).toBe(protectedText);
        expect(gateway.body.length).toBeGreaterThan(0);
        await ctx.plugin(SessionStore);
        const id = SessionId(f.a.nativeSessionId);
        const session = await createFixtureSession(ctx, id, {});
        const history = installModelDisclosureHistory(ctx, z, {
          appendPluginRecord,
          pluginRecordOf,
        });
        session.append('turn/start', { turn: 1 });
        const step = session.append('step/start', { turn: 1, step: 1 });
        const attemptId = randomUUID();
        const selection = report
          ? {
              ...model.selection,
              teamHistoryReturns: [historyReturn],
            }
          : model.selection;
        history.record(
          id,
          selection,
          'assistant',
          {
            id: attemptId,
            cursor: step.seq,
          },
          liveLogins,
        );
        const buffered = session.append(
          'assistant/message',
          {
            turn: 1,
            step: 1,
            stream: [],
            message: createAssistantMessage({
              source: { provider: 'deepseek', model: 'fixture' },
              content: [{ type: 'text', text: protectedText }],
            }),
          },
          { surfaceOp: 'append' },
        );
        const snapshot = () => ({
          type: 'snapshot',
          cursor: session.seq - 1,
          records: [{ type: 'event', event: buffered }],
          projections: { asOfSeq: session.seq - 1, values: {} },
        });
        const browser: string[] = [];
        delivery = followModelInWorkbench(
          { ...f, login: second, context },
          async function* () {
            yield {
              type: 'assistant-stream',
              frame: {
                type: 'start',
                attemptId,
                revision: 1,
                turn: 1,
                step: 1,
                startedAfterSeq: step.seq,
              },
            };
            yield {
              type: 'assistant-stream',
              frame: {
                type: 'chunk',
                attemptId,
                revision: 2,
                index: 0,
                time: 0,
                chunk,
              },
            };
            yield snapshot();
          },
          active,
          browser,
          {
            assistantStream: true,
            observe: (frame, signal, cursor) =>
              history.read(id, frame, signal, cursor),
            async finalGate(frame, proof, signal) {
              if (JSON.parse(frame).value?.frame?.type !== 'chunk') return;
              expect(frame).toContain(protectedText);
              expect(proof?.proofs[proof.frame ?? -1]?.liveLoginIds).toEqual([
                firstLogin,
              ]);
              entered.resolve();
              await waitForPromptFact(release.promise, signal);
            },
          },
        );
        await Promise.race([
          entered.promise,
          delivery.then(() => {
            throw Error('The buffered frame bypassed the Web write gate');
          }),
        ]);
        await db`update allrice_sessions set revoked_at=clock_timestamp() where id=${firstLogin}`;
        release.resolve();
        await delivery;
        expect(browser.join('')).not.toContain(protectedText);
        const midTurn = browser
          .map((frame) => JSON.parse(frame).value)
          .find((value) => value?.type === 'snapshot');
        expect(midTurn.records[0].event.type).toBe(
          'plugin:allrice/history-unavailable',
        );
        session.append('step/end', { turn: 1, step: 1 });
        session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
        const replay = await history.read(id, snapshot(), active, {});
        const position = replay?.records?.[0]?.[1];
        expect(position).toBeDefined();
        expect(replay?.proofs[position!]?.liveLoginIds).toBeUndefined();
        expect(
          browser.map((frame) => JSON.parse(frame).value?.frame?.chunk),
        ).toContainEqual(
          expect.objectContaining({ type: 'text-delta', text: '' }),
        );
      } finally {
        release.resolve();
        await Promise.allSettled([delivery]);
        await gateway.close();
        await ctx.fiber.dispose();
      }
    },
  );

  it.for(['membership', 'deployment', 'file'] as const)(
    'rechecks an ordinary follow item already in Web custody on %s revocation and restores the retained journal (P0-A5)',
    { timeout: 45_000 },
    async (revocation, test) => {
      const f = await setup({
        thirdEmployee: 'Queue C',
        crossWorkspaceColleague: true,
      });
      await openModelGate(test);
      const active = test.signal;
      const { db } = isolated;
      const { grant, leadPrompt, historyReturn, returnText } =
        await seedHistoricalTeamReturn(f, active);
      const { file, fileProof } = await seedHistoryFile(f, leadPrompt.id);
      const deploymentId = randomUUID();
      if (revocation === 'deployment') {
        const [published] = await db`select employee_id,id
          from allrice_platform_employee_revisions where status='published' order by id limit 1`;
        expect(published).toBeDefined();
        await db`insert into allrice_platform_employee_tenant_assignments
          (id,employee_id,revision_id,organization_id,workspace_id,tenant_employee_id,tenant_employee_version_id)
          select ${deploymentId},${published!.employee_id},${published!.id},a.organization_id,a.workspace_id,a.employee_id,a.employee_version_id
          from allrice_employee_assignments a join allrice_employee_instances i on i.assignment_id=a.id
          where i.id=${f.b.employeeInstanceId}`;
      }
      const ordinaryText = 'ordinary transcript is retained';
      const legalText = 'colleague C remains authorized';
      const blockedText = 'B generated output ' + protectedTeamResult;
      const compactedText = 'saved compaction of ' + protectedTeamResult;
      const fileText =
        'FILE-42-DISTINCT: derived from the formerly pinned file';
      const rosterB = 'unique raw Team list name B';
      const rosterC = 'unique raw Team list name C';
      const rawFile = 'unique bytes from the raw returned file';
      const rawFileContent = rawFile + ' ' + 'returned content '.repeat(48);
      const pruneMarker = PRUNE_MARKER.trim();
      const ctx = new Context();
      await ctx.plugin(SessionStore);
      ctx.provide('tokenMeter', { estimateMessage: () => 1 });
      const id = SessionId(f.a.nativeSessionId);
      const session = await createFixtureSession(ctx, id, {});
      const history = installModelDisclosureHistory(ctx, z, {
        appendPluginRecord,
        pluginRecordOf,
      });
      const modelSource = { provider: 'deepseek', model: 'fixture' };
      const assistant = (text: string) =>
        createAssistantMessage({
          source: modelSource,
          content: [{ type: 'text', text }],
        });
      function openStep(turn: number) {
        session.append('turn/start', { turn });
        return session.append('step/start', { turn, step: 1 });
      }
      function settle(turn: number, text: string, derived?: () => void) {
        const event = session.append(
          'assistant/message',
          { turn, step: 1, message: assistant(text), stream: [] },
          { surfaceOp: 'append' },
        );
        derived?.();
        session.append('step/end', { turn, step: 1 });
        return { type: 'event', event };
      }
      const entered = deferred();
      const pageEntered = deferred();
      const release = deferred();
      let follow: Promise<void> | undefined;
      let pageReply: Promise<Response> | undefined;
      let pageServer: ReturnType<typeof createServer> | undefined;
      const live: string[] = [];
      const readDisclosure = (
        frame: unknown,
        signal: AbortSignal,
        cursor?: DEntryModelFollowCursor,
      ) => history.read(id, frame, signal, cursor);
      const currentCursor = () => session.snapshotEvents().at(-1)?.seq ?? -1;
      const todoText = 'restricted todo ' + protectedTeamResult;
      const todos = [{ content: todoText, status: 'in_progress' as const }];
      function rawTool(
        name: string,
        text: string,
        meta?: ReturnType<typeof accountTeamResultMeta>,
      ) {
        const callId = ToolCallId(randomUUID());
        const turn = 2;
        const step = 1;
        const call = session.append('tool/call', {
          turn,
          step,
          callId,
          name,
          arguments: '{}',
        });
        const message = createToolResultMessage({
          callId,
          isError: false,
          content: [{ type: 'text', text }],
        });
        if (name === 'mcp__allrice__vocational_workspace_document_read')
          appendPluginRecord(session, skillHistoryRecord, {
            version: 1,
            phase: 'resource',
            callId,
            name: 'tenant-files',
            revision: 'fixture',
            returnFileProofId: fileProof,
            digest: skillContentDigest(message.content),
          });
        return session.append(
          'tool/result',
          { turn, step, message, ...(meta && { meta }) },
          { surfaceOp: 'append', sourceEventSeqs: [call.seq] },
        );
      }
      const revoke = async () => {
        switch (revocation) {
          case 'membership':
            await db`update allrice_memberships set active=false where organization_id=${f.initial.organizationId}
              and user_id=${f.initial.personId} and workspace_id=${f.b.workspaceId}`;
            break;
          case 'deployment':
            await db`update allrice_platform_employee_tenant_assignments set active=false where id=${deploymentId}`;
            break;
          case 'file':
            await db`delete from allrice_file_references where object_id=${file}`;
            break;
        }
      };
      try {
        openStep(1);
        const ordinary = settle(1, ordinaryText);
        openStep(2);
        let originalFile: ReturnType<typeof rawTool> | undefined;
        settle(2, 'invoking authorized tools', () => {
          rawTool(
            DEntryDelegationToolName,
            rosterB,
            accountTeamResultMeta(null, grant, [f.b.employeeInstanceId], true),
          );
          rawTool(
            DEntryDelegationToolName,
            rosterC,
            accountTeamResultMeta(null, grant, [f.c!.employeeInstanceId], true),
          );
          originalFile = rawTool(
            'mcp__allrice__vocational_workspace_document_read',
            rawFileContent,
          );
          rawTool('ordinary_tool', 'ordinary tool result');
        });
        const pruner = new ToolResultPruner(ctx, {
          thresholdChars: 160,
          headChars: 64,
          tailChars: 25,
        });
        expect(pruner.pruneSession(session).pruned).toHaveLength(1);
        const replaced = session
          .snapshotEvents()
          .findLast((event) => event.type === 'tool/result');
        expect(replaced?.sourceEventSeqs).toEqual([originalFile!.seq]);
        expect(JSON.stringify(replaced)).toContain(pruneMarker);
        openStep(3);
        history.record(
          id,
          {
            teamGrantEpoch: grant,
            teamHistorySubjects: [f.c!.employeeInstanceId],
          },
          'assistant',
          { id: randomUUID(), cursor: currentCursor() },
        );
        const retained = settle(3, legalText);
        const legacyFileStep = openStep(4);
        appendPluginRecord(session, skillHistoryRecord, {
          version: 1,
          phase: 'assistant',
          anchor: legacyFileStep.seq,
          sources: [returnFileHistoryPrefix + fileProof],
        });
        const fileHistory = settle(4, fileText);
        openStep(5);
        const lineage = { teamHistoryReturns: [historyReturn] };
        history.record(id, { teamGrantEpoch: grant, ...lineage }, 'assistant', {
          id: randomUUID(),
          cursor: currentCursor(),
        });
        const teamHistory = settle(5, returnText);
        const compacting = await modelInbox(f, f.a, {
          active,
          kind: 'compaction',
          teamGrantEpoch: grant,
          history: lineage,
        });
        const compactionId = CompactionId(randomUUID());
        const compactStart = session.append('compaction/start', {
          compactionId,
          turn: 5,
        });
        const compact = await openModelInboxGateway(
          compacting,
          undefined,
          undefined,
          { messages: [teamHistory.event.data.message], text: compactedText },
        );
        let checkpoint: ReturnType<typeof createUserMessage>;
        try {
          await compact.prepare(active);
          history.record(id, compacting.selection, 'compaction');
          const result = (await Readable.from(
            compact.stream(active),
          ).toArray()) as StreamChunk[];
          const summary = result.find((frame) => frame.type === 'text-delta');
          expect(summary?.text).toBe(compactedText);
          expect(result.at(-1)).toMatchObject({
            type: 'finish',
            reason: { kind: 'stop' },
          });
          checkpoint = createUserMessage({
            source: { kind: 'compact-checkpoint', compactionId },
            content: [{ type: 'text', text: summary!.text }],
          });
        } finally {
          await compact.close();
        }
        const teamSeq = teamHistory.event.seq;
        const compactSummary = session.append('compaction/summary', {
          compactionId,
          summary: [...checkpoint.content],
          rawOutput: [...checkpoint.content],
          llmStreamCall: true,
          shadowedRange: { start: teamSeq, end: teamSeq },
          shadowedSeqs: [teamSeq],
          shadowedTokenCount: 1,
          ...modelSource,
        });
        const compactEvent = session.append('user/message', checkpoint, {
          surfaceOp: { op: 'replace', startSeq: teamSeq, endSeq: teamSeq },
          sourceEventSeqs: [compactStart.seq, compactSummary.seq, teamSeq],
        });
        session.append('compaction/end', { compactionId, turn: 5 });
        const checkpointSources = await readDisclosure(
          { type: 'event', event: compactEvent },
          active,
        );
        const checkpointProof =
          checkpointSources?.proofs[checkpointSources.frame ?? -1];
        expect(checkpointProof).toMatchObject(lineage);
        if (revocation === 'membership') {
          // Use the original journal with the live Web HTTP response writer.
          // The whole page is in Web custody before the revoker commits.
          const url = new URL('../../../web/server.mjs', import.meta.url);
          const { handleDEntryBrowserHttp } = (await import(url.href)) as {
            handleDEntryBrowserHttp(
              request: IncomingMessage,
              response: ServerResponse,
              handle: () => void,
              publish: typeof publishDEntryAccountOutput,
            ): Promise<void>;
          };
          const page = {
            records: session
              .snapshotEvents()
              .map((event) => ({ type: 'event', event })),
            hasMore: false,
          };
          const modelDisclosure = await readDisclosure(page, active);
          expect(modelDisclosure?.records?.length).toBeGreaterThan(3);
          const body = JSON.stringify({
            type: 'server-response',
            rpcId: 'history',
            result: { ok: true, value: page },
          });
          pageServer = createServer((request, response) => {
            void handleDEntryBrowserHttp(
              request,
              response,
              () => {
                const {
                  vmId,
                  instanceId,
                  leaseEpoch,
                  generation,
                  organizationId,
                  personId,
                } = f.initial;
                bindDEntryAccountHttpPublication({
                  organizationId,
                  workspaceId: f.a.workspaceId,
                  personId,
                  loginSessionId: f.context.sessionId!,
                  owner: {
                    vmId,
                    instanceId,
                    leaseEpoch,
                    generation,
                    accountId: randomUUID(),
                    jobId: f.jobId,
                  },
                  sources: [
                    {
                      employeeInstanceId: f.a.employeeInstanceId,
                      threadId: f.a.threadId,
                      nativeSessionId: f.a.nativeSessionId,
                      nativeWorkspaceId: f.a.nativeWorkspaceId,
                    },
                  ],
                  modelDisclosure,
                });
                response.writeHead(200, {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(body),
                });
                response.write(body.slice(0, 80));
                response.end(body.slice(80));
              },
              async (proof, token, signal, write) => {
                pageEntered.resolve();
                await waitForPromptFact(release.promise, signal);
                await publishDEntryAccountOutput(
                  proof,
                  token,
                  signal,
                  write,
                  db,
                );
              },
            );
          });
          const origin = await listen(pageServer);
          pageReply = fetch(origin + '/api/v1/d-entry/account/rpc', {
            method: 'POST',
            signal: active,
            headers: { cookie: 'allrice_session=' + f.login.token },
          });
          void pageReply.catch(() => {});
          await Promise.race([
            pageEntered.promise,
            pageReply.then(() => {
              throw Error('HTTP page skipped the Web write gate');
            }),
          ]);
        }
        const model = await modelInbox(f, f.a, {
          active,
          accepted: compacting.accepted,
          teamGrantEpoch: checkpointProof?.teamGrantEpoch,
          history: {
            teamHistoryReturns: checkpointProof?.teamHistoryReturns,
            teamHistorySubjects: [f.c!.employeeInstanceId],
            returnFileProofIds: [fileProof],
          },
        });
        openStep(6);
        const gateway = await openModelInboxGateway(
          model,
          undefined,
          undefined,
          {
            messages: [
              ordinary.event.data.message,
              retained.event.data.message,
              fileHistory.event.data.message,
              checkpoint,
              createUserMessage({
                source: { kind: 'user' },
                content: [{ type: 'text', text: 'continue the conversation' }],
              }),
            ],
            text: blockedText,
          },
        );
        try {
          await gateway.prepare(active);
          const attemptId = `${id}:1`;
          const startedAfterSeq = currentCursor();
          history.record(id, model.selection, 'assistant', {
            id: attemptId,
            cursor: startedAfterSeq,
          });
          async function* frames() {
            yield {
              type: 'assistant-stream',
              frame: {
                type: 'start',
                attemptId,
                revision: 1,
                turn: 6,
                step: 1,
                startedAfterSeq,
              },
            };
            const buffer = (await Readable.from(
              gateway.stream(active),
            ).toArray()) as StreamChunk[];
            expect(buffer.at(-1)).toMatchObject({ type: 'finish' });
            const chunk = buffer.find((frame) => frame.type === 'text-delta')!;
            expect(chunk.text).toBe(blockedText);
            yield {
              type: 'assistant-stream',
              frame: {
                type: 'chunk',
                attemptId,
                revision: 2,
                index: 0,
                time: 0,
                chunk,
              },
            };
            let todo: SessionEvent<'todo/write'> | undefined;
            const settled = settle(6, chunk.text, () => {
              todo = session.append('todo/write', { todos });
            });
            yield settled;
            yield { type: 'event', event: todo! };
            yield {
              type: 'assistant-stream',
              frame: {
                type: 'end',
                attemptId,
                revision: 3,
                index: 1,
                outcome: {
                  kind: 'committed',
                  eventType: 'assistant/message',
                  seq: settled.event.seq,
                },
              },
            };
          }
          const terminalGate = revocation === 'deployment';
          follow = followModelInWorkbench(f, frames, active, live, {
            observe: readDisclosure,
            async finalGate(frame, disclosure, caller) {
              const native = JSON.parse(frame).value.frame;
              if (native?.type !== (terminalGate ? 'end' : 'chunk')) return;
              if (terminalGate) expect(native.outcome.kind).toBe('committed');
              else expect(frame).toContain(blockedText);
              expect(disclosure?.proofs).toContainEqual(
                expect.objectContaining({
                  teamHistoryReturns: [historyReturn],
                  returnFileProofIds: [fileProof],
                }),
              );
              entered.resolve();
              await waitForPromptFact(release.promise, caller);
            },
          });
          await Promise.race([
            entered.promise,
            follow.then(() => {
              throw Error('Detached browser item never reached final gate');
            }),
          ]);
          expect(gateway.wire.join('')).toContain(blockedText);
          const outbound = Buffer.concat(gateway.body).toString();
          for (const text of [compactedText, fileText, ordinaryText, legalText])
            expect(outbound).toContain(text);
          const alreadyPublished = live.length;
          await revoke();
          release.resolve();
          await follow;
          const after = live.slice(alreadyPublished).join('');
          expect(after).not.toContain(protectedTeamResult);
          expect(after).not.toContain('"assistant/message"');
          expect(after).toContain(
            terminalGate ? '"kind":"abandoned"' : 'history-unavailable',
          );
        } finally {
          release.resolve();
          await Promise.allSettled([follow]);
          await gateway.close();
        }

        const records = session
          .snapshotEvents()
          .map((event) => ({ type: 'event', event }));
        const snapshot = {
          type: 'snapshot',
          cursor: records.at(-1)!.event.seq,
          records,
          hasMore: false,
          projections: {
            asOfSeq: records.at(-1)!.event.seq,
            values: { todos },
          },
        };
        expect(JSON.stringify(snapshot)).toContain(blockedText);
        expect(JSON.stringify(snapshot)).toContain(todoText);
        const verifyCurrentHistory = (page: unknown) => {
          const json = JSON.stringify(page);
          for (const text of [
            rosterC,
            ordinaryText,
            legalText,
            'ordinary tool result',
          ])
            expect(json).toContain(text);
          expect(json).not.toContain(blockedText);
          expect(json).not.toContain(todoText);
          if (revocation === 'file') {
            expect(json).toContain(compactedText);
            expect(json).toContain(rosterB);
            for (const text of [fileText, rawFile, pruneMarker])
              expect(json).not.toContain(text);
          } else {
            expect(json).not.toContain(protectedTeamResult);
            expect(json).not.toContain(rosterB);
            for (const text of [fileText, rawFile, pruneMarker])
              expect(json).toContain(text);
          }
        };
        if (pageReply) {
          const reply = await pageReply;
          expect(reply.status).toBe(200);
          const bytes = await reply.text();
          expect(reply.headers.get('content-length')).toBe(
            String(Buffer.byteLength(bytes)),
          );
          verifyCurrentHistory(JSON.parse(bytes).result.value);
        }
        const restored: string[] = [];
        const restoredHistory = installModelDisclosureHistory(ctx, z, {
          appendPluginRecord,
          pluginRecordOf,
        });
        await followModelInWorkbench(
          f,
          async function* () {
            yield snapshot;
          },
          active,
          restored,
          {
            observe: (frame, signal, cursor) =>
              restoredHistory.read(id, frame, signal, cursor),
          },
        );
        const restoredSnapshot = restored
          .map((frame) => JSON.parse(frame))
          .find(({ value }) => value?.type === 'snapshot').value;
        verifyCurrentHistory(restoredSnapshot);
        expect(restoredSnapshot.cursor).toBe(snapshot.cursor);
        expect(restoredSnapshot.projections.values.todos).toBeNull();
        expect(
          restoredSnapshot.records.map(
            ({ event }: (typeof records)[number]) => event.seq,
          ),
        ).toEqual(records.map(({ event }) => event.seq));

        const checkpoints = [
          {
            text: 'new checkpoint includes only C',
            selection: {
              teamGrantEpoch: grant,
              teamHistorySubjects: [f.c!.employeeInstanceId],
            },
          },
          {
            text: 'new checkpoint includes only ordinary history',
            selection: {},
          },
        ].map(({ text, selection }) => {
          const compactionId = CompactionId(randomUUID());
          const start = session.append('compaction/start', {
            compactionId,
            turn: 6,
          });
          history.record(id, selection, 'compaction');
          const content = [{ type: 'text' as const, text }];
          const shadowed = [ordinary.event.seq, retained.event.seq, teamSeq];
          const summary = session.append('compaction/summary', {
            compactionId,
            summary: content,
            rawOutput: content,
            llmStreamCall: true,
            shadowedRange: { start: ordinary.event.seq, end: teamSeq },
            shadowedSeqs: shadowed,
            shadowedTokenCount: 3,
            ...modelSource,
          });
          const event = session.append(
            'user/message',
            createUserMessage({
              source: { kind: 'compact-checkpoint', compactionId },
              content,
            }),
            {
              surfaceOp: 'append',
              sourceEventSeqs: [start.seq, summary.seq, ...shadowed],
            },
          );
          session.append('compaction/end', { compactionId, turn: 6 });
          return { type: 'event', event };
        });
        const recompact = {
          type: 'snapshot',
          records: checkpoints,
          cursor: checkpoints.at(-1)!.event.seq,
          hasMore: false,
        };
        const exact = await readDisclosure(recompact, active);
        expect(exact?.records).toEqual([[checkpoints[0]!.event.seq, 0]]);
        expect(exact?.proofs[0]).toMatchObject({
          teamHistorySubjects: [f.c!.employeeInstanceId],
          teamHistoryReturns: [],
        });

        // A new native Agent can reuse the attempt counter in the same
        // session. The later durable opening belongs to a regular turn.
        const next = openStep(7);
        const nextText = 'ordinary reply after Agent reattach';
        const nextTodo = [
          {
            content: 'ordinary todo after rollover',
            status: 'pending' as const,
          },
        ];
        let nextTodoSeq = next.seq;
        settle(7, nextText, () => {
          nextTodoSeq = session.append('todo/write', { todos: nextTodo }).seq;
        });
        const reopened = {
          attemptId: `${id}:1`,
          turn: 7,
          step: 1,
          startedAfterSeq: next.seq,
        };
        const ordinaryFrames: string[] = [];
        await followModelInWorkbench(
          f,
          async function* () {
            yield {
              type: 'assistant-stream',
              frame: { type: 'start', ...reopened, revision: 1 },
            };
            yield {
              type: 'assistant-stream',
              frame: {
                type: 'chunk',
                attemptId: reopened.attemptId,
                index: 0,
                revision: 2,
                time: 0,
                chunk: { type: 'text-delta', index: 0, text: nextText },
              },
            };
            yield {
              ...snapshot,
              records: [...snapshot.records, ...checkpoints],
              cursor: nextTodoSeq,
              projections: {
                asOfSeq: nextTodoSeq,
                values: { todos: nextTodo },
              },
            };
          },
          active,
          ordinaryFrames,
          {
            observe: (frame, signal, cursor) =>
              restoredHistory.read(id, frame, signal, cursor),
          },
        );
        expect(ordinaryFrames.join('')).toContain(nextText);
        expect(ordinaryFrames.join('')).toContain(nextTodo[0]!.content);
        expect(ordinaryFrames.join('')).toContain(
          'new checkpoint includes only C',
        );
        expect(ordinaryFrames.join('')).toContain(
          'new checkpoint includes only ordinary history',
        );
        expect(ordinaryFrames.join('')).not.toContain(todoText);
        expect(
          await readDisclosure(
            {
              type: 'projection',
              key: 'todos',
              seq: nextTodoSeq,
              value: nextTodo,
            },
            active,
          ),
        ).toBeUndefined();
      } finally {
        release.resolve();
        await Promise.allSettled([pageReply]);
        if (pageServer) await closeServer(pageServer);
        await ctx.fiber.dispose();
      }
    },
  );

  it.for(['membership', 'assignment', 'deployment', 'file'] as const)(
    'fences ordinary Team history at the gateway after first write and before %s delivery',
    { timeout: 45_000 },
    async (revocation, test) => {
      const f = await setup({
        thirdEmployee: 'Queue C',
        crossWorkspaceColleague: true,
      });
      await openModelGate(test);
      const active = test.signal;
      const { db } = isolated;
      const { grant, leadPrompt, historyReturn, returnText } =
        await seedHistoricalTeamReturn(f, active);
      const { organizationId, personId } = f.initial;
      const { workspaceId, employeeInstanceId } = f.b;
      const otherColleague = f.c!.employeeInstanceId;
      const excludeTeamHistory = vi.fn();
      const assistant = (text: string) =>
        createAssistantMessage({
          content: [{ type: 'text', text }],
          source: { provider: 'deepseek', model: 'fixture' },
        });
      const followUp = (text: string) =>
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        });
      const ordinary = assistant('Ordinary history that must survive');
      const retained = assistant('Authorized colleague C remains visible');
      const protectedMessage = assistant(returnText);
      expect(protectedMessage.content).toContainEqual(
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining(protectedTeamResult),
        }),
      );

      const deployment = randomUUID();
      if (revocation === 'deployment') {
        const [published] = await db`select employee_id,id
          from allrice_platform_employee_revisions where status='published' order by id limit 1`;
        expect(published).toBeDefined();
        await db`insert into allrice_platform_employee_tenant_assignments
          (id,employee_id,revision_id,organization_id,workspace_id,tenant_employee_id,tenant_employee_version_id)
          select ${deployment},${published!.employee_id},${published!.id},a.organization_id,a.workspace_id,a.employee_id,a.employee_version_id
          from allrice_employee_assignments a join allrice_employee_instances i on i.assignment_id=a.id
          where i.id=${employeeInstanceId}`;
      }

      const savedFile =
        revocation === 'file'
          ? await seedHistoryFile(f, leadPrompt.id)
          : undefined;

      const readPreference: ReadTeamReturnPreference = Object.assign(
        async () => ({ enabled: true, revision: 1 }),
        { checkReady: async () => ({ enabled: true, revision: 1 }) },
      );
      const model = await modelInbox(f, f.a, {
        active,
        kind: revocation === 'deployment' ? 'compaction' : 'assistant',
        teamGrantEpoch: grant,
        readTeamReturnPreference: readPreference,
        excludeTeamHistory,
        history: {
          teamHistoryReturns: [historyReturn],
          teamHistorySubjects: [otherColleague],
          ...(savedFile && { returnFileProofIds: [savedFile.fileProof] }),
        },
      });
      const entered = deferred();
      const release = deferred();
      const terminal = revocation === 'assignment';
      const hold = async (signal: AbortSignal) => {
        entered.resolve();
        await waitForPromptFact(release.promise, signal);
      };
      const gateway = await openModelInboxGateway(model, undefined, undefined, {
        messages: [ordinary, retained, protectedMessage, followUp('Continue')],
        text: terminal
          ? 'Already delivered while authorized'
          : 'Derived: ' + protectedTeamResult,
        ...(terminal ? { beforeTerminal: hold } : { beforePayload: hold }),
      });
      const frames: StreamChunk[] = [];
      const browser: string[] = [];
      let pending: Promise<unknown> | undefined;
      try {
        await gateway.prepare(active);
        let interrupted: unknown;
        const read = async function* () {
          try {
            for await (const frame of gateway.stream(active)) {
              frames.push(frame);
              yield frame;
            }
          } catch (error) {
            interrupted = error;
          }
        };
        pending = (
          revocation === 'membership'
            ? followModelInWorkbench(f, read, active, browser)
            : Readable.from(read()).toArray()
        ).then(() => interrupted);
        await Promise.race([
          entered.promise,
          pending.then((error) => {
            throw Error('Model delivery ended before the write gate', {
              cause: error,
            });
          }),
        ]);
        // The actual owned provider request completed while the historical
        // return was valid. The body and its lineage were used on first write.
        const firstWrite = Buffer.concat(gateway.body).toString();
        for (const marker of [
          protectedTeamResult,
          'Ordinary history that must survive',
          'Authorized colleague C remains visible',
        ])
          expect(firstWrite).toContain(marker);
        expect(excludeTeamHistory).not.toHaveBeenCalled();
        const before = gateway.wire.length;
        if (terminal) expect(before).toBeGreaterThan(0);
        else expect(before).toBe(0);

        // Commit the revoker while no model response write can run.
        if (revocation === 'membership')
          await db`update allrice_memberships set active=false
            where organization_id=${organizationId} and workspace_id=${workspaceId} and user_id=${personId}`;
        else if (revocation === 'assignment')
          await db`update allrice_employee_assignments set active=false
            where id=(select assignment_id from allrice_employee_instances where id=${employeeInstanceId})`;
        else if (revocation === 'deployment')
          await db`update allrice_platform_employee_tenant_assignments set active=false where id=${deployment}`;
        else if (savedFile)
          await db`delete from allrice_file_references where object_id=${savedFile.file}`;
        release.resolve();

        const failure = await pending;
        expect(gateway.wire.slice(before)).toEqual([]);
        if (revocation === 'membership') {
          expect(browser.map((frame) => JSON.parse(frame))).toContainEqual({
            type: 'end',
            streamId: 'a5-follow',
          });
          expect(
            browser
              .map((frame) => JSON.parse(frame))
              .filter(
                ({ type, streamId }) =>
                  type === 'item' && streamId === 'a5-follow',
              ),
          ).toEqual([]);
        }
        if (terminal)
          expect(frames).toEqual([
            expect.objectContaining({
              type: 'text-delta',
              text: 'Already delivered while authorized',
            }),
          ]);
        else expect(frames).toEqual([]);
        expect(failure).toMatchObject({ code: 'CONNECTION_CLOSED' });
        if (revocation === 'file')
          expect(excludeTeamHistory).not.toHaveBeenCalled();
        else
          expect(excludeTeamHistory.mock.calls).toEqual([
            [f.a.nativeSessionId, grant, 'returns', historyReturn.runId],
          ]);
      } finally {
        release.resolve();
        await gateway.close();
        await pending;
      }

      // A fresh provider/Guest connection on the same admitted turn still
      // delivers unrelated history. Only B's return or the removed file pin
      // is absent. This also checks that denial did not clear C's authority.
      const retry = await modelInbox(f, f.a, {
        active,
        accepted: model.accepted,
        teamGrantEpoch: grant,
        readTeamReturnPreference: readPreference,
        excludeTeamHistory,
        history: {
          teamHistorySubjects: [otherColleague],
          ...(revocation === 'file' && { teamHistoryReturns: [historyReturn] }),
        },
      });
      const reconnected = await openModelInboxGateway(
        retry,
        undefined,
        undefined,
        {
          messages: [
            ordinary,
            retained,
            ...(revocation === 'file' ? [protectedMessage] : []),
            followUp('Continue with currently authorized history'),
          ],
          text: 'Legal colleague and ordinary history',
        },
      );
      try {
        if (revocation === 'membership') {
          const resumed: string[] = [];
          await reconnected.prepare(active);
          await followModelInWorkbench(
            f,
            () => reconnected.stream(active),
            active,
            resumed,
          );
          expect(resumed.map((frame) => JSON.parse(frame))).toContainEqual({
            type: 'item',
            streamId: 'a5-follow',
            value: {
              type: 'text-delta',
              index: 0,
              text: 'Legal colleague and ordinary history',
            },
          });
        } else {
          expect(await reconnected.run(false, active)).toContainEqual(
            expect.objectContaining({
              type: 'text-delta',
              text: 'Legal colleague and ordinary history',
            }),
          );
        }
        const restored = Buffer.concat(reconnected.body).toString();
        expect(restored).toContain('Ordinary history that must survive');
        expect(restored).toContain('Authorized colleague C remains visible');
        if (revocation === 'file')
          expect(restored).toContain(protectedTeamResult);
        else expect(restored).not.toContain(protectedTeamResult);
      } finally {
        await reconnected.close();
      }
    },
  );

  it('preserves historical Team Return across logout and re-login for the same user while still rejecting revocations and other users (E2E-1a)', async (test) => {
    const f = await setup({ thirdEmployee: 'Queue C' });
    await openModelGate(test);
    const active = test.signal;
    const db = isolated.db;
    const host = f.initial;
    const { queue, grant, plugin, employeeA, leadPrompt, historyReturn } =
      await seedHistoricalTeamReturn(f, active);

    // 2. User logs out of L1 (revoking L1 in allrice_sessions), then re-logs in as
    //    the SAME user with fresh session L2 and sends turn 1 in the SAME thread!
    await revokeSession(f.login.token);
    const relogin = await createSession(host.personId);
    const l2Context = await authenticateSession(relogin.token, {
      organizationId: host.organizationId,
      workspaceId: f.a.workspaceId,
    });
    if (!l2Context?.sessionId) throw Error('Missing fresh L2 login session');

    // Background/no-currentLoginSessionId still rejects revoked L1!
    await expect(
      db.begin((tx) =>
        assertHistoricalAccountTeamReturn(
          tx,
          host,
          f.a,
          grant,
          historyReturn,
          active,
        ),
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });

    // Same user with fresh L2 succeeds!
    const turn2PromptReqId = randomUUID();
    const turn2Prompt = await queue.enqueuePrompt(
      l2Context,
      f.a,
      { requestId: turn2PromptReqId, input: { text: '次日重登后的首条消息' } },
      active,
    );
    const turn2Claim = (await queue.reserve(host))!;
    const turn2Armed = (await queue.arm(host, turn2Claim, 'dispatch'))!;
    const turn2Accepted = acceptance(turn2Armed);
    expect(await queue.accepted(host, turn2Armed, turn2Accepted)).toBe(true);
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${turn2Prompt.id},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
    await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
      values (${turn2Prompt.id},${db.json({
        employee: { session: f.a, rootNativeSessionId: f.a.nativeSessionId },
        source: { kind: 'human', loginSessionId: l2Context.sessionId },
      })})`;

    const turn2Attempt = {
      kind: 'assistant' as const,
      id: randomUUID(),
      turn: 2,
      cursor: SessionSeq(turn2Accepted.cursor),
      sourceTurn: 2,
      rootSessionId: f.a.nativeSessionId,
      delegated: false,
      inheritedPromptIndexes: [],
      observation: null,
      recipient: 'a'.repeat(43),
      prompts: [
        {
          sessionId: f.a.nativeSessionId,
          messageId: turn2Accepted.messageId,
          requestId: turn2PromptReqId,
          scopeId: randomUUID(),
          turn: 2,
        },
      ],
      promptIds: [turn2PromptReqId],
      scheduled: undefined,
    };
    const excludeTeamHistory = vi.fn();
    const l2Guest: AccountNativeModelGuest = {
      nativeInstanceId: randomUUID(),
      modelAdapterId: 'a'.repeat(64),
      revoked: active,
      async readNativeAttemptFor() {
        return turn2Attempt;
      },
      async withNativeModelFirstWrite(_address, _proof, checking, write) {
        await write(checking);
      },
      readScheduleCatalog: vi.fn(async () => []),
      readScheduleDelivery: vi.fn(async () => undefined),
      readManagedModelImageFor: vi.fn(async () => {
        throw Error('unused');
      }),
    };
    const prefReader: ReadTeamReturnPreference = Object.assign(
      async () => ({ enabled: true, revision: 1 }),
      { checkReady: async () => ({ enabled: true, revision: 1 }) },
    );
    const authorizeL2 = createProductionAccountModel({
      runJournalOwners: () => [],
      async currentModel() {
        return {
          key: host,
          guest: l2Guest,
          sessions: f.sessionNative,
          readTeamReturnPreference: prefReader,
          excludeTeamHistory,
          readAcceptedMessage: async () => null,
        };
      },
    });
    const l2Admission = await authorizeL2(
      host,
      {
        sessionId: f.a.nativeSessionId,
        adapterId: l2Guest.modelAdapterId!,
        recipient: turn2Attempt.recipient,
        teamGrantEpoch: grant,
        teamHistoryReturns: [historyReturn],
      },
      'assistant',
      active,
    );
    const writeL2 = vi.fn(async () => {});
    await l2Admission.withTeamFirstWrite!(active, () =>
      db.begin((tx) =>
        withDEntryAccountFirstModelDispatch(
          l2Admission.context,
          f.a,
          active,
          writeL2,
          tx,
          () => l2Admission.lockAdmission(active, tx),
        ),
      ),
    );
    // Turn 1 after re-login succeeds with ZERO AUTHORIZATION_DENIED and ZERO history exclusion!
    expect(writeL2).toHaveBeenCalledOnce();
    expect(excludeTeamHistory).not.toHaveBeenCalled();

    // Delegation tool on turn 2 carrying historical Team Return from L1 also succeeds with L2!
    const delegAfterRelogin = await withAccountTeamDelegationAuthority(
      {
        host,
        id: f.a.nativeSessionId,
        callId: randomUUID(),
        messageId: turn2Accepted.messageId,
        grantEpoch: grant,
        preferenceRevision: 1,
        history: { teamReturns: [historyReturn] },
      },
      active,
      async () => ({ enabled: true, revision: 1 }),
      async (issuer, requireGrant) => {
        await db.begin((tx) => requireGrant(tx, issuer.binding));
        return 'delegation-ok';
      },
    );
    expect(delegAfterRelogin).toBe('delegation-ok');

    // 3. Strict negative security regressions:
    // (a) Another user's valid login session is strictly rejected!
    const otherUser = await setup();
    await expect(
      db.begin((tx) =>
        assertHistoricalAccountTeamReturn(
          tx,
          host,
          f.a,
          grant,
          historyReturn,
          active,
          otherUser.context.sessionId!,
        ),
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });

    // (b) Revoked workspace membership on L2 is strictly rejected!
    await db`update allrice_memberships set active=false
        where organization_id=${host.organizationId} and user_id=${host.personId}`;
    try {
      await expect(
        db.begin((tx) =>
          assertHistoricalAccountTeamReturn(
            tx,
            host,
            f.a,
            grant,
            historyReturn,
            active,
            l2Context.sessionId,
          ),
        ),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
    } finally {
      await db`update allrice_memberships set active=true
          where organization_id=${host.organizationId} and user_id=${host.personId}`;
    }

    // (c) Colleague B archived while L2 is valid is strictly rejected AND excluded!
    await db`update allrice_employee_instances set archived_at=clock_timestamp()
        where id=${f.b.employeeInstanceId}`;
    try {
      await expect(
        l2Admission.withTeamFirstWrite!(active, () =>
          db.begin((tx) =>
            withDEntryAccountFirstModelDispatch(
              l2Admission.context,
              f.a,
              active,
              writeL2,
              tx,
              () => l2Admission.lockAdmission(active, tx),
            ),
          ),
        ),
      ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
      expect(excludeTeamHistory).toHaveBeenCalledWith(
        f.a.nativeSessionId,
        grant,
        'returns',
        leadPrompt.id,
      );
    } finally {
      await db`update allrice_employee_instances set archived_at=null
          where id=${f.b.employeeInstanceId}`;
    }

    // (d) P1-1 regression: revoking L2 itself rejects lockAdmission with AUTHORIZATION_DENIED
    //     WITHOUT calling excludeTeamHistory, so a subsequent fresh login L3 still retains
    //     the valid historical Team Return!
    excludeTeamHistory.mockClear();
    await revokeSession(relogin.token);
    await expect(
      l2Admission.withTeamFirstWrite!(active, () =>
        db.begin((tx) =>
          withDEntryAccountFirstModelDispatch(
            l2Admission.context,
            f.a,
            active,
            writeL2,
            tx,
            () => l2Admission.lockAdmission(active, tx),
          ),
        ),
      ),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    expect(excludeTeamHistory).not.toHaveBeenCalled();
    await expect(
      db.begin((tx) =>
        assertHistoricalAccountTeamReturn(
          tx,
          host,
          f.a,
          grant,
          historyReturn,
          active,
          l2Context.sessionId,
        ),
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });

    // Re-logging in with fresh L3 after L2 was revoked still succeeds with historyReturn intact!
    await db`update allrice_runs set state='succeeded' where id=${turn2Prompt.id}`;
    expect(
      await queue.terminal(
        host,
        turn2Armed,
        'succeeded',
        turn2Accepted.receiptId,
        turn2Accepted,
      ),
    ).toBe(true);
    const relogin3 = await createSession(host.personId);
    const l3Context = await authenticateSession(relogin3.token, {
      organizationId: host.organizationId,
      workspaceId: f.a.workspaceId,
    });
    if (!l3Context?.sessionId) throw Error('Missing fresh L3 login session');
    const turn3PromptReqId = randomUUID();
    await queue.enqueuePrompt(
      l3Context,
      f.a,
      { requestId: turn3PromptReqId, input: { text: '再次重登 L3 续聊' } },
      active,
    );
    const turn3Claim = (await queue.reserve(host))!;
    const turn3Armed = (await queue.arm(host, turn3Claim, 'dispatch'))!;
    const turn3Accepted = acceptance(turn3Armed);
    expect(await queue.accepted(host, turn3Armed, turn3Accepted)).toBe(true);
    const turn3Attempt = {
      ...turn2Attempt,
      id: randomUUID(),
      turn: 3,
      cursor: SessionSeq(turn3Accepted.cursor),
      sourceTurn: 3,
      prompts: [
        {
          sessionId: f.a.nativeSessionId,
          messageId: turn3Accepted.messageId,
          requestId: turn3PromptReqId,
          scopeId: randomUUID(),
          turn: 3,
        },
      ],
      promptIds: [turn3PromptReqId],
    };
    const l3Guest: AccountNativeModelGuest = {
      ...l2Guest,
      async readNativeAttemptFor() {
        return turn3Attempt;
      },
    };
    const authorizeL3 = createProductionAccountModel({
      runJournalOwners: () => [],
      async currentModel() {
        return {
          key: host,
          guest: l3Guest,
          sessions: f.sessionNative,
          readTeamReturnPreference: prefReader,
          excludeTeamHistory,
          readAcceptedMessage: async () => null,
        };
      },
    });
    const l3Admission = await authorizeL3(
      host,
      {
        sessionId: f.a.nativeSessionId,
        adapterId: l3Guest.modelAdapterId!,
        recipient: turn3Attempt.recipient,
        teamGrantEpoch: grant,
        teamHistoryReturns: [historyReturn],
      },
      'assistant',
      active,
    );
    const writeL3 = vi.fn(async () => {});
    await l3Admission.withTeamFirstWrite!(active, () =>
      db.begin((tx) =>
        withDEntryAccountFirstModelDispatch(
          l3Admission.context,
          f.a,
          active,
          writeL3,
          tx,
          () => l3Admission.lockAdmission(active, tx),
        ),
      ),
    );
    expect(writeL3).toHaveBeenCalledOnce();
    expect(excludeTeamHistory).not.toHaveBeenCalled();

    // (e) Team plugin disabled while L3 is valid is strictly rejected!
    await changeTeamTaskPlugin(
      l3Context,
      employeeA,
      {
        operation: 'configure',
        revision: plugin.revision,
        employeeChanges: [
          { employeeId: f.a.employeeInstanceId, enabled: false },
        ],
      },
      active,
      db,
    );
    await expect(
      l3Admission.withTeamFirstWrite!(active, () =>
        db.begin((tx) =>
          withDEntryAccountFirstModelDispatch(
            l3Admission.context,
            f.a,
            active,
            writeL3,
            tx,
            () => l3Admission.lockAdmission(active, tx),
          ),
        ),
      ),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    expect(writeL2).toHaveBeenCalledOnce();
    expect(writeL3).toHaveBeenCalledOnce();
  }, 60_000);

  it('wires execution.ts prepareReferences and withFirstWritePreparation for @file external-tx without adding sessions.inspect to plain Team/managed turns (P0-1, P1-1)', async (test) => {
    const f = await setup();
    await openModelGate(test);
    const active = test.signal;
    const db = isolated.db;
    const host = f.initial;
    const queue = createDEntryTaskQueue(db, f.hostStore);
    await queue.configureAccount(host.personId, 2);

    // Install Team plugin so Turn 2 exercises a non-scheduled Team turn (withTeamFirstWrite defined).
    const employeeA = await requireEmployeePanelsAccess(
      f.context,
      {
        workspaceId: f.a.workspaceId,
        employeeInstanceId: f.a.employeeInstanceId,
      },
      db,
    );
    await changeTeamTaskPlugin(
      f.context,
      employeeA,
      {
        operation: 'install',
        revision: 0,
        employeeIds: [f.a.employeeInstanceId],
      },
      active,
      db,
    );
    const grant = await db.begin((tx) => readTeamTaskPluginGrant(tx, f.a));
    if (!grant) throw Error('Missing Team grant');

    // Publish an enterprise material reference for Turn 1 (@file mention)
    // into an isolated LocalStorageAdapter matching execution.ts's default storage root.
    const storageRoot = await mkdtemp(join(tmpdir(), 'allrice-wiring-'));
    const prevStorageRoot = process.env.ALLRICE_STORAGE_ROOT;
    process.env.ALLRICE_STORAGE_ROOT = storageRoot;
    const storage = new LocalStorageAdapter(storageRoot);
    const materialPayload = 'execution-wiring-reference-body';
    const materialChecksum =
      'sha256:' + createHash('sha256').update(materialPayload).digest('hex');
    const published = await publishReference(
      f.context,
      {
        origin: 'upload',
        workspaceId: f.a.workspaceId,
        requestId: randomUUID(),
        audience: { scope: 'personal', departmentIds: [] },
        fileName: 'wiring.txt',
        mediaType: 'text/plain',
        contentBase64: Buffer.from(materialPayload).toString('base64'),
      },
      storage,
    );

    const exec = createProductionNativeModelExecution(storage);
    const currentAuthority = createProductionPersonVmAuthority(active);
    let openTxDepth = 0;
    let inspectCalls = 0;
    let inTxInspectCalls = 0;
    let activeAttempt!: {
      kind: 'assistant';
      id: string;
      turn: number;
      cursor: ReturnType<typeof SessionSeq>;
      sourceTurn: number;
      rootSessionId: string;
      delegated: boolean;
      inheritedPromptIndexes: number[];
      observation: null;
      recipient: string;
      prompts: {
        sessionId: string;
        messageId: string;
        requestId: string;
        scopeId: string;
        turn: number;
      }[];
      promptIds: string[];
      scheduled: undefined;
    };
    const guest = {
      modelAdapterId: 'd'.repeat(64),
      nativeInstanceId: randomUUID(),
      revoked: active,
      async readNativeAttemptFor(
        _context: unknown,
        _target: unknown,
        signal: AbortSignal,
        _kind?: 'assistant' | 'compaction' | 'session-title',
        verify?: (signal: AbortSignal) => Promise<void>,
      ) {
        if (openTxDepth > 0) throw Error('IN_TX_ATTEMPT_VIOLATION');
        await verify?.(signal);
        return activeAttempt;
      },
      async withNativeModelFirstWrite(
        _address: unknown,
        _opening: unknown,
        signal: AbortSignal,
        write: (fenced?: AbortSignal) => Promise<void>,
      ) {
        if (openTxDepth > 0) throw Error('IN_TX_FIRST_WRITE_VIOLATION');
        signal.throwIfAborted();
        await write(signal);
      },
      async readScheduleCatalog() {
        return [];
      },
      scheduleWriteGuard: () => () => true,
      async readScheduleDelivery() {
        return undefined;
      },
      async readManagedModelImageFor() {
        throw Error('unused');
      },
    };
    const reserve = vi.fn();
    const route = {
      provider: 'deepseek',
      model: 'fixture',
      transport: 'sse',
    } as const;
    const currentModel: ProductionAccountModelOwner['currentModel'] = async (
      _binding,
      signal,
      transaction,
    ) => {
      const sql = transaction ?? db;
      const [row] = await sql<{ generation: string }[]>`
        select generation from allrice_d_entry_account_hosts
        where person_id=${host.personId} and generation=${host.generation}`;
      if (!row) throw Error('fixture_stale_host');
      signal.throwIfAborted();
      return {
        key: host,
        guest,
        readTeamReturnPreference: Object.assign(
          async () => ({ enabled: true, revision: 1 }),
          { checkReady: async () => ({ enabled: true, revision: 1 }) },
        ),
        sessions: {
          ...f.sessionNative,
          async inspect(id, workspace, checking, verify) {
            inspectCalls += 1;
            if (openTxDepth > 0) {
              inTxInspectCalls += 1;
              throw Error('IN_TX_EXECUTION_INSPECT_VIOLATION');
            }
            await verify?.(checking);
            return f.sessionNative.inspect(id, workspace, checking);
          },
        },
        readAcceptedMessage: async () => null,
      };
    };
    const attached = await exec.attach(
      {
        lifetime: active,
        current: currentAuthority,
        issueReference: async (
          _call: unknown,
          signal: AbortSignal,
          issue: (checking: AbortSignal) => Promise<string>,
        ) => issue(signal),
        reserveNativeModelCall: reserve,
        nativeMemory: {
          ...createProductionNativeMemorySource(),
          moduleConfigRevisionRef: 'sha256:' + 'd'.repeat(64),
        },
        providers: {
          applicationBuild: { manifestDigest: 'wiring-build' },
        },
        account: {
          runJournalOwners: () => [],
          currentModel,
        },
      } as unknown as Parameters<typeof exec.attach>[0],
      {
        routeRevoked: active,
        route: { ...route, classify: () => null },
        assertRouteCurrent: async () => active,
        bindReference() {},
        issueCall: async () => 'wiring-ref',
        confirmTransportStopped: vi.fn(),
        readModelMetadata: vi.fn(),
      },
    );
    try {
      const resolveAndRedeem = async (bodyObj: Record<string, unknown>) => {
        const body = Buffer.from(JSON.stringify(bodyObj));
        const req = Object.assign(Readable.from([body]), {
          headers: {
            'content-length': String(body.length),
            'content-type': 'application/json',
          },
          method: 'POST',
          httpVersionMajor: 1,
          httpVersionMinor: 1,
        }) as IncomingMessage;
        const res = new ServerResponse(req);
        const ref = await attached.references![0]!.resolve!(req, host, active);
        await ref.dispatch(res, active);
        expect(res.statusCode).toBe(200);
        const [call] = reserve.mock.calls.at(-1)! as [ModelCallBinding];
        attached.redeem!(call, active);
        return call;
      };

      // Case 1 (P0-1 wiring): non-scheduled, non-Goal human turn with @file mention.
      // Real execution.ts prepareReferences records callsWithPreparedReferences, and
      // withFirstWritePreparation prepares sessions.inspect outside PG so an external
      // PG tx calling prepared.withCurrent(..., externalTx) succeeds with 0 in-tx RPCs.
      const reqId1 = randomUUID();
      await queue.enqueuePrompt(
        f.context,
        f.a,
        { requestId: reqId1, input: { text: '请读取参考材料' } },
        active,
      );
      const claim1 = (await queue.reserve(host))!;
      const armed1 = (await queue.arm(host, claim1, 'dispatch'))!;
      const accepted1 = acceptance(armed1);
      expect(await queue.accepted(host, armed1, accepted1)).toBe(true);
      activeAttempt = {
        kind: 'assistant',
        id: randomUUID(),
        turn: 1,
        cursor: SessionSeq(accepted1.cursor),
        sourceTurn: 1,
        rootSessionId: f.a.nativeSessionId,
        delegated: false,
        inheritedPromptIndexes: [],
        observation: null,
        recipient: 'r'.repeat(43),
        prompts: [
          {
            sessionId: f.a.nativeSessionId,
            messageId: accepted1.messageId,
            requestId: reqId1,
            scopeId: randomUUID(),
            turn: 1,
          },
        ],
        promptIds: [reqId1],
        scheduled: undefined,
      };
      const refCall = await resolveAndRedeem({
        sessionId: f.a.nativeSessionId,
        adapterId: guest.modelAdapterId,
        recipient: activeAttempt.recipient,
        provider: route.provider,
        model: route.model,
      });
      const mention = encodeEmployeeFileMention({
        threadId: f.a.threadId,
        label: 'wiring.txt',
        pin: {
          kind: 'material',
          sourceId: published.sourceId,
          revisionId: published.revisionId,
          revision: 1,
          checksum: materialChecksum,
        },
      });
      const prepared = await attached.prepareReferences!(
        refCall,
        [
          {
            id: MessageId(accepted1.messageId),
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: mention }],
          },
        ],
        active,
      );
      expect(prepared).toBeDefined();
      expect(JSON.stringify(prepared?.messages)).toContain(materialPayload);
      expect(prepared?.materialHistory).toEqual([
        {
          kind: 'quote',
          encoded: encodeEmployeeFileMention({
            threadId: f.a.threadId,
            label: 'material',
            pin: {
              kind: 'material',
              sourceId: published.sourceId,
              revisionId: published.revisionId,
              revision: 1,
              checksum: materialChecksum,
            },
          }),
        },
      ]);
      expect(prepared?.materialLoginIds).toEqual([f.context.sessionId]);
      const inspectBeforeRefWrite = inspectCalls;
      let refWriteRan = 0;
      await exec.authority.withFirstWritePreparation!(refCall, active, () =>
        db.begin(async (externalTx) => {
          openTxDepth += 1;
          try {
            await prepared!.withCurrent(
              active,
              undefined,
              async (joinedTx) => {
                expect(joinedTx).toBe(externalTx);
                refWriteRan += 1;
              },
              externalTx as unknown as Parameters<
                NonNullable<typeof prepared>['withCurrent']
              >[3],
            );
          } finally {
            openTxDepth -= 1;
          }
        }),
      );
      expect(refWriteRan).toBe(1);
      expect(inTxInspectCalls).toBe(0);
      expect(inspectCalls - inspectBeforeRefWrite).toBe(1);

      // Without execution.ts withFirstWritePreparation, externalTx fails closed with 0 in-tx RPCs.
      const inspectBeforeUnprepared = inspectCalls;
      await expect(
        db.begin(async (externalTx) => {
          openTxDepth += 1;
          try {
            await prepared!.withCurrent(
              active,
              undefined,
              async () => {},
              externalTx as unknown as Parameters<
                NonNullable<typeof prepared>['withCurrent']
              >[3],
            );
          } finally {
            openTxDepth -= 1;
          }
        }),
      ).rejects.toMatchObject({ code: 'LEASE_CONFLICT' });
      expect(inspectCalls - inspectBeforeUnprepared).toBe(0);
      expect(inTxInspectCalls).toBe(0);

      // Case 2 (P1-1 hot-path budget lock): plain non-scheduled Team human turn
      // (withTeamFirstWrite defined, NO @file / vocational / Goal) MUST execute
      // ZERO extra sessions.inspect RPCs inside execution.ts withFirstWritePreparation!
      await db`update allrice_runs set state='succeeded' where id=${armed1.id}`;
      expect(
        await queue.terminal(
          host,
          armed1,
          'succeeded',
          accepted1.receiptId,
          accepted1,
        ),
      ).toBe(true);
      const reqId2 = randomUUID();
      await queue.enqueuePrompt(
        f.context,
        f.a,
        { requestId: reqId2, input: { text: '普通闲聊不带附件' } },
        active,
      );
      const claim2 = (await queue.reserve(host))!;
      const armed2 = (await queue.arm(host, claim2, 'dispatch'))!;
      const accepted2 = acceptance(armed2);
      expect(await queue.accepted(host, armed2, accepted2)).toBe(true);
      activeAttempt = {
        ...activeAttempt,
        id: randomUUID(),
        turn: 2,
        cursor: SessionSeq(accepted2.cursor),
        sourceTurn: 2,
        prompts: [
          {
            sessionId: f.a.nativeSessionId,
            messageId: accepted2.messageId,
            requestId: reqId2,
            scopeId: randomUUID(),
            turn: 2,
          },
        ],
        promptIds: [reqId2],
      };
      const plainTeamCall = await resolveAndRedeem({
        sessionId: f.a.nativeSessionId,
        adapterId: guest.modelAdapterId,
        recipient: activeAttempt.recipient,
        teamGrantEpoch: grant,
        provider: route.provider,
        model: route.model,
      });
      const inspectBeforePlainTeam = inspectCalls;
      let plainTeamWriteRan = 0;
      await exec.authority.withFirstWritePreparation!(
        plainTeamCall,
        active,
        async () => {
          plainTeamWriteRan += 1;
        },
      );
      expect(plainTeamWriteRan).toBe(1);
      expect(inspectCalls - inspectBeforePlainTeam).toBe(0);
      expect(inTxInspectCalls).toBe(0);

      // An ordinary follow-up carries the material source under the same
      // first-write fence even when the employee has no BrandMedia binding.
      expect(
        await db.begin((tx) => readAccountBrandMediaGrant(tx, f.a)),
      ).toBeNull();
      const historyCall = await resolveAndRedeem({
        sessionId: f.a.nativeSessionId,
        adapterId: guest.modelAdapterId,
        recipient: activeAttempt.recipient,
        provider: route.provider,
        model: route.model,
        brandMediaHistory: [{ kind: 'quote', encoded: mention }],
      });
      expect(exec.authority.requiresCompleteModelRequest!(historyCall)).toBe(
        true,
      );
      const writeHistory = vi.fn(async () => {});
      const dispatchHistory = () =>
        db.begin((tx) =>
          withDEntryAccountFirstModelDispatch(
            f.context,
            f.a,
            active,
            writeHistory,
            tx,
            (locked, checking, readLockedPrincipal) =>
              exec.authority.lockAccountExecution!(
                historyCall,
                checking,
                locked,
                readLockedPrincipal,
              ),
          ),
        );
      await dispatchHistory();
      await changeReferencePublication(f.context, published.sourceId, {
        workspaceId: f.a.workspaceId,
        requestId: randomUUID(),
        expectedRevision: 1,
        action: 'delete',
      });
      await expect(dispatchHistory()).rejects.toMatchObject({
        code: 'AUTHORIZATION_DENIED',
      });
      expect(writeHistory).toHaveBeenCalledOnce();

      // Historical plugin bindings still exist after unplugging the app.
      // Current BrandMedia provenance must not admit a model reference.
      await addEmployeeInstanceModule(
        f.context,
        {
          workspaceId: f.a.workspaceId,
          instanceId: f.a.employeeInstanceId,
          release: brandMediaRelease,
          requestId: randomUUID(),
        },
        db,
      );
      const historicalGrant = await db.begin((tx) =>
        readAccountBrandMediaGrant(tx, f.a),
      );
      expect(historicalGrant).toBeTypeOf('string');
      const reserved = reserve.mock.calls.length;
      await expect(
        resolveAndRedeem({
          sessionId: f.a.nativeSessionId,
          adapterId: guest.modelAdapterId,
          recipient: activeAttempt.recipient,
          provider: route.provider,
          model: route.model,
          brandMediaGrant: historicalGrant,
          brandMediaHistory: [
            { kind: 'article', id: randomUUID(), revision: 1 },
          ],
        }),
      ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
      expect(reserve).toHaveBeenCalledTimes(reserved);
    } finally {
      await attached.close();
      currentAuthority.close();
      if (prevStorageRoot === undefined)
        delete process.env.ALLRICE_STORAGE_ROOT;
      else process.env.ALLRICE_STORAGE_ROOT = prevStorageRoot;
      await rm(storageRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it('keeps the live Team return delivery tools and pair through the sealed native observer while fencing the other tools', async (test) => {
    const f = await setup({ crossWorkspaceColleague: true });
    await openModelGate(test);
    const active = AbortSignal.any([test.signal, AbortSignal.timeout(45_000)]);
    const db = isolated.db;
    const host = f.initial;
    const queue = createDEntryTaskQueue(db, f.hostStore);
    await queue.configureAccount(host.personId, 2);

    // Enable the real managed skills. Team is admitted by the human Queue.
    const { epoch: teamEpoch } = await db.begin((tx) =>
      readDEntryTeamAccess(tx, f.a),
    );
    if (!teamEpoch) throw Error('Expected a colleague for Lead A');
    const enqueueHuman = (requestId: string, text: string) =>
      queue.enqueuePrompt(
        f.context,
        f.a,
        { requestId, input: { text } },
        active,
        undefined,
        { guardFirstPrompt: true },
      );

    const { skills } = await readOfficialSkillSources(
      active,
      vocationalManagedTools,
    );
    const market = skills.find(({ name }) => name === 'market-data');
    if (!market) throw Error('Expected official market-data skill');
    const marketTools = vocationalTools.filter(({ ref }) =>
      market.requiredToolRefs.includes(ref),
    );
    expect(marketTools.length).toBeGreaterThanOrEqual(2);
    const marketQuoteTool = marketTools.find(
      ({ ref }) => ref === 'market.quote',
    )!;
    expect(marketQuoteTool).toBeDefined();

    const verifySelection = async (
      candidate: typeof f.context,
      tx: TransactionSql,
    ) => {
      await requireEmployeePanelsAccess(
        candidate,
        {
          employeeInstanceId: f.a.employeeInstanceId,
          workspaceId: f.a.workspaceId,
          threadId: f.a.threadId,
        },
        tx,
        { activeThread: true },
      );
    };
    const installedMarket = await manageOfficialVocationalSkill(
      f.context,
      {
        source: 'official',
        workspaceId: f.a.workspaceId,
        installationId: market.id,
        requestId: randomUUID(),
        expectedRevision: 0,
        operation: 'install',
      },
      verifySelection,
      vocationalManagedTools,
    );
    const enabledMarket = await manageOfficialVocationalSkill(
      f.context,
      {
        source: 'official',
        workspaceId: f.a.workspaceId,
        installationId: market.id,
        requestId: randomUUID(),
        expectedRevision: installedMarket.revision,
        operation: 'enable',
        instanceId: f.a.employeeInstanceId,
      },
      verifySelection,
      vocationalManagedTools,
    );
    expect(enabledMarket.enabledEmployeeIds).toContain(f.a.employeeInstanceId);
    const deliveryRefs = [
      'workspace.export.create',
      'workspace.document.read',
      'workspace.skill.read',
    ];
    const deliveryTools = vocationalTools.filter(({ ref }) =>
      deliveryRefs.includes(ref),
    );
    const exportTool = deliveryTools.find(
      ({ ref }) => ref === 'workspace.export.create',
    )!;
    const operations = skills.find(({ name }) => name === 'operations-review')!;
    await manageOfficialVocationalSkill(
      f.context,
      {
        source: 'official',
        workspaceId: f.a.workspaceId,
        installationId: operations.id,
        requestId: randomUUID(),
        expectedRevision: 0,
        operation: 'enable',
        instanceId: f.a.employeeInstanceId,
      },
      verifySelection,
      vocationalManagedTools,
    );

    // 2. Start real Worker reverse HTTP endpoint backed by real sessions.ts / team-lease.ts / PG.
    const secret = 'e'.repeat(64);
    const capability = 'vocational-team-return-e2e';
    const vocationalReads: Array<{
      mode: boolean | 'projection';
      refs: string[] | undefined;
    }> = [];
    const [hostRow] = await db<{ job_id: string }[]>`
      select job_id from allrice_d_entry_account_hosts where person_id=${host.personId}`;
    const hostJobId = hostRow!.job_id;
    const leaseSockets: Array<() => void> = [];
    let watchedEntry: Entry | undefined;
    const writeRoster = teamListHttp(f);
    const reverse = createServer((request, reply) => {
      void (async () => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            generation: string;
            command: string;
            args: Record<string, unknown>;
          };
          expect(request.url).toBe('/v1/account-control');
          expect(request.headers['x-allrice-account-control']).toBe(secret);
          expect(body.generation).toBe(host.generation);
          const json = (value: unknown, status = 200) =>
            reply
              .writeHead(status, { 'content-type': 'application/json' })
              .end(JSON.stringify(value));
          if (body.command === 'delegate') {
            const call = reverseRequest.parse(body);
            if (call.command !== 'delegate') throw Error('Missing Team call');
            return await writeRoster(call.args, reply, active);
          }
          if (
            body.command === 'read-turn-prep' ||
            body.command === 'read-turn-dispatch'
          ) {
            expect(body.args.id).toBe(f.a.nativeSessionId);
            const receipt = {
              sessionBinding: { binding: f.a, peerEmployeeIds: [] },
              modelRoute: null,
            };
            if (body.command === 'read-turn-dispatch') return json(receipt);
            const [task] = await db<{ input: Record<string, unknown> }[]>`
              select input from allrice_d_entry_task_queue where id=${activeTaskId}`;
            const turn = await readAccountGuestSession({
              session: f.a,
              request: { id: f.a.nativeSessionId, vocational: true },
              adapter: { vocationalTools },
              requestId: randomUUID(),
              signal: active,
            });
            return json({
              ...receipt,
              sessionBinding: {
                ...receipt.sessionBinding,
                vocational: turn.vocational,
              },
              teamIntent: task?.input.builtInDelegation,
              brandMediaGrant: null,
            });
          }
          if (body.command === 'read-session') {
            const result = await readAccountGuestSession({
              session: f.a,
              request: body.args as Parameters<
                typeof readAccountGuestSession
              >[0]['request'],
              adapter: { vocationalTools },
              requestId: randomUUID(),
              signal: active,
            });
            if (body.args.vocational) {
              vocationalReads.push({
                mode: body.args.vocational as boolean | 'projection',
                refs: result.vocational,
              });
            }
            return json(result);
          }
          if (body.command === 'read-ant-collab-grant') {
            return json(
              await readAccountGuestTeamGrant(
                f.a,
                body.args.forExecution === true ? true : undefined,
                undefined,
                active,
                body.args.withTeamAvailability === true ? true : undefined,
              ),
            );
          }
          if (body.command === 'read-subagent-grant') {
            return json(
              await readAccountGuestSubagentGrant(
                f.a,
                undefined,
                active,
                body.args.returnProjection === true ? true : undefined,
              ),
            );
          }
          if (body.command === 'watch-tool-grants') {
            const stop = new AbortController();
            const entryStop = new AbortController();
            const closeLease = () => {
              stop.abort();
              entryStop.abort();
            };
            leaseSockets.push(closeLease);
            request.once('close', closeLease);
            const job = { jobId: hostJobId };
            const entry = {
              host,
              job,
              stop: entryStop,
              unpublished: false,
            } as unknown as Entry;
            watchedEntry = entry;
            await streamAccountToolGrants(
              {
                entry,
                job,
                origin: { binding: f.a },
                id: f.a.nativeSessionId,
                receivedAt: nodePerformance.now(),
                verify: async () => {},
              } as unknown as Parameters<typeof streamAccountToolGrants>[0],
              reply,
              AbortSignal.any([active, stop.signal]),
            ).catch(() => {});
            return;
          }
          return json(null, 404);
        } catch {
          if (!reply.headersSent) reply.writeHead(403).end();
        }
      })();
    });

    // 3. Boot real DSH runtime + real staged production account-guest-control.js
    //    + real allrice-native-web-owner.mjs prompt/delegation observers + GatewayLlmAdapter.
    const sessionDir = await mkdtemp(
      join(tmpdir(), 'allrice-team-return-vocational-e2e-'),
    );
    test.onTestFinished(() => rm(sessionDir, { recursive: true, force: true }));
    const guestDir = join(sessionDir, 'staged-guest');
    const stagedFiles = await readStageAAccountGuestFiles(guestDir);
    await Promise.all(
      stagedFiles.map(async ({ path, contents, mode }) => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, contents, { mode });
      }),
    );
    const guestRequire = createRequire(import.meta.url);
    const terminalPlugin = guestRequire(
      join(guestDir, 'account-terminal-provider.js'),
    ) as typeof AccountTerminalProvider;
    const guestControlPlugin = guestRequire(
      join(guestDir, 'account-guest-control.js'),
    ) as typeof ProductionGuest;
    const ctx = new Context();
    const ownerModuleUrl = new URL(
      '../../dsh/allrice-native-web-owner.mjs',
      import.meta.url,
    );
    const ownerModule = (await import(ownerModuleUrl.href)) as {
      withVocationalToolPublication: Parameters<
        ReturnType<
          typeof createAccountVocationalTools
        >['tools']['setVocationalTools']
      >[1];
      observeNativePrompts(
        scope: unknown,
        lifetime: AbortSignal,
        capture: () => boolean,
        recordSkillResource?: unknown,
        recordAccountToolDenial?: unknown,
      ): ((value: unknown, req: { signal: AbortSignal }) => Response) & {
        attest(
          session: unknown,
          id: string,
          cursor: number,
          turn: number,
          human: unknown,
        ): Pick<
          NativeRequestObservation,
          'human' | 'teamReturn' | 'proofState'
        >;
        canCompactBeforeStep(occurrence: unknown): boolean;
        vocationalClaim(
          session: unknown,
          origin: unknown,
        ): boolean | 'team-return';
        recordVocationalDispatch(
          session: unknown,
          tools: GenerateOptions['tools'],
        ): void;
        returnVocationalTools(
          session: unknown,
          attemptId: string,
        ): { name: string; version: string }[];
        claimed(session: unknown, message: unknown, turn: number): boolean;
      };
      observeDelegatedInputs(
        scope: unknown,
        observedClaim?: (
          session: unknown,
          message: unknown,
          turn: number,
        ) => boolean,
      ): {
        antOrigin(id: string): unknown;
        antBusy(lead?: string): { busy: boolean; revision: number };
        antChildren(lead: string): string[];
        drainAntChildren(lead: string, drain: unknown): Promise<void>;
        brandMediaOrigin(id: string, phase: string): unknown;
        toolTurn(id: string): 'human' | 'schedule' | 'mixed' | 'goal' | 'other';
        turn(session: unknown): number | null;
        isTeamChild(id: string): boolean;
      };
      observePromptOrigins(
        scope: unknown,
        live: unknown,
        cursor: number,
        turn: number | null,
        purpose: string,
        delegations: unknown,
        signal: AbortSignal,
        canCompactBeforeStep?: (occurrence: unknown) => boolean,
      ): Promise<{
        delegated: boolean;
        inherited: unknown[];
        scheduled?: unknown[];
        request: {
          human: {
            occurrence: unknown;
            sequence: number;
            digest: string;
          } | null;
          toolSchemas?: Array<{
            name: string;
            description: string;
            parameters: unknown;
          }>;
        } | null;
      } | null>;
    };

    const routes = new Map<string, (req: Request) => Promise<Response>>();
    let nextModelReply:
      | {
          calls?: Array<{ id: ToolCallId; name: string; arguments: string }>;
          text: string;
        }
      | undefined;
    const outboundToolNames: string[][] = [];
    const outboundMessages: unknown[] = [];
    const llmServer = createServer((req, res) => {
      void (async () => {
        const bodyChunks: Buffer[] = [];
        for await (const chunk of req) bodyChunks.push(Buffer.from(chunk));
        const parsed = JSON.parse(
          Buffer.concat(bodyChunks).toString('utf8'),
        ) as {
          tools?: Array<{ name: string }>;
          messages: unknown;
        };
        outboundMessages.push(parsed.messages);
        outboundToolNames.push((parsed.tools ?? []).map(({ name }) => name));
        const plan = nextModelReply;
        if (plan?.calls?.length) {
          const calls = plan.calls;
          nextModelReply = { text: plan.text };
          res.writeHead(200, { 'content-type': 'application/x-ndjson' });
          res.end(
            [
              ...calls.flatMap((call, index) => [
                { type: 'block-start', index, blockType: 'tool-call' },
                {
                  type: 'tool-call-delta',
                  index,
                  id: call.id,
                  name: call.name,
                  argumentsDelta: call.arguments,
                },
                {
                  type: 'block-end',
                  index,
                  block: { type: 'tool-call', ...call },
                },
              ]),
              { type: 'finish', reason: { kind: 'tool-calls' } },
            ]
              .map((frame) => JSON.stringify(frame))
              .join('\n') + '\n',
          );
          return;
        }
        const text = plan?.text ?? 'ok';
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end(
          [
            { type: 'block-start', index: 0, blockType: 'text' },
            { type: 'text-delta', index: 0, text },
            { type: 'block-end', index: 0, block: { type: 'text', text } },
            { type: 'finish', reason: { kind: 'stop' } },
          ]
            .map((frame) => JSON.stringify(frame))
            .join('\n') + '\n',
        );
      })();
    });

    const leadSessionId = SessionId(f.a.nativeSessionId);
    const activeObservers: Array<{ cancel(): Promise<unknown> }> = [];
    let activeTurnKind: 'human' | 'teamReturn' = 'human';
    let activeTaskId = '';
    let activeClaimId = '';
    let activeReturn: Parameters<
      typeof prepareVocationalAdmission
    >[0]['teamReturnVocational'];
    let beforeVocationalPrepare:
      ((request: GenerateOptions) => Promise<void>) | undefined;
    let lastVocationalPrepareError: unknown;
    let beforeReference:
      | ((session: ReturnType<Context['sessions']['create']>) => Promise<void>)
      | undefined;
    let currentAttempt:
      { id: string; turn: number; cursor: number } | undefined;
    const recordedAdmissions: Array<{
      turnKind: 'human' | 'teamReturn';
      hasClaim: boolean | 'team-return';
      vocationalVersionsCount: number;
      admittedRefs: string[];
    }> = [];

    try {
      reverse.listen(0, '127.0.0.1');
      await once(reverse, 'listening');
      const reversePort = (reverse.address() as AddressInfo).port;
      llmServer.listen(0, '127.0.0.1');
      await once(llmServer, 'listening');
      const llmPort = (llmServer.address() as AddressInfo).port;

      await ctx.plugin(AgentRegistry);
      await ctx.plugin(jsonlPersistence, {
        root: sessionDir,
        compression: 'none',
      });
      await ctx.plugin(SessionStore);
      await ctx.plugin(SessionProjectionRegistry);
      await ctx.plugin(SkillRegistry, {});
      await ctx.plugin(SystemPrompt, {});
      await ctx.plugin(ToolRuntime, {});
      await ctx.plugin(LlmRuntime);
      await ctx.plugin(AgentLoop, {});
      const origStateOf = ctx.sessionProjections.stateOf.bind(
        ctx.sessionProjections,
      );
      vi.spyOn(ctx.sessionProjections, 'stateOf').mockImplementation(((
        session: Parameters<typeof origStateOf>[0],
        key: Parameters<typeof origStateOf>[1],
      ) =>
        key === 'agentPreset'
          ? f.a.preset.agentPreset
          : origStateOf(session, key)) as typeof origStateOf);
      const storageTables = new Map<string, Map<string, unknown>>();
      const services = {
        agentPresets: { composedPreset: () => f.a.preset.agentPreset },
        attachments: { publish() {} },
        connection: {
          fetch: {
            register(route: {
              path: string;
              fetch: (req: Request) => Promise<Response>;
            }) {
              routes.set(route.path, route.fetch);
            },
          },
        },
        shellEnv: { collect: () => ({}) },
        workingDirectory: { ensure: async () => f.a.cwd },
        sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
        storageDomain: {
          async open() {
            return {
              table(name: string) {
                let table = storageTables.get(name);
                if (!table) storageTables.set(name, (table = new Map()));
                return {
                  get: (key: string) => table.get(key),
                  put: async (key: string, value: unknown) => {
                    table.set(key, value);
                  },
                  entries: () => table.entries(),
                };
              },
              async close() {},
            };
          },
        },
        workspaceRegistry: {
          list: () => [
            {
              id: f.a.nativeWorkspaceId,
              path: f.a.cwd,
              sessionIds: [leadSessionId],
            },
          ],
        },
        subagents: {
          getProvider: () => ({
            name: 'spawn',
            capabilities: { depthLimit: true },
          }),
          resolveMaxDepth: () => 1,
        },
        sessionController: {
          async inspect(targetId: SessionId) {
            const session = ctx.sessions.get(targetId);
            if (!session) throw Error('Missing test session');
            return {
              meta: session.header,
              inheritedEventCount: session.inheritedEventCount,
              events: session.snapshotEvents(),
            };
          },
        },
        sessionQuery: {
          async observeSession(targetId: SessionId) {
            const live = ctx.sessions.get(targetId);
            if (!live) throw Error('Missing live test session');
            return {
              source: 'live' as const,
              header: live.header,
              events: live.snapshotEvents(),
              inheritedEventCount: live.inheritedEventCount,
              cursor: live.seq - 1,
              [Symbol.dispose]() {},
            };
          },
        },
      };
      for (const name of [
        ...guestControlPlugin.inject,
        'sessionController',
        'sessionQuery',
      ]) {
        if (name !== 'subprocess' && !ctx.get(name))
          ctx.provide(name, services[name as keyof typeof services] ?? {});
      }

      const cliPath = import.meta.filename;
      await ctx.plugin(terminalPlugin, { cliPath });
      await ctx.plugin(guestControlPlugin, {
        host,
        seal: { runtimeDigest: 'fixture', bwrapSha256: 'fixture' },
        employees: [],
        presets: [],
        plugins: [
          { name: '@deepseek-ai/dsh-tool-bash' },
          {
            name: '@deepseek-ai/dsh-tool-todo',
            config: { allowParallelInProgress: true },
          },
          { name: '@deepseek-ai/dsh-tool-skill' },
        ],
        cliPath,
        reverseOrigin: 'http://127.0.0.1:' + reversePort,
        secret,
        egressCapability: capability,
        turnContext: true,
        attachmentUploadMaxBytes: 1024,
        previewMaxBytes: 1024,
      });

      const ready = ctx.get('allriceAccountGuestReady') as {
        withTurnPrep: ReturnType<typeof createGuestTurnContext>['withPrep'];
        allowsVocationalClaim(id: string): boolean;
        recordAccountToolDenial: unknown;
        recordSkillResource: unknown;
        prepareTeamModelRequest(
          request: GenerateOptions,
          isTeamCompaction?: (
            sessionId: string,
            signal: AbortSignal,
          ) => Promise<boolean>,
          nativeSubagent?: { epoch?: string; tools: boolean },
        ): Promise<{ request: GenerateOptions } | undefined>;
        setAntProof(...args: unknown[]): () => void;
        recordModelDisclosure: ReturnType<
          typeof installModelDisclosureHistory
        >['record'];
        readModelDisclosure: ReturnType<
          typeof installModelDisclosureHistory
        >['read'];
      } & ReturnType<typeof createAccountVocationalTools>['tools'];

      ctx.on(
        'system-prompt/assemble',
        (_assembly, context, next) => ready.withTurnPrep(context, next, active),
        { global: true, prepend: true },
      );

      const promptFacts = ownerModule.observeNativePrompts(
        ctx,
        active,
        () => true,
        ready.recordSkillResource,
        ready.recordAccountToolDenial,
      );
      const delegations = ownerModule.observeDelegatedInputs(
        ctx,
        promptFacts.claimed,
      );
      const releaseAntProof = ready.setAntProof(
        delegations.antOrigin,
        delegations.antBusy,
        delegations.antChildren,
        delegations.drainAntChildren,
        delegations.brandMediaOrigin,
        delegations.toolTurn,
      );
      const releaseVocational = await ready.setVocationalTools(
        vocationalTools,
        ownerModule.withVocationalToolPublication,
      );
      const nativeAssistantFrames: SessionFollowFrame[] = [];
      const followFrame =
        NativeSession.methods['session/follow'].result.create();
      ctx.on(
        'agent/assistant-stream',
        ({ agent, frame }) => {
          if (agent.id !== leadSessionId) return;
          if (frame.type === 'start') {
            nativeAssistantFrames.length = 0;
            currentAttempt = {
              id: frame.attemptId,
              turn: frame.turn,
              cursor: agent.session.seq - 1,
            };
          }
          nativeAssistantFrames.push(
            followFrame.parse({
              type: 'assistant-stream',
              frame:
                frame.type === 'start'
                  ? { ...frame, startedAfterSeq: agent.session.seq - 1 }
                  : frame,
            }),
          );
        },
        { global: true },
      );

      // Register GatewayLlmAdapter with exact allrice-native-web-owner.mjs
      // prepareVocationalModelRequest + prepareTeamModelRequest + Worker prepareVocationalAdmission flow.
      ctx.llm.registerAdapter(
        ['fixture'],
        new GatewayLlmAdapter(`http://127.0.0.1:${llmPort}/v1/stream`, 'test', {
          provider: 'fixture',
          model: 'model',
          modelInfo: {
            provider: 'fixture',
            id: 'model',
            name: 'Fixture',
            toolUpdate: 'in-history',
          },
          async prepareTeamModelRequest(request) {
            const signal = request.signal
              ? AbortSignal.any([request.signal, active])
              : active;
            const session = request.sessionId
              ? ctx.sessions.get(request.sessionId)
              : undefined;
            const turn = session ? delegations.turn(session) : null;
            const readVocational =
              !request.purpose &&
              !!session &&
              turn != null &&
              Boolean(
                request.tools?.some(({ name }) =>
                  name.startsWith('mcp__allrice__vocational_'),
                ),
              );
            const adopted = readVocational
              ? await ownerModule.observePromptOrigins(
                  ctx,
                  session,
                  session.seq - 1,
                  turn,
                  request.purpose ?? 'assistant',
                  delegations,
                  signal,
                  promptFacts.canCompactBeforeStep,
                )
              : null;
            if (beforeVocationalPrepare) {
              const hook = beforeVocationalPrepare;
              beforeVocationalPrepare = undefined;
              await hook(request);
            }
            const vocationalClaim =
              readVocational && promptFacts.vocationalClaim(session, adopted);
            let projected: GenerateOptions;
            try {
              projected =
                (await ready.prepareVocationalModelRequest(
                  request,
                  vocationalClaim,
                  signal,
                )) ?? request;
            } catch (error) {
              lastVocationalPrepareError = error;
              throw error;
            }
            const team = (await ready.prepareTeamModelRequest(
              projected,
              undefined,
              {
                tools: false,
              },
            )) ?? { request: projected };
            if (vocationalClaim === 'team-return')
              promptFacts.recordVocationalDispatch(session, team.request.tools);
            return team;
          },
          async resolveCallReference(callInput, callSignal, purpose) {
            if (purpose) return 'v'.repeat(43);
            const signal = callSignal ?? active;
            const session = ctx.sessions.get(leadSessionId)!;
            if (beforeReference) {
              const accept = beforeReference;
              beforeReference = undefined;
              await accept(session);
            }
            const turn = delegations.turn(session);
            const origin = await ownerModule.observePromptOrigins(
              ctx,
              session,
              session.seq - 1,
              turn,
              'assistant',
              delegations,
              signal,
              promptFacts.canCompactBeforeStep,
            );
            const hasClaim = promptFacts.vocationalClaim(session, origin);
            const vocationalToolVersions =
              hasClaim === 'team-return'
                ? promptFacts.returnVocationalTools(session, currentAttempt!.id)
                : hasClaim
                  ? (origin?.request?.toolSchemas ?? []).flatMap((schema) => {
                      const def = vocationalTools.find(
                        ({ name }) => name === schema.name,
                      );
                      return def
                        ? [{ name: def.name, version: def.version }]
                        : [];
                    })
                  : undefined;
            const attested: Pick<
              NativeRequestObservation,
              'human' | 'teamReturn' | 'proofState'
            > = currentAttempt
              ? promptFacts.attest(
                  session,
                  currentAttempt.id,
                  currentAttempt.cursor,
                  currentAttempt.turn,
                  origin?.request?.human,
                )
              : { human: null, proofState: 'no-matching-attempt' };
            const observation = {
              request: {
                provider: 'fixture',
                model: 'model',
                digest: 'sha256:' + '1'.repeat(64),
              },
              human: attested.human,
              ...(attested.teamReturn && {
                teamReturn: attested.teamReturn,
              }),
              proofState: attested.proofState,
              firstMemoryAttempt: false,
              originalHuman: null,
              memoryToolVersions: null,
              ...(vocationalToolVersions && { vocationalToolVersions }),
            };
            const admission = await prepareVocationalAdmission(
              {
                context: f.context,
                session: f.a,
                memoryPrompt:
                  activeTurnKind === 'human'
                    ? ({ revoked: active } as never)
                    : undefined,
                teamReturnVocational: activeReturn,
                vocationalSource: {
                  instanceId: host.instanceId,
                  leaseEpoch: host.leaseEpoch,
                  generation: host.generation,
                  taskId: activeTaskId,
                  taskClaimId: activeClaimId,
                  loginSessionId: f.context.sessionId!,
                },
                goal: undefined,
                messages: undefined,
                execution: {
                  runId: activeTaskId,
                  executionId: activeTaskId,
                },
                attempt: { delegated: false },
                lockVocationalAdmission: async () => {},
                assertAdmission: async () => {},
              },
              observation,
              signal,
            );
            ready.recordModelDisclosure(
              leadSessionId,
              callInput,
              'assistant',
              currentAttempt,
            );
            recordedAdmissions.push({
              turnKind: activeTurnKind,
              hasClaim,
              vocationalVersionsCount: vocationalToolVersions?.length ?? 0,
              admittedRefs: Object.keys(admission?.declarations ?? {}).sort(),
            });
            return 'v'.repeat(43);
          },
        }),
      );

      const controlFetch = routes.get('/api/allrice-account/control')!;
      const callControl = async (command: string, args: unknown) => {
        const res = await controlFetch(
          new Request('http://127.0.0.1/api/allrice-account/control', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-allrice-account-control': secret,
            },
            body: JSON.stringify({
              generation: host.generation,
              command,
              args,
            }),
          }),
        );
        expect(res.status).toBe(200);
        return res.json() as Promise<{ value: unknown }>;
      };

      const owner = await ctx.agents.create({
        sessionId: leadSessionId,
        agentOptions: { provider: 'fixture', model: 'model' },
        meta: { cwd: f.a.cwd },
      });
      try {
        const openPromptObserver = (scopeId: string, requestId: string) => {
          const response = promptFacts(
            {
              id: randomUUID(),
              action: 'observe-prompt',
              sessionId: leadSessionId,
              scopeId,
              requestId,
            },
            { signal: active },
          );
          const reader = response.body!.getReader();
          activeObservers.push(reader);
          return reader;
        };

        // --- TURN 1: Ordinary human turn with enabled official vocational skill + Team delegation ---
        const leadReqId = randomUUID();
        const leadPromptTask = await enqueueHuman(
          leadReqId,
          '请委派同事 B 回报确认码 42。',
        );
        const leadClaim = (await queue.reserve(host))!;
        const leadArmed = (await queue.arm(host, leadClaim, 'dispatch'))!;
        const leadScope = leadArmed.attempt!.attemptId;
        activeTurnKind = 'human';
        activeTaskId = leadArmed.id;
        activeClaimId = leadArmed.claimId;
        openPromptObserver(leadScope, leadReqId);
        nextModelReply = { text: '已派给同事 B 处理。' };
        owner.agent.send(
          createUserMessage({
            content: [{ type: 'text', text: '请委派同事 B 回报确认码 42。' }],
            source: {
              kind: 'user',
              rpcId: leadReqId,
              principal: { kind: 'allrice-d-entry', scopeId: leadScope },
            } as never,
          }),
          'next-turn',
          true,
        );
        await owner.agent.whenIdle();
        expect(
          owner.agent.session
            .snapshotEvents()
            .findLast(({ type }) => type === 'turn/end')?.data,
        ).toMatchObject({ reason: { kind: 'completed' } });
        const afterTurn1Seq = owner.agent.session.seq;
        const turn1HeaderNames = (
          owner.agent.session.requestHeader()?.tools ?? []
        ).map(({ name }) => name);
        expect(turn1HeaderNames).toContain(marketQuoteTool.name);
        expect(turn1HeaderNames).toContain(DEntryDelegationToolName);
        expect(recordedAdmissions.at(-1)).toMatchObject({
          turnKind: 'human',
          hasClaim: true,
          admittedRefs: expect.arrayContaining(market.requiredToolRefs),
        });

        // Mark Lead Turn 1 accepted, run real colleague delegation + completion -> enqueue real teamReturnToLead!
        const leadUserEvent = owner.agent.session
          .snapshotEvents()
          .findLast(({ type }) => type === 'user/message')!;
        const leadAccepted = {
          executionId: leadArmed.id,
          attemptId: leadArmed.attempt!.attemptId,
          receiptId:
            leadUserEvent.type === 'user/message'
              ? leadUserEvent.data.id
              : randomUUID(),
          messageId:
            leadUserEvent.type === 'user/message'
              ? leadUserEvent.data.id
              : randomUUID(),
          cursor: leadUserEvent.seq,
        };
        expect(await queue.accepted(host, leadArmed, leadAccepted)).toBe(true);
        await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
          values (${leadPromptTask.id},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
        await db`insert into allrice_d_entry_business_run_origins (run_id,origin)
          values (${leadPromptTask.id},${db.json({
            employee: {
              session: f.a,
              rootNativeSessionId: f.a.nativeSessionId,
            },
            source: { kind: 'human', loginSessionId: f.context.sessionId },
          })})`;
        const delegRequestId = randomUUID();
        const delegatedTask = await queue.enqueueDelegation(
          host,
          f.b,
          {
            requestId: delegRequestId,
            input: {
              delegation: {
                runId: leadPromptTask.id,
                nativeSessionId: f.a.nativeSessionId,
                callId: randomUUID(),
              },
              teamReturnAuthorization: {
                kind: 'built-in',
                grantEpoch: teamEpoch,
              },
              request: {
                sessionId: f.b.nativeSessionId,
                requestId: delegRequestId,
                mode: 'queue',
                content: [{ type: 'text', text: '请回报确认码 42' }],
              },
            },
          },
          active,
        );
        const memberClaim = (await queue.reserve(host))!;
        expect(memberClaim.id).toBe(delegatedTask.id);
        const memberArmed = (await queue.arm(host, memberClaim, 'dispatch'))!;
        const memberAccepted = acceptance(memberArmed);
        expect(await queue.accepted(host, memberArmed, memberAccepted)).toBe(
          true,
        );
        await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
          values (${delegatedTask.id},${host.organizationId},${f.b.workspaceId},${host.personId},'running','{}')`;
        const member = await modelInbox(f, f.b, {
          accepted: {
            requestId: memberArmed.requestId,
            receipt: memberAccepted,
          },
          active,
        });
        const sendMember = vi.fn(async () => {});
        await member.admission.withDelegationDelivery!(active, sendMember);
        expect(sendMember).toHaveBeenCalledOnce();
        await db`insert into allrice_d_entry_a2_revocation_freezes
          (organization_id,scope_kind,workspace_id,subject_id,cutoff,retry_until)
          values (${host.organizationId},'instance',${f.a.workspaceId},${f.a.employeeInstanceId},1,
            clock_timestamp()+interval '1 minute')`;
        try {
          await expect(
            db.begin((tx) => member.admission.lockAdmission(active, tx)),
          ).rejects.toBeInstanceOf(AccountAuthorityLeaseBusy);
          const checking = AbortSignal.any([active, AbortSignal.timeout(300)]);
          await expect(
            member.admission.withDelegationDelivery!(checking, sendMember),
          ).rejects.toThrow();
          expect(sendMember).toHaveBeenCalledOnce();
        } finally {
          await db`delete from allrice_d_entry_a2_revocation_freezes where subject_id=${f.a.employeeInstanceId}`;
        }
        await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${f.a.threadId}`;
        try {
          await expect(
            db.begin((tx) => member.admission.lockAdmission(active, tx)),
          ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
          await expect(
            member.admission.withDelegationDelivery!(active, sendMember),
          ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
          expect(sendMember).toHaveBeenCalledOnce();
        } finally {
          await db`update allrice_chat_sessions set archived_at=null where id=${f.a.threadId}`;
        }
        await db`update allrice_runs set state='succeeded' where id=${delegatedTask.id}`;
        await db`update allrice_runs set state='succeeded' where id=${leadPromptTask.id}`;
        expect(
          await queue.terminal(
            host,
            memberArmed,
            'succeeded',
            memberAccepted.receiptId,
            memberAccepted,
          ),
        ).toBe(true);
        expect(
          await queue.terminal(
            host,
            leadArmed,
            'succeeded',
            leadAccepted.receiptId,
            leadAccepted,
          ),
        ).toBe(true);

        const [delivery] = await readDEntryTeamReturns(
          db,
          host,
          leadPromptTask.id,
        );
        expect(delivery).toBeDefined();
        const restoreRunningVm = Error(
          'Restore the running fixture after checking cold demand',
        );
        await expect(
          db.begin(async (tx) => {
            await tx`update person_virtual_machines set phase='stopped',egress_receipt=null,
            stopped_at=clock_timestamp() where person_id=${host.personId}`;
            await tx`update allrice_d_entry_account_hosts set phase='stopped',stop_reason='crash',
            stop_receipt=${randomUUID()} where person_id=${host.personId}`;
            expect(await readTeamTaskPluginGrant(tx, f.a)).toBeNull();
            expect(await readDEntryBacklogWakeBatch(null, tx)).toContainEqual(
              expect.objectContaining({
                personId: host.personId,
                threadId: f.a.threadId,
                loginSessionId: f.login.id,
              }),
            );
            await tx`update allrice_sessions set revoked_at=clock_timestamp() where id=${f.login.id}`;
            expect(
              await readDEntryBacklogWakeBatch(null, tx),
            ).not.toContainEqual(
              expect.objectContaining({ personId: host.personId }),
            );
            throw restoreRunningVm;
          }),
        ).rejects.toBe(restoreRunningVm);
        const returnText =
          teamReturnInstruction +
          '\n' +
          JSON.stringify({
            originatingRunId: leadPromptTask.id,
            reports: [
              {
                delegationId: delegatedTask.id,
                employee: 'Colleague B',
                status: 'succeeded',
                task: '请回报确认码 42',
                result: '确认码 42',
              },
            ],
          });
        const checkOldPreference = vi.fn(async () => true);
        const enqueueReturn = () =>
          queue.enqueueTeamReturn(
            host,
            delivery!,
            returnText,
            teamEpoch,
            [delegatedTask.id],
            checkOldPreference,
            active,
          );
        const holdingQuota = gatewayDeferred<number>();
        const releaseQuota = deferred();
        const cancelWriter = db.begin(async (tx) => {
          await tx`select person_id from allrice_d_entry_task_quotas where person_id=${host.personId} for update`;
          const [writer] = await tx<
            { pid: number }[]
          >`select pg_backend_pid() as pid`;
          holdingQuota.resolve(writer!.pid);
          await releaseQuota.promise;
        });
        const writerPid = await holdingQuota.promise;
        const raced = enqueueReturn().then(
          () => null,
          (error: unknown) => error,
        );
        try {
          await vi.waitFor(
            async () => {
              const [waiting] = await db`select pid from pg_stat_activity
              where datname=current_database() and ${writerPid}=any(pg_blocking_pids(pid))`;
              expect(waiting?.pid).toBeTypeOf('number');
            },
            { timeout: 350, interval: 10 },
          );
          await db.begin(async (tx) => {
            const [lead] = await tx`select id from allrice_d_entry_task_queue
              where id=${leadPromptTask.id} for update nowait`;
            expect(lead?.id).toBe(leadPromptTask.id);
            await tx`update allrice_d_entry_task_queue set input=input || '{"teamReturnDismissed":true}'::jsonb
              where id=${leadPromptTask.id}`;
          });
        } finally {
          releaseQuota.resolve();
          await cancelWriter;
        }
        expect(await raced).toMatchObject({ code: 'authorization_denied' });
        await db`update allrice_d_entry_task_queue set input=input-'teamReturnDismissed'::text where id=${leadPromptTask.id}`;
        const returnTask = await enqueueReturn();
        expect(checkOldPreference).not.toHaveBeenCalled();
        const returnClaim = (await queue.reserve(host))!;
        expect(returnClaim.id).toBe(returnTask.id);
        const returnArmed = (await queue.arm(host, returnClaim, 'dispatch'))!;
        const prepared = await prepareAccountTeamReturn(
          (use) =>
            db
              .begin(async (tx) => ({ value: await use(active, tx) }))
              .then(({ value }) => value),
          host,
          f.a,
          returnArmed,
          checkOldPreference,
          active,
        );
        expect(prepared?.history).toEqual({
          teamEpoch,
          runId: leadPromptTask.id,
          memberIds: [delegatedTask.id],
        });
        expect(checkOldPreference).not.toHaveBeenCalled();
        const returnScope = returnArmed.attempt!.attemptId;
        const returnReqId = returnArmed.requestId as SessionRequestId;
        const returnNotice = createUserMessage({
          content: [{ type: 'text', text: teamReturnInstruction }],
          source: {
            kind: 'user',
            rpcId: returnReqId,
            principal: { kind: 'allrice-d-entry', scopeId: returnScope },
          } as never,
        });
        const returnAccepted = {
          ...acceptance(returnArmed),
          messageId: returnNotice.id,
        };
        expect(await queue.accepted(host, returnArmed, returnAccepted)).toBe(
          true,
        );
        await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
          values (${returnTask.id},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
        const returnModel = await modelInbox(f, f.a, {
          accepted: {
            requestId: returnArmed.requestId,
            receipt: returnAccepted,
          },
          teamGrantEpoch: teamEpoch,
          active,
        });
        const writeReturn = vi.fn(async () => {});
        await returnModel.admission.withTeamFirstWrite!(active, () =>
          db.begin((tx) =>
            withDEntryAccountFirstModelDispatch(
              f.context,
              f.a,
              active,
              writeReturn,
              tx,
              (_locked, checking, readPrincipal) =>
                returnModel.admission.lockAdmission(
                  checking,
                  tx,
                  readPrincipal,
                ),
            ),
          ),
        );
        expect(returnModel.pin).toHaveBeenCalledOnce();
        expect(writeReturn).toHaveBeenCalledOnce();
        await expect(
          createProductionAccountModel(returnModel.owner)(
            host,
            { ...returnModel.selection, teamDelegationOffered: true },
            'assistant',
            active,
          ),
        ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
        const publishReturn = vi.fn(async () => {});
        await returnModel.admission.withTeamReturnDelivery!(
          active,
          publishReturn,
        );
        await db`update allrice_sessions set revoked_at=clock_timestamp() where id=${f.login.id}`;
        try {
          await expect(
            returnModel.admission.withTeamReturnDelivery!(
              active,
              publishReturn,
            ),
          ).rejects.toThrow();
          expect(publishReturn).toHaveBeenCalledOnce();
        } finally {
          await db`update allrice_sessions set revoked_at=null where id=${f.login.id}`;
        }

        // Confirm real PG Worker state reproduces the exact PR #368 condition:
        // active teamReturnOnly delegation -> vocational:true returns [] while vocational:'projection' returns market-data!
        expect(
          await db.begin((tx) => readActiveDelegationState(tx, f.a)),
        ).toEqual({ taskId: returnTask.id, teamReturnOnly: true });
        expect(
          (
            await readAccountGuestSession({
              session: f.a,
              request: { id: f.a.nativeSessionId, vocational: true },
              adapter: { vocationalTools },
              requestId: randomUUID(),
              signal: active,
            })
          ).vocational,
        ).toEqual([]);
        expect(
          (
            await readAccountGuestSession({
              session: f.a,
              request: { id: f.a.nativeSessionId, vocational: 'projection' },
              adapter: { vocationalTools },
              requestId: randomUUID(),
              signal: active,
            })
          ).vocational,
        ).toEqual(expect.arrayContaining(market.requiredToolRefs));

        // --- TURN 2: teamReturnToLead on Lead A ---
        await callControl('prepare-delegated-tool-prompt', {
          binding: {
            nativeSessionId: f.a.nativeSessionId,
            parentNativeSessionId: f.a.parentNativeSessionId,
            cwd: f.a.cwd,
            preset: f.a.preset,
          },
          scopeId: returnScope,
          requestId: returnReqId,
          teamReturn: {
            teamEpoch,
            runId: leadPromptTask.id,
            memberIds: [delegatedTask.id],
          },
        });
        vocationalReads.length = 0;
        activeTurnKind = 'teamReturn';
        activeTaskId = returnArmed.id;
        activeClaimId = returnArmed.claimId;
        activeReturn = {
          authority: {
            issuer: {
              runId: leadPromptTask.id,
              nativeSessionId: f.a.nativeSessionId,
              callId: returnReqId,
            },
            authorization: { kind: 'built-in', grantEpoch: teamEpoch },
            messageId: returnNotice.id,
            memberIds: [delegatedTask.id],
          },
          readPrompt: async () => null,
          async prepareLock() {
            return async () => {};
          },
        };
        const returnObserver = {
          id: randomUUID(),
          sessionId: leadSessionId,
          scopeId: returnScope,
          requestId: returnReqId,
        };
        const reader = promptFacts(
          { ...returnObserver, action: 'observe-prompt', memoryCalls: true },
          { signal: active },
        ).body!.getReader();
        activeObservers.push(reader);
        const sealedFacts: unknown[] = [];
        const resultText = 'fixture-export-receipt-only-from-sealed-handler';
        const rejectedObjectId = randomUUID();
        const rejectedReadId = ToolCallId(randomUUID());
        const successfulReadId = ToolCallId(randomUUID());
        const returnedFile = await seedHistoryFile(f, leadPromptTask.id);
        const fileMarker = 'staged return-file content';
        const docTool = deliveryTools.find(
          ({ ref }) => ref === 'workspace.document.read',
        )!;
        const correction = '请改用本任务已授权文件的标识。';
        const consume = (async () => {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            const frame = new TextDecoder().decode(value).trim();
            if (!frame.startsWith('memory-call ')) continue;
            const { ticket, fact } = JSON.parse(frame.slice(12));
            sealedFacts.push(fact);
            expect(
              promptFacts(
                {
                  ...returnObserver,
                  action: 'memory-call-result',
                  ticket,
                  nativeRequestRef: null,
                  result:
                    fact.callId === successfulReadId
                      ? {
                          outcome: 'result',
                          text: fileMarker,
                          skillSource: {
                            name: 'operations-review',
                            revision: 'sha256:' + 'a'.repeat(64),
                            returnFileProofId: returnedFile.fileProof,
                          },
                        }
                      : fact.name === docTool.name
                        ? {
                            outcome: 'rejected',
                            code: 'TOOL_RESOURCE_UNAVAILABLE',
                            text: correction,
                          }
                        : { outcome: 'result', text: resultText },
                },
                { signal: active },
              ).ok,
            ).toBe(true);
          }
        })();
        const returnRequestStart = outboundToolNames.length;
        const exportedCallId = ToolCallId(randomUUID());
        const blockedCallId = ToolCallId(randomUUID());
        nextModelReply = {
          calls: [
            {
              id: exportedCallId,
              name: exportTool.name,
              arguments: JSON.stringify({
                format: 'docx',
                fileName: 'return',
                content: 'Report 42',
              }),
            },
            {
              id: rejectedReadId,
              name: docTool.name,
              arguments: JSON.stringify({ objectId: rejectedObjectId }),
            },
            {
              id: successfulReadId,
              name: docTool.name,
              arguments: JSON.stringify({ objectId: returnedFile.file }),
            },
            {
              id: blockedCallId,
              name: marketQuoteTool.name,
              arguments: JSON.stringify({ symbol: 'AAPL' }),
            },
          ],
          text: '已收到同事 B 回报的确认码 42。',
        };
        owner.agent.send(returnNotice, 'next-turn', true);
        await owner.agent.whenIdle();
        await consume;
        expect(sealedFacts).toHaveLength(3);
        for (const callId of [
          exportedCallId,
          rejectedReadId,
          successfulReadId,
        ]) {
          const exact = sealedFacts.find(
            (fact) => (fact as { callId: string }).callId === callId,
          );
          expect(exact).toMatchObject({
            callId,
            teamReturn: {
              kind: 'team-return',
              occurrence: { messageId: returnNotice.id },
            },
          });
          expect(exact).not.toHaveProperty('human');
        }
        const outboundReturnTools = outboundToolNames.slice(returnRequestStart);
        expect(outboundReturnTools).toHaveLength(2);
        const expectedDelivery = deliveryTools.map(({ name }) => name).sort();
        for (const offered of outboundReturnTools)
          expect(
            offered
              .filter((name) => name.startsWith('mcp__allrice__vocational_'))
              .sort(),
          ).toEqual(expectedDelivery);
        expect(outboundReturnTools[0]).toEqual(outboundReturnTools[1]);
        const subsequent = JSON.stringify(outboundMessages.at(-1));
        expect(subsequent).toContain(exportedCallId);
        expect(subsequent).toContain(resultText);
        expect(subsequent).toContain(fileMarker);
        expect(subsequent).toContain('上一步有工具调用在执行前被拒绝');
        expect(subsequent).not.toContain('AAPL');
        expect(subsequent).not.toContain(rejectedObjectId);
        expect(subsequent).not.toContain(rejectedReadId);
        expect(subsequent).toContain(correction);
        expect(
          owner.agent.session
            .snapshotEvents()
            .findLast(({ type }) => type === 'turn/end')?.data,
        ).toMatchObject({ reason: { kind: 'completed' } });
        expect(vocationalReads.every(({ mode }) => mode === 'projection')).toBe(
          true,
        );
        expect(vocationalReads.length).toBeGreaterThanOrEqual(1);
        const turn2Admissions = recordedAdmissions.filter(
          ({ turnKind }) => turnKind === 'teamReturn',
        );
        expect(turn2Admissions.length).toBeGreaterThanOrEqual(2);
        for (const entry of turn2Admissions) {
          expect(entry).toEqual({
            turnKind: 'teamReturn',
            hasClaim: 'team-return',
            vocationalVersionsCount: 3,
            admittedRefs: deliveryRefs.toSorted(),
          });
        }
        const blockedToolResult = owner.agent.session
          .snapshotEvents()
          .find(
            (event) =>
              event.type === 'tool/result' &&
              event.data.message.toolCallId === blockedCallId,
          );
        expect(
          blockedToolResult?.type === 'tool/result' &&
            blockedToolResult.data.message.isError,
        ).toBe(true);
        expect(
          blockedToolResult?.type === 'tool/result'
            ? JSON.stringify(blockedToolResult.data.message.content)
            : '',
        ).toContain('D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE');
        // Team delegation tool is stripped from outbound LLM payload during teamReturn.
        expect(outboundToolNames.at(-1)).not.toContain(
          DEntryDelegationToolName,
        );

        // Complete teamReturn task in PG.
        await db`update allrice_runs set state='succeeded' where id=${returnTask.id}`;
        expect(
          await queue.terminal(
            host,
            returnArmed,
            'succeeded',
            returnAccepted.receiptId,
            returnAccepted,
          ),
        ).toBe(true);

        // --- TURN 3: Follow-up human turn proves zero UX-2 tool churn and restored strict checks ---
        const followReqId = randomUUID();
        const followTask = await enqueueHuman(
          followReqId,
          '收到，继续查行情。',
        );
        const followClaim = (await queue.reserve(host))!;
        const followArmed = (await queue.arm(host, followClaim, 'dispatch'))!;
        const followScope = followArmed.attempt!.attemptId;
        vocationalReads.length = 0;
        activeTurnKind = 'human';
        activeReturn = undefined;
        activeTaskId = followTask.id;
        activeClaimId = followArmed.claimId;
        openPromptObserver(followScope, followReqId);
        const todoMarker = 'staged Guest todo from a protected Team return';
        const rosterName = 'staged authorized roster name';
        await db`update allrice_employee_instances set profile=profile || ${db.json({ name: rosterName })}
          where id=${f.b.employeeInstanceId}`;
        const rosterCallId = ToolCallId(randomUUID());
        const followMessage = createUserMessage({
          content: [{ type: 'text', text: '收到，继续查行情。' }],
          source: {
            kind: 'user',
            rpcId: followReqId,
            principal: { kind: 'allrice-d-entry', scopeId: followScope },
          } as never,
        });
        let followAccepted: DEntryTaskNativeAcceptance | undefined;
        beforeReference = async (session) => {
          const event = session
            .snapshotEvents()
            .findLast(
              (event) =>
                event.type === 'user/message' &&
                event.data.id === followMessage.id,
            );
          if (!event) throw Error('Missing the native Team list issuer');
          followAccepted = {
            ...acceptance(followArmed),
            messageId: followMessage.id,
            cursor: event.seq,
          };
          expect(await queue.accepted(host, followArmed, followAccepted)).toBe(
            true,
          );
          await db.begin(async (tx) => {
            await tx`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
              values (${followTask.id},${host.organizationId},${f.a.workspaceId},${host.personId},'running','{}')`;
            await tx`insert into allrice_d_entry_business_run_origins (run_id,origin)
              values (${followTask.id},${tx.json({
                employee: {
                  session: f.a,
                  rootNativeSessionId: f.a.nativeSessionId,
                },
                source: { kind: 'human', loginSessionId: f.context.sessionId },
              })})`;
          });
        };
        nextModelReply = {
          text: '好的，准备查询行情。',
          calls: [
            {
              id: ToolCallId(randomUUID()),
              name: 'todo_write',
              arguments: JSON.stringify({
                todos: [{ content: todoMarker, status: 'pending' }],
              }),
            },
            {
              id: rosterCallId,
              name: DEntryDelegationToolName,
              arguments: JSON.stringify({ operation: 'list' }),
            },
          ],
        };
        owner.agent.send(followMessage, 'next-turn', true);
        await owner.agent.whenIdle();
        expect(
          owner.agent.session
            .snapshotEvents()
            .findLast(({ type }) => type === 'turn/end')?.data,
        ).toMatchObject({ reason: { kind: 'completed' } });
        expect(vocationalReads.some(({ mode }) => mode === true)).toBe(true);
        expect(recordedAdmissions.at(-1)).toMatchObject({
          turnKind: 'human',
          hasClaim: true,
          admittedRefs: expect.arrayContaining(market.requiredToolRefs),
        });
        // Zero UX-2 tool-registry churn events across Turn 1 -> Turn 2 (teamReturn) -> Turn 3 (human)!
        const churnEvents = owner.agent.session
          .snapshotEvents()
          .filter(
            (event) =>
              event.seq > afterTurn1Seq &&
              event.type === 'developer/message' &&
              event.data.message.source.kind === 'tool-registry',
          );
        expect(churnEvents).toEqual([]);

        if (!followAccepted)
          throw Error('Missing the settled Team list issuer');
        await db`update allrice_runs set state='succeeded' where id=${followTask.id}`;
        expect(
          await queue.terminal(
            host,
            followArmed,
            'succeeded',
            followAccepted.receiptId,
            followAccepted,
          ),
        ).toBe(true);

        const nativeJournal = owner.agent.session.snapshotEvents();
        const rosterResult = nativeJournal.find(
          (event) =>
            event.type === 'tool/result' &&
            event.data.message.toolCallId === rosterCallId,
        );
        expect(rosterResult?.data).toMatchObject({
          message: { isError: false },
          meta: {
            allriceAccountTeamSource: {
              roster: true,
              teamSubjects: [f.b.employeeInstanceId],
            },
          },
        });
        expect(JSON.stringify(rosterResult)).toContain(rosterName);
        const todo = nativeJournal.findLast(
          (event) => event.type === 'todo/write',
        );
        expect(todo?.data).toMatchObject({
          todos: [expect.objectContaining({ content: todoMarker })],
        });
        const entered = deferred();
        const release = deferred();
        const { records } = NativeSession.methods['session/events'].result
          .create()
          .parse({
            records: nativeJournal.map((event) => ({ type: 'event', event })),
            hasMore: false,
          });
        const page = {
          records,
          projections: {
            asOfSeq: nativeJournal.at(-1)!.seq,
            values: {
              todos: todo!.data.todos.map(({ content, status }) => ({
                content,
                status,
              })),
            },
          },
        };
        const browser: string[] = [];
        const observe = (
          frame: unknown,
          signal: AbortSignal,
          cursor: DEntryModelFollowCursor,
        ) => ready.readModelDisclosure(leadSessionId, frame, signal, cursor);
        const nativeFile = nativeJournal.find(
          (event) =>
            event.type === 'tool/result' &&
            event.data.message.toolCallId === successfulReadId,
        );
        if (nativeFile?.type !== 'tool/result')
          throw Error('Missing the successful native file result');
        expect(nativeFile.data.message.isError).toBe(false);
        const fileEntered = deferred();
        const allowFile = deferred();
        const fileFrames: string[] = [];
        const fileDelivery = followModelInWorkbench(
          f,
          async function* () {
            yield { type: 'event', event: nativeFile };
          },
          active,
          fileFrames,
          {
            observe,
            nativeClaim: {},
            async finalGate(frame, proof, caller) {
              if (JSON.parse(frame).value.event?.type !== 'tool/result') return;
              expect(frame).toContain(fileMarker);
              expect(
                proof?.proofs[proof.frame ?? -1]?.returnFileProofIds,
              ).toEqual([returnedFile.fileProof]);
              fileEntered.resolve();
              await waitForPromptFact(allowFile.promise, caller);
            },
          },
        );
        let fileWithdrawn = false;
        try {
          await Promise.race([
            fileEntered.promise,
            fileDelivery.then(() => {
              throw Error('Native file result skipped the Web write gate');
            }),
          ]);
          await db`delete from allrice_file_references where object_id=${returnedFile.file}`;
          fileWithdrawn = true;
          allowFile.resolve();
          await fileDelivery;
          expect(fileFrames.join('')).not.toContain(fileMarker);
          expect(fileFrames.join('')).toContain('history-unavailable');
        } finally {
          allowFile.resolve();
          await Promise.allSettled([fileDelivery]);
          if (fileWithdrawn)
            await db`insert into allrice_file_references
              (organization_id,workspace_id,object_id,session_id,owner_id,file_name)
              values (${host.organizationId},${f.a.workspaceId},${returnedFile.file},${f.a.threadId},${host.personId},'sealed.txt')`;
        }
        const pending = followModelInWorkbench(
          f,
          async function* () {
            yield* nativeAssistantFrames;
            yield { type: 'event', event: todo };
          },
          active,
          browser,
          {
            observe,
            nativeClaim: {},
            assistantStream: true,
            async finalGate(frame, proof, caller) {
              const value = JSON.parse(frame).value;
              if (value.frame?.type !== 'end') return;
              expect(value.frame.outcome.kind).toBe('committed');
              expect(
                proof?.proofs[proof.frame ?? -1]?.teamHistoryReturns,
              ).toEqual([
                expect.objectContaining({ runId: leadPromptTask.id }),
              ]);
              entered.resolve();
              await waitForPromptFact(release.promise, caller);
            },
          },
        );
        try {
          await Promise.race([
            entered.promise,
            pending.then(() => {
              throw Error('Staged Guest terminal skipped the Web write gate');
            }),
          ]);
          await db`update allrice_memberships set active=false where organization_id=${host.organizationId}
            and workspace_id=${f.b.workspaceId} and user_id=${host.personId}`;
          release.resolve();
          await pending;
          expect(browser.join('')).not.toContain(todoMarker);
          expect(browser.join('')).toContain('history-unavailable');
          expect(browser.join('')).toContain('"kind":"abandoned"');
          const [seat] = await db<{ id: string; role: 'admin' | 'member' }[]>`
            select id,role from allrice_memberships where organization_id=${host.organizationId}
              and user_id=${host.personId} and workspace_id=${f.a.workspaceId} and active`;
          if (!seat)
            throw Error('Missing current workspace seat for catalog check');
          expect(seat.role).toBe('admin');
          try {
            for (const role of ['admin', 'member'] as const) {
              await db`update allrice_memberships set role=${role} where id=${seat.id}`;
              const context = await authenticateSession(f.login.token, {
                organizationId: host.organizationId,
                workspaceId: f.a.workspaceId,
              });
              if (!context) throw Error('Missing current browser login');
              expect(context.memberships).toContainEqual(
                expect.objectContaining({ workspaceId: f.a.workspaceId, role }),
              );
              const restored: string[] = [];
              const catalogs: string[] = [];
              await followModelInWorkbench(
                { ...f, context },
                async function* () {},
                active,
                restored,
                {
                  observe,
                  nativeClaim: { baseline: page },
                  catalogReplies: catalogs,
                },
              );
              expect(catalogs).toHaveLength(1);
              expect(catalogs[0]).not.toContain(todoMarker);
              expect(
                JSON.parse(catalogs[0]!).result.value.items,
              ).toContainEqual(
                expect.objectContaining({ sessionId: leadSessionId }),
              );
              expect(restored.join('')).not.toContain(todoMarker);
              expect(restored.join('')).not.toContain(rosterName);
              expect(restored.join('')).toContain('已派给同事 B 处理。');
              const snapshot = restored
                .map((frame) => JSON.parse(frame))
                .find(({ value }) => value?.type === 'snapshot').value;
              expect(snapshot.projections.values.todos).toBeNull();
            }
          } finally {
            await db`update allrice_memberships set role=${seat.role} where id=${seat.id}`;
          }

          // The production model recheck reports the same member loss to the
          // Guest. Let the real lease feed drive the next model projection.
          const report = {
            runId: leadPromptTask.id,
            memberIds: [delegatedTask.id],
          };
          const replayReqId = randomUUID();
          const replayTask = await enqueueHuman(replayReqId, '继续普通对话。');
          const replayClaim = (await queue.reserve(host))!;
          const replayArmed = (await queue.arm(host, replayClaim, 'dispatch'))!;
          const replayScope = replayArmed.attempt!.attemptId;
          const replayAccepted = acceptance(replayArmed);
          expect(await queue.accepted(host, replayArmed, replayAccepted)).toBe(
            true,
          );
          const exclude = vi.fn(
            (
              id: string,
              epoch: string,
              kind: 'subjects' | 'returns',
              source: string,
            ) => {
              if (!watchedEntry)
                throw Error('Missing the staged Guest Team lease');
              noteAccountTeamHistoryRevoked(
                watchedEntry,
                id,
                epoch,
                kind,
                source,
              );
            },
          );
          const deniedReplay = await modelInbox(f, f.a, {
            active,
            accepted: { requestId: replayReqId, receipt: replayAccepted },
            teamGrantEpoch: teamEpoch,
            history: { teamHistoryReturns: [report] },
            excludeTeamHistory: exclude,
          });
          const deliver = deniedReplay.admission.withTeamHistoryDelivery;
          if (!deliver)
            throw Error('Reopened Team history bypassed its delivery check');
          const write = vi.fn(async () => {});
          await expect(deliver(active, write)).rejects.toMatchObject({
            code: 'AUTHORIZATION_DENIED',
          });
          expect(write).not.toHaveBeenCalled();
          expect(exclude).toHaveBeenCalledWith(
            leadSessionId,
            teamEpoch,
            'returns',
            report.runId,
          );
          activeTaskId = replayTask.id;
          activeClaimId = replayArmed.claimId;
          openPromptObserver(replayScope, replayReqId);
          const prior = '已收到同事 B 回报的确认码 42。';
          beforeVocationalPrepare = async (raw) => {
            expect(JSON.stringify(raw.messages)).toContain(prior);
            await vi.waitFor(async () => {
              const projection = await ready.prepareTeamModelRequest(
                raw,
                undefined,
                { tools: false },
              );
              expect(
                JSON.stringify(projection?.request.messages),
              ).not.toContain(prior);
              expect(JSON.stringify(projection?.request.messages)).toContain(
                '已派给同事 B 处理。',
              );
            });
          };
          nextModelReply = { text: '普通对话已恢复。' };
          owner.agent.send(
            createUserMessage({
              content: [{ type: 'text', text: '继续普通对话。' }],
              source: {
                kind: 'user',
                rpcId: replayReqId,
                principal: { kind: 'allrice-d-entry', scopeId: replayScope },
              } as never,
            }),
            'next-turn',
            true,
          );
          const beforeReplay = outboundMessages.length;
          await owner.agent.whenIdle();
          expect(outboundMessages).toHaveLength(beforeReplay + 1);
          const replay = JSON.stringify(outboundMessages.at(-1));
          expect(replay).toContain('已派给同事 B 处理。');
          expect(replay).not.toContain(prior);
          expect(replay).not.toContain(todoMarker);
          expect(replay).not.toContain(rosterName);
          expect(
            await queue.terminal(
              host,
              replayArmed,
              'succeeded',
              replayAccepted.receiptId,
              replayAccepted,
            ),
          ).toBe(true);
        } finally {
          release.resolve();
          await Promise.allSettled([pending]);
          await db`update allrice_memberships set active=true where organization_id=${host.organizationId}
            and workspace_id=${f.b.workspaceId} and user_id=${host.personId}`;
        }

        // --- TURN 4 (Negative): genuine mid-turn revocation on a non-delegated human turn MUST throw D_ENTRY_ACCOUNT_GUEST_REVOKED ---
        const revokedReqId = randomUUID();
        const revokedTask = await f.prompt(
          f.a,
          revokedReqId,
          '再查一次 AAPL 报价。',
        );
        const revokedClaim = (await queue.reserve(host))!;
        const revokedArmed = (await queue.arm(host, revokedClaim, 'dispatch'))!;
        const revokedScope = revokedArmed.attempt!.attemptId;
        vocationalReads.length = 0;
        lastVocationalPrepareError = undefined;
        activeTurnKind = 'human';
        activeTaskId = revokedTask.id;
        activeClaimId = revokedArmed.claimId;
        openPromptObserver(revokedScope, revokedReqId);
        // Disable market-data in PostgreSQL right after system-prompt/assemble announces it,
        // before prepareVocationalModelRequest runs its non-projection refresh.
        beforeVocationalPrepare = async () => {
          await manageOfficialVocationalSkill(
            f.context,
            {
              source: 'official',
              workspaceId: f.a.workspaceId,
              installationId: market.id,
              requestId: randomUUID(),
              expectedRevision: enabledMarket.revision,
              operation: 'disable',
              instanceId: f.a.employeeInstanceId,
            },
            verifySelection,
            vocationalManagedTools,
          );
          expect(ready.allowsVocationalClaim(f.a.nativeSessionId)).toBe(true);
        };
        nextModelReply = { text: 'should not be sent after revocation' };
        owner.agent.send(
          createUserMessage({
            content: [{ type: 'text', text: '再查一次 AAPL 报价。' }],
            source: {
              kind: 'user',
              rpcId: revokedReqId,
              principal: { kind: 'allrice-d-entry', scopeId: revokedScope },
            } as never,
          }),
          'next-turn',
          true,
        );
        await owner.agent.whenIdle();
        expect(lastVocationalPrepareError).toBeInstanceOf(Error);
        expect((lastVocationalPrepareError as Error).message).toBe(
          'D_ENTRY_ACCOUNT_GUEST_REVOKED',
        );
        expect(
          vocationalReads.some(
            ({ mode, refs }) =>
              mode === true &&
              !market.requiredToolRefs.some((ref) => refs?.includes(ref)),
          ),
        ).toBe(true);
        expect(
          owner.agent.session
            .snapshotEvents()
            .findLast(({ type }) => type === 'turn/end')?.data,
        ).toMatchObject({ reason: { kind: 'error' } });
      } finally {
        await owner.dispose();
        await releaseVocational();
        releaseAntProof();
      }
    } finally {
      for (const close of leaseSockets) close();
      await Promise.allSettled(activeObservers.map((r) => r.cancel()));
      await ctx.fiber.dispose();
      reverse.closeAllConnections();
      await new Promise<void>((resolve) => reverse.close(() => resolve()));
      llmServer.closeAllConnections();
      await new Promise<void>((resolve) => llmServer.close(() => resolve()));
    }
  }, 60_000);

  it('admits steered multi-prompt turns in account-model.ts, records contributingRequestIds, rejects forged prompts, and enforces steered login revocation (S1, S2)', async (test) => {
    await openModelGate(test);
    const f = await setup();
    const queue = createDEntryTaskQueue(isolated.db, f.hostStore);
    const { db } = isolated;
    await changeTeamTaskPlugin(
      f.context,
      await requireEmployeePanelsAccess(
        f.context,
        {
          workspaceId: f.a.workspaceId,
          employeeInstanceId: f.a.employeeInstanceId,
        },
        db,
      ),
      {
        operation: 'install',
        revision: 0,
        employeeIds: [f.a.employeeInstanceId],
      },
      test.signal,
      db,
    );
    const teamGrantEpoch = await db.begin((tx) =>
      readTeamTaskPluginGrant(tx, f.a),
    );
    if (!teamGrantEpoch) throw Error('Missing Team grant');

    // 1. Enqueue & promote root task R to running on primary login session.
    const rootReqId = randomUUID();
    const rootTask = await f.prompt(f.a, rootReqId, '初始主任务消息');
    const reserved = await queue.reserve(f.initial);
    expect(reserved?.id).toBe(rootTask.id);
    const armed = (await queue.arm(f.initial, reserved!, 'dispatch'))!;
    const rootReceipt = acceptance(armed);
    expect(await queue.accepted(f.initial, armed, rootReceipt)).toBe(true);

    // 2. Enqueue & steer queued prompt Q using a distinct second login session
    // for the same user so we can test independent login revocation of the steer!
    const steerLoginId = randomUUID();
    await isolated.db`insert into allrice_sessions (id,user_id,token_hash,expires_at)
      values (${steerLoginId},${f.initial.personId},${randomBytes(32).toString('hex')},clock_timestamp()+interval '1 day')`;
    const steerContext = {
      ...f.context,
      sessionId: steerLoginId,
    };
    const steerReqId = `steer-msg-${randomUUID()}`;
    const steerTask = await queue.enqueuePrompt(
      steerContext,
      f.a,
      {
        requestId: steerReqId,
        input: {
          request: {
            requestId: steerReqId,
            sessionId: f.a.nativeSessionId,
            mode: 'queue',
            content: [{ type: 'text', text: '中途补充插话要求' }],
          },
        },
      },
      AbortSignal.timeout(5_000),
    );
    const begin = await queue.beginSteerQueued(
      f.initial,
      steerContext,
      steerTask.id,
      f.a.threadId,
    );
    expect(begin.kind).toBe('armed');
    if (begin.kind !== 'armed') throw Error('expected armed steer');
    const steerMsgId = `steered-occ-${randomUUID()}`;
    expect(
      await queue.commitSteerQueued(
        f.initial,
        steerTask.id,
        begin.attempt.attemptId,
        { receiptId: steerMsgId, messageId: steerMsgId, cursor: 9 },
      ),
    ).toBe(true);

    // 3. Build real createProductionAccountModel against real PG.
    const rootPrompt = {
      sessionId: f.a.nativeSessionId,
      messageId: rootReceipt.messageId,
      requestId: rootReqId,
      scopeId: armed.attempt!.attemptId,
      turn: 1,
    };
    const validSteeredPrompt = {
      sessionId: f.a.nativeSessionId,
      messageId: steerMsgId,
      requestId: steerReqId,
      scopeId: begin.attempt.attemptId,
      turn: 1,
    };
    let currentPrompts = [rootPrompt, validSteeredPrompt];
    const nativeAttemptId = randomUUID();
    const currentAttempt = () => ({
      kind: 'assistant' as const,
      id: nativeAttemptId,
      turn: 1,
      cursor: SessionSeq(12),
      sourceTurn: 1,
      rootSessionId: f.a.nativeSessionId,
      delegated: false,
      inheritedPromptIndexes: [],
      observation: null,
      recipient: 'e'.repeat(43),
      prompts: currentPrompts,
      promptIds: currentPrompts.map((p) => p.requestId),
      scheduled: undefined,
    });
    const guest: AccountNativeModelGuest = {
      nativeInstanceId: randomUUID(),
      modelAdapterId: 'd'.repeat(64),
      revoked: signal,
      readNativeAttemptFor: async () => currentAttempt(),
      withNativeModelFirstWrite: async (_address, _opening, active, send) => {
        await send(active);
      },
      async readScheduleCatalog() {
        return [];
      },
      async readScheduleDelivery() {
        return undefined;
      },
      async readManagedModelImageFor() {
        throw Error('No fixture image');
      },
    };
    const authorize = createProductionAccountModel({
      runJournalOwners: () => [],
      async currentModel() {
        return {
          key: f.initial,
          guest,
          sessions: f.sessionNative,
          readAcceptedMessage: async () => null,
        };
      },
    });
    const selector = {
      sessionId: f.a.nativeSessionId,
      adapterId: guest.modelAdapterId!,
      recipient: 'e'.repeat(43),
    };

    // 3a. Valid admitted steer [M1, M2] is ADMITTED with root anchor M1 and
    // full prompt tuple [M1, M2] (which execution.ts persists to contributingRequestIds).
    const admitted = await authorize(f.initial, selector, 'assistant', signal);
    expect(admitted.requestId).toBe(rootReqId);
    expect(admitted.attempt.prompts.map((p) => p.requestId)).toEqual([
      rootReqId,
      steerReqId,
    ]);
    await expect(admitted.assertAdmission(signal)).resolves.toBeUndefined();

    // Also authorize a session-title attempt on the same steered turn so we can
    // verify non-tx terminal delivery revocation after R succeeds (P1-1, S1).
    const titleGuest: AccountNativeModelGuest = {
      ...guest,
      readNativeAttemptFor: async () => ({
        ...currentAttempt(),
        kind: 'session-title' as const,
        turn: null,
      }),
    };
    const authorizeTitle = createProductionAccountModel({
      runJournalOwners: () => [],
      async currentModel() {
        return {
          key: f.initial,
          guest: titleGuest,
          sessions: f.sessionNative,
          readAcceptedMessage: async () => null,
        };
      },
    });
    const titleAdmitted = await authorizeTitle(
      f.initial,
      selector,
      'session-title',
      signal,
    );

    // 3b. Brand-media grant strictly rejects steered multi-prompt turns fail-closed.
    await expect(
      authorize(
        f.initial,
        { ...selector, brandMediaGrant: 'grant-1' },
        'assistant',
        signal,
      ),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });

    // 3c. Forged 2nd prompt (mismatched scopeId) is DENIED fail-closed.
    currentPrompts = [
      rootPrompt,
      { ...validSteeredPrompt, scopeId: randomUUID() },
    ];
    await expect(
      authorize(f.initial, selector, 'assistant', signal),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });

    // 3d. Complete R cleanly while steerLoginId is valid: non-tx session-title
    // terminal delivery SUCCEEDS. Then revoking steerLoginId DENIES non-tx
    // session-title terminal delivery (P1-1, P1-4, S1)!
    currentPrompts = [rootPrompt, validSteeredPrompt];
    const protectedTurn = await authorize(
      f.initial,
      {
        ...selector,
        teamGrantEpoch,
        teamHistorySubjects: [f.b.employeeInstanceId],
      },
      'assistant',
      test.signal,
    );
    await db`insert into allrice_runs (id,organization_id,workspace_id,owner_id,state,execution_spec)
      values (${rootTask.id},${f.initial.organizationId},${f.a.workspaceId},${f.initial.personId},'running','{}') on conflict (id) do nothing`;
    const writeProtected = protectedTurn.withTeamHistoryDelivery;
    if (!writeProtected) throw Error('Protected Team delivery was bypassed');
    const write = vi.fn(async () => {});
    const pins: unknown[][] = [];
    const debug = db.options.debug;
    db.options.debug = (...args) => {
      const [, query, parameters] = args;
      if (
        query.includes('order by id for share') &&
        query.includes('from allrice_sessions')
      )
        pins.push(parameters);
      if (typeof debug === 'function') debug(...args);
    };
    try {
      await writeProtected(test.signal, write);
      expect(write).toHaveBeenCalledOnce();
      expect(pins).toHaveLength(1);
      expect(pins[0]?.[1]).toBe(f.initial.personId);
      const loginIds = String(pins[0]?.[0]);
      expect(loginIds).toContain(f.context.sessionId);
      expect(loginIds).toContain(steerLoginId);
    } finally {
      db.options.debug = debug;
    }
    await db`update allrice_sessions set expires_at=clock_timestamp() where id=${steerLoginId}`;
    await expect(writeProtected(test.signal, write)).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    await expect(
      writeProtected(test.signal, write, true),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    expect(write).toHaveBeenCalledOnce();
    await db`update allrice_sessions set expires_at=clock_timestamp()+interval '1 day' where id=${steerLoginId}`;

    // The provider and Guest have finished while both admitted logins were
    // live. Revoking just the steered login must still withhold the buffered
    // native end frame, while completed history uses the current login.
    expect(protectedTurn.liveDisclosureLoginIds).toEqual([
      f.context.sessionId,
      steerLoginId,
    ]);
    await db`update allrice_sessions set expires_at=clock_timestamp()+interval '10 seconds' where id=${steerLoginId}`;
    await db.begin(async (tx) => {
      const login = await modelSelection.readDEntryLoginDispatchDeadline(
        tx as unknown as typeof db,
        f.context,
      );
      const team = {
        teamGrantEpoch,
        teamHistorySubjects: [f.b.employeeInstanceId],
      };
      const visible = await lockDEntryModelDisclosure(
        tx,
        f.initial,
        f.context.sessionId!,
        f.a,
        {
          sourceNativeSessionId: f.a.nativeSessionId,
          proofs: [
            {
              ...team,
              liveLoginIds: [...protectedTurn.liveDisclosureLoginIds!],
            },
            team,
          ],
        },
        test.signal,
        login,
      );
      expect(visible()).toEqual([true, true]);
      const clock = vi
        .spyOn(performance, 'now')
        .mockReturnValue(performance.now() + 11_000);
      try {
        expect(visible()).toEqual([false, true]);
      } finally {
        clock.mockRestore();
      }
    });
    await db`update allrice_sessions set expires_at=clock_timestamp()+interval '1 day' where id=${steerLoginId}`;
    const ctx = new Context();
    await ctx.plugin(SessionStore);
    ctx.provide('tokenMeter', { estimateMessage: () => 1 });
    const history = installModelDisclosureHistory(ctx, z, {
      appendPluginRecord,
      pluginRecordOf,
    });
    const id = SessionId(f.a.nativeSessionId);
    const session = await createFixtureSession(ctx, id, {});
    session.append('turn/start', { turn: 1 });
    const { seq } = session.append('step/start', { turn: 1, step: 1 });
    const attemptId = `${id}:1`;
    history.record(
      id,
      {
        teamGrantEpoch,
        teamHistorySubjects: [f.b.employeeInstanceId],
      },
      'assistant',
      { id: attemptId, cursor: seq },
      protectedTurn.liveDisclosureLoginIds,
    );
    const text = 'authorized live steer response';
    const toolText = 'tool result from steered protected history';
    const callId = ToolCallId(randomUUID());
    const name = 'fixture_tool';
    const event = session.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          source: { provider: 'fixture', model: 'model' },
          content: [
            { type: 'text', text },
            { type: 'tool-call', id: callId, name, arguments: '{}' },
          ],
        }),
        stream: [],
      },
      { surfaceOp: 'append' },
    );
    const call = session.append('tool/call', {
      turn: 1,
      step: 1,
      callId,
      name,
      arguments: '{}',
    });
    const origin = session.append(
      'tool/result',
      {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId,
          isError: false,
          content: [
            { type: 'text', text: toolText + ' returned bytes'.repeat(70) },
          ],
        }),
      },
      { surfaceOp: 'append', sourceEventSeqs: [call.seq] },
    );
    const pruner = new ToolResultPruner(ctx, {
      thresholdChars: 160,
      headChars: 64,
      tailChars: 25,
    });
    const { pruned } = pruner.pruneSession(session);
    expect(pruned).toHaveLength(1);
    expect(pruned[0]!.originalSeq).toBe(origin.seq);
    const replacement = session
      .snapshotEvents()
      .find((event) => event.seq === pruned[0]!.replacementSeq);
    if (!replacement) throw Error('Missing the native pruner replacement');
    const observe = (
      frame: unknown,
      signal: AbortSignal,
      cursor: DEntryModelFollowCursor,
    ) => history.read(id, frame, signal, cursor);
    try {
      for (const delivery of ['terminal', 'event', 'pruned'] as const) {
        const assistantStream = delivery === 'terminal' ? true : undefined;
        const durable = delivery === 'pruned' ? replacement : event;
        const content = delivery === 'pruned' ? toolText : text;
        const entered = deferred();
        const release = deferred();
        const frames: string[] = [];
        const follow = followModelInWorkbench(
          f,
          async function* () {
            if (!assistantStream) {
              yield { type: 'event', event: durable };
              return;
            }
            yield {
              type: 'assistant-stream',
              frame: {
                type: 'start',
                attemptId,
                turn: 1,
                step: 1,
                startedAfterSeq: seq,
                revision: 1,
              },
            };
            yield {
              type: 'assistant-stream',
              frame: {
                type: 'chunk',
                attemptId,
                index: 0,
                time: 0,
                revision: 2,
                chunk: { type: 'text-delta', index: 0, text },
              },
            };
            yield {
              type: 'assistant-stream',
              frame: {
                type: 'end',
                attemptId,
                index: 1,
                revision: 3,
                outcome: {
                  kind: 'committed',
                  eventType: 'assistant/message',
                  seq: event.seq,
                },
              },
            };
          },
          test.signal,
          frames,
          {
            observe,
            nativeClaim: {},
            assistantStream,
            async finalGate(frame, disclosure, caller) {
              const value = JSON.parse(frame).value;
              if (
                assistantStream
                  ? value.frame?.type !== 'end'
                  : value.event?.seq !== durable.seq
              )
                return;
              if (!assistantStream) expect(frame).toContain(content);
              expect(
                disclosure?.proofs[disclosure.frame ?? -1]?.liveLoginIds,
              ).toEqual([f.context.sessionId, steerLoginId]);
              entered.resolve();
              await waitForPromptFact(release.promise, caller);
            },
          },
        );
        try {
          await Promise.race([
            entered.promise,
            follow.then(() => {
              throw Error('Steered attempt fell through the Web end gate');
            }),
          ]);
          if (assistantStream) expect(frames.join('')).toContain(content);
          await db`update allrice_sessions set revoked_at=clock_timestamp() where id=${steerLoginId}`;
          release.resolve();
          await follow;
          if (assistantStream)
            expect(frames.map((frame) => JSON.parse(frame))).toContainEqual(
              expect.objectContaining({
                value: expect.objectContaining({
                  frame: expect.objectContaining({
                    type: 'end',
                    outcome: { kind: 'abandoned' },
                  }),
                }),
              }),
            );
          else {
            expect(frames.join('')).not.toContain(content);
            expect(frames.join('')).toContain('history-unavailable');
          }
        } finally {
          release.resolve();
          await Promise.allSettled([follow]);
          if (delivery !== 'pruned')
            await db`update allrice_sessions set revoked_at=null where id=${steerLoginId}`;
        }
      }
      const completed = session.append('turn/end', {
        turn: 1,
        reason: { kind: 'completed' },
      });
      const replay: string[] = [];
      await followModelInWorkbench(
        f,
        async function* () {
          yield {
            type: 'snapshot',
            cursor: completed.seq,
            records: [event, replacement].map((event) => ({
              type: 'event',
              event,
            })),
            hasMore: false,
          };
        },
        test.signal,
        replay,
        { observe },
      );
      expect(replay.join('')).toContain(text);
      expect(replay.join('')).toContain(toolText);
    } finally {
      await ctx.fiber.dispose();
      await db`update allrice_sessions set revoked_at=null where id=${steerLoginId}`;
    }
    const [rBeforeRevoke] = await isolated.db<{ state: string }[]>`
      select state from allrice_d_entry_task_queue where id=${rootTask.id}`;
    expect(rBeforeRevoke?.state).toBe('running');
    expect(
      await queue.terminal(f.initial, armed, 'succeeded', randomUUID()),
    ).toBe(true);
    await expect(
      titleAdmitted.assertAdmission(signal, undefined, true),
    ).resolves.toBeUndefined();

    await isolated.db`update allrice_sessions set revoked_at=clock_timestamp()
      where id=${steerLoginId}`;
    await expect(
      titleAdmitted.assertAdmission(signal, undefined, true),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });

    // Also verify running-turn revocation denies in-flight assertAdmission and
    // fresh authorize even while R's primary login remains valid!
    const rootReqId2 = randomUUID();
    const rootTask2 = await f.prompt(f.a, rootReqId2, '第二轮主任务');
    const reserved2 = await queue.reserve(f.initial);
    expect(reserved2?.id).toBe(rootTask2.id);
    const armed2 = (await queue.arm(f.initial, reserved2!, 'dispatch'))!;
    const rootReceipt2 = acceptance(armed2);
    expect(await queue.accepted(f.initial, armed2, rootReceipt2)).toBe(true);
    const steerLoginId2 = randomUUID();
    await isolated.db`insert into allrice_sessions (id,user_id,token_hash,expires_at)
      values (${steerLoginId2},${f.initial.personId},${randomBytes(32).toString('hex')},clock_timestamp()+interval '1 day')`;
    const steerReqId2 = `steer-msg2-${randomUUID()}`;
    const steerTask2 = await queue.enqueuePrompt(
      { ...f.context, sessionId: steerLoginId2 },
      f.a,
      {
        requestId: steerReqId2,
        input: {
          request: {
            requestId: steerReqId2,
            sessionId: f.a.nativeSessionId,
            mode: 'queue',
            content: [{ type: 'text', text: '第二轮插话' }],
          },
        },
      },
      AbortSignal.timeout(5_000),
    );
    const begin2 = await queue.beginSteerQueued(
      f.initial,
      { ...f.context, sessionId: steerLoginId2 },
      steerTask2.id,
      f.a.threadId,
    );
    expect(begin2.kind).toBe('armed');
    if (begin2.kind !== 'armed') throw Error('expected armed steer 2');
    const steerMsgId2 = `steered-occ2-${randomUUID()}`;
    expect(
      await queue.commitSteerQueued(
        f.initial,
        steerTask2.id,
        begin2.attempt.attemptId,
        { receiptId: steerMsgId2, messageId: steerMsgId2, cursor: 11 },
      ),
    ).toBe(true);
    currentPrompts = [
      {
        sessionId: f.a.nativeSessionId,
        messageId: rootReceipt2.messageId,
        requestId: rootReqId2,
        scopeId: armed2.attempt!.attemptId,
        turn: 1,
      },
      {
        sessionId: f.a.nativeSessionId,
        messageId: steerMsgId2,
        requestId: steerReqId2,
        scopeId: begin2.attempt.attemptId,
        turn: 1,
      },
    ];
    const admitted2 = await authorize(f.initial, selector, 'assistant', signal);
    await isolated.db`update allrice_sessions set revoked_at=clock_timestamp()
      where id=${steerLoginId2}`;
    await expect(admitted2.assertAdmission(signal)).rejects.toMatchObject({
      code: 'AUTHORIZATION_DENIED',
    });
    await expect(
      authorize(f.initial, selector, 'assistant', signal),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
  }, 30_000);
});
