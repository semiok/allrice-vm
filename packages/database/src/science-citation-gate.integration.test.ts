import { createHash, randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  MATERIALS_SCIENCE_PACK_ID,
  MATERIALS_SCIENCE_PACK_VERSION,
} from '@allrice/contracts';
import { getWorkbenchArtifact } from './artifact-review.ts';
import * as database from './core/client.ts';
import { transactionRetryCounts } from './core/transaction-retries.ts';
import { lockWorkspaceStorageQuota } from './core/storage-quota.ts';
import {
  completeStorageDelete,
  getStoredFile,
  prepareStorageDelete,
} from './data.ts';
import {
  findDEntryNativeDelivery,
  publishCapturedDEntryDelivery,
  resolveDEntryNativeDelivery,
} from './d-entry-native-delivery.ts';
import {
  assertDEntryNativeDeliveryRun,
  listDEntryNativeRunCandidates,
} from './d-entry-native-execution.ts';
import * as rootPin from './d-entry-native-root.ts';
import { dEntryReleasePolicyKey } from './d-entry-release-policy.ts';
import { ensureGeneralEmployeeInstance } from './employees/employee-instances.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
} from './identity.ts';
import {
  addressScienceRevision,
  scienceRevisionParent,
} from './native-delivery-lineage.ts';
import { createRunAuthorityFixture } from './run-authority.fixture.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from './runtime.fixture.ts';
import {
  restoreScienceWarningDelivery,
  getScienceDeliveryReceipt,
  isOrganizationMaterialsSciencePackEnabled,
  listScienceDeliveryReceiptsForThread,
  readEmployeeMaterialsSciencePackState,
  recordScienceDeliveryReceipt,
  type ScienceGateEvaluation,
} from './science-citation-gate.ts';
import {
  setMeIndustryPackEmployees,
  setOrganizationIndustryPack,
} from './science-pack.ts';
import {
  addScienceBundleAnnotation,
  listScienceBundles,
  openScienceDraftPreview,
  readScienceBundleSeries,
} from './science-review-board.ts';
import { listWorkspaceFiles } from './workspace/service.ts';

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
};

function collectPlanNodes(root: PlanNode): PlanNode[] {
  const result: PlanNode[] = [root];
  for (const child of root.Plans ?? []) result.push(...collectPlanNodes(child));
  return result;
}

function summarizeExplain(json: unknown) {
  const rows = json as [{ Plan: PlanNode; 'Execution Time': number }];
  const nodes = collectPlanNodes(rows[0]!.Plan);
  return {
    executionTimeMs: rows[0]!['Execution Time'],
    indexes: [
      ...new Set(
        nodes
          .map((n) => n['Index Name'])
          .filter((name): name is string => typeof name === 'string'),
      ),
    ],
    seqScanTables: [
      ...new Set(
        nodes
          .filter((n) => n['Node Type'] === 'Seq Scan')
          .map((n) => n['Relation Name'])
          .filter((name): name is string => typeof name === 'string'),
      ),
    ],
    sortNodes: nodes.filter((n) => n['Node Type'] === 'Sort').length,
  };
}

function createCountingDatabase(db: ReturnType<typeof database.getDatabase>) {
  let count = 0;
  function wrapSql<T extends object>(target: T): T {
    return new Proxy(target, {
      apply(fn, thisArg, argArray) {
        if (Array.isArray(argArray[0]) && 'raw' in argArray[0]) {
          count += 1;
        }
        return Reflect.apply(
          fn as (...args: unknown[]) => unknown,
          thisArg,
          argArray,
        );
      },
      get(obj, prop, receiver) {
        if (prop === 'begin') {
          return (...args: unknown[]) => {
            const cbIndex = typeof args[0] === 'function' ? 0 : 1;
            const cb = args[cbIndex] as (
              tx: postgres.TransactionSql,
            ) => Promise<unknown>;
            const wrappedArgs = [...args];
            wrappedArgs[cbIndex] = (tx: postgres.TransactionSql) =>
              cb(wrapSql(tx));
            return (
              obj as unknown as {
                begin: (...a: unknown[]) => Promise<unknown>;
              }
            ).begin(...wrappedArgs);
          };
        }
        const value = Reflect.get(obj, prop, receiver);
        return typeof value === 'function' ? value.bind(obj) : value;
      },
    });
  }
  return {
    db: wrapSql(db),
    reset() {
      count = 0;
    },
    getCount() {
      return count;
    },
  };
}

const sha256 = (value: string | Uint8Array) =>
  `sha256:${createHash('sha256').update(value).digest('hex')}`;

const coordinate = (parts: (string | number)[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

suite('4.2.5 L1 science citation gate PostgreSQL integration (0281)', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
  let platformAdmin: {
    context: NonNullable<Awaited<ReturnType<typeof authenticateSession>>>;
    email: string;
  };
  const releaseSelections: { organizationId: string; personId: string }[] = [];
  const rootPinsByThread = new Map<
    string,
    Awaited<ReturnType<typeof rootPin.getDEntryNativeRootPin>>
  >();

  async function enableMaterialsPack(organizationId: string) {
    await setOrganizationIndustryPack(
      platformAdmin.context,
      organizationId,
      {
        packId: MATERIALS_SCIENCE_PACK_ID,
        enabled: true,
        memoryTierMiB: 4096,
        expectedRevision: 0,
        reason: 'Enable materials science pack for citation gate test',
      },
      undefined,
      fixture.db,
    );
  }

  async function prepareDeliveryContext(options?: { enablePack?: boolean }) {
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
    releaseSelections.push({ organizationId, personId });
    await db`insert into allrice_settings(scope_type,key,value)
      values ('system',${dEntryReleasePolicyKey},${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [...releaseSelections],
      })})
      on conflict(scope_type,scope_id,key) do update set value=excluded.value`;

    const rootSessionId = 'session-' + randomUUID();
    const runId = randomUUID();
    const executionId = randomUUID();
    const prompt = {
      generation: '4.0' as const,
      source: 'dsh-native-prompt' as const,
      threadId: f.session,
      employeeInstanceId: f.assignment,
      employeeRelease: f.version,
      personId,
      vmId: randomUUID(),
      rootSessionId,
      adapterId: 'native-adapter',
      loginSessionId: context.sessionId!,
      nativeRequestId: randomUUID(),
    };
    const attempt = {
      source: 'dsh-native-attempt' as const,
      profile: prompt.adapterId,
      sessionId: rootSessionId,
      parentSessionId: null,
      nativeInstanceId: randomUUID(),
      vmInstanceId: randomUUID(),
      leaseEpoch: 3,
      attemptId: `${rootSessionId}:1`,
      kind: 'assistant' as const,
      cursor: 11,
      turn: 1,
      contributingRequestIds: [prompt.nativeRequestId],
    };
    const owner = {
      organizationId,
      workspaceId,
      personId,
      vmId: prompt.vmId,
      vmInstanceId: attempt.vmInstanceId,
      leaseEpoch: attempt.leaseEpoch,
      employeeInstanceId: prompt.employeeInstanceId,
      employeeRelease: prompt.employeeRelease,
    };
    const identity = {
      organizationId,
      workspaceId,
      personId,
      employeeInstanceId: prompt.employeeInstanceId,
      employeeRevision: 1,
      employeeVersionId: prompt.employeeRelease,
      threadId: prompt.threadId,
    };
    const originalCreation = {
      schemaVersion: 1,
      identity,
      host: {
        binding: {
          organizationId,
          personId,
          vmId: owner.vmId,
          instanceId: owner.vmInstanceId,
          leaseEpoch: owner.leaseEpoch,
        },
        bindingRef: randomUUID(),
        rosterDigest: `sha256:${'a'.repeat(64)}`,
      },
      operationId: randomUUID(),
      releaseRevision: 'science-citation-fixture',
    };
    rootPinsByThread.set(f.session, {
      vmId: prompt.vmId,
      rootNativeSessionId: rootSessionId,
      rootOriginDigest: `sha256:${'a'.repeat(64)}`,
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
        values (${personId},${owner.vmId},${organizationId},'running','warm',true,
          ${owner.vmInstanceId},${owner.leaseEpoch},'{}')`;
      await tx`insert into allrice_runs
        (id,organization_id,workspace_id,owner_id,state,execution_spec,started_at)
        values (${runId},${organizationId},${workspaceId},${personId},'running',${tx.json(prompt)},clock_timestamp())`;
      await tx`insert into allrice_run_events
        (id,organization_id,workspace_id,run_id,sequence,event_type,payload)
        values (${executionId},${organizationId},${workspaceId},${runId},0,'step.started',${tx.json(attempt)})`;
    });
    if (options?.enablePack !== false) {
      await enableMaterialsPack(organizationId);
    }
    const scan = await listDEntryNativeRunCandidates(
      owner,
      undefined,
      64,
      undefined,
      db,
    );
    const candidate = scan.candidates[0]!;
    return {
      f,
      context,
      owner,
      candidate,
      rootSessionId,
      attempt,
      runId,
      executionId,
      storage: runtimeFixtureStorage(db),
      cleanup: () => {
        rootPinsByThread.delete(f.session);
      },
    };
  }

  function makeEvaluation(
    verdict: ScienceGateEvaluation['verdict'],
    warningIds: string[] = [],
  ): ScienceGateEvaluation {
    if (verdict === 'not_applicable') {
      return {
        packId: MATERIALS_SCIENCE_PACK_ID,
        packVersion: MATERIALS_SCIENCE_PACK_VERSION,
        manifestType: 'research-computation-bundle',
        inputTreeDigest: sha256('in-na'),
        outputTreeDigest: sha256('out-na'),
        verdict: 'not_applicable',
        citationSummary: {
          totalCitations: 0,
          verifiedCount: 0,
          warnCount: 0,
          blockedCount: 0,
          retractedCount: 0,
          fabricatedCount: 0,
          warningIds: [],
          providerSkipped: { semanticScholar: 'no_commercial_key' },
          entries: [],
        },
        envLock: { solver: 'QE 7.5', arch: 'linux/arm64' },
      };
    }
    if (verdict === 'pass') {
      return {
        packId: MATERIALS_SCIENCE_PACK_ID,
        packVersion: MATERIALS_SCIENCE_PACK_VERSION,
        manifestType: 'research-report-delivery',
        inputTreeDigest: sha256('in-pass'),
        outputTreeDigest: sha256('out-pass'),
        verdict: 'pass',
        citationSummary: {
          totalCitations: 1,
          verifiedCount: 1,
          warnCount: 0,
          blockedCount: 0,
          retractedCount: 0,
          fabricatedCount: 0,
          warningIds: [],
          entries: [
            {
              id: 'cite-1',
              doi: '10.1103/physrevlett.77.3865',
              status: 'verified',
              reasons: [],
              sources: { crossref: 'found', openalex: 'found' },
              url: 'https://doi.org/10.1103/physrevlett.77.3865',
            },
          ],
        },
        envLock: { arch: 'linux/arm64' },
      };
    }
    if (verdict === 'warn') {
      const ids = warningIds.length
        ? warningIds
        : ['warn:doi:10.1038/s41586-020-2649-2'];
      return {
        packId: MATERIALS_SCIENCE_PACK_ID,
        packVersion: MATERIALS_SCIENCE_PACK_VERSION,
        manifestType: 'research-report-delivery',
        inputTreeDigest: sha256('in-warn'),
        outputTreeDigest: sha256('out-warn'),
        verdict: 'warn',
        citationSummary: {
          totalCitations: ids.length,
          verifiedCount: 0,
          warnCount: ids.length,
          blockedCount: 0,
          retractedCount: 0,
          fabricatedCount: 0,
          warningIds: ids,
          entries: ids.map((id, i) => ({
            id: `cite-w-${i + 1}`,
            doi: id.replace(/^warn:doi:/, ''),
            status: 'warn_unverified' as const,
            reasons: ['crossref_rate_limited'],
            sources: {
              crossref: 'rate_limited' as const,
              openalex: 'found' as const,
            },
            url: `https://doi.org/${id.replace(/^warn:doi:/, '')}`,
          })),
        },
        envLock: { arch: 'linux/arm64' },
      };
    }
    return {
      packId: MATERIALS_SCIENCE_PACK_ID,
      packVersion: MATERIALS_SCIENCE_PACK_VERSION,
      manifestType: 'research-report-delivery',
      inputTreeDigest: sha256('in-blocked'),
      outputTreeDigest: sha256('out-blocked'),
      verdict: 'blocked',
      citationSummary: {
        totalCitations: 1,
        verifiedCount: 0,
        warnCount: 0,
        blockedCount: 1,
        retractedCount: 1,
        fabricatedCount: 0,
        warningIds: [],
        entries: [
          {
            id: 'cite-bad',
            doi: '10.1038/retracted-paper',
            status: 'blocked_retracted',
            reasons: ['retraction_watch_hit'],
            sources: { retractionWatch: 'retracted' },
            url: 'https://doi.org/10.1038/retracted-paper',
            retractionNoticeDoi: '10.1038/notice-1',
            retractionReason: 'Fabricated spectra',
          },
        ],
        blockedError: {
          code: 'SCIENCE_CITATION_BLOCKED',
          message: 'Blocked retracted citation 10.1038/retracted-paper',
          blockedCitations: [
            {
              id: 'cite-bad',
              doi: '10.1038/retracted-paper',
              status: 'blocked_retracted',
              reasons: ['retraction_watch_hit'],
              retractionNoticeDoi: '10.1038/notice-1',
              retractionReason: 'Fabricated spectra',
            },
          ],
        },
      },
      envLock: { arch: 'linux/arm64' },
    };
  }

  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase({
      ownSchemaOnly: true,
      ownDatabase: true,
    });
    if (!fixture.databaseUrl) throw new Error('Isolated database required');
    vi.stubEnv('DATABASE_URL', fixture.databaseUrl);
    vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
    vi.spyOn(rootPin, 'getDEntryNativeRootPin').mockImplementation(
      async (_context, input) => {
        const threadId =
          input &&
          typeof input === 'object' &&
          'threadId' in input &&
          typeof input.threadId === 'string'
            ? input.threadId
            : undefined;
        const pin = threadId ? rootPinsByThread.get(threadId) : undefined;
        if (!pin)
          throw new Error(`Missing test root pin for ${String(threadId)}`);
        return pin;
      },
    );
    const slug = `admin-${randomUUID().slice(0, 8)}`;
    const principal = await ensureBootstrapPortalPrincipal(
      {
        organizationSlug: slug,
        organizationName: 'Platform Control',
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
    const ctx = await authenticateSession(login.token, {
      organizationId: principal.organizationId,
      workspaceId: principal.workspaceId,
    });
    if (!ctx) throw new Error('Failed to authenticate platform admin');
    platformAdmin = { context: ctx, email: principal.user.email };
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', platformAdmin.email);
  }, 120_000);

  afterAll(async () => {
    try {
      await database.closeDatabase();
      await fixture?.close();
    } finally {
      rootPinsByThread.clear();
      releaseSelections.length = 0;
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }, 30_000);

  it('enforces out-of-transaction evaluation (D3), hard-blocks retracted citations and rejects historical recovery of blocked files', async () => {
    const env = await prepareDeliveryContext({ enablePack: true });
    try {
      const { db } = fixture;
      const signal = new AbortController().signal;
      const assertCurrent = (tx: postgres.TransactionSql) =>
        assertDEntryNativeDeliveryRun(tx, env.candidate, env.owner, signal);

      // 1. Blocked delivery: verify locks are NOT held during evaluateScienceGate (D3).
      const blockedPath = '/work/retracted-report.md';
      let verifiedUnlockedDuringEval = false;
      const blockedResult = await publishCapturedDEntryDelivery(
        env.candidate,
        {
          ticket: randomUUID(),
          sessionId: env.rootSessionId,
          turn: 1,
          callId: 'call-blocked-1',
          callSequence: 17,
          attemptId: env.attempt.attemptId,
          cursor: env.attempt.cursor,
          files: [
            {
              path: blockedPath,
              base64: Buffer.from(
                '# Report citing 10.1038/retracted-paper',
              ).toString('base64'),
            },
          ],
        },
        env.storage,
        assertCurrent,
        signal,
        db,
        undefined,
        {
          evaluateScienceGate: async () => {
            // Prove no PG row/advisory locks are held during external verification!
            await db.begin(async (tx) => {
              await tx`set local lock_timeout = '50ms'`;
              const [run] =
                await tx`select id from allrice_runs where id=${env.runId} for update nowait`;
              expect(run?.id).toBe(env.runId);
              await lockWorkspaceStorageQuota(
                tx,
                env.owner.organizationId,
                env.owner.workspaceId,
              );
              verifiedUnlockedDuringEval = true;
            });
            return makeEvaluation('blocked');
          },
        },
      );

      expect(verifiedUnlockedDuringEval).toBe(true);
      expect(blockedResult.outcome).toBe('blocked');
      if (blockedResult.outcome !== 'blocked')
        throw new Error('expected blocked');
      expect(blockedResult.versionIds).toEqual([]);
      expect(blockedResult.blockedError.code).toBe('SCIENCE_CITATION_BLOCKED');
      expect(blockedResult.receipts).toHaveLength(1);
      const blockedReceipt = blockedResult.receipts[0]!;
      expect(blockedReceipt.citationVerdict).toBe('blocked');
      expect(blockedReceipt.deliverableVersionId).toBeNull();
      expect(blockedReceipt.draftObjectId).toBeTruthy();

      // Official deliverables MUST have 0 exposure, AND ordinary storage /
      // workspace APIs MUST hide and refuse deleting blocked draft_object_id (P0-1).
      const selection = {
        workspaceId: env.owner.workspaceId,
        employeeInstanceId: env.owner.employeeInstanceId,
        threadId: env.f.session,
      };
      await expect(
        findDEntryNativeDelivery(
          env.context,
          selection,
          coordinate([env.rootSessionId, blockedPath]),
        ),
      ).rejects.toThrow();
      await expect(
        getStoredFile(env.context, blockedReceipt.draftObjectId!),
      ).rejects.toMatchObject({ code: 'not_found' });
      const listedWhileBlocked = await listWorkspaceFiles(
        env.context,
        env.owner.workspaceId,
      );
      expect(
        listedWhileBlocked.some(
          (item) => item.id === blockedReceipt.draftObjectId,
        ),
      ).toBe(false);
      await expect(
        prepareStorageDelete(env.context, blockedReceipt.draftObjectId!),
      ).rejects.toMatchObject({ code: 'not_found' });
      await expect(
        completeStorageDelete(env.context, blockedReceipt.draftObjectId!),
      ).rejects.toMatchObject({ code: 'not_found' });

      const [, blockedCoordinate, blockedOccurrence] =
        blockedReceipt.requestId.split(':');
      await expect(
        restoreScienceWarningDelivery(
          env.context,
          selection,
          blockedCoordinate!,
          blockedOccurrence!,
          db,
        ),
      ).rejects.toMatchObject({ code: 'not_found' });

      // Raw DB guard: inserting an override for a blocked receipt violates composite FK (23503).
      await expect(
        db`
          insert into allrice_science_gate_overrides (
            id, organization_id, workspace_id, receipt_id, candidate_digest,
            receipt_citation_verdict, actor_id, warning_ids, reason
          )
          values (
            ${randomUUID()}, ${env.owner.organizationId}, ${env.owner.workspaceId},
            ${blockedReceipt.id}, ${blockedReceipt.candidateDigest}, 'warn',
            ${env.owner.personId}, '["warn:doi:10.1038/retracted-paper"]'::jsonb,
            'Raw SQL bypass attempt'
          )`,
      ).rejects.toMatchObject({ code: '23503' });

      // 2. Pass delivery: publishes official version AND links receipt.deliverableVersionId.
      const passPath = '/work/verified-report.md';
      const passResult = await publishCapturedDEntryDelivery(
        env.candidate,
        {
          ticket: randomUUID(),
          sessionId: env.rootSessionId,
          turn: 1,
          callId: 'call-pass-1',
          callSequence: 18,
          attemptId: env.attempt.attemptId,
          cursor: env.attempt.cursor,
          files: [
            {
              path: passPath,
              base64: Buffer.from('# Verified report').toString('base64'),
            },
          ],
        },
        env.storage,
        assertCurrent,
        signal,
        db,
        undefined,
        { evaluateScienceGate: async () => makeEvaluation('pass') },
      );
      expect(passResult.outcome).toBe('published');
      expect(passResult.versionIds).toHaveLength(1);
      expect(passResult.receipts[0]?.deliverableVersionId).toBe(
        passResult.versionIds[0],
      );
      expect(passResult.receipts[0]?.draftObjectId).toBeNull();
      expect(
        await findDEntryNativeDelivery(
          env.context,
          selection,
          coordinate([env.rootSessionId, passPath]),
        ),
      ).toBeTruthy();
    } finally {
      env.cleanup();
    }
  });

  async function prepareRevision(
    env: Awaited<ReturnType<typeof prepareDeliveryContext>>,
    legacyParent = false,
  ) {
    const { db } = fixture;
    const signal = new AbortController().signal;
    const counter = createCountingDatabase(db);
    const publish = (
      scope: typeof env,
      seq: number,
      path: string,
      manifest?: object,
      beforePublish?: () => Promise<void>,
      verdict: ScienceGateEvaluation['verdict'] = 'not_applicable',
      manifestPath = '/work/manifest.json',
      extra: { path: string; base64: string }[] = [],
    ) =>
      publishCapturedDEntryDelivery(
        scope.candidate,
        {
          ticket: randomUUID(),
          sessionId: scope.rootSessionId,
          turn: 1,
          callId: 'revision-' + seq,
          callSequence: seq,
          attemptId: scope.attempt.attemptId,
          cursor: scope.attempt.cursor,
          files: [
            { path, base64: Buffer.from('figure-' + seq).toString('base64') },
            ...(manifest
              ? [
                  {
                    path: manifestPath,
                    base64: Buffer.from(JSON.stringify(manifest)).toString(
                      'base64',
                    ),
                  },
                ]
              : []),
            ...extra,
          ],
        },
        scope.storage,
        (tx) =>
          assertDEntryNativeDeliveryRun(
            tx,
            scope.candidate,
            scope.owner,
            signal,
          ),
        signal,
        counter.db,
        beforePublish,
        {
          evaluateScienceGate: async ({ files }) => ({
            ...makeEvaluation(verdict),
            ...(!(legacyParent && seq === 20) && {
              visualFiles: files
                .filter(({ format }) => format === 'png')
                .map(({ object }) => ({
                  objectId: object.id,
                  checksum: object.checksum,
                  manifestType: 'research-figure-bundle' as const,
                })),
            }),
          }),
        },
      );
    const { workspaceId, employeeInstanceId } = env.owner;
    const firstPath = '/work/si_band_v1.png';
    const nextPath = '/work/si_band_v2.png';
    const first = await publish(env, 20, firstPath);
    const parentVersionId = first.versionIds[0]!;
    const annotationBody = '调整坐标范围';
    const anchor = {
      kind: 'rect' as const,
      panelId: 'main',
      x0: 0.1,
      y0: 0.1,
      x1: 0.5,
      y1: 0.5,
    };
    const annotate = (id: string, checksum: string) =>
      addScienceBundleAnnotation(
        env.context,
        employeeInstanceId,
        id,
        { workspaceId, checksum, anchor, body: annotationBody },
        db,
      );
    const checksum = first.receipts[0]!.candidateDigest;
    const { seriesId, annotation } = legacyParent
      ? await (async () => {
          // This row was accepted by the pre-redesign board using batch-level
          // provenance. Its immutable version has no object-level visual flag.
          const id = randomUUID();
          const [parent] = await db<{ series_id: string }[]>`
            select series_id from allrice_deliverable_versions where id=${parentVersionId}`;
          const comment = {
            kind: 'science_annotation_v1',
            id,
            anchor,
            body: annotationBody,
            createdAt: new Date().toISOString(),
          };
          await db`insert into allrice_artifact_feedback
            (id,organization_id,workspace_id,actor_id,artifact_id,checksum,revision,comments,state,submitted_at)
            values (${id},${env.owner.organizationId},${workspaceId},${env.owner.personId},
              ${parentVersionId},${checksum},1,${db.json([comment])},'submitted',clock_timestamp())`;
          return { seriesId: parent!.series_id, annotation: { id } };
        })()
      : await annotate(parentVersionId, checksum);
    const read = () =>
      readScienceBundleSeries(
        env.context,
        employeeInstanceId,
        seriesId,
        { workspaceId },
        db,
      );
    const declaration = {
      seriesId,
      parentVersionId,
      replacesFeedbackIds: [annotation.id],
    };

    const list = (partition?: 'blocked') =>
      listScienceBundles(
        env.context,
        employeeInstanceId,
        { workspaceId, threadId: env.f.session, partition },
        db,
      );
    return {
      counter,
      publish,
      workspaceId,
      employeeInstanceId,
      firstPath,
      nextPath,
      first,
      parentVersionId,
      annotate,
      seriesId,
      annotation,
      read,
      declaration,
      list,
    };
  }

  it('publishes warn revisions with their manifests and skips an old ZIP head without changing history', async () => {
    const env = await prepareDeliveryContext();
    const { db } = fixture;
    try {
      const {
        publish,
        workspaceId,
        employeeInstanceId,
        nextPath,
        parentVersionId,
        seriesId,
        annotation,
        read,
        declaration,
        list,
      } = await prepareRevision(env);
      const selection = {
        workspaceId,
        employeeInstanceId,
        threadId: env.f.session,
      };
      for (const extension of ['zip', 'docx', 'md']) {
        await expect(
          publish(env, 21, `/work/replacement.${extension}`, declaration),
        ).rejects.toMatchObject({ code: 'invalid_annotation_state' });
      }

      const oldZip = await publish(env, 22, '/work/old-substitute.zip');
      const zipVersionId = oldZip.versionIds[0]!;
      await db`update allrice_deliverable_versions
        set series_id=${seriesId}, version=2, parent_version_id=${parentVersionId}
        where id=${zipVersionId}`;
      expect((await list()).bundles).toMatchObject([
        { seriesId, latestVersion: 1, versionCount: 1 },
      ]);

      const publishWarn = () =>
        publish(env, 23, nextPath, declaration, undefined, 'warn');
      const result = await publishWarn();
      expect(result.outcome).toBe('published');
      const [versionId, manifestVersionId] = result.versionIds;
      const [receipt, manifest] = result.receipts;
      expect(receipt).toMatchObject({
        deliverableVersionId: versionId,
        draftObjectId: null,
        citationVerdict: 'warn',
        override: null,
      });
      expect(manifest).toMatchObject({
        deliverableVersionId: manifestVersionId,
        draftObjectId: null,
      });
      const [, hash, occurrence] = receipt!.requestId.split(':');
      await expect(
        resolveDEntryNativeDelivery(env.context, selection, hash!, occurrence!),
      ).resolves.toMatchObject({ scienceBundle: { seriesId, versionId } });
      const artifact = await getWorkbenchArtifact(
        env.context,
        selection.threadId,
        versionId!,
        db,
      );
      expect(artifact.version.id).toBe(versionId);
      expect(artifact.provenance).not.toHaveProperty('scienceBundle');
      expect((await read()).versions).toMatchObject([
        {
          version: 3,
          versionId,
          parentVersionId,
          replacesFeedbackIds: [annotation.id],
        },
        {
          version: 1,
          versionId: parentVersionId,
          annotations: [{ state: 'addressed', resultVersionId: versionId }],
        },
      ]);
      expect((await list()).bundles).toMatchObject([
        { seriesId, latestVersion: 3, versionCount: 2 },
      ]);
      expect(
        await db`select version, parent_version_id from allrice_deliverable_versions
        where id=${zipVersionId}`,
      ).toEqual([{ version: 2, parent_version_id: parentVersionId }]);
      expect(await publishWarn()).toMatchObject({
        outcome: 'published',
        verdict: 'warn',
        versionIds: result.versionIds,
        receipts: [{ id: receipt!.id }, { id: manifest!.id }],
      });
      await expect(
        publish(env, 24, '/work/stale.png', declaration),
      ).rejects.toMatchObject({ code: 'invalid_annotation_state' });
    } finally {
      env.cleanup();
    }
  });

  it('rejects a conflicting series before writing bytes and retries a real NOWAIT feedback conflict after releasing quota', async () => {
    const env = await prepareDeliveryContext();
    const { db } = fixture;
    try {
      const {
        publish,
        workspaceId,
        nextPath,
        annotation,
        read,
        declaration,
        list,
      } = await prepareRevision(env);
      await publish(env, 21, '/work/existing.png');
      const put = vi.spyOn(env.storage, 'put');
      try {
        await expect(
          publish(env, 22, '/work/existing.png', declaration),
        ).rejects.toMatchObject({ code: 'invalid_annotation_state' });
        expect(put).not.toHaveBeenCalled();
        const gate = await db.reserve();
        const retryKey = 'd-entry-native-delivery.publish:55P03:retrying';
        const retries = () => transactionRetryCounts()[retryKey] ?? 0;
        const before = retries();
        let attempts = 0;
        let held = false;
        try {
          const result = await publish(
            env,
            23,
            nextPath,
            declaration,
            async () => {
              if (++attempts === 1) {
                await gate`begin`;
                held = true;
                await gate`select id from allrice_artifact_feedback where id=${annotation.id} for update`;
              } else {
                expect(retries()).toBe(before + 1);
                const [row] =
                  await gate`select pg_try_advisory_xact_lock(hashtextextended(${env.owner.organizationId + ':' + workspaceId},42)) as free`;
                expect(row?.free).toBe(true);
                await gate`commit`;
                held = false;
              }
            },
          );
          expect(attempts).toBe(2);
          expect(put).toHaveBeenCalledTimes(2);
          expect((await read()).versions).toMatchObject([
            { version: 2 },
            {
              annotations: [
                { state: 'addressed', resultVersionId: result.versionIds[0] },
              ],
            },
          ]);
          expect((await list()).bundles.map((b) => b.fileName).sort()).toEqual([
            'existing.png',
            'si_band_v2.png',
          ]);
        } finally {
          try {
            if (held) await gate`rollback`;
          } finally {
            gate.release();
          }
        }
      } finally {
        put.mockRestore();
      }
    } finally {
      env.cleanup();
    }
  });

  it('binds only the current native science parent and all submitted annotations, atomically across renames and replay', async () => {
    const env = await prepareDeliveryContext({ enablePack: true });
    const other = await prepareDeliveryContext({ enablePack: true });
    const { db } = fixture;
    try {
      const {
        counter,
        publish,
        workspaceId,
        employeeInstanceId,
        firstPath,
        nextPath,
        first,
        parentVersionId,
        annotate,
        seriesId,
        annotation,
        read,
        declaration,
        list,
      } = await prepareRevision(env);
      const rejected = { code: 'invalid_annotation_state' };
      // The update must enforce the scope itself, even after the parent check.
      for (const key of ['organizationId', 'workspaceId', 'ownerId'] as const) {
        await expect(
          db.begin((tx) =>
            addressScienceRevision(
              tx,
              { ...env.candidate, [key]: randomUUID() },
              declaration,
              parentVersionId,
            ),
          ),
        ).rejects.toMatchObject(rejected);
      }
      // Exercise the lineage fence independently of the caller's run validation.
      for (const scope of [
        {
          ...env.candidate,
          prompt: { ...env.candidate.prompt, threadId: randomUUID() },
        },
        {
          ...env.candidate,
          attempt: { ...env.candidate.attempt, sessionId: randomUUID() },
        },
        { ...env.candidate, ownerId: randomUUID() },
        { ...env.candidate, workspaceId: randomUUID() },
      ]) {
        await expect(
          db.begin((tx) =>
            scienceRevisionParent(tx, scope, declaration, false),
          ),
        ).rejects.toMatchObject(rejected);
      }
      await expect(
        publish(other, 21, nextPath, declaration),
      ).rejects.toMatchObject(rejected);
      await expect(
        publish(env, 22, nextPath, { ...declaration, seriesId: randomUUID() }),
      ).rejects.toMatchObject(rejected);
      await expect(
        publish(env, 23, nextPath, {
          ...declaration,
          replacesFeedbackIds: [annotation.id, randomUUID()],
        }),
      ).rejects.toMatchObject(rejected);
      await expect(
        publish(env, 24, '/work/other/si_band_v2.png', declaration),
      ).rejects.toMatchObject(rejected);
      const blocked = await publish(
        env,
        25,
        nextPath,
        declaration,
        undefined,
        'blocked',
      );
      expect(blocked.outcome).toBe('blocked');
      const readBlocked = vi.fn(env.storage.get.bind(env.storage));
      await expect(
        openScienceDraftPreview(
          env.context,
          {
            workspaceId,
            employeeInstanceId,
            threadId: env.f.session,
            receiptId: blocked.receipts[0]!.id,
            candidateDigest: blocked.receipts[0]!.candidateDigest,
          },
          { get: readBlocked },
          new AbortController().signal,
          db,
        ),
      ).rejects.toMatchObject({ code: 'bundle_not_found' });
      expect(readBlocked).not.toHaveBeenCalled();
      expect((await read()).versions).toMatchObject([
        { version: 1, annotations: [{ state: 'submitted' }] },
      ]);

      const citedRevision = {
        ...declaration,
        citations: [{ doi: '10.1038/s41586-020-2649-2' }],
      };
      await expect(
        publish(
          env,
          27,
          nextPath,
          citedRevision,
          undefined,
          'not_applicable',
          '/work/manifest.json',
          [
            {
              path: '/work/sources.md',
              base64: Buffer.from('doi:10.1038/s41586-020-2649-2').toString(
                'base64',
              ),
            },
          ],
        ),
      ).rejects.toMatchObject(rejected);
      counter.reset();
      const second = await publish(env, 27, nextPath, citedRevision);
      const oneCount = counter.getCount();
      const v2 = second.versionIds[0]!;
      expect(second.versionIds).toHaveLength(2);
      const board = await list();
      expect(board.bundles.map((b) => b.fileName)).toEqual(['si_band_v2.png']);
      expect(board.draftReceipts).toEqual([]);
      expect(
        (await list('blocked')).draftReceipts.map((r) => r.citationVerdict),
      ).toEqual(['blocked']);
      const [metadata] =
        await db`select a.provenance->'scienceBundle' as bundle, d.object_id
        from allrice_workbench_artifacts a join allrice_deliverable_versions d on d.id=${second.versionIds[1]!}
        where a.version_id=${v2}`;
      expect(metadata?.bundle).toMatchObject({
        ...declaration,
        manifestObjectId: metadata?.object_id,
        manifestChecksum: second.receipts[1]!.candidateDigest,
      });
      expect((await read()).versions).toMatchObject([
        {
          version: 2,
          parentVersionId,
          versionId: v2,
          fileName: 'si_band_v2.png',
          replacesFeedbackIds: [annotation.id],
        },
        {
          version: 1,
          versionId: parentVersionId,
          checksum: first.receipts[0]!.candidateDigest,
          annotations: [{ state: 'addressed', resultVersionId: v2 }],
        },
      ]);
      expect(
        (await publish(env, 27, nextPath, citedRevision)).versionIds,
      ).toEqual(second.versionIds);
      await expect(
        publish(env, 28, nextPath, declaration),
      ).rejects.toMatchObject(rejected);
      const feedback: string[] = [];
      for (let i = 0; i < 8; ++i) {
        feedback.push(
          (await annotate(v2, second.receipts[0]!.candidateDigest)).annotation
            .id,
        );
      }
      const updated = {
        ...declaration,
        parentVersionId: v2,
        replacesFeedbackIds: feedback,
      };
      await expect(
        publish(env, 29, '/work/si_band_v3.png', {
          ...updated,
          replacesFeedbackIds: [annotation.id],
        }),
      ).rejects.toMatchObject(rejected);
      counter.reset();
      // Use fresh paths for both files in each sample (includes name allocation).
      const third = await publish(
        env,
        30,
        '/work/v3/si_band_v3.png',
        updated,
        undefined,
        'not_applicable',
        '/work/v3/manifest.json',
      );
      expect(counter.getCount()).toBe(oneCount);
      expect(
        (await read()).versions[1]!.annotations.every(
          (a) => a.resultVersionId === third.versionIds[0],
        ),
      ).toBe(true);
      const audit = await db`select resource_id from allrice_audit_events
        where action='science.annotation.addressed' and reason='science_revision_manifest'
          and metadata->>'seriesId'=${seriesId} order by resource_id`;
      expect(audit.map((r) => r.resource_id)).toEqual(
        [annotation.id, ...feedback].sort(),
      );
      // Reusing v1's original path must advance the series head, never collide with v2.
      const fourth = await publish(env, 31, firstPath);
      expect((await read()).versions[0]).toMatchObject({
        version: 4,
        parentVersionId: third.versionIds[0],
      });
      const v4 = fourth.versionIds[0]!;
      const open = await annotate(v4, fourth.receipts[0]!.candidateDigest);
      const next = {
        seriesId,
        parentVersionId: v4,
        replacesFeedbackIds: [open.annotation.id],
      };
      // Deterministic interleave between storage and publish. Only the competing commit wins.
      await expect(
        publish(env, 32, '/work/late.png', next, async () => {
          await publish(env, 33, '/work/winner.png', next);
        }),
      ).rejects.toMatchObject(rejected);
      const winner = (await read()).versions[0]!;
      expect(winner).toMatchObject({ version: 5, fileName: 'winner.png' });
      const last = await annotate(winner.versionId, winner.checksum);
      const revoked = {
        ...next,
        parentVersionId: winner.versionId,
        replacesFeedbackIds: [last.annotation.id],
      };
      await expect(
        publish(env, 34, '/work/revoked.png', revoked, async () => {
          await setMeIndustryPackEmployees(
            env.context,
            MATERIALS_SCIENCE_PACK_ID,
            { workspaceId, employeeIds: [employeeInstanceId], enabled: false },
            db,
          );
        }),
      ).rejects.toMatchObject({ code: 'pack_not_enabled' });
      expect(
        await db`select state,result_artifact_id from allrice_artifact_feedback where id=${last.annotation.id}`,
      ).toMatchObject([{ state: 'submitted', result_artifact_id: null }]);
    } finally {
      env.cleanup();
      other.cleanup();
    }
  });

  it('recovers the exact historical warn object once across concurrent opens and keeps its original receipt', async () => {
    const env = await prepareDeliveryContext();
    const other = await prepareDeliveryContext();
    const { db } = fixture;
    try {
      const signal = new AbortController().signal;
      const path = '/work/historical-report.md';
      const offer = {
        ticket: randomUUID(),
        sessionId: env.rootSessionId,
        turn: 1,
        callId: 'historical',
        callSequence: 19,
        attemptId: env.attempt.attemptId,
        cursor: env.attempt.cursor,
        files: [
          {
            path,
            base64: Buffer.from('# Historical research report').toString(
              'base64',
            ),
          },
        ],
      };
      const publish = (
        evaluateScienceGate: () => Promise<ScienceGateEvaluation>,
        capture = offer,
      ) =>
        publishCapturedDEntryDelivery(
          env.candidate,
          capture,
          env.storage,
          (tx) =>
            assertDEntryNativeDeliveryRun(tx, env.candidate, env.owner, signal),
          signal,
          db,
          undefined,
          { evaluateScienceGate },
        );
      const blocked = await publish(async () => makeEvaluation('blocked'));
      const original = blocked.receipts[0]!;
      // Model an archived pre-change warning, retaining the bytes and occurrence
      // from the real capture path. The fixture has no override row.
      const citationSummary = {
        ...makeEvaluation('warn').citationSummary,
        draftDelivery: original.citationSummary.draftDelivery,
      };
      await db`update allrice_science_delivery_receipts set citation_verdict='warn',
        citation_summary=${db.json(citationSummary)} where id=${original.id}`;
      const selection = {
        workspaceId: env.owner.workspaceId,
        employeeInstanceId: env.owner.employeeInstanceId,
        threadId: env.f.session,
      };
      const [, hash, occurrence] = original.requestId.split(':');
      const restore = () =>
        restoreScienceWarningDelivery(
          env.context,
          selection,
          hash!,
          occurrence!,
          db,
        );
      const priorProfile = process.env.ALLRICE_DEPLOYMENT_PROFILE;
      const priorCaps = process.env.ALLRICE_INSTALLATION_CAPABILITIES;
      vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'onprem');
      vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', 'cloudMcp');
      try {
        const blocked = { code: 'pack_not_enabled' };
        await expect(
          listScienceDeliveryReceiptsForThread(env.context, selection, db),
        ).rejects.toMatchObject(blocked);
        await expect(
          getScienceDeliveryReceipt(
            env.context,
            {
              ...selection,
              receiptId: original.id,
            },
            db,
          ),
        ).rejects.toMatchObject(blocked);
        await expect(restore()).rejects.toMatchObject(blocked);
        const [retained] =
          await db`select deliverable_version_id from allrice_science_delivery_receipts where id=${original.id}`;
        expect(retained?.deliverable_version_id).toBeNull();
      } finally {
        vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', priorCaps);
        vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', priorProfile);
      }
      const newer = vi.fn(async () => makeEvaluation('pass'));
      expect(await publish(newer)).toMatchObject({
        outcome: 'warn_draft',
        receipts: [{ id: original.id, citationVerdict: 'warn' }],
      });
      expect(newer).not.toHaveBeenCalled();
      await expect(
        findDEntryNativeDelivery(env.context, selection, hash!, occurrence!),
      ).rejects.toMatchObject({ code: 'not_found' });
      await expect(
        getStoredFile(env.context, original.draftObjectId!),
      ).rejects.toMatchObject({ code: 'not_found' });
      await expect(
        restoreScienceWarningDelivery(
          { ...env.context, actor: { type: 'worker', id: 'worker-daemon' } },
          selection,
          hash!,
          occurrence!,
          db,
        ),
      ).rejects.toMatchObject({ code: 'authentication_required' });
      await expect(
        restoreScienceWarningDelivery(
          other.context,
          {
            workspaceId: other.owner.workspaceId,
            employeeInstanceId: other.owner.employeeInstanceId,
            threadId: other.f.session,
          },
          hash!,
          occurrence!,
          db,
        ),
      ).rejects.toMatchObject({ code: 'not_found' });
      await expect(
        restoreScienceWarningDelivery(
          env.context,
          selection,
          hash!,
          'a'.repeat(64),
          db,
        ),
      ).rejects.toMatchObject({ code: 'not_found' });

      await db`update allrice_science_delivery_receipts set candidate_digest=${sha256('different')} where id=${original.id}`;
      await expect(restore()).rejects.toMatchObject({ code: 'not_found' });
      await db`update allrice_science_delivery_receipts set candidate_digest=${original.candidateDigest} where id=${original.id}`;

      const setEnabled = (enabled: boolean) =>
        setMeIndustryPackEmployees(
          env.context,
          MATERIALS_SCIENCE_PACK_ID,
          {
            workspaceId: selection.workspaceId,
            employeeIds: [selection.employeeInstanceId],
            enabled,
          },
          db,
        );
      await setEnabled(false);
      await expect(restore()).rejects.toMatchObject({
        code: 'pack_not_enabled',
      });
      await setEnabled(true);

      const currentReport = await publish(async () => makeEvaluation('pass'), {
        ...offer,
        ticket: randomUUID(),
        callId: 'newer-report',
        callSequence: 20,
        files: [
          { path, base64: Buffer.from('# Later report').toString('base64') },
        ],
      });
      const currentObjectId = await findDEntryNativeDelivery(
        env.context,
        selection,
        hash!,
      );
      expect(currentReport.versionIds).toHaveLength(1);

      let notifyLocked!: (pid: number) => void;
      let releaseBarrier!: () => void;
      const barrierLocked = new Promise<number>((resolve) => {
        notifyLocked = resolve;
      });
      const holdGate = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });

      const holderTx = db.begin(async (tx) => {
        const [pidRow] = await tx<
          { pid: number }[]
        >`select pg_backend_pid() as pid`;
        await lockWorkspaceStorageQuota(
          tx,
          env.owner.organizationId,
          env.owner.workspaceId,
        );
        notifyLocked(pidRow!.pid);
        await holdGate;
      });

      const holderPid = await barrierLocked;
      const restorations = Promise.all([restore(), restore()]);
      try {
        await vi.waitFor(
          async () => {
            const rows = await db<{ pid: number; blockers: number[] }[]>`
              select pid, pg_blocking_pids(pid) as blockers
              from pg_stat_activity
              where coalesce(array_length(pg_blocking_pids(pid), 1), 0) > 0`;
            const blocked = new Set<number>([holderPid]);
            let changed = true;
            while (changed) {
              changed = false;
              for (const row of rows) {
                if (
                  !blocked.has(row.pid) &&
                  row.blockers.some((b) => blocked.has(b))
                ) {
                  blocked.add(row.pid);
                  changed = true;
                }
              }
            }
            expect(blocked.size - 1).toBeGreaterThanOrEqual(2);
          },
          { timeout: 400, interval: 5 },
        );
      } finally {
        releaseBarrier();
      }

      await holderTx;
      await restorations;
      expect(
        await resolveDEntryNativeDelivery(
          env.context,
          selection,
          hash!,
          occurrence!,
        ),
      ).toEqual({ objectId: original.draftObjectId });
      expect(
        (await getStoredFile(env.context, original.draftObjectId!)).object
          .checksum,
      ).toBe(original.candidateDigest);
      await expect(
        findDEntryNativeDelivery(env.context, selection, hash!),
      ).resolves.toBe(currentObjectId);
      const restored = await getScienceDeliveryReceipt(
        env.context,
        {
          workspaceId: selection.workspaceId,
          employeeInstanceId: selection.employeeInstanceId,
          receiptId: original.id,
        },
        db,
      );
      expect(restored).toMatchObject({
        id: original.id,
        candidateDigest: original.candidateDigest,
        citationSummary,
        override: null,
        citationVerdict: 'warn',
      });
      expect(restored.deliverableVersionId).toEqual(expect.any(String));
      expect(
        await db`select id from allrice_deliverable_versions where object_id=${original.draftObjectId}`,
      ).toEqual([{ id: restored.deliverableVersionId }]);
      expect(
        await db`select id from allrice_science_gate_overrides where receipt_id=${original.id}`,
      ).toEqual([]);
      expect(
        await db`select id from allrice_audit_events where action='science.citation_gate.warning_restored'
        and resource_id=${original.id}`,
      ).toHaveLength(1);
      expect(await publish(newer)).toMatchObject({
        outcome: 'published',
        verdict: 'warn',
        versionIds: [restored.deliverableVersionId],
        receipts: [{ id: original.id, override: null }],
      });
      expect(newer).not.toHaveBeenCalled();
    } finally {
      env.cleanup();
      other.cleanup();
    }
  });

  it.each([false, true])(
    'uses original capture order regardless of warning recovery order (reverse=%s)',
    async (reverse) => {
      const env = await prepareDeliveryContext();
      const { db } = fixture;
      try {
        const signal = new AbortController().signal;
        const selection = {
          workspaceId: env.owner.workspaceId,
          employeeInstanceId: env.owner.employeeInstanceId,
          threadId: env.f.session,
        };
        const archived = [];
        for (const [index, clock] of [
          '2026-08-01T00:00:00.123456Z',
          '2026-08-01T00:00:00.123457Z',
        ].entries()) {
          const capture = await publishCapturedDEntryDelivery(
            env.candidate,
            {
              ticket: randomUUID(),
              sessionId: env.rootSessionId,
              turn: 1,
              callId: `archived-${index}`,
              callSequence: 61 + index,
              attemptId: env.attempt.attemptId,
              cursor: env.attempt.cursor,
              files: [
                {
                  path: '/work/same-historical-report.md',
                  base64: Buffer.from(`# Research report ${index}`).toString(
                    'base64',
                  ),
                },
              ],
            },
            env.storage,
            (tx) =>
              assertDEntryNativeDeliveryRun(
                tx,
                env.candidate,
                env.owner,
                signal,
              ),
            signal,
            db,
            undefined,
            { evaluateScienceGate: async () => makeEvaluation('blocked') },
          );
          const receipt = capture.receipts[0]!;
          const citationSummary = {
            ...makeEvaluation('warn').citationSummary,
            draftDelivery: receipt.citationSummary.draftDelivery,
          };
          await db`update allrice_science_delivery_receipts set citation_verdict='warn',
          citation_summary=${db.json(citationSummary)}, created_at=${clock}::text::timestamptz
          where id=${receipt.id}`;
          archived.push(receipt);
        }
        const [, prefix] = archived[0]!.requestId.split(':');
        for (const receipt of reverse ? [...archived].reverse() : archived) {
          const [, , occurrence] = receipt.requestId.split(':');
          await restoreScienceWarningDelivery(
            env.context,
            selection,
            prefix!,
            occurrence!,
            db,
          );
          expect(
            await findDEntryNativeDelivery(
              env.context,
              selection,
              prefix!,
              occurrence!,
            ),
          ).toBe(receipt.draftObjectId);
        }
        expect(
          await findDEntryNativeDelivery(env.context, selection, prefix!),
        ).toBe(archived[1]!.draftObjectId);
        const rows = await db`
        select d.object_id, d.created_at = r.created_at as original_time, r.citation_verdict
        from allrice_science_delivery_receipts r
        join allrice_deliverable_versions d on d.id=r.deliverable_version_id
        where r.id=any(${archived.map(({ id }) => id)}::uuid[]) order by r.created_at`;
        expect(rows).toEqual(
          archived.map(({ draftObjectId }) => ({
            object_id: draftObjectId,
            original_time: true,
            citation_verdict: 'warn',
          })),
        );
      } finally {
        env.cleanup();
      }
    },
  );

  it('keeps warning publication and immutable receipt replay at a fixed SQL statement count for 1, 4 and 8 files', async () => {
    const env = await prepareDeliveryContext();
    const { db } = fixture;
    const counter = createCountingDatabase(db);
    try {
      const signal = new AbortController().signal;
      const publicationCounts = [];
      const replayCounts = [];
      for (const size of [1, 4, 8]) {
        const capture = {
          ticket: randomUUID(),
          sessionId: env.rootSessionId,
          turn: 1,
          callId: `warn-budget-${size}`,
          callSequence: 120 + size,
          attemptId: env.attempt.attemptId,
          cursor: env.attempt.cursor,
          files: Array.from({ length: size }, (_, index) => ({
            path: `/work/subdir-${index}/shared-basename-${size}.md`,
            base64: Buffer.from(`# Warn report ${size} file ${index}`).toString(
              'base64',
            ),
          })),
        };
        const evaluateScienceGate = vi.fn(async () => makeEvaluation('warn'));
        const publish = () =>
          publishCapturedDEntryDelivery(
            env.candidate,
            capture,
            env.storage,
            (tx) =>
              assertDEntryNativeDeliveryRun(
                tx,
                env.candidate,
                env.owner,
                signal,
              ),
            signal,
            counter.db,
            undefined,
            { evaluateScienceGate },
          );
        counter.reset();
        const first = await publish();
        publicationCounts.push(counter.getCount());
        expect(first.outcome).toBe('published');
        expect(first.versionIds).toHaveLength(size);
        expect(
          first.receipts.map(
            ({ deliverableVersionId }) => deliverableVersionId,
          ),
        ).toEqual(first.versionIds);
        const names = await db<{ file_name: string }[]>`
          select file_name from allrice_deliverable_versions where id=any(${first.versionIds}::uuid[])`;
        expect(new Set(names.map(({ file_name }) => file_name)).size).toBe(
          size,
        );
        counter.reset();
        const replay = await publish();
        replayCounts.push(counter.getCount());
        expect(replay.versionIds).toEqual(first.versionIds);
        expect(replay.receipts.map(({ id }) => id)).toEqual(
          first.receipts.map(({ id }) => id),
        );
        expect(evaluateScienceGate).toHaveBeenCalledTimes(1);
      }
      expect(new Set(publicationCounts).size, String(publicationCounts)).toBe(
        1,
      );
      expect(new Set(replayCounts).size, String(replayCounts)).toBe(1);
    } finally {
      env.cleanup();
    }
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'restores the newest exact warning revision of a legacy raster under either open order (reverse=%s, newer adds feedback=%s)',
    async (reverse, extraFeedback) => {
      const env = await prepareDeliveryContext();
      const { db } = fixture;
      try {
        const {
          publish,
          declaration,
          workspaceId,
          employeeInstanceId,
          nextPath,
          read,
          list,
        } = await prepareRevision(env, true);
        const selection = {
          workspaceId,
          employeeInstanceId,
          threadId: env.f.session,
        };
        expect((await list()).bundles).toEqual([]);
        const latestFeedback = [...declaration.replacesFeedbackIds];
        if (extraFeedback) {
          const secondId = randomUUID();
          await db`insert into allrice_artifact_feedback
            (id,organization_id,workspace_id,actor_id,artifact_id,checksum,revision,comments,state,submitted_at)
            select ${secondId},organization_id,workspace_id,actor_id,artifact_id,checksum,revision,
              jsonb_set(comments,'{0,id}',to_jsonb(${secondId}::text)),state,clock_timestamp()
            from allrice_artifact_feedback where id=${latestFeedback[0]!}`;
          latestFeedback.push(secondId);
        }
        const warnings = [];
        for (const [index, clock] of [
          '2026-08-06T00:00:00.123456Z',
          '2026-08-06T00:00:00.123457Z',
        ].entries()) {
          const captureDeclaration = {
            ...declaration,
            replacesFeedbackIds:
              index === 0 ? declaration.replacesFeedbackIds : latestFeedback,
          };
          const archived = await publish(
            env,
            60 + index,
            nextPath,
            captureDeclaration,
            undefined,
            'blocked',
          );
          const [target, manifest] = archived.receipts;
          expect(target?.draftObjectId).toBeTruthy();
          expect(manifest?.draftObjectId).toBeTruthy();
          for (const receipt of [target!, manifest!]) {
            const draft = receipt.citationSummary.draftDelivery!;
            const summary = {
              ...makeEvaluation('warn').citationSummary,
              draftDelivery:
                receipt === target
                  ? {
                      ...draft,
                      revision: {
                        ...captureDeclaration,
                        manifestObjectId: manifest!.draftObjectId!,
                        manifestChecksum: manifest!.candidateDigest,
                      },
                    }
                  : draft,
            };
            await db`update allrice_science_delivery_receipts set citation_verdict='warn',
              citation_summary=${db.json(summary)},created_at=${clock}::text::timestamptz
              where id=${receipt.id}`;
          }
          warnings.push(target!);
        }
        const [, prefix] = warnings[0]!.requestId.split(':');
        for (const warning of reverse ? warnings.slice().reverse() : warnings) {
          const [, , occurrence] = warning.requestId.split(':');
          await restoreScienceWarningDelivery(
            env.context,
            selection,
            prefix!,
            occurrence!,
            db,
          );
          expect(
            await findDEntryNativeDelivery(
              env.context,
              selection,
              prefix!,
              occurrence!,
            ),
          ).toBe(warning.draftObjectId);
        }
        const current = await resolveDEntryNativeDelivery(
          env.context,
          selection,
          prefix!,
        );
        expect(current.objectId).toBe(warnings[1]!.draftObjectId);
        const versionId = current.scienceBundle?.versionId;
        expect(versionId).toBeTruthy();
        expect((await read()).versions).toMatchObject([
          {
            version: 2,
            versionId,
            parentVersionId: declaration.parentVersionId,
            replacesFeedbackIds: latestFeedback,
          },
          {
            version: 1,
            versionId: declaration.parentVersionId,
            annotations: latestFeedback.map(() => ({
              state: 'addressed',
              resultVersionId: versionId,
            })),
          },
        ]);
        for (const warning of warnings) {
          expect(
            await getScienceDeliveryReceipt(
              env.context,
              { workspaceId, employeeInstanceId, receiptId: warning.id },
              db,
            ),
          ).toMatchObject({
            citationVerdict: 'warn',
            draftObjectId: warning.draftObjectId,
            override: null,
          });
        }
        expect(
          await db`select id from allrice_audit_events where reason='science_revision_manifest'
          and resource_id=any(${latestFeedback}::uuid[])`,
        ).toHaveLength(latestFeedback.length);
      } finally {
        env.cleanup();
      }
    },
  );

  it('releases workspace quota before retrying an ordinary warning with a locked storage row', async () => {
    const env = await prepareDeliveryContext();
    const { db } = fixture;
    const holder = await db.reserve();
    const retryKey = 'd-entry-native-delivery.publish:55P03:retrying';
    const retryCount = () => transactionRetryCounts()[retryKey] ?? 0;
    const before = retryCount();
    const signal = new AbortController().signal;
    let attempts = 0;
    let held = false;
    try {
      const result = await publishCapturedDEntryDelivery(
        env.candidate,
        {
          ticket: randomUUID(),
          sessionId: env.rootSessionId,
          turn: 1,
          callId: 'warn-row-lock',
          callSequence: 36,
          attemptId: env.attempt.attemptId,
          cursor: env.attempt.cursor,
          files: [
            {
              path: '/work/warn-row-lock.md',
              base64: Buffer.from('# report').toString('base64'),
            },
          ],
        },
        env.storage,
        (tx) =>
          assertDEntryNativeDeliveryRun(tx, env.candidate, env.owner, signal),
        signal,
        db,
        async () => {
          if (++attempts === 1) {
            await holder`begin`;
            held = true;
            const locked =
              await holder`select id from allrice_storage_objects where owner_id=${env.owner.personId}
              and workspace_id=${env.owner.workspaceId} and category='exports' and state='pending' for update`;
            expect(locked).toHaveLength(1);
          } else {
            expect(retryCount()).toBe(before + 1);
            const [row] = await holder`select pg_try_advisory_xact_lock(
              hashtextextended(${env.owner.organizationId + ':' + env.owner.workspaceId},42)) as free`;
            expect(row?.free).toBe(true);
            await holder`commit`;
            held = false;
          }
        },
        { evaluateScienceGate: async () => makeEvaluation('warn') },
      );
      expect(attempts).toBe(2);
      expect(result).toMatchObject({ outcome: 'published', verdict: 'warn' });
      expect(result.receipts).toHaveLength(1);
    } finally {
      try {
        if (held) await holder`rollback`;
      } finally {
        holder.release();
        env.cleanup();
      }
    }
  });

  it('qualifies first opt-out against a live employee lock and rejects a revoked publication without affecting ordinary files', async () => {
    const env = await prepareDeliveryContext();
    const { db } = fixture;
    const holder = await db.reserve();
    const {
      organizationId,
      workspaceId,
      personId: ownerId,
      employeeInstanceId,
    } = env.owner;
    const scope = { organizationId, workspaceId, ownerId, employeeInstanceId };
    const setPack = (enabled: boolean) =>
      setMeIndustryPackEmployees(
        env.context,
        MATERIALS_SCIENCE_PACK_ID,
        { workspaceId, employeeIds: [employeeInstanceId], enabled },
        db,
      );
    let holding = false;
    try {
      expect(
        await db`select instance_id from allrice_employee_module_bindings
        where instance_id=${employeeInstanceId} and module_id=${MATERIALS_SCIENCE_PACK_ID}`,
      ).toEqual([]);
      await holder`begin`;
      holding = true;
      const [holderPid] = await holder`select pg_backend_pid() as id`;
      expect(
        await readEmployeeMaterialsSciencePackState(scope, holder, true),
      ).toMatchObject({ enabled: true });
      const write = setPack(false);
      const end = expect(write).resolves.toBeDefined();
      try {
        await vi.waitFor(
          async () => {
            const blocked =
              await db`select 1 from pg_stat_activity where ${Number(holderPid!.id)}=any(pg_blocking_pids(pid))`;
            expect(blocked.length).toBeGreaterThanOrEqual(1);
          },
          { interval: 5, timeout: 400 },
        );
      } finally {
        await holder`commit`;
        holding = false;
      }
      await end;
      expect(
        await readEmployeeMaterialsSciencePackState(scope, db, false),
      ).toEqual({ enabled: false });
      await setPack(true);

      const signal = new AbortController().signal;
      const publish = (scientific: boolean) =>
        publishCapturedDEntryDelivery(
          env.candidate,
          {
            ticket: randomUUID(),
            sessionId: env.rootSessionId,
            turn: 1,
            callId: scientific ? 'late-opt-out' : 'ordinary-after-opt-out',
            callSequence: scientific ? 38 : 39,
            attemptId: env.attempt.attemptId,
            cursor: env.attempt.cursor,
            files: [
              {
                path: scientific ? '/work/late-warn.md' : '/work/ordinary.md',
                base64: Buffer.from(
                  scientific ? '# Science report' : '# Daily note',
                ).toString('base64'),
              },
            ],
          },
          env.storage,
          (tx) =>
            assertDEntryNativeDeliveryRun(tx, env.candidate, env.owner, signal),
          signal,
          db,
          scientific
            ? async () => {
                await setPack(false);
              }
            : undefined,
          scientific
            ? { evaluateScienceGate: async () => makeEvaluation('warn') }
            : undefined,
        );
      await expect(publish(true)).rejects.toMatchObject({
        code: 'pack_not_enabled',
      });
      expect(
        await db`select id from allrice_science_delivery_receipts where run_id=${env.runId}`,
      ).toEqual([]);
      expect(
        await db`select version_id from allrice_workbench_artifacts where run_id=${env.runId}`,
      ).toEqual([]);
      expect(await publish(false)).toMatchObject({
        outcome: 'published',
        verdict: null,
        receipts: [],
      });
    } finally {
      try {
        if (holding) await holder`rollback`;
      } finally {
        holder.release();
        env.cleanup();
      }
    }
  });

  it('does not fabricate a contradictory pass receipt when retrying a pre-pack deliverable after pack enablement (P1-1)', async () => {
    const env = await prepareDeliveryContext({ enablePack: false });
    try {
      const { db } = fixture;
      const signal = new AbortController().signal;
      const assertCurrent = (tx: postgres.TransactionSql) =>
        assertDEntryNativeDeliveryRun(tx, env.candidate, env.owner, signal);
      const reportPath = '/work/pre-pack-report.md';

      expect(
        await isOrganizationMaterialsSciencePackEnabled(
          env.owner.organizationId,
          db,
        ),
      ).toBe(false);

      // 1. Publish deliverable before materials-science pack is enabled -> 0 receipts.
      const first = await publishCapturedDEntryDelivery(
        env.candidate,
        {
          ticket: randomUUID(),
          sessionId: env.rootSessionId,
          turn: 1,
          callId: 'call-prepack-1',
          callSequence: 31,
          attemptId: env.attempt.attemptId,
          cursor: env.attempt.cursor,
          files: [
            {
              path: reportPath,
              base64: Buffer.from('# Pre-pack report').toString('base64'),
            },
          ],
        },
        env.storage,
        assertCurrent,
        signal,
        db,
        undefined,
        { evaluateScienceGate: async () => null },
      );
      expect(first.outcome).toBe('published');
      expect(first.versionIds).toHaveLength(1);
      expect(first.receipts).toHaveLength(0);

      // 2. Admin enables materials-science pack.
      await enableMaterialsPack(env.owner.organizationId);
      expect(
        await isOrganizationMaterialsSciencePackEnabled(
          env.owner.organizationId,
          db,
        ),
      ).toBe(true);

      // 3. Idempotent retry of the already-published callId when evaluator returns 'blocked'
      //    replays the existing published version WITHOUT writing a contradictory 'pass' receipt!
      const retry = await publishCapturedDEntryDelivery(
        env.candidate,
        {
          ticket: randomUUID(),
          sessionId: env.rootSessionId,
          turn: 1,
          callId: 'call-prepack-1',
          callSequence: 31,
          attemptId: env.attempt.attemptId,
          cursor: env.attempt.cursor,
          files: [
            {
              path: reportPath,
              base64: Buffer.from('# Pre-pack report').toString('base64'),
            },
          ],
        },
        env.storage,
        assertCurrent,
        signal,
        db,
        undefined,
        { evaluateScienceGate: async () => makeEvaluation('blocked') },
      );
      expect(retry.outcome).toBe('published');
      expect(retry.versionIds).toEqual(first.versionIds);
      expect(retry.receipts).toHaveLength(0);

      const [receiptRow] = await db<{ count: string }[]>`
        select count(*)::text as count
        from allrice_science_delivery_receipts
        where organization_id = ${env.owner.organizationId}
          and workspace_id = ${env.owner.workspaceId}
          and deliverable_version_id = ${first.versionIds[0]!}`;
      expect(Number(receiptRow?.count)).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  it('maintains strictly O(1) SQL statement counts across 0 / 1 / 8 / 50 receipts and uses composite indexes (D1 / D4.7)', async () => {
    const env = await prepareDeliveryContext({ enablePack: true });
    try {
      const { db } = fixture;
      const counter = createCountingDatabase(db);
      const scales = [0, 1, 8, 50] as const;
      let seeded = 0;
      let latestReceiptId: string | undefined;
      let latestDraftId: string | undefined;
      const counts: Record<
        number,
        { listSql: number; packStateSql: number; getReceiptSql: number }
      > = {};

      for (const target of scales) {
        while (seeded < target) {
          seeded += 1;
          const draftId = randomUUID();
          const digest = sha256(`scale-draft-${seeded}`);
          await db.begin(async (tx) => {
            await tx`
              insert into allrice_storage_objects (
                id, organization_id, workspace_id, owner_id, object_key,
                category, media_type, size_bytes, checksum, visibility, state, immutable
              )
              values (
                ${draftId}, ${env.owner.organizationId}, ${env.owner.workspaceId},
                ${env.owner.personId}, ${`exports/${draftId}`}, 'exports',
                'text/markdown', 128, ${digest}, 'private', 'ready', true
              )`;
            const rec = await recordScienceDeliveryReceipt(tx, {
              organizationId: env.owner.organizationId,
              workspaceId: env.owner.workspaceId,
              ownerId: env.owner.personId,
              threadId: env.f.session,
              runId: env.runId,
              requestId: `scale-req-${seeded}`,
              packId: MATERIALS_SCIENCE_PACK_ID,
              packVersion: MATERIALS_SCIENCE_PACK_VERSION,
              manifestType: 'research-report-delivery',
              candidateDigest: digest,
              inputTreeDigest: sha256(`in-${seeded}`),
              outputTreeDigest: sha256(`out-${seeded}`),
              deliverableVersionId: null,
              draftObjectId: draftId,
              citationVerdict: 'warn',
              citationSummary: makeEvaluation('warn').citationSummary,
              envLock: { seq: seeded },
            });
            latestReceiptId = rec.id;
            latestDraftId = draftId;
          });
        }

        counter.reset();
        const listed = await listScienceDeliveryReceiptsForThread(
          env.context,
          {
            workspaceId: env.owner.workspaceId,
            employeeInstanceId: env.owner.employeeInstanceId,
            threadId: env.f.session,
            limit: 20,
          },
          counter.db,
        );
        const listSql = counter.getCount();
        expect(listed).toHaveLength(Math.min(target, 20));

        counter.reset();
        const packState = await readEmployeeMaterialsSciencePackState(
          {
            organizationId: env.owner.organizationId,
            workspaceId: env.owner.workspaceId,
            ownerId: env.owner.personId,
            employeeInstanceId: env.owner.employeeInstanceId,
          },
          counter.db,
          false,
        );
        const packStateSql = counter.getCount();
        expect(packState.enabled).toBe(true);

        let getReceiptSql = 0;
        if (latestReceiptId) {
          counter.reset();
          const detail = await getScienceDeliveryReceipt(
            env.context,
            {
              workspaceId: env.owner.workspaceId,
              employeeInstanceId: env.owner.employeeInstanceId,
              receiptId: latestReceiptId,
            },
            counter.db,
          );
          getReceiptSql = counter.getCount();
          expect(detail.id).toBe(latestReceiptId);
        }

        counts[target] = { listSql, packStateSql, getReceiptSql };
      }

      // Strictly O(1) SQL across 0 / 1 / 8 / 50 receipts!
      expect(counts[0]!.listSql).toBe(counts[1]!.listSql);
      expect(counts[1]!.listSql).toBe(counts[8]!.listSql);
      expect(counts[8]!.listSql).toBe(counts[50]!.listSql);

      expect(counts[0]!.packStateSql).toBe(1);
      expect(counts[1]!.packStateSql).toBe(1);
      expect(counts[8]!.packStateSql).toBe(1);
      expect(counts[50]!.packStateSql).toBe(1);

      expect(counts[1]!.getReceiptSql).toBe(counts[8]!.getReceiptSql);
      expect(counts[8]!.getReceiptSql).toBe(counts[50]!.getReceiptSql);

      // Seed 2,000 realistic sibling receipts in a second thread so the
      // planner evaluates representative selectivity (2,050 rows total) before
      // verifying EXPLAIN (ANALYZE, BUFFERS) index plans (D4.7).
      const bgEnv = await prepareDeliveryContext({ enablePack: true });
      try {
        await db`
          insert into allrice_science_delivery_receipts (
            id,
            organization_id,
            workspace_id,
            owner_id,
            thread_id,
            run_id,
            request_id,
            pack_id,
            pack_version,
            manifest_type,
            candidate_digest,
            input_tree_digest,
            output_tree_digest,
            deliverable_version_id,
            draft_object_id,
            citation_verdict,
            citation_summary,
            env_lock
          )
          select
            gen_random_uuid(),
            ${bgEnv.owner.organizationId},
            ${bgEnv.owner.workspaceId},
            ${bgEnv.owner.personId},
            ${bgEnv.f.session},
            ${bgEnv.runId},
            'bg-req-' || gs::text,
            ${MATERIALS_SCIENCE_PACK_ID},
            ${MATERIALS_SCIENCE_PACK_VERSION},
            'research-report-delivery',
            ${sha256('bg-candidate')},
            ${sha256('bg-in')},
            ${sha256('bg-out')},
            null,
            null,
            'pass',
            '{"totalCitations":0,"verifiedCount":0,"warnCount":0,"blockedCount":0,"retractedCount":0,"fabricatedCount":0,"warningIds":[],"entries":[]}'::jsonb,
            '{}'::jsonb
          from generate_series(1, 2000) as gs`;

        await db`analyze allrice_science_delivery_receipts`;
        await db`analyze allrice_science_gate_overrides`;
        await db`analyze allrice_storage_objects`;
        const planRows = await db`
          explain (analyze, buffers, format json)
          select id, created_at
          from allrice_science_delivery_receipts
          where organization_id = ${env.owner.organizationId}
            and workspace_id = ${env.owner.workspaceId}
            and owner_id = ${env.owner.personId}
            and thread_id = ${env.f.session}
          order by created_at desc, id desc
          limit 20`;
        const plan = summarizeExplain(
          (planRows[0] as { 'QUERY PLAN': unknown })['QUERY PLAN'],
        );
        expect(plan.indexes).toContain(
          'allrice_science_receipts_thread_recent_idx',
        );
        expect(plan.seqScanTables).toEqual([]);
        expect(plan.sortNodes).toBe(0);

        // Verify migration 0282 partial index (allrice_science_receipts_draft_object_idx)
        // serves the draft_object_id anti-join without Seq Scan on receipts (D4.7 / P2-2).
        const draftLookupPlanRows = await db`
          explain (analyze, buffers, format json)
          select o.id
          from allrice_storage_objects o
          where o.organization_id = ${env.owner.organizationId}
            and o.workspace_id = ${env.owner.workspaceId}
            and o.id = ${latestDraftId!}
            and not exists (
              select 1
              from allrice_science_delivery_receipts s
              where s.organization_id = o.organization_id
                and s.workspace_id = o.workspace_id
                and s.draft_object_id = o.id
                and s.deliverable_version_id is null
            )`;
        const draftLookupPlan = summarizeExplain(
          (draftLookupPlanRows[0] as { 'QUERY PLAN': unknown })['QUERY PLAN'],
        );
        expect(draftLookupPlan.indexes).toContain(
          'allrice_science_receipts_draft_object_idx',
        );
        expect(draftLookupPlan.seqScanTables).not.toContain(
          'allrice_science_delivery_receipts',
        );
      } finally {
        bgEnv.cleanup();
      }
    } finally {
      env.cleanup();
    }
  });

  it('cancels queued and in-flight readEmployeeMaterialsSciencePackState via AbortSignal, throws signal.reason, and releases the connection (P2-3 / P3-2)', async () => {
    const env = await prepareDeliveryContext({ enablePack: true });
    const readerDb = database.createDedicatedDatabase(fixture.db, {
      max: 1,
      lockTimeoutMs: 5_000,
      statementTimeoutMs: 5_000,
    });
    const scope = {
      organizationId: env.owner.organizationId,
      workspaceId: env.owner.workspaceId,
      ownerId: env.owner.personId,
      employeeInstanceId: env.owner.employeeInstanceId,
    };

    const wrapCancelSpy = (target: ReturnType<typeof database.getDatabase>) => {
      let cancelCalls = 0;
      const proxy = new Proxy(target, {
        apply(fn, thisArg, argArray) {
          const query = Reflect.apply(
            fn as (...args: unknown[]) => unknown,
            thisArg,
            argArray,
          ) as Promise<unknown> & { cancel?: () => unknown };
          if (query && typeof query.cancel === 'function') {
            const origCancel = query.cancel.bind(query);
            query.cancel = () => {
              cancelCalls += 1;
              return origCancel();
            };
          }
          return query;
        },
      });
      return {
        sql: proxy,
        getCancelCalls: () => cancelCalls,
        resetCancelCalls: () => {
          cancelCalls = 0;
        },
      };
    };

    try {
      const [pidRow] = await readerDb<{ pid: number }[]>`
        select pg_backend_pid()::int as pid`;
      const readerPid = pidRow!.pid;
      const spy = wrapCancelSpy(readerDb);

      // 1. Queued-pool cancellation (lockForWrite = false): occupy the sole pool slot,
      //    abort while queued, assert PendingQuery.cancel() fires and exact signal.reason is thrown.
      let releasePool!: () => void;
      const poolGate = new Promise<void>((resolve) => {
        releasePool = resolve;
      });
      let notifyPoolBusy!: () => void;
      const poolBusy = new Promise<void>((resolve) => {
        notifyPoolBusy = resolve;
      });
      const poolHolder = readerDb.begin(async (tx) => {
        await tx`select 1`;
        notifyPoolBusy();
        await poolGate;
      });
      await poolBusy;

      const queuedController = new AbortController();
      const queuedReason = new Error('PACK_STATE_QUEUED_ABORT');
      let queuedSettledBeforeRelease = false;
      const queuedRead = readEmployeeMaterialsSciencePackState(
        scope,
        spy.sql,
        false,
        queuedController.signal,
      ).then(
        () => ({ ok: true as const }),
        (error: unknown) => {
          queuedSettledBeforeRelease = true;
          return { ok: false as const, error };
        },
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      queuedController.abort(queuedReason);
      const queuedOutcome = await queuedRead;
      expect(queuedSettledBeforeRelease).toBe(true);
      expect(queuedOutcome.ok).toBe(false);
      if (!queuedOutcome.ok) {
        expect(queuedOutcome.error).toBe(queuedReason);
      }
      expect(spy.getCancelCalls()).toBeGreaterThanOrEqual(1);

      releasePool();
      await poolHolder;

      // Connection is clean and reusable immediately after queued cancel.
      expect(
        (await readEmployeeMaterialsSciencePackState(scope, readerDb, false))
          .enabled,
      ).toBe(true);

      // 2. In-flight PG row-lock cancellation (lockForWrite = true): hold FOR UPDATE on
      //    allrice_organization_industry_packs, wait deterministically via pg_stat_activity,
      //    abort, and assert signal.reason (NOT raw PG 57014) + connection release.
      spy.resetCancelCalls();
      let releaseRowLock!: () => void;
      const rowLockGate = new Promise<void>((resolve) => {
        releaseRowLock = resolve;
      });
      let notifyRowLocked!: () => void;
      const rowLocked = new Promise<void>((resolve) => {
        notifyRowLocked = resolve;
      });
      const rowLockHolder = fixture.db.begin(async (tx) => {
        await tx`
          select 1
          from allrice_organization_industry_packs
          where organization_id = ${env.owner.organizationId}
            and pack_id = ${MATERIALS_SCIENCE_PACK_ID}
          for update`;
        notifyRowLocked();
        await rowLockGate;
      });
      await rowLocked;

      const inflightController = new AbortController();
      const inflightReason = new Error('PACK_STATE_INFLIGHT_ABORT');
      const inflightRead = readEmployeeMaterialsSciencePackState(
        scope,
        spy.sql,
        true,
        inflightController.signal,
      ).then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );

      const deadline = Date.now() + 4_000;
      let observedLockWait = false;
      while (Date.now() < deadline) {
        const [activity] = await fixture.db<
          { wait_event_type: string | null }[]
        >`select wait_event_type from pg_stat_activity where pid = ${readerPid}`;
        if (activity?.wait_event_type === 'Lock') {
          observedLockWait = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(observedLockWait).toBe(true);

      inflightController.abort(inflightReason);
      const inflightOutcome = await inflightRead;
      expect(inflightOutcome.ok).toBe(false);
      if (!inflightOutcome.ok) {
        expect(inflightOutcome.error).toBe(inflightReason);
      }
      expect(spy.getCancelCalls()).toBeGreaterThanOrEqual(1);

      releaseRowLock();
      await rowLockHolder;

      // Single reader connection is released and serves the next read cleanly.
      expect(
        (await readEmployeeMaterialsSciencePackState(scope, readerDb, false))
          .enabled,
      ).toBe(true);

      // 3. Async rejected query.cancel() channel error is safely swallowed and signal.reason surfaces.
      const rejectCancelController = new AbortController();
      const rejectCancelReason = new Error('PACK_STATE_REJECT_CANCEL_ABORT');
      let rejectCancelInvoked = false;
      let rejectPending!: (error: unknown) => void;
      const fakeSql = (() => {
        const pending = new Promise<never>((_resolve, reject) => {
          rejectPending = reject;
        }) as Promise<never> & { cancel: () => Promise<void> };
        pending.cancel = () => {
          rejectCancelInvoked = true;
          rejectPending(
            Object.assign(new Error('canceling statement'), { code: '57014' }),
          );
          return Promise.reject(new Error('cancel channel glitch'));
        };
        return pending;
      }) as unknown as ReturnType<typeof database.getDatabase>;
      const fakeRead = readEmployeeMaterialsSciencePackState(
        scope,
        fakeSql,
        false,
        rejectCancelController.signal,
      );
      rejectCancelController.abort(rejectCancelReason);
      await expect(fakeRead).rejects.toBe(rejectCancelReason);
      expect(rejectCancelInvoked).toBe(true);
    } finally {
      await readerDb.end({ timeout: 5 });
      env.cleanup();
    }
  });
});
