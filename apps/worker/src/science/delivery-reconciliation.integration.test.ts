import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MATERIALS_SCIENCE_PACK_ID } from '@allrice/contracts';
import {
  applyScienceGateOverride,
  authenticateSession,
  createSession,
  dEntryReleasePolicyKey,
  ensureBootstrapPortalPrincipal,
  findDEntryNativeDelivery,
  listScienceDeliveryReceiptsForThread,
  setOrganizationIndustryPack,
} from '@allrice/database';
import * as database from '@allrice/database';
import { createFileArchive } from '@allrice/file-archives';
import { createRunAuthorityFixture } from '../../../../packages/database/src/run-authority.fixture.ts';
import { ensureGeneralEmployeeInstance } from '../../../../packages/database/src/employees/employee-instances.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from '../../../../packages/database/src/runtime.fixture.ts';
import * as rootPin from '../../../../packages/database/src/d-entry-native-root.ts';
import {
  reconcileNativeDeliveries,
  type NativeRunJournalOwners,
} from '../person-vm/production-native-run-reconciliation.js';
import {
  CROSSREF_ORIGIN,
  createCitationL1Verifier,
} from './citation-l1-verifier.js';
import {
  createDeliveryScienceGateEvaluator,
  type DeliveryScienceGateMetricEvent,
} from './delivery-science-gate.js';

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

    it('reconciles blocked retracted bundle (no ack, 0 official deliverables), warn 429 draft + human override, and verified pass bundle', async () => {
      const env = await seedLiveRun(true);
      const metrics: DeliveryScienceGateMetricEvent[] = [];
      const upstreamCalls: string[] = [];

      const verifier = createCitationL1Verifier({
        retractionWatchPath: rwCsvPath,
        fetcher: async (url) => {
          upstreamCalls.push(url.href);
          if (url.pathname.includes('10.1038%2Fwarn-429')) {
            if (url.origin === CROSSREF_ORIGIN) {
              return { kind: 'rate_limited', status: 429, retryAfterMs: 1_500 };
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
                {
                  path: '/work/report-pass.md',
                  base64: Buffer.from(
                    'Ref: https://doi.org/10.1103/verified-si',
                  ).toString('base64'),
                },
              ],
            },
          ],
        ]);

        const stop = new AbortController();
        const startup: NativeRunJournalOwners = {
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
                expect.arrayContaining(['reconcile-warn', 'reconcile-pass']),
              );
              expect(rejectedCalls.map((item) => item.callId)).toContain(
                'reconcile-blocked',
              );
              expect(
                metrics.filter((m) => m.name === 'science.citation_l1.verdict'),
              ).toHaveLength(3);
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

        // Pass file published officially; blocked & warn files have 0 official exposure.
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
        await expect(
          findDEntryNativeDelivery(
            env.context,
            selection,
            coordinate([env.rootSessionId, '/work/report-warn.md']),
          ),
        ).rejects.toThrow();

        // Inspect persisted receipts and complete warn human override end-to-end.
        const receipts = await listScienceDeliveryReceiptsForThread(
          env.context,
          {
            workspaceId: env.workspaceId,
            employeeInstanceId: env.f.assignment,
            threadId: env.f.session,
          },
          fixture.db,
        );
        expect(receipts).toHaveLength(3);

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
        expect(warnReceipt.deliverableVersionId).toBeNull();

        const overridden = await applyScienceGateOverride(
          env.context,
          env.f.assignment,
          warnReceipt.id,
          {
            workspaceId: env.workspaceId,
            candidateDigest: warnReceipt.candidateDigest,
            warningIds: warnReceipt.citationSummary.warningIds,
            reason: 'Verified DOI manually during Crossref 429 window',
          },
          fixture.db,
        );
        expect(overridden.publishedVersionId).toBeTruthy();

        // Now warn file IS officially published and resolvable.
        expect(
          await findDEntryNativeDelivery(
            env.context,
            selection,
            coordinate([env.rootSessionId, '/work/report-warn.md']),
          ),
        ).toBe(warnReceipt.draftObjectId);

        // Attempting to override a hard-blocked receipt MUST fail closed.
        await expect(
          applyScienceGateOverride(
            env.context,
            env.f.assignment,
            blockedReceipt.id,
            {
              workspaceId: env.workspaceId,
              candidateDigest: blockedReceipt.candidateDigest,
              warningIds: ['warn:attempt'],
              reason: 'Attempted override of blocked citation',
            },
            fixture.db,
          ),
        ).rejects.toMatchObject({ code: 'receipt_blocked_unoverridable' });
      } finally {
        env.cleanup();
      }
    });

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
        await expect(
          applyScienceGateOverride(
            env.context,
            env.f.assignment,
            blocked.id,
            {
              workspaceId: env.workspaceId,
              candidateDigest: blocked.candidateDigest,
              warningIds: ['warn:fake'],
              reason: 'Blocked fabricated DOI cannot be overridden',
            },
            fixture.db,
          ),
        ).rejects.toMatchObject({ code: 'receipt_blocked_unoverridable' });
      } finally {
        env.cleanup();
      }
    });
  },
);
