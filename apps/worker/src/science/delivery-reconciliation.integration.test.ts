import { executeNativeTool } from '../../test/native-tool-call.fixture.js';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  MATERIALS_SCIENCE_PACK_ID,
  type DEntryAccountHostKey,
} from '@allrice/contracts';
import type { DEntryEmployeeSessionNativePort } from '@allrice/d-entry-principal/policy';
import {
  createEgressGateway,
  EgressError,
  type GuestEgressAccess,
} from '@allrice/egress-gateway';
import type {
  PersonVmAdmissionBindingPort,
  PersonVmAdmissionBoundary,
  PersonVmBinding,
} from '@allrice/person-vm';
import {
  addScienceBundleAnnotation,
  restoreScienceWarningDelivery,
  authenticateSession,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryTaskQueue,
  createEmployeeInstance,
  createScienceRevisionDraft,
  createSession,
  dEntryReleasePolicyKey,
  ensureBootstrapPortalPrincipal,
  findDEntryNativeDelivery,
  listScienceBundles,
  listScienceDeliveryReceiptsForThread,
  readScienceBundleSeries,
  recordDEntryBusinessRunOrigin,
  setMeIndustryPackEmployees,
  setOrganizationIndustryPack,
  withDEntryBusinessAuthority,
} from '@allrice/database';
import * as database from '@allrice/database';
import { Context } from '@deepseek-ai/cordis';
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent';
import { ToolCallId, createAssistantMessage } from '@deepseek-ai/dsh-llm';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjections from '@deepseek-ai/dsh-session-projection';
import SessionStore from '@deepseek-ai/dsh-session-store';
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native';
import { createFileArchive } from '@allrice/file-archives';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { ensureGeneralEmployeeInstance } from '../../../../packages/database/src/employees/employee-instances.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from '../../../../packages/database/src/runtime.fixture.ts';
import * as rootPin from '../../../../packages/database/src/d-entry-native-root.ts';
import {
  installAccountEmployeeTools,
  loadAccountEmployeeToolModules,
} from '../native-web/account-employee-tool-guard.js';
import { createEmployeeSessionAuthority } from '../native-web/employee-session-authority.js';
import { createProductionEgressAuthority } from '../person-vm/model-authorization/egress-authority.js';
import {
  reconcileNativeDeliveries,
  type NativeRunJournalOwners,
} from '../person-vm/production-native-run-reconciliation.js';
// @ts-expect-error The sealed guest plugin is copied as JavaScript.
import { observeNativeDeliveries } from '../../dsh/allrice-native-delivery-capture.mjs';
// @ts-expect-error The sealed guest plugin is copied as JavaScript.
import { observeScienceProxyCalls } from '../../dsh/allrice-native-web-owner.mjs';
import {
  CROSSREF_ORIGIN,
  createCitationL1Verifier,
} from './citation-l1-verifier.js';
import {
  createDeliveryScienceGateEvaluator,
  type DeliveryScienceGateMetricEvent,
} from './delivery-science-gate.js';
import {
  MATERIALS_PROJECT_ORIGIN,
  createProductionAccountMaterialsProjectAuthority,
  createTurnMaterialsProjectProxyServices,
  materialsProjectProxyPath,
  type MaterialsProjectProxyMetricEvent,
} from './materials-project-proxy.js';

const coordinate = (parts: (string | number)[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

suite(
  '4.2.5 reconcileNativeDeliveries L1 citation gate end-to-end (real PG)',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let tempDir: string;
    let rwCsvPath: string;
    let platformAdminContext: NonNullable<
      Awaited<ReturnType<typeof authenticateSession>>
    >;

    beforeAll(async () => {
      fixture = await createRuntimeFixtureDatabase({
        ownSchemaOnly: true,
        ownDatabase: true,
      });
      if (!fixture.databaseUrl) throw new Error('Isolated database required');
      vi.stubEnv('DATABASE_URL', fixture.databaseUrl);
      vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
      tempDir = await mkdtemp(join(tmpdir(), 'science-reconcile-'));
      rwCsvPath = join(tempDir, 'retraction-watch.csv');
      await writeFile(
        rwCsvPath,
        [
          'Record ID,OriginalPaperDOI,RetractionDOI,RetractionDate,RetractionNature,Reason',
          '1,10.1038/retracted-materials-2024,10.1038/notice-2024,2024-09-01,Retraction,Fabricated XRD data',
        ].join('\n'),
        'utf8',
      );

      const slug = `sci-rec-admin-${randomUUID().slice(0, 8)}`;
      const principal = await ensureBootstrapPortalPrincipal(
        {
          organizationSlug: slug,
          organizationName: 'Platform Admin',
          workspaceSlug: 'default',
          workspaceName: 'Default',
          email: `${slug}@example.test`,
          displayName: 'Platform Admin',
          role: 'admin',
        },
        fixture.db,
      );
      await fixture.db`
      update allrice_organizations
      set slug = 'allrice-platform'
      where id = ${principal.organizationId}`;
      const login = await createSession(principal.user.id);
      platformAdminContext = (await authenticateSession(login.token, {
        organizationId: principal.organizationId,
        workspaceId: principal.workspaceId,
      }))!;
      vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', principal.user.email);
    }, 120_000);

    afterAll(async () => {
      try {
        await database.closeDatabase();
        await fixture?.close();
        if (tempDir) await rm(tempDir, { recursive: true, force: true });
      } finally {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
      }
    }, 30_000);

    async function seedLiveRun(enableMaterialsPack: boolean) {
      const { db } = fixture;
      const f = await createRunAuthorityFixture(db, {
        configure: false,
        executionGeneration: '4.0',
      });
      const { organizationId, workspaceId } = f.task.scope;
      const personId = f.context.actor.id;
      const login = await createSession(personId);
      const context = (await authenticateSession(login.token, {
        organizationId,
        workspaceId,
      }))!;
      await db`insert into allrice_settings(scope_type,key,value)
      values ('system',${dEntryReleasePolicyKey},${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [{ organizationId, personId }],
      })})
      on conflict(scope_type,scope_id,key) do update set value=excluded.value`;

      const rootSessionId = `session-${randomUUID()}`;
      const runId = randomUUID();
      const executionId = randomUUID();
      const vmId = randomUUID();
      const vmInstanceId = randomUUID();
      const nativeInstanceId = randomUUID();
      const adapterId = 'native-adapter';
      const leaseEpoch = 4;
      const prompt = {
        generation: '4.0' as const,
        source: 'dsh-native-prompt' as const,
        threadId: f.session,
        employeeInstanceId: f.assignment,
        employeeRelease: f.version,
        personId,
        vmId,
        rootSessionId,
        adapterId,
        loginSessionId: context.sessionId!,
        nativeRequestId: randomUUID(),
      };
      const attempt = {
        source: 'dsh-native-attempt' as const,
        profile: adapterId,
        sessionId: rootSessionId,
        parentSessionId: null,
        nativeInstanceId,
        vmInstanceId,
        leaseEpoch,
        attemptId: `${rootSessionId}:1`,
        kind: 'assistant' as const,
        cursor: 11,
        turn: 1,
        contributingRequestIds: [prompt.nativeRequestId],
      };
      const identity = {
        organizationId,
        workspaceId,
        personId,
        employeeInstanceId: f.assignment,
        employeeRevision: 1,
        employeeVersionId: f.version,
        threadId: f.session,
      };
      const originalCreation = {
        schemaVersion: 1,
        identity,
        host: {
          binding: {
            organizationId,
            personId,
            vmId,
            instanceId: vmInstanceId,
            leaseEpoch,
          },
          bindingRef: randomUUID(),
          rosterDigest: `sha256:${'b'.repeat(64)}`,
        },
        operationId: randomUUID(),
        releaseRevision: 'reconcile-science-fixture',
      };
      const readPin = vi
        .spyOn(rootPin, 'getDEntryNativeRootPin')
        .mockResolvedValue({
          vmId,
          rootNativeSessionId: rootSessionId,
          rootOriginDigest: `sha256:${'b'.repeat(64)}`,
          rootBindingRef: originalCreation.operationId,
          identity,
        });

      await db.begin(async (tx) => {
        await ensureGeneralEmployeeInstance(tx, f.assignment);
        await tx`update allrice_chat_sessions
        set d_entry_native_root_claim=${tx.json(originalCreation)} where id=${f.session}`;
        await tx`update allrice_chat_sessions
        set d_entry_native_root=${tx.json({ ...originalCreation, nativeSessionId: rootSessionId })}
        where id=${f.session}`;
        await tx`insert into person_virtual_machines
        (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
        values (${personId},${vmId},${organizationId},'running','warm',true,
          ${vmInstanceId},${leaseEpoch},'{}')`;
        await tx`insert into allrice_runs
        (id,organization_id,workspace_id,owner_id,state,execution_spec,started_at)
        values (${runId},${organizationId},${workspaceId},${personId},'running',${tx.json(prompt)},clock_timestamp())`;
        await tx`insert into allrice_run_events
        (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
        values (${executionId},${organizationId},${workspaceId},${runId},0,'step.started',${tx.json(attempt)})`;
      });

      if (enableMaterialsPack) {
        await setOrganizationIndustryPack(
          platformAdminContext,
          organizationId,
          {
            packId: MATERIALS_SCIENCE_PACK_ID,
            enabled: true,
            memoryTierMiB: 4096,
            expectedRevision: 0,
            reason: 'Enable materials pack for reconciliation test',
          },
          undefined,
          db,
        );
      }

      return {
        f,
        context,
        organizationId,
        workspaceId,
        personId,
        vmId,
        vmInstanceId,
        nativeInstanceId,
        adapterId,
        leaseEpoch,
        rootSessionId,
        attempt,
        runId,
        storage: runtimeFixtureStorage(db),
        cleanup: () => readPin.mockRestore(),
      };
    }

    const reportManifest = (path = '/work/manifest.json') => ({
      path,
      base64: Buffer.from(
        JSON.stringify({ type: 'research-report-delivery' }),
      ).toString('base64'),
    });
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1mQAAAAASUVORK5CYII=',
      'base64',
    );

    it('rejects revoked retries', async () => {
      const env = await seedLiveRun(true);
      const metrics: DeliveryScienceGateMetricEvent[] = [];
      const upstreamCalls: string[] = [];

      const verifier = createCitationL1Verifier({
        retractionWatchPath: rwCsvPath,
        fetcher: async (url) => {
          upstreamCalls.push(url.href);
          if (url.pathname.includes('10.1038%2Fwarn-429')) {
            if (url.origin === CROSSREF_ORIGIN) {
              return {
                kind: 'rate_limited',
                status: 429,
                retryAfterMs: 1_500,
              };
            }
            return {
              kind: 'ok',
              status: 200,
              byteLength: 80,
              data: {
                title: 'Warning Rate Limited Paper',
                is_retracted: false,
              },
            };
          }
          return {
            kind: 'ok',
            status: 200,
            byteLength: 80,
            data:
              url.origin === CROSSREF_ORIGIN
                ? { message: { title: ['Verified Silicon Convergence'] } }
                : {
                    title: 'Verified Silicon Convergence',
                    is_retracted: false,
                  },
          };
        },
      });

      const scienceGate = createDeliveryScienceGateEvaluator({
        verifier,
        onMetric: (event) => metrics.push(event),
      });

      try {
        const blockedZip = await createFileArchive([
          {
            path: 'manifest.json',
            bytes: Buffer.from(
              JSON.stringify({ type: 'research-characterization-bundle' }),
            ),
          },
          {
            path: 'citations.json',
            bytes: Buffer.from(
              JSON.stringify({
                citations: [{ doi: '10.1038/retracted-materials-2024' }],
              }),
            ),
          },
        ]);

        const blockedOffer = {
          ticket: randomUUID(),
          sessionId: env.rootSessionId,
          turn: 1,
          callId: 'reconcile-blocked',
          callSequence: 20,
          attemptId: env.attempt.attemptId,
          cursor: env.attempt.cursor,
        };
        const warnOffer = {
          ticket: randomUUID(),
          sessionId: env.rootSessionId,
          turn: 1,
          callId: 'reconcile-warn',
          callSequence: 21,
          attemptId: env.attempt.attemptId,
          cursor: env.attempt.cursor,
        };
        const passOffer = {
          ticket: randomUUID(),
          sessionId: env.rootSessionId,
          turn: 1,
          callId: 'reconcile-pass',
          callSequence: 22,
          attemptId: env.attempt.attemptId,
          cursor: env.attempt.cursor,
        };

        const revokedOffer = {
          ...passOffer,
          ticket: randomUUID(),
          callId: 'reconcile-opt-out',
          callSequence: 23,
        };
        const ordinaryOffer = {
          ...passOffer,
          ticket: randomUUID(),
          callId: 'reconcile-ordinary-off',
          callSequence: 24,
        };
        let rejectedOptOutAttempts = 0;
        let revokedReads = 0;
        const setEmployeeScience = (enabled: boolean) =>
          setMeIndustryPackEmployees(
            env.context,
            MATERIALS_SCIENCE_PACK_ID,
            {
              workspaceId: env.workspaceId,
              employeeIds: [env.f.assignment],
              enabled,
            },
            fixture.db,
          );

        const ackedCallIds: string[] = [];
        const rejectedCalls: { callId: string; message: string }[] = [];
        const pendingOffers = new Map<
          string,
          {
            offer: typeof blockedOffer;
            files: { path: string; base64: string }[];
          }
        >([
          [
            blockedOffer.ticket,
            {
              offer: blockedOffer,
              files: [
                {
                  path: '/work/xrd-retracted.zip',
                  base64: Buffer.from(blockedZip).toString('base64'),
                },
              ],
            },
          ],
          [
            warnOffer.ticket,
            {
              offer: warnOffer,
              files: [
                {
                  path: '/work/references.json',
                  base64: Buffer.from(
                    JSON.stringify({
                      references: [
                        {
                          title: 'Scientific benchmark',
                          doi: '10.1038/warn-429',
                        },
                      ],
                    }),
                  ).toString('base64'),
                },
                {
                  path: '/work/report-warn.md',
                  base64: Buffer.from(
                    'Ref: https://doi.org/10.1038/warn-429',
                  ).toString('base64'),
                },
              ],
            },
          ],
          [
            passOffer.ticket,
            {
              offer: passOffer,
              files: [
                reportManifest(),
                {
                  path: '/work/report-pass.md',
                  base64: Buffer.from(
                    'Ref: https://doi.org/10.1103/verified-si',
                  ).toString('base64'),
                },
              ],
            },
          ],
          [
            revokedOffer.ticket,
            {
              offer: revokedOffer,
              files: [
                reportManifest(),
                {
                  path: '/work/revoked-report.md',
                  base64: Buffer.from(
                    'Ref: https://doi.org/10.1103/verified-si',
                  ).toString('base64'),
                },
              ],
            },
          ],
          [
            ordinaryOffer.ticket,
            {
              offer: ordinaryOffer,
              files: [
                {
                  path: '/work/ordinary-off.md',
                  base64: Buffer.from('# Daily note').toString('base64'),
                },
              ],
            },
          ],
        ]);

        const stop = new AbortController();
        const journalOwners: ReturnType<
          NativeRunJournalOwners['runJournalOwners']
        > = [
          {
            owner: {
              modelAdapterId: env.adapterId,
              nativeInstanceId: env.nativeInstanceId,
              async readPersistedRunTerminalFor() {
                return null;
              },
              async exchangeNativeDeliveryFor(request) {
                if (request.action === 'delivery-pending') {
                  return [...pendingOffers.values()]
                    .slice(0, 4)
                    .map((entry) => entry.offer);
                }
                const entry = pendingOffers.get(request.ticket);
                if (!entry) return null;
                if (request.action === 'delivery-read') {
                  if (entry.offer.callId === revokedOffer.callId)
                    revokedReads++;
                  return { ...entry.offer, files: entry.files };
                }
                if (request.action === 'delivery-live') {
                  if (entry.offer.callId === revokedOffer.callId)
                    await setEmployeeScience(false);
                  return true;
                }
                if (request.action === 'delivery-ack') {
                  ackedCallIds.push(entry.offer.callId);
                  pendingOffers.delete(request.ticket);
                  return true;
                }
                if (request.action === 'delivery-reject') {
                  if (
                    entry.offer.callId === revokedOffer.callId &&
                    ++rejectedOptOutAttempts === 1
                  )
                    throw new Error(
                      'Fixture disconnected before the Guest received the rejection',
                    );
                  rejectedCalls.push({
                    callId: entry.offer.callId,
                    message: request.message,
                  });
                  pendingOffers.delete(request.ticket);
                  return true;
                }
                return null;
              },
            },
            receipt: {
              binding: {
                organizationId: env.organizationId,
                personId: env.personId,
                vmId: env.vmId,
                instanceId: env.vmInstanceId,
                leaseEpoch: env.leaseEpoch,
              },
            },
            endpoint: {
              workspaceId: env.workspaceId,
              employeeInstanceId: env.f.assignment,
              employeeVersionId: env.f.version,
            },
            revoked: stop.signal,
          },
        ];
        const startup: NativeRunJournalOwners = {
          runJournalOwners: () => journalOwners,
        };

        const task = reconcileNativeDeliveries(
          startup,
          env.storage,
          stop.signal,
          {
            scienceGate,
          },
        );

        try {
          await vi.waitFor(
            () => {
              expect(ackedCallIds).toEqual(
                expect.arrayContaining([
                  'reconcile-warn',
                  'reconcile-pass',
                  ordinaryOffer.callId,
                ]),
              );
              expect(rejectedCalls.map((item) => item.callId)).toContain(
                'reconcile-blocked',
              );
              expect(rejectedCalls).toContainEqual(
                expect.objectContaining({
                  callId: revokedOffer.callId,
                  message:
                    expect.stringContaining(
                      '当前员工的材料科研能力已停用或变更',
                    ),
                }),
              );
              expect(
                metrics.filter((m) => m.name === 'science.citation_l1.verdict'),
              ).toHaveLength(4);
            },
            { timeout: 10_000, interval: 50 },
          );
        } finally {
          stop.abort();
          await task;
        }

        // Blocked offer MUST NEVER be acked, and MUST immediately receive
        // structured delivery-reject feedback containing SCIENCE_CITATION_BLOCKED + DOI.
        expect(ackedCallIds).not.toContain('reconcile-blocked');
        expect(rejectedOptOutAttempts).toBe(2);
        expect(revokedReads).toBe(2);
        expect(ackedCallIds).not.toContain(revokedOffer.callId);
        await setEmployeeScience(true);
        const blockedReject = rejectedCalls.find(
          (item) => item.callId === 'reconcile-blocked',
        );
        expect(blockedReject?.message).toContain('[SCIENCE_CITATION_BLOCKED]');
        expect(blockedReject?.message).toContain(
          '10.1038/retracted-materials-2024',
        );
        expect(
          metrics.some((m) => m.name === 'science.citation_l1.upstream_429'),
        ).toBe(true);

        const selection = {
          workspaceId: env.workspaceId,
          employeeInstanceId: env.f.assignment,
          threadId: env.f.session,
        };

        // Warnings publish through the same native delivery resolver as verified results.
        expect(
          await findDEntryNativeDelivery(
            env.context,
            selection,
            coordinate([env.rootSessionId, '/work/report-pass.md']),
          ),
        ).toBeTruthy();
        await expect(
          findDEntryNativeDelivery(
            env.context,
            selection,
            coordinate([env.rootSessionId, '/work/xrd-retracted.zip']),
          ),
        ).rejects.toThrow();
        const warnedFile = await findDEntryNativeDelivery(
          env.context,
          selection,
          coordinate([env.rootSessionId, '/work/report-warn.md']),
        );
        expect(warnedFile).toBeTruthy();

        const receipts = await listScienceDeliveryReceiptsForThread(
          env.context,
          {
            workspaceId: env.workspaceId,
            employeeInstanceId: env.f.assignment,
            threadId: env.f.session,
          },
          fixture.db,
        );
        expect(receipts).toHaveLength(5);
        await expect(
          findDEntryNativeDelivery(
            env.context,
            selection,
            coordinate([env.rootSessionId, '/work/revoked-report.md']),
          ),
        ).rejects.toMatchObject({ code: 'not_found' });

        const blockedReceipt = receipts.find(
          (r) => r.citationVerdict === 'blocked',
        )!;
        const warnReceipt = receipts.find((r) => r.citationVerdict === 'warn')!;
        const passReceipt = receipts.find((r) => r.citationVerdict === 'pass')!;
        expect(blockedReceipt.deliverableVersionId).toBeNull();
        expect(blockedReceipt.manifestType).toBe(
          'research-characterization-bundle',
        );
        expect(passReceipt.deliverableVersionId).toBeTruthy();
        expect(warnReceipt.deliverableVersionId).toBeTruthy();
        expect(warnReceipt.draftObjectId).toBeNull();
        expect(warnReceipt.citationSummary.entries[0]?.status).toBe(
          'warn_unverified',
        );
        const [, hash, occurrence] = blockedReceipt.requestId.split(':');
        await expect(
          restoreScienceWarningDelivery(
            env.context,
            selection,
            hash!,
            occurrence!,
            fixture.db,
          ),
        ).rejects.toMatchObject({ code: 'not_found' });
      } finally {
        env.cleanup();
      }
    }, 20_000);

    it('blocks fabricated DOI 10.9999/fake-test-doi (non-overridable draft receipt) and publishes verified DOI 10.1063/1.4812323', async () => {
      const env = await seedLiveRun(true);
      const metrics: DeliveryScienceGateMetricEvent[] = [];

      const verifier = createCitationL1Verifier({
        retractionWatchPath: rwCsvPath,
        fetcher: async (url) => {
          if (url.href.includes('10.9999')) {
            return { kind: 'not_found', status: 404 };
          }
          if (url.href.includes('10.1063')) {
            return {
              kind: 'ok',
              status: 200,
              byteLength: 120,
              data:
                url.origin === CROSSREF_ORIGIN
                  ? {
                      message: {
                        title: [
                          'Commentary: The Materials Project: A materials genome approach to accelerating materials innovation',
                        ],
                      },
                    }
                  : {
                      title:
                        'Commentary: The Materials Project: A materials genome approach to accelerating materials innovation',
                      is_retracted: false,
                    },
            };
          }
          return { kind: 'not_found', status: 404 };
        },
      });
      const scienceGate = createDeliveryScienceGateEvaluator({
        verifier,
        onMetric: (event) => metrics.push(event),
      });

      try {
        const fakeOffer = {
          ticket: randomUUID(),
          sessionId: env.rootSessionId,
          turn: 1,
          callId: 'stage3-fake-doi',
          callSequence: 30,
          attemptId: env.attempt.attemptId,
          cursor: env.attempt.cursor,
        };
        const validOffer = {
          ticket: randomUUID(),
          sessionId: env.rootSessionId,
          turn: 1,
          callId: 'stage3-valid-doi',
          callSequence: 31,
          attemptId: env.attempt.attemptId,
          cursor: env.attempt.cursor,
        };
        const ackedCallIds: string[] = [];
        const rejectedCalls: { callId: string; message: string }[] = [];
        const pendingOffers = new Map<
          string,
          {
            offer: typeof fakeOffer;
            files: { path: string; base64: string }[];
          }
        >([
          [
            fakeOffer.ticket,
            {
              offer: fakeOffer,
              files: [
                reportManifest(
                  `/work/employees/${env.f.assignment}/manifest.json`,
                ),
                {
                  path: `/work/employees/${env.f.assignment}/fake-doi-report.md`,
                  base64: Buffer.from(
                    '# Silicon Analysis\nRef: https://doi.org/10.9999/fake-test-doi\n',
                  ).toString('base64'),
                },
              ],
            },
          ],
          [
            validOffer.ticket,
            {
              offer: validOffer,
              files: [
                reportManifest(
                  `/work/employees/${env.f.assignment}/manifest.json`,
                ),
                {
                  path: `/work/employees/${env.f.assignment}/valid-doi-report.md`,
                  base64: Buffer.from(
                    '# Silicon Analysis\nRef: https://doi.org/10.1063/1.4812323\n',
                  ).toString('base64'),
                },
              ],
            },
          ],
        ]);
        const stop = new AbortController();
        const task = reconcileNativeDeliveries(
          {
            runJournalOwners: () => [
              {
                owner: {
                  modelAdapterId: env.adapterId,
                  nativeInstanceId: env.nativeInstanceId,
                  async readPersistedRunTerminalFor() {
                    return null;
                  },
                  async exchangeNativeDeliveryFor(request) {
                    if (request.action === 'delivery-pending') {
                      return [...pendingOffers.values()].map(
                        (entry) => entry.offer,
                      );
                    }
                    const entry = pendingOffers.get(request.ticket);
                    if (!entry) return null;
                    if (request.action === 'delivery-read') {
                      return { ...entry.offer, files: entry.files };
                    }
                    if (request.action === 'delivery-live') return true;
                    if (request.action === 'delivery-ack') {
                      ackedCallIds.push(entry.offer.callId);
                      pendingOffers.delete(request.ticket);
                      return true;
                    }
                    if (request.action === 'delivery-reject') {
                      rejectedCalls.push({
                        callId: entry.offer.callId,
                        message: request.message,
                      });
                      pendingOffers.delete(request.ticket);
                      return true;
                    }
                    return null;
                  },
                },
                receipt: {
                  binding: {
                    organizationId: env.organizationId,
                    personId: env.personId,
                    vmId: env.vmId,
                    instanceId: env.vmInstanceId,
                    leaseEpoch: env.leaseEpoch,
                  },
                },
                endpoint: {
                  workspaceId: env.workspaceId,
                  employeeInstanceId: env.f.assignment,
                  employeeVersionId: env.f.version,
                },
                revoked: stop.signal,
              },
            ],
          },
          env.storage,
          stop.signal,
          { scienceGate },
        );
        try {
          await vi.waitFor(
            () => {
              expect(ackedCallIds).toContain('stage3-valid-doi');
              expect(rejectedCalls.map((c) => c.callId)).toContain(
                'stage3-fake-doi',
              );
            },
            { timeout: 10_000, interval: 50 },
          );
        } finally {
          stop.abort();
          await task;
        }

        expect(ackedCallIds).not.toContain('stage3-fake-doi');
        const fakeReject = rejectedCalls.find(
          (c) => c.callId === 'stage3-fake-doi',
        );
        expect(fakeReject?.message).toContain('[SCIENCE_CITATION_BLOCKED]');
        expect(fakeReject?.message).toContain('10.9999/fake-test-doi');

        const selection = {
          workspaceId: env.workspaceId,
          employeeInstanceId: env.f.assignment,
          threadId: env.f.session,
        };
        await expect(
          findDEntryNativeDelivery(
            env.context,
            selection,
            coordinate([
              env.rootSessionId,
              `/work/employees/${env.f.assignment}/fake-doi-report.md`,
            ]),
          ),
        ).rejects.toThrow();
        expect(
          await findDEntryNativeDelivery(
            env.context,
            selection,
            coordinate([
              env.rootSessionId,
              `/work/employees/${env.f.assignment}/valid-doi-report.md`,
            ]),
          ),
        ).toBeTruthy();

        const receipts = await listScienceDeliveryReceiptsForThread(
          env.context,
          selection,
          fixture.db,
        );
        const blocked = receipts.find((r) => r.citationVerdict === 'blocked')!;
        const passed = receipts.find((r) => r.citationVerdict === 'pass')!;
        expect(blocked).toBeDefined();
        expect(blocked.deliverableVersionId).toBeNull();
        expect(blocked.draftObjectId).toBeTruthy();
        expect(passed).toBeDefined();
        expect(passed.deliverableVersionId).toBeTruthy();
        expect(
          metrics.some(
            (m) =>
              m.name === 'science.citation_l1.verdict' &&
              m.verdict === 'blocked' &&
              m.fabricatedCount === 1,
          ),
        ).toBe(true);
        const [, hash, occurrence] = blocked.requestId.split(':');
        await expect(
          restoreScienceWarningDelivery(
            env.context,
            selection,
            hash!,
            occurrence!,
            fixture.db,
          ),
        ).rejects.toMatchObject({ code: 'not_found' });
      } finally {
        env.cleanup();
      }
    });

    async function seedAccountHostFixture(options: {
      readonly enableMaterialsPack: boolean;
      readonly acceptedCursor?: number;
      readonly deferAssistantAttempt?: boolean;
    }) {
      const { db } = fixture;
      const signal = new AbortController().signal;
      const f = await createRunAuthorityFixture(db, {
        configure: false,
        executionGeneration: '4.0',
      });
      const { organizationId, workspaceId } = f.task.scope;
      const personId = f.context.actor.id;
      const login = await createSession(personId);
      const context = (await authenticateSession(login.token, {
        organizationId,
        workspaceId,
      }))!;

      await db`insert into allrice_settings(scope_type,key,value)
        values ('system',${dEntryReleasePolicyKey},${db.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [{ organizationId, personId }],
        })})
        on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
      await db`insert into allrice_settings(scope_type,key,value)
        values ('system','d_entry_account_cutover',${db.json({
          state: 'new-open',
          cutoverId: randomUUID(),
          fence: 'science-account-host-test',
          plan: 'a'.repeat(64),
          activation: 'b'.repeat(64),
          generation: '1',
        })})
        on conflict (scope_type,scope_id,key) do update set value=excluded.value`;

      const employee = await createEmployeeInstance(context, {
        expectedOwnerId: personId,
        workspaceId,
        requestId: randomUUID(),
        profile: { name: 'Materials Scientist' },
      });
      const [assignmentRow] = await db<
        {
          employee_version_id: string;
        }[]
      >`select employee_version_id from allrice_employee_assignments where id = ${employee.assignmentId}`;
      const employeeVersionId = assignmentRow!.employee_version_id;
      const thread = await createChatSession(
        context,
        {
          workspaceId,
          employeeInstanceId: employee.id,
          title: 'Account Host Science Run',
        },
        { executionGeneration: '4.0' },
      );

      const vmId = randomUUID();
      const vmInstanceId = randomUUID();
      const leaseEpoch = 4;
      const key: DEntryAccountHostKey = {
        organizationId,
        personId,
        vmId,
        instanceId: vmInstanceId,
        leaseEpoch,
        generation: randomUUID(),
      };
      const binding: PersonVmBinding = {
        organizationId,
        personId,
        vmId,
        instanceId: vmInstanceId,
        leaseEpoch,
      };
      const jobId = randomUUID();

      await db.begin(async (tx) => {
        await ensureGeneralEmployeeInstance(tx, employee.id);
        await tx`insert into person_virtual_machines
          (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
          values (${personId},${vmId},${organizationId},'running','warm',true,${vmInstanceId},${leaseEpoch},'{}')`;
        await tx`insert into allrice_d_entry_account_hosts
          (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
          values (${key.personId},${key.organizationId},${key.vmId},${key.instanceId},${key.leaseEpoch},
            ${key.generation},'running',${jobId},clock_timestamp())`;
      });

      const nativeWorkspaceId = randomUUID();
      const cwd = `/work/employees/${employee.id}`;
      const sessionsMap = new Map<
        string,
        Awaited<ReturnType<DEntryEmployeeSessionNativePort['inspect']>>
      >();
      const sessionPort: DEntryEmployeeSessionNativePort = {
        async ensurePreset() {},
        async create({ workspaceId: wsId, agentPreset }) {
          const sessionId = randomUUID();
          sessionsMap.set(sessionId, {
            nativeSessionId: sessionId,
            nativeWorkspaceId: wsId,
            cwd,
            agentPreset,
            liveAgentPreset: agentPreset,
            parentNativeSessionId: null,
            started: true,
            subagent: false,
          });
          return { sessionId, agentPreset };
        },
        async inspect(id) {
          const observed = sessionsMap.get(id);
          if (!observed) throw new Error('fixture_unknown_session');
          return observed;
        },
        async selectBlankPreset() {},
      };
      const sessionAuthority = createEmployeeSessionAuthority(sessionPort);
      const address = await sessionAuthority.open(
        context,
        binding,
        {
          organizationId,
          personId,
          vmId,
          workspaceId,
          employeeInstanceId: employee.id,
          threadId: thread.id,
          nativeWorkspaceId,
          cwd,
        },
        signal,
      );

      // Enqueue + reserve + arm + accept an A4 human prompt task on real PG.
      const hostStore = createDEntryAccountHostStore(db, undefined, {
        requireCutover: true,
      });
      const queue = createDEntryTaskQueue(db, hostStore, {
        requireCutover: true,
      });
      const nativeRequestId = randomUUID();
      const prompted = await queue.enqueuePrompt(
        context,
        address,
        {
          requestId: nativeRequestId,
          input: { text: 'Analyze silicon band gap' },
        },
        signal,
      );
      const taskId = prompted.id;
      const claim = await queue.reserve(key);
      expect(claim?.id).toBe(taskId);
      const armed = (await queue.arm(key, claim!, 'dispatch'))!;
      const messageId = armed.attempt!.attemptId;
      const acceptedCursor = SessionSeq(options.acceptedCursor ?? 7);
      expect(
        await queue.accepted(key, armed, {
          receiptId: randomUUID(),
          messageId,
          cursor: acceptedCursor,
        }),
      ).toBe(true);

      const adapterId = 'd'.repeat(64);
      const nativeInstanceId = randomUUID();
      const attemptId = `${address.nativeSessionId}:1`;
      const executionId = randomUUID();
      const prompt = {
        generation: '4.0' as const,
        source: 'dsh-native-prompt' as const,
        threadId: thread.id,
        employeeInstanceId: employee.id,
        employeeRelease: employeeVersionId,
        personId,
        vmId,
        rootSessionId: address.nativeSessionId,
        adapterId,
        loginSessionId: context.sessionId!,
        nativeRequestId,
      };
      const attempt = {
        source: 'dsh-native-attempt' as const,
        profile: adapterId,
        sessionId: address.nativeSessionId,
        parentSessionId: null,
        nativeInstanceId,
        vmInstanceId,
        leaseEpoch,
        attemptId,
        kind: 'assistant' as const,
        cursor: Number(acceptedCursor),
        turn: 1,
        contributingRequestIds: [nativeRequestId],
      };

      // Persist running Account Host run (NO legacy d_entry_native_root pin on chat session!)
      // and bind its allrice_d_entry_business_run_origins row via real production authority.
      await db.begin(async (tx) => {
        await tx`insert into allrice_runs
          (id,organization_id,workspace_id,owner_id,state,execution_spec,started_at)
          values (${taskId},${organizationId},${workspaceId},${personId},'running',${tx.json(prompt)},clock_timestamp())`;
        if (!options.deferAssistantAttempt)
          await tx`insert into allrice_run_events
            (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
            values (${executionId},${organizationId},${workspaceId},${taskId},0,'step.started',${tx.json(attempt)})`;
      });
      await withDEntryBusinessAuthority(
        {
          address,
          host: binding,
          source: { kind: 'human', context },
        },
        signal,
        async (business, tx) => {
          await recordDEntryBusinessRunOrigin(tx, business, taskId, {
            kind: 'human',
            context,
          });
        },
      );

      if (options.enableMaterialsPack) {
        await setOrganizationIndustryPack(
          platformAdminContext,
          organizationId,
          {
            packId: MATERIALS_SCIENCE_PACK_ID,
            enabled: true,
            memoryTierMiB: 4096,
            expectedRevision: 0,
            reason: 'Enable materials pack for Account Host test',
          },
          undefined,
          db,
        );
      }

      return {
        db,
        context,
        organizationId,
        workspaceId,
        personId,
        employee,
        employeeVersionId,
        thread,
        key,
        binding,
        address,
        sessionsMap,
        sessionPort,
        adapterId,
        nativeInstanceId,
        taskId,
        nativeRequestId,
        messageId,
        acceptedCursor: Number(acceptedCursor),
        attempt,
        attemptId,
        cwd,
        storage: runtimeFixtureStorage(db),
      };
    }

    it('authorizes and denies real Account Host MP proxy calls through createProductionAccountMaterialsProjectAuthority + observeScienceProxyCalls + loopback EgressGateway on real PG', async () => {
      const mpSecret = 'mp-real-pg-account-host-secret-425';
      const savedMpEnv = {
        ALLRICE_MP_API_KEY: process.env.ALLRICE_MP_API_KEY,
        ALLRICE_MATERIALS_PROJECT_API_KEY:
          process.env.ALLRICE_MATERIALS_PROJECT_API_KEY,
        MP_API_KEY: process.env.MP_API_KEY,
      };
      process.env.ALLRICE_MP_API_KEY = '';
      process.env.ALLRICE_MATERIALS_PROJECT_API_KEY = mpSecret;
      process.env.MP_API_KEY = '';

      const env = await seedAccountHostFixture({ enableMaterialsPack: true });

      // Seed a real child/subagent session row in PG (parent_native_session_id !== null)
      // so createProductionAccountMaterialsProjectAuthority must deny it.
      const childSessionId = randomUUID();
      await env.db`insert into allrice_d_entry_employee_sessions
        (vm_id,native_session_id,organization_id,workspace_id,person_id,employee_instance_id,thread_id,
         native_workspace_id,cwd,preset_id,parent_native_session_id)
        values (
          ${env.address.vmId},${childSessionId},${env.address.organizationId},${env.address.workspaceId},
          ${env.address.personId},${env.address.employeeInstanceId},${env.address.threadId},
          ${env.address.nativeWorkspaceId},${env.address.cwd},${env.address.preset.agentPreset},
          ${env.address.nativeSessionId}
        )`;

      const probeServer = createServer();
      await new Promise<void>((resolve) =>
        probeServer.listen(0, '127.0.0.1', resolve),
      );
      const addr = probeServer.address();
      if (!addr || typeof addr === 'string') throw new Error('expected port');
      const port = addr.port;
      await new Promise<void>((resolve, reject) =>
        probeServer.close((err) => (err ? reject(err) : resolve())),
      );

      const lifetime = new AbortController();
      const guestRef: {
        current?: ReturnType<typeof observeScienceProxyCalls>;
      } = {};
      const guestOwner = {
        modelAdapterId: env.adapterId,
        revoked: lifetime.signal,
        async observeNativeScienceProxyCallFor(
          _selector: unknown,
          wanted: {
            readonly adapterId: string;
            readonly sessionId: string;
            readonly ticket: string;
            readonly endpoint: string;
          },
          caller: AbortSignal,
        ) {
          const res = guestRef.current!.observe(wanted, { signal: caller });
          if (res.status !== 200 || !res.body) {
            throw new EgressError('DENIED');
          }
          const reader = res.body.getReader();
          const first = await reader.read();
          if (first.done || !first.value) throw new EgressError('DENIED');
          const proof = JSON.parse(
            Buffer.from(first.value).toString('utf8').trim(),
          ) as {
            callId: string;
            sessionId: string;
            rootSessionId: string;
            claims: {
              sessionId: string;
              scopeId: string;
              requestId: string;
              messageId: string;
              turn: number;
              parentSessionId?: string;
            }[];
            turn: number;
            cursor: number;
          };
          const ended = new AbortController();
          void (async () => {
            try {
              while (!(await reader.read()).done) {
                // drain keepalives until closed
              }
            } catch {
              // closed/aborted
            } finally {
              ended.abort();
            }
          })();
          return {
            proof,
            signal: ended.signal,
            close: async () => {
              await reader.cancel().catch(() => {});
            },
          };
        },
      };

      const authorizeAccountScienceProxy = vi.fn(
        createProductionAccountMaterialsProjectAuthority({
          currentModel: async () => ({
            key: env.key,
            guest: guestOwner,
            sessions: env.sessionPort,
          }),
        }),
      );

      const vm: PersonVmAdmissionBindingPort = {
        assertAdmissionBinding: vi.fn(async () => {}),
      };
      const permitSignal = new AbortController().signal;
      const admission: PersonVmAdmissionBoundary = {
        admit: vi.fn(async (_ctx, b, participant) => ({
          permitId: randomUUID(),
          binding: b,
          participant,
          disposition: 'queued' as const,
          signal: permitSignal,
        })),
        queued: vi.fn(async (_permit, fn) => fn(new AbortController().signal)),
        activate: vi.fn(async (_permit, fn) =>
          fn(new AbortController().signal),
        ),
        waitUntilReady: vi.fn(),
        finish: vi.fn(async () => {}),
      };

      const egressAuth = createProductionEgressAuthority({
        startup: { catalog: vi.fn() },
        modelAuthority: { assertCall: vi.fn() },
        modelRoute: () => true,
        accountHost: true,
        lifetime: lifetime.signal,
      });

      const metrics: MaterialsProjectProxyMetricEvent[] = [];
      let upstreamCalls = 0;
      const services = createTurnMaterialsProjectProxyServices({
        bind: egressAuth.bindMaterialsProjectProxy,
        vm,
        admission,
        authorizeAccountScienceProxy,
        run: (_sig, fn) => fn(new AbortController().signal),
        selected: new Map(),
        live: lifetime.signal,
        resolveLiveSession: vi.fn(),
        findPromptContributors: vi.fn(),
        proxyOptions: {
          // NOTE: Do NOT stub assertSciencePackEnabled — reads real PG!
          onMetric: (event) => metrics.push(event),
          fetcher: async (url, opts) => {
            upstreamCalls += 1;
            expect(url.origin).toBe(MATERIALS_PROJECT_ORIGIN);
            expect(opts.headers['x-api-key']).toBe(mpSecret);
            return {
              kind: 'ok',
              status: 200,
              byteLength: 56,
              data: {
                data: [{ material_id: 'mp-149', formula_pretty: 'Si' }],
              },
            };
          },
        },
      });

      let access: GuestEgressAccess | undefined;
      const gateway = createEgressGateway({
        policy: { routes: [] },
        services,
        admission,
        vm,
        authority: egressAuth.authority,
        transport: { read: vi.fn() },
        provisioner: {
          endpoint: async () => ({
            host: '127.0.0.1',
            port,
            guestOrigin: `http://127.0.0.1:${port}`,
          }),
          install: async (_b, _m, installed) => {
            access = installed;
          },
          remove: async () => {},
        },
        revokeModel: async () => {},
        lifetime: lifetime.signal,
      });

      const receipt = await gateway.prepare(
        env.binding,
        { gatewayPorts: [port], mount: '/synthetic/mp-account-pg' },
        lifetime.signal,
      );
      expect(access).toBeDefined();

      let proofCursorOverride: number | undefined;
      let proofMessageIdOverride: string | undefined;
      const registeredTools: {
        name: string;
        execute: (args: unknown, ctx: unknown) => Promise<unknown>;
      }[] = [];
      guestRef.current = observeScienceProxyCalls(
        {
          tools: {
            register: (tool: {
              name: string;
              execute: (args: unknown, ctx: unknown) => Promise<unknown>;
            }) => {
              registeredTools.push(tool);
              return () => {};
            },
          },
        },
        env.adapterId,
        lifetime.signal,
        (sid: string) =>
          sid === env.address.nativeSessionId || sid === childSessionId
            ? {
                signal: lifetime.signal,
                proof: {
                  rootSessionId: sid,
                  claims: [
                    {
                      sessionId: sid,
                      scopeId: randomUUID(),
                      requestId: env.nativeRequestId,
                      messageId: proofMessageIdOverride ?? env.messageId,
                      turn: 1,
                    },
                  ],
                  turn: 1,
                  cursor: proofCursorOverride ?? env.acceptedCursor,
                },
              }
            : null,
        {
          origin: access!.origin,
          capability: access!.capability,
          enabled: true,
        },
      );

      try {
        // 1. Authorized root-session Account Host query succeeds through real PG authority + real pack state.
        const okRaw = (await registeredTools[0]!.execute(
          { endpoint: 'materials/summary', materialIds: ['mp-149'] },
          {
            session: { id: env.address.nativeSessionId },
            callId: 'pg-mp-ok-1',
          },
        )) as string;
        expect(okRaw).not.toContain(mpSecret);
        expect(JSON.parse(okRaw)).toMatchObject({
          ok: true,
          source: 'materials-project',
          endpoint: 'materials/summary',
          data: { data: [{ material_id: 'mp-149', formula_pretty: 'Si' }] },
        });
        expect(upstreamCalls).toBe(1);
        expect(authorizeAccountScienceProxy).toHaveBeenCalledTimes(1);

        // 2a. Missing/bad Authorization header is rejected at EgressGateway before authority.
        const badAuthRes = await fetch(
          `${access!.origin}${materialsProjectProxyPath}`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: 'Bearer wrong-capability',
            },
            body: JSON.stringify({
              adapterId: env.adapterId,
              sessionId: env.address.nativeSessionId,
              ticket: randomUUID(),
              endpoint: 'materials/summary',
              materialIds: ['mp-149'],
            }),
          },
        );
        expect(badAuthRes.status).toBe(403);
        expect(await badAuthRes.json()).toEqual({ code: 'DENIED' });
        expect(authorizeAccountScienceProxy).toHaveBeenCalledTimes(1);
        expect(upstreamCalls).toBe(1);

        // 2b. Wrong/unknown sessionId reaches createProductionAccountMaterialsProjectAuthority -> HTTP 403 DENIED, 0 upstream calls.
        const wrongSessionRes = await fetch(
          `${access!.origin}${materialsProjectProxyPath}`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${access!.capability}`,
            },
            body: JSON.stringify({
              adapterId: env.adapterId,
              sessionId: randomUUID(),
              ticket: randomUUID(),
              endpoint: 'materials/summary',
              materialIds: ['mp-149'],
            }),
          },
        );
        expect(wrongSessionRes.status).toBe(403);
        expect(await wrongSessionRes.json()).toEqual({ code: 'DENIED' });
        expect(authorizeAccountScienceProxy).toHaveBeenCalledTimes(2);
        expect(upstreamCalls).toBe(1);

        // 3. Child/subagent session (parent_native_session_id !== null in PG) -> 403 DENIED, 0 upstream calls.
        await expect(
          registeredTools[0]!.execute(
            { endpoint: 'materials/summary', materialIds: ['mp-149'] },
            { session: { id: childSessionId }, callId: 'pg-mp-child-deny' },
          ),
        ).rejects.toThrow(/\[DENIED\]/);
        expect(authorizeAccountScienceProxy).toHaveBeenCalledTimes(3);
        expect(upstreamCalls).toBe(1);

        // 4. Wrong adapterId reaches createProductionAccountMaterialsProjectAuthority -> HTTP 403 DENIED, 0 upstream calls.
        const wrongAdapterRes = await fetch(
          `${access!.origin}${materialsProjectProxyPath}`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${access!.capability}`,
            },
            body: JSON.stringify({
              adapterId: 'e'.repeat(64),
              sessionId: env.address.nativeSessionId,
              ticket: randomUUID(),
              endpoint: 'materials/summary',
              materialIds: ['mp-149'],
            }),
          },
        );
        expect(wrongAdapterRes.status).toBe(403);
        expect(await wrongAdapterRes.json()).toEqual({ code: 'DENIED' });
        expect(authorizeAccountScienceProxy).toHaveBeenCalledTimes(4);
        expect(upstreamCalls).toBe(1);

        // 5. Missing/mismatched A4 task admission (pre-admission cursor / wrong messageId) -> 403 DENIED, 0 upstream calls.
        proofCursorOverride = env.acceptedCursor - 1;
        await expect(
          registeredTools[0]!.execute(
            { endpoint: 'materials/summary', materialIds: ['mp-149'] },
            {
              session: { id: env.address.nativeSessionId },
              callId: 'pg-mp-bad-cursor',
            },
          ),
        ).rejects.toThrow(/\[DENIED\]/);
        proofCursorOverride = undefined;
        proofMessageIdOverride = `wrong-${randomUUID()}`;
        await expect(
          registeredTools[0]!.execute(
            { endpoint: 'materials/summary', materialIds: ['mp-149'] },
            {
              session: { id: env.address.nativeSessionId },
              callId: 'pg-mp-bad-msg',
            },
          ),
        ).rejects.toThrow(/\[DENIED\]/);
        proofMessageIdOverride = undefined;
        expect(upstreamCalls).toBe(1);

        // 6. Revoked/disabled materials-science pack in real PG -> 403 DENIED + denied metric, 0 upstream calls.
        await setOrganizationIndustryPack(
          platformAdminContext,
          env.organizationId,
          {
            packId: MATERIALS_SCIENCE_PACK_ID,
            enabled: false,
            memoryTierMiB: 4096,
            expectedRevision: 1,
            reason: 'Disable pack to verify real PG denial',
          },
          undefined,
          env.db,
        );
        await expect(
          registeredTools[0]!.execute(
            { endpoint: 'materials/summary', materialIds: ['mp-149'] },
            {
              session: { id: env.address.nativeSessionId },
              callId: 'pg-mp-pack-disabled',
            },
          ),
        ).rejects.toThrow(/\[DENIED\]/);
        expect(upstreamCalls).toBe(1);
        expect(metrics).toEqual([
          expect.objectContaining({
            name: 'science.mp_proxy.request',
            organizationId: env.organizationId,
            endpoint: 'materials/summary',
            outcome: 'ok',
            status: 200,
          }),
          expect.objectContaining({
            name: 'science.mp_proxy.request',
            organizationId: env.organizationId,
            endpoint: 'materials/summary',
            outcome: 'denied',
            status: 403,
            responseBytes: 0,
          }),
        ]);
        expect(JSON.stringify(metrics)).not.toContain(mpSecret);
      } finally {
        guestRef.current.dispose();
        await gateway.revoke(receipt, 'stop', new AbortController().signal);
        lifetime.abort();
        for (const [key, value] of Object.entries(savedMpEnv)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });

    it(
      'reconciles Account Host (accountAttributed: true) present deliveries through installAccountEmployeeTools + capture + reconcileNativeDeliveries + L1 gate on real PG',
      { timeout: 30_000 },
      async () => {
        const deliveryRoot = await realpath(
          await mkdtemp(join(tempDir, 'account-host-present-')),
        );
        await mkdir(deliveryRoot, { recursive: true });
        const fakePath = join(deliveryRoot, 'fake-doi-report.md');
        const validPath = join(deliveryRoot, 'valid-doi-figure.png');
        const manifestPath = join(deliveryRoot, 'manifest.json');
        await writeFile(fakePath, '# Silicon analysis');
        await writeFile(validPath, png);
        const initialManifest = (doi: string) =>
          JSON.stringify({
            type: 'research-figure-bundle',
            citations: [{ doi }],
          });

        const env = await seedAccountHostFixture({
          enableMaterialsPack: true,
          acceptedCursor: 0,
          deferAssistantAttempt: true,
        });
        const guestCwd = process.platform === 'linux' ? deliveryRoot : env.cwd;
        const fakeGuestPath = join(guestCwd, 'fake-doi-report.md');
        const validGuestPath = join(guestCwd, 'valid-doi-figure.png');
        const toDiskPath = (p: string) =>
          p.startsWith(`${guestCwd}/`)
            ? join(deliveryRoot, p.slice(guestCwd.length + 1))
            : p;

        // Confirm NO legacy d_entry_native_root pin exists on the chat session,
        // forcing reconciliation through the Account Host accountAttributed=true path.
        const [sessionRow] = await env.db<{ d_entry_native_root: unknown }[]>`
        select d_entry_native_root from allrice_chat_sessions where id = ${env.thread.id}`;
        expect(sessionRow?.d_entry_native_root).toBeNull();

        const ctx = new Context();
        await ctx.plugin(SessionStore).await();
        await ctx.plugin(SessionData).await();
        await ctx.plugin(SessionProjections).await();
        await ctx.plugin(AgentRegistry).await();
        await ctx.plugin(SystemPrompt, {}).await();
        await ctx.plugin(ToolRuntime, {}).await();
        await ctx.plugin(NativeToolRegistry, {}).await();
        await ctx.plugin(SkillRegistry, {}).await();

        const lifetime = new AbortController();
        const sessionRevoked = new AbortController();
        const appended: Array<{ type: string; data: unknown }> = [];
        const data = await ctx.sessionData.create(
          env.address.nativeSessionId as SessionId,
          { cwd: guestCwd },
        );
        const session = ctx.sessions.prepare(data, { mode: 'create' });
        ctx.effect(() => {
          const detach = ctx.sessions.enter(session);
          ctx.sessions.announce(session);
          return async () => {
            detach();
            await data.close();
          };
        });
        session.append('turn/start', { turn: 1 });
        expect(ctx.agents.turnBoundaryOf(session).openTurnStartSeq).toBe(
          env.acceptedCursor,
        );
        const agent = {
          id: env.address.nativeSessionId as SessionId,
          options: {},
          ctx,
          session,
        } as unknown as Agent;
        ctx.effect(() => ctx.agents.enter(agent));
        ctx.on(
          'session/event',
          (subject, event: { type: string; data: unknown }) => {
            if (
              subject.id === session.id &&
              event.type === 'deliverables/presented'
            )
              appended.push({ type: event.type, data: event.data });
          },
          { global: true },
        );

        ctx.provide('shellEnv', { collect: () => ({}) });
        ctx.provide('workingDirectory', {
          ensure: async () => guestCwd,
        } as unknown as Context['workingDirectory']);
        ctx.provide('sandboxPolicy', {
          resolve: () => ({ mode: 'workspace-write' }),
        });
        ctx.provide('userQuestions', {
          ask: vi.fn(),
          askTimed: vi.fn(),
        } as unknown as Context['userQuestions']);
        ctx.provide('fs', {
          lstat: async (p: string) => {
            const s = await stat(toDiskPath(p), { bigint: true }).catch(
              () => undefined,
            );
            return s ? { type: s.isFile() ? 'file' : 'other' } : undefined;
          },
          resolve: async (p: string) =>
            p.startsWith('/') ? p : join(guestCwd, p),
          stat: async (p: string) => {
            const s = await stat(toDiskPath(p), { bigint: true });
            return {
              type: s.isFile() ? 'file' : 'other',
              version: [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':'),
            };
          },
          processPath: (p: string) => p,
        } as unknown as Context['fs']);

        const modules = await loadAccountEmployeeToolModules(
          import.meta.filename,
        );
        await ctx.plugin({
          inject: ['tools'],
          async apply(scope) {
            await installAccountEmployeeTools(scope, {
              modules,
              linux: { run: vi.fn() },
              writes: {
                register: vi.fn(async () => {}),
                finish: vi.fn(async () => {}),
              },
              plugins: [
                { name: '@deepseek-ai/dsh-tool-bash' },
                {
                  name: '@deepseek-ai/dsh-tool-todo',
                  config: { allowParallelInProgress: true },
                },
                { name: '@deepseek-ai/dsh-tool-schedule' },
                { name: '@deepseek-ai/dsh-tool-skill' },
                {
                  name: '@deepseek-ai/dsh-tool-present',
                  config: { maxFiles: 4 },
                },
              ],
              lifetime: lifetime.signal,
              readCurrent: async () => ({
                binding: { ...env.address, cwd: guestCwd },
                revoked: sessionRevoked.signal,
              }),
            });
          },
        });

        // Bridge present tools/execute -> tools/post-execute to real reconcileNativeDeliveries.
        // On Linux use the real observeNativeDeliveries (/proc/self/fd) plugin; on macOS
        // mirror its exact wire protocol reading real files from deliveryRoot on disk.
        type JournalOwnerEntry = ReturnType<
          NativeRunJournalOwners['runJournalOwners']
        >[number];
        let exchangeNativeDeliveryFor: JournalOwnerEntry['owner']['exchangeNativeDeliveryFor'];

        const emitEvent = ctx.emit.bind(ctx) as (
          name: string,
          ...args: unknown[]
        ) => void;
        const callProofs = new Map<
          string,
          { callSequence: number; attemptId: string; cursor: number }
        >();
        let previousStep: number | undefined;
        async function emitCallObservation(step: number, callId: string) {
          if (previousStep !== undefined)
            session.append('step/end', { turn: 1, step: previousStep });
          previousStep = step;
          const { seq: cursor } = session.append('step/start', {
            turn: 1,
            step,
          });
          const attemptId = `${session.id}:${step}`;
          // The journal and the Guest capture bind the same assistant start.
          // The earlier prompt intake cursor cannot identify either tool call.
          await env.db`insert into allrice_run_events
            (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
            values (${randomUUID()},${env.organizationId},${env.workspaceId},${env.taskId},
              ${step - 1},'step.started',${env.db.json({ ...env.attempt, cursor, attemptId })})`;
          emitEvent('agent/assistant-stream', {
            agent,
            frame: { type: 'start', step, turn: 1, attemptId },
          });
          const call = {
            type: 'tool-call' as const,
            name: 'present',
            id: ToolCallId(callId),
            arguments: '{}',
          };
          const assistant = session.append(
            'assistant/message',
            {
              turn: 1,
              step,
              message: createAssistantMessage({
                content: [call],
                source: { provider: 'fixture', model: 'fixture' },
              }),
              stream: [],
            },
            { surfaceOp: 'append' },
          );
          emitEvent('agent/assistant-stream', {
            agent,
            frame: {
              type: 'end',
              attemptId,
              outcome: {
                kind: 'committed',
                eventType: 'assistant/message',
                seq: assistant.seq,
              },
            },
          });
          const { seq: callSequence } = session.append('tool/call', {
            turn: 1,
            step,
            name: call.name,
            callId: call.id,
            arguments: call.arguments,
          });
          callProofs.set(callId, { callSequence, attemptId, cursor });
        }

        if (process.platform === 'linux') {
          const receive = observeNativeDeliveries(ctx, {
            root: async () => deliveryRoot,
            lifetime: lifetime.signal,
            current: () => true,
            unwrap: (value: unknown) => value,
          });
          exchangeNativeDeliveryFor = async (request) => {
            const res = receive(request);
            if (request.action === 'delivery-pending') {
              return res.status === 200 ? res.json() : [];
            }
            if (request.action === 'delivery-read') {
              if (res.status !== 200) return null;
              const capture = (await res.json()) as {
                files: { path: string; base64: string }[];
              };
              // Remap Linux temp deliveryRoot paths to canonical Guest /work/employees/<id>
              // paths expected by DEntryNativeDeliveryCaptureSchema (nativePath).
              return {
                ...capture,
                files: capture.files.map((file) => ({
                  ...file,
                  path: file.path.startsWith(`${deliveryRoot}/`)
                    ? join(env.cwd, file.path.slice(deliveryRoot.length + 1))
                    : file.path,
                })),
              };
            }
            return res.status === 200;
          };
        } else {
          const executing = new Map<
            symbol,
            { signal: AbortSignal; files: { path: string; base64: string }[] }
          >();
          const pendingOffers = new Map<
            string,
            {
              offer: {
                ticket: string;
                sessionId: string;
                turn: number;
                callId: string;
                callSequence: number;
                attemptId: string;
                cursor: number;
              };
              files: { path: string; base64: string }[];
              signal: AbortSignal;
              resolve: (
                outcome:
                  { kind: 'ack' } | { kind: 'reject'; message: string } | null,
              ) => void;
            }
          >();
          const uniformUnavailable =
            '交付未能保存到个人交付成果，文件仍在工作区。请重试交付。';
          ctx.on('tools/execute', async (exec, next) => {
            if (exec.name !== 'present') return next();
            const signal = AbortSignal.any([lifetime.signal, exec.signal]);
            const forget = () => executing.delete(exec.token);
            signal.addEventListener('abort', forget, { once: true });
            const rawFiles =
              (exec.arguments as { files?: { path: string }[] })?.files ?? [];
            const files = await Promise.all(
              rawFiles.map(async (entry) => ({
                path: entry.path,
                base64: (await readFile(toDiskPath(entry.path))).toString(
                  'base64',
                ),
              })),
            );
            executing.set(exec.token, { signal, files });
            const result = await next();
            if (signal.aborted || result.isError) {
              executing.delete(exec.token);
              signal.removeEventListener('abort', forget);
            }
            return result;
          });
          ctx.on('tools/post-execute', async (exec, result, next) => {
            if (exec.name !== 'present') return next();
            const found = executing.get(exec.token);
            executing.delete(exec.token);
            if (result.isError) return next();
            if (!found || found.signal.aborted) {
              return {
                kind: 'block' as const,
                feedback: [{ type: 'text' as const, text: uniformUnavailable }],
              };
            }
            const selected = await next();
            if (selected.kind !== 'accept') return selected;
            const ticket = randomUUID();
            const callId = String(exec.callId);
            const proof = callProofs.get(callId);
            if (!proof) throw Error('Missing a recorded native present call');
            const offer = {
              ticket,
              sessionId: env.address.nativeSessionId,
              turn: 1,
              callId,
              ...proof,
            };
            const outcome = await new Promise<
              { kind: 'ack' } | { kind: 'reject'; message: string } | null
            >((resolve) => {
              const finish = (
                value:
                  { kind: 'ack' } | { kind: 'reject'; message: string } | null,
              ) => {
                pendingOffers.delete(ticket);
                found.signal.removeEventListener('abort', onAbort);
                resolve(value);
              };
              const onAbort = () => finish(null);
              pendingOffers.set(ticket, {
                offer,
                files: found.files,
                signal: found.signal,
                resolve: finish,
              });
              found.signal.addEventListener('abort', onAbort, { once: true });
              if (found.signal.aborted) onAbort();
            });
            if (found.signal.aborted) {
              return {
                kind: 'block' as const,
                feedback: [{ type: 'text' as const, text: uniformUnavailable }],
              };
            }
            if (outcome?.kind === 'ack') return selected;
            if (outcome?.kind === 'reject') {
              return {
                kind: 'block' as const,
                feedback: [{ type: 'text' as const, text: outcome.message }],
              };
            }
            return {
              kind: 'block' as const,
              feedback: [{ type: 'text' as const, text: uniformUnavailable }],
            };
          });
          exchangeNativeDeliveryFor = async (request) => {
            if (request.action === 'delivery-pending') {
              return [...pendingOffers.values()].map((entry) => entry.offer);
            }
            const entry = pendingOffers.get(request.ticket);
            if (!entry || entry.signal.aborted) return null;
            if (request.action === 'delivery-read') {
              return { ...entry.offer, files: entry.files };
            }
            if (request.action === 'delivery-live')
              return !entry.signal.aborted;
            if (request.action === 'delivery-ack') {
              entry.resolve({ kind: 'ack' });
              return true;
            }
            if (request.action === 'delivery-reject') {
              entry.resolve({ kind: 'reject', message: request.message });
              return true;
            }
            return null;
          };
        }

        const metrics: DeliveryScienceGateMetricEvent[] = [];
        const verifier = createCitationL1Verifier({
          retractionWatchPath: rwCsvPath,
          fetcher: async (url) => {
            if (url.href.includes('10.9999')) {
              return { kind: 'not_found', status: 404 };
            }
            if (url.href.includes('10.1063')) {
              return {
                kind: 'ok',
                status: 200,
                byteLength: 120,
                data:
                  url.origin === CROSSREF_ORIGIN
                    ? {
                        message: {
                          title: [
                            'Commentary: The Materials Project: A materials genome approach to accelerating materials innovation',
                          ],
                        },
                      }
                    : {
                        title:
                          'Commentary: The Materials Project: A materials genome approach to accelerating materials innovation',
                        is_retracted: false,
                      },
              };
            }
            return { kind: 'not_found', status: 404 };
          },
        });
        const scienceGate = createDeliveryScienceGateEvaluator({
          verifier,
          onMetric: (event) => metrics.push(event),
        });

        const stopReconcile = new AbortController();
        const reconcileTask = reconcileNativeDeliveries(
          {
            runJournalOwners: () => [
              {
                owner: {
                  modelAdapterId: env.adapterId,
                  nativeInstanceId: env.nativeInstanceId,
                  async readPersistedRunTerminalFor() {
                    return null;
                  },
                  exchangeNativeDeliveryFor,
                },
                receipt: { binding: env.binding },
                endpoint: {
                  workspaceId: env.workspaceId,
                  employeeInstanceId: env.employee.id,
                  employeeVersionId: env.employeeVersionId,
                },
                revoked: stopReconcile.signal,
              },
            ],
          },
          env.storage,
          stopReconcile.signal,
          { scienceGate },
        );

        try {
          // 1. Fabricated DOI via real present tool -> [SCIENCE_CITATION_BLOCKED] + blocked draft receipt.
          await writeFile(
            manifestPath,
            initialManifest('10.9999/fake-test-doi'),
          );
          await emitCallObservation(1, 'account-host-fake-doi');
          const fakeResult = await executeNativeTool(ctx.tools, {
            name: 'present',
            arguments: {
              files: [
                { path: fakeGuestPath },
                { path: join(guestCwd, 'manifest.json') },
              ],
            },
            callId: ToolCallId('account-host-fake-doi'),
            agent,
            signal: lifetime.signal,
          });
          expect(fakeResult.isError).toBe(true);
          const fakeText = JSON.stringify(fakeResult.content);
          expect(fakeText).toContain('[SCIENCE_CITATION_BLOCKED]');
          expect(fakeText).toContain('10.9999/fake-test-doi');
          expect(fakeText).not.toContain('交付未能保存到个人交付成果');
          expect(appended).toHaveLength(0);

          // 2. Valid DOI via real present tool -> acknowledged, official deliverable + v1 science bundle persisted!
          await writeFile(manifestPath, initialManifest('10.1063/1.4812323'));
          await emitCallObservation(2, 'account-host-valid-doi');
          const validResult = await executeNativeTool(ctx.tools, {
            name: 'present',
            arguments: {
              files: [
                { path: validGuestPath },
                { path: join(guestCwd, 'manifest.json') },
              ],
            },
            callId: ToolCallId('account-host-valid-doi'),
            agent,
            signal: lifetime.signal,
          });
          expect(validResult.isError).toBe(false);
          expect(appended).toHaveLength(1);
          expect(appended[0]!.type).toBe('deliverables/presented');

          const selection = {
            workspaceId: env.workspaceId,
            employeeInstanceId: env.employee.id,
            threadId: env.thread.id,
          };
          const canonicalFakePath = join(env.cwd, 'fake-doi-report.md');
          const canonicalValidPath = join(env.cwd, 'valid-doi-figure.png');
          await expect(
            findDEntryNativeDelivery(
              env.context,
              selection,
              coordinate([env.address.nativeSessionId, canonicalFakePath]),
            ),
          ).rejects.toThrow();
          expect(
            await findDEntryNativeDelivery(
              env.context,
              selection,
              coordinate([env.address.nativeSessionId, canonicalValidPath]),
            ),
          ).toBeTruthy();

          const board = await listScienceBundles(
            env.context,
            env.employee.id,
            { workspaceId: env.workspaceId, threadId: env.thread.id },
            env.db,
          );
          expect(board.bundles).toHaveLength(1);
          expect(board.bundles[0]!.latestVersion).toBe(1);
          expect(board.draftReceipts).toHaveLength(0);
          const history = await listScienceBundles(
            env.context,
            env.employee.id,
            {
              workspaceId: env.workspaceId,
              threadId: env.thread.id,
              partition: 'blocked',
            },
            env.db,
          );
          expect(history.draftReceipts).toHaveLength(1);
          const blockedDraft = history.draftReceipts[0]!;
          expect(blockedDraft.citationVerdict).toBe('blocked');

          expect(board.bundles[0]!.citationCounts).toEqual({
            total: 1,
            verified: 1,
            warn: 0,
            blocked: 0,
          });
          const series = await readScienceBundleSeries(
            env.context,
            env.employee.id,
            board.bundles[0]!.seriesId,
            { workspaceId: env.workspaceId },
            env.db,
          );
          expect(
            series.versions[0]!.receipt?.citationSummary.items,
          ).toMatchObject([
            {
              doi: '10.1063/1.4812323',
              verdict: 'verified',
              source: expect.stringMatching(/Crossref.*OpenAlex/),
            },
          ]);
          expect(blockedDraft.citationSummary).toMatchObject({
            total: 1,
            blocked: 1,
            items: [
              {
                doi: '10.9999/fake-test-doi',
                verdict: 'blocked_fabricated',
                detail: 'doi_not_found_crossref_and_openalex',
              },
            ],
          });

          const receipts = await listScienceDeliveryReceiptsForThread(
            env.context,
            selection,
            env.db,
          );
          const blockedReceipt = receipts.find(
            (r) => r.citationVerdict === 'blocked',
          )!;
          expect(blockedReceipt.deliverableVersionId).toBeNull();
          expect(blockedReceipt.draftObjectId).toBeTruthy();

          const [, hash, occurrence] = blockedReceipt.requestId.split(':');
          await expect(
            restoreScienceWarningDelivery(
              env.context,
              selection,
              hash!,
              occurrence!,
              env.db,
            ),
          ).rejects.toMatchObject({ code: 'not_found' });
          expect(
            metrics.some(
              (m) =>
                m.name === 'science.citation_l1.verdict' &&
                m.verdict === 'blocked' &&
                m.fabricatedCount === 1,
            ),
          ).toBe(true);

          const source = series.versions[0]!;
          const { annotation } = await addScienceBundleAnnotation(
            env.context,
            env.employee.id,
            source.versionId,
            {
              workspaceId: env.workspaceId,
              checksum: source.checksum,
              anchor: {
                kind: 'rect',
                panelId: 'main',
                x0: 0.1,
                y0: 0.1,
                x1: 0.4,
                y1: 0.4,
              },
              body: '补充计算条件',
            },
            env.db,
          );
          const draft = await createScienceRevisionDraft(
            env.context,
            env.employee.id,
            source.versionId,
            { workspaceId: env.workspaceId, annotationIds: [annotation.id] },
            env.db,
          );
          // Send the exact manifest from the generated draft through native present.
          const manifest = draft.draftText
            .split('\n')
            .find((line) => line.startsWith('{'))!;
          expect(JSON.parse(manifest)).toMatchObject({
            seriesId: source.seriesId,
            parentVersionId: source.versionId,
            replacesFeedbackIds: [annotation.id],
          });
          const revised = 'valid-doi-figure-v2.png';
          await writeFile(join(deliveryRoot, revised), png);
          const presentRevision = async (step: number, contents: string) => {
            const callId = 'revision-' + step;
            await writeFile(join(deliveryRoot, 'manifest.json'), contents);
            await emitCallObservation(step, callId);
            return executeNativeTool(ctx.tools, {
              name: 'present',
              arguments: {
                files: [
                  { path: join(guestCwd, 'manifest.json') },
                  { path: join(guestCwd, revised) },
                ],
              },
              callId: ToolCallId(callId),
              agent,
              signal: lifetime.signal,
            });
          };
          const invalid = await presentRevision(
            3,
            manifest.replace(annotation.id, randomUUID()),
          );
          expect(invalid.isError).toBe(true);
          expect(JSON.stringify(invalid.content)).toContain(
            'replacesFeedbackIds',
          );
          expect(appended).toHaveLength(1);
          expect((await presentRevision(4, manifest)).isError).toBe(false);
          expect(appended).toHaveLength(2);
          const updated = await readScienceBundleSeries(
            env.context,
            env.employee.id,
            source.seriesId,
            { workspaceId: env.workspaceId },
            env.db,
          );
          const version = updated.versions[0]!;
          expect(updated.versions).toMatchObject([
            {
              version: 2,
              fileName: revised,
              parentVersionId: source.versionId,
              replacesFeedbackIds: [annotation.id],
            },
            {
              version: 1,
              checksum: source.checksum,
              annotations: [
                { state: 'addressed', resultVersionId: version.versionId },
              ],
            },
          ]);
          expect(
            await findDEntryNativeDelivery(
              env.context,
              selection,
              coordinate([env.address.nativeSessionId, join(env.cwd, revised)]),
            ),
          ).toBe(version.objectId);
        } finally {
          stopReconcile.abort();
          await reconcileTask;
          lifetime.abort();
          await ctx.fiber.dispose();
          await rm(deliveryRoot, { recursive: true, force: true });
        }
      },
    );
  },
);
