import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { TransactionSql } from 'postgres';
import {
  ExecutionContextSchema,
  ReferenceReadSchema,
  type StorageObject,
  type StoragePort,
  type WorkbenchArtifact,
} from '@allrice/contracts';
import { resolveTaskRuntimePolicy } from './task-runtime-policy.ts';
import { runtimePolicyDigest } from './runtime-policy.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from './runtime.fixture.ts';
import { createRunAuthorityFixture } from './run-authority.fixture.ts';
import { refreshTaskClock } from './task-clock.ts';
import * as client from './core/client.ts';
import { appendJobEvent, cancelRun, completeJob } from './execution/queue.ts';
import {
  ArtifactPublicationParentError,
  ArtifactPublicationRollbackError,
  publishWorkbenchArtifact,
  getWorkbenchArtifact,
  readArtifactBytes,
  listWorkbenchArtifacts,
} from './artifact-review.ts';
import {
  createToolBrokerExportObject,
  registerToolBrokerExport,
} from './execution/tool-broker.ts';
import { getChatSessionHistory } from './workspace/service.ts';
import { readTaskNextSteps } from './task-next-steps.ts';
import { listCompanyDeliverables } from './company-deliverables.ts';
import { readOrganizationDashboard } from './organization-dashboard.ts';
import {
  ensureBootstrapPortalPrincipal,
  createSession,
  authenticateSession,
} from './identity.ts';
import {
  uploadWorkbenchFile,
  readWorkbenchDeliverables,
  readWorkbenchFile,
} from './workbench-files.ts';

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;
const gate = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const storageWithPut = (
  storage: StoragePort,
  put: StoragePort['put'],
): StoragePort => ({
  put,
  get: storage.get.bind(storage),
  exists: storage.exists.bind(storage),
  delete: storage.delete.bind(storage),
});
suite(
  'artifact publication versus ordinary clock and confirmed rollback — isolated PostgreSQL',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let admin: NonNullable<Awaited<ReturnType<typeof authenticateSession>>>;
    beforeAll(async () => {
      vi.stubEnv('ALLRICE_ASSISTANTS_ENABLED', '1');
      vi.stubEnv('ALLRICE_WORKBENCH_ENABLED', '1');
      fixture = await createRuntimeFixtureDatabase();
      vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);
      const principal = await ensureBootstrapPortalPrincipal(
        {
          organizationSlug: 'allrice-platform',
          organizationName: 'Private platform',
          workspaceSlug: 'default',
          workspaceName: 'Private',
          email: 'publication-window-admin@example.test',
          displayName: 'Isolated admin',
          role: 'member',
        },
        fixture.db,
      );
      vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', principal.user.email);
      admin = (await authenticateSession(
        (await createSession(principal.user.id)).token,
      ))!;
    }, 120000);
    afterAll(async () => {
      await fixture?.close();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });
    async function setup(extraTools: string[] = [], withoutRoot = false) {
      const f = await createRunAuthorityFixture(fixture.db, {
        configure: !withoutRoot,
        allowedTools: ['workspace.export.create', ...extraTools],
        memberRole: 'member',
      });
      const [basis] =
        await fixture.db`select e.status employee_status,u.status user_status,a.active assignment_active,m.active membership_active,
        s.employee_assignment_id=${f.assignment} assignment_matches,a.employee_version_id=${f.version} version_matches
        from allrice_chat_sessions s join allrice_employee_assignments a on a.id=s.employee_assignment_id
        join allrice_employees e on e.id=a.employee_id join allrice_users u on u.id=s.owner_id
        join allrice_memberships m on m.user_id=s.owner_id and m.organization_id=s.organization_id and m.workspace_id=s.workspace_id where s.id=${f.session}`;
      expect(basis).toMatchObject({
        employee_status: 'active',
        user_status: 'active',
        assignment_active: true,
        membership_active: true,
        assignment_matches: true,
        version_matches: true,
      });
      const [policy] =
        await fixture.db`select payload,issued_at,expires_at from allrice_policy_snapshots where id=${f.policy}`;
      const context = ExecutionContextSchema.parse({
        executionId: randomUUID(),
        runId: f.rootRunId,
        jobId: f.worker.jobId,
        worker: { type: 'worker', id: f.worker.workerId },
        delegatedBy: { type: 'user', id: f.user },
        organizationId: f.org,
        workspaceId: f.workspace,
        policySnapshot: {
          id: f.policy,
          organizationId: f.org,
          subjectId: f.user,
          version: 1,
          issuedAt: policy!.issued_at.toISOString(),
          expiresAt: policy!.expires_at.toISOString(),
          ...policy!.payload,
        },
        startedAt: new Date().toISOString(),
      });
      await fixture.db`insert into allrice_task_clocks(run_id,organization_id,workspace_id,policy)
      values(${f.rootRunId},${f.org},${f.workspace},${fixture.db.json({ ...resolveTaskRuntimePolicy([]) })})`;
      const input = {
        context,
        sessionId: f.session,
        callId: randomUUID(),
        kind: 'document' as const,
        fileName: 'recovery.txt',
        format: 'text' as const,
        bytes: Buffer.from('Actual stored fixture'),
        mediaType: 'text/plain',
      };
      return {
        ...f,
        input,
        requestContext: {
          ...f.context,
          memberships: context.policySnapshot.memberships,
        },
        storage: runtimeFixtureStorage(fixture.db),
      };
    }

    async function settleCanceled(
      f: Awaited<ReturnType<typeof setup>>,
      leaseToken = f.worker.leaseToken,
    ) {
      // The actual terminal transaction must reject a late successful handler.
      await completeJob({
        ...f.worker,
        leaseToken,
        result: { text: 'synthetic late success, never an accepted outcome' },
      });
      const [run] =
        await fixture.db`select state from allrice_runs where id=${f.rootRunId}`;
      const [job] =
        await fixture.db`select status from allrice_jobs where id=${f.worker.jobId}`;
      expect(run!.state).toBe('canceled');
      expect(job!.status).toBe('canceled');
      const history = await getChatSessionHistory(
        f.requestContext,
        f.workspace,
        f.session,
      );
      expect(
        history.messages.find(
          (m) => m.runId === f.rootRunId && m.role === 'assistant',
        )?.status,
      ).toBe('failed');
      const { artifacts } = await listWorkbenchArtifacts(
        f.requestContext,
        f.session,
      );
      const company = await listCompanyDeliverables(admin, f.org);
      for (const artifact of artifacts)
        expect(
          company.deliverables.find((d) => d.id === artifact.version.id),
        ).toMatchObject({
          runId: f.rootRunId,
          runStatus: 'canceled',
          state: 'ready',
        });
      const next = await readTaskNextSteps(
        f.requestContext,
        {
          workspaceId: f.workspace,
          sessionId: f.session,
          employeeAssignmentId: f.assignment,
          employeeVersionId: f.version,
        },
        fixture.db,
      );
      expect(next.state).toBe('canceled');
      expect(next.notice).toContain('已取消');
      expect(next.scope.sourceRunId).toBe(f.rootRunId);
      const dashboard = await readOrganizationDashboard(admin, f.org);
      expect(dashboard.work).toMatchObject({ completed: 0, canceled: 1 });
      expect(dashboard.deliverables.availableSeries).toBe(artifacts.length);
    }

    async function captureExecution(f: Awaited<ReturnType<typeof setup>>) {
      const [job] = await fixture.db<{ attempt: number }[]>`
        select attempt from allrice_jobs where id=${f.worker.jobId}`;
      return {
        jobId: f.worker.jobId,
        workerId: f.worker.workerId,
        leaseToken: f.worker.leaseToken,
        attempt: job!.attempt,
      };
    }

    async function publicationEffects(f: Awaited<ReturnType<typeof setup>>) {
      const [counts] = await fixture.db`select
        (select count(*)::int from allrice_deliverable_versions where organization_id=${f.org} and workspace_id=${f.workspace}) versions,
        (select count(*)::int from allrice_workbench_artifacts where run_id=${f.rootRunId}) artifacts,
        (select count(*)::int from allrice_storage_objects where organization_id=${f.org} and workspace_id=${f.workspace}) objects,
        (select count(*)::int from allrice_audit_events where organization_id=${f.org} and workspace_id=${f.workspace} and action='artifact.published') publications`;
      return counts;
    }

    async function seedArtifact(
      f: Awaited<ReturnType<typeof setup>>,
      input: Parameters<typeof publishWorkbenchArtifact>[0],
      kind: WorkbenchArtifact['kind'],
    ) {
      const object = {
        ...createToolBrokerExportObject({
          context: input.context,
          mediaType: input.mediaType,
          sizeBytes: input.bytes.length,
          checksum: `sha256:${createHash('sha256').update(input.bytes).digest('hex')}`,
        }),
        immutable: true,
      };
      await f.storage.put(
        object,
        new Blob([Uint8Array.from(input.bytes)]).stream(),
      );
      const version = await fixture.db.begin(async (tx) => {
        // Persist through the same registration used by cloud execution,
        // respecting the immutable metadata trigger from the first insert.
        const version = await registerToolBrokerExport(
          {
            context: input.context,
            sessionId: input.sessionId,
            fileName: input.fileName,
            format: input.format,
            object,
          },
          tx,
        );
        await tx`insert into allrice_workbench_artifacts(version_id,organization_id,workspace_id,owner_id,run_id,kind,provenance,execution,request_id,request_digest)
        values(${version.id},${f.org},${f.workspace},${f.user},${f.rootRunId},${kind},${tx.json({ kind: 'tool_result', runId: f.rootRunId, operationId: randomUUID(), stepId: null })},null,${input.callId},${runtimePolicyDigest({ callId: input.callId, kind, checksum: object.checksum })})`;
        return version;
      });
      return getWorkbenchArtifact(f.requestContext, f.session, version.id);
    }

    it.each([
      {
        label: 'normal extension',
        fileName: 'recovery.txt',
        names: ['recovery（2）.txt', 'recovery（3）.txt'],
      },
      {
        label: 'legal 255-unit name with an oversized dot tail',
        fileName: 'a.' + 'x'.repeat(253),
        names: [2, 3].map((number) => 'a.' + 'x'.repeat(250) + `（${number}）`),
      },
    ])(
      'allocates personal final names for $label under the existing quota lock across two database connections and exact call replay',
      async ({ fileName, names }) => {
        const f = await setup();
        const owner = {
          ...(await authenticateSession((await createSession(f.user)).token))!,
          workspaceId: f.workspace,
        };
        const originalBytes = Buffer.from('Original source stays intact');
        let originalId: string;
        if (fileName.length <= 160) {
          originalId = (
            await uploadWorkbenchFile(
              owner,
              {
                workspaceId: f.workspace,
                requestId: randomUUID(),
                fileName,
                mediaType: 'text/plain',
                contentBase64: originalBytes.toString('base64'),
              },
              f.storage,
            )
          ).objectId;
        } else {
          // The upload API retains its existing 160 limit. A compatible
          // published original can already carry the legal 255-unit name.
          const object = createToolBrokerExportObject({
            context: f.input.context,
            mediaType: 'text/plain',
            sizeBytes: originalBytes.length,
            checksum:
              'sha256:' +
              createHash('sha256').update(originalBytes).digest('hex'),
          });
          await f.storage.put(object, new Blob([originalBytes]).stream());
          await registerToolBrokerExport(
            {
              context: f.input.context,
              sessionId: f.session,
              fileName,
              format: 'text',
              object,
            },
            fixture.db,
          );
          originalId = object.id;
        }
        const pids = new Set<number>();
        const observed = new Proxy(fixture.db, {
          get(target, key) {
            if (key !== 'begin') return Reflect.get(target, key, target);
            return (body: (tx: TransactionSql) => Promise<unknown>) =>
              target.begin(async (tx) => {
                pids.add(
                  (await tx<{ pid: number }[]>`select pg_backend_pid() pid`)[0]!
                    .pid,
                );
                return body(tx);
              });
          },
        });
        const requests = [
          { ...f.input, fileName },
          {
            ...f.input,
            fileName,
            callId: randomUUID(),
            bytes: Buffer.from('Independent new original'),
          },
        ];
        const published = await Promise.all(
          requests.map((input) =>
            publishWorkbenchArtifact(input, f.storage, observed),
          ),
        );
        expect(pids.size).toBe(2);
        expect(published.map((file) => file.version.fileName).sort()).toEqual(
          names,
        );
        expect(new Set(published.map((file) => file.object.id)).size).toBe(2);
        for (const [index, artifact] of published.entries()) {
          expect(artifact.version.fileName.length).toBeLessThanOrEqual(255);
          expect(await readArtifactBytes(f.storage, artifact.object)).toEqual(
            requests[index]!.bytes,
          );
          expect(
            (await publishWorkbenchArtifact(requests[index]!, f.storage)).id,
          ).toBe(artifact.id);
          expect(
            (await publishWorkbenchArtifact(requests[index]!, f.storage))
              .version.fileName,
          ).toBe(artifact.version.fileName);
          await expect(
            publishWorkbenchArtifact(
              { ...requests[index]!, fileName: 'changed.txt' },
              f.storage,
            ),
          ).rejects.toThrow('idempotency_conflict');
          expect(
            await fixture.db`select file_name from allrice_file_references where object_id=${artifact.object.id}`,
          ).toEqual([{ file_name: artifact.version.fileName }]);
        }
        expect(
          (
            await readWorkbenchDeliverables(owner, {
              workspaceId: f.workspace,
              objectId: originalId,
            })
          ).files[0]!.fileName,
        ).toBe(fileName);
        const original = await f.storage.get(
          (await readWorkbenchFile(owner, originalId)).object,
        );
        expect(await new Response(original).text()).toBe(
          originalBytes.toString(),
        );
      },
      30000,
    );

    it.each(['192229', '192000'])(
      'paginates an entire immutable batch with fractional timestamp %s without skipping files',
      async (fraction) => {
        const f = await setup();
        const ids: string[] = [];
        for (let index = 0; index < 53; index++) {
          const artifact = await seedArtifact(
            f,
            {
              ...f.input,
              callId: randomUUID(),
              fileName: `batch-${index}.txt`,
              bytes: Buffer.from(`Immutable batch file ${index}`),
            },
            'file',
          );
          ids.push(artifact.version.id);
        }
        // Project output registration shares one PostgreSQL transaction time.
        // Use an explicit microsecond value so this regression is deterministic.
        await fixture.db`update allrice_deliverable_versions set created_at=${`2026-10-19T01:16:33.${fraction}Z`}::text::timestamptz where id in ${fixture.db(ids.slice(0, 52))}`;
        await fixture.db`update allrice_deliverable_versions set created_at='2026-10-19T01:16:32.999999Z'::timestamptz where id=${ids[52]!}`;
        const [stored] =
          await fixture.db`select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as exact_time from allrice_deliverable_versions where id=${ids[0]!}`;
        expect(stored!.exact_time).toBe(`2026-10-19T01:16:33.${fraction}Z`);
        const first = await listWorkbenchArtifacts(
          f.requestContext,
          f.session,
          undefined,
          fixture.db,
        );
        expect(first.artifacts).toHaveLength(50);
        expect(first.nextCursor).not.toBeNull();
        const next = await listWorkbenchArtifacts(
          f.requestContext,
          f.session,
          first.nextCursor!,
          fixture.db,
        );
        expect(next.artifacts).toHaveLength(3);
        expect(next.nextCursor).toBeNull();
        const received = [...first.artifacts, ...next.artifacts].map(
          (artifact) => artifact.version.id,
        );
        expect(received).toHaveLength(new Set(received).size);
        expect(received.toSorted()).toEqual(ids.toSorted());
        // A cursor must not grant access to the owner's otherwise private files.
        await expect(
          listWorkbenchArtifacts(
            { ...f.requestContext, actor: { type: 'user', id: randomUUID() } },
            f.session,
            first.nextCursor!,
            fixture.db,
          ),
        ).rejects.toThrow();
      },
      30_000,
    );

    it.each(['json', 'text', 'markdown', 'html'] as const)(
      'revises a persisted Python/Bridge/project %s file in its original immutable series',
      async (format) => {
        const f = await setup();
        const originalInput = {
          ...f.input,
          format,
          fileName: `metrics.${format}`,
          bytes: Buffer.from(format === 'json' ? '{"value":1}' : 'first'),
          mediaType:
            format === 'json'
              ? 'application/json'
              : format === 'markdown'
                ? 'text/markdown'
                : format === 'html'
                  ? 'text/html'
                  : 'text/plain',
        };
        const old = await seedArtifact(f, originalInput, 'file');
        const input = {
          ...originalInput,
          callId: randomUUID(),
          parentObjectId: old.object.id,
          bytes: Buffer.from(format === 'json' ? '{"value":2}' : 'second'),
          changeSummary: 'Correct the input-derived result',
        };
        const current = await publishWorkbenchArtifact(
          input,
          f.storage,
          fixture.db,
        );
        expect(current.kind).toBe('file');
        expect(current.version).toMatchObject({
          seriesId: old.version.seriesId,
          version: 2,
          parentVersionId: old.id,
          parentObjectId: old.object.id,
          format,
        });
        expect(current.provenance).toMatchObject({
          kind: 'model_proposal',
          operationId: null,
        });
        expect(current.execution).toBeNull();
        expect(await readArtifactBytes(f.storage, old.object)).toEqual(
          originalInput.bytes,
        );
        expect(await readArtifactBytes(f.storage, current.object)).toEqual(
          input.bytes,
        );
        const recovered = await publishWorkbenchArtifact(
          input,
          f.storage,
          fixture.db,
        );
        expect(recovered.id).toBe(current.id);
        expect(recovered.kind).toBe('file');
        const put = vi.fn(f.storage.put.bind(f.storage));
        await expect(
          publishWorkbenchArtifact(
            { ...input, callId: randomUUID() },
            storageWithPut(f.storage, put),
            fixture.db,
          ),
        ).rejects.toBeInstanceOf(ArtifactPublicationParentError);
        expect(put).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['file', 'text', 'json'],
      ['file', 'text', 'markdown'],
      ['file', 'markdown', 'text'],
      ['file', 'html', 'text'],
      ['file', 'text', 'html'],
      ['file', 'png', 'png'],
      ['plan', 'json', 'json'],
      ['changeset', 'json', 'json'],
      ['command_output', 'text', 'text'],
      ['browser_capture', 'json', 'json'],
    ] as const)(
      'rejects incompatible parent kind=%s format=%s to %s before storage',
      async (kind, parentFormat, format) => {
        const f = await setup();
        const old = await seedArtifact(
          f,
          { ...f.input, format: parentFormat },
          kind,
        );
        const input = {
          ...f.input,
          callId: randomUUID(),
          parentObjectId: old.object.id,
          format,
        };
        const put = vi.fn(f.storage.put.bind(f.storage));
        await expect(
          publishWorkbenchArtifact(
            input,
            storageWithPut(f.storage, put),
            fixture.db,
          ),
        ).rejects.toMatchObject({
          runId: f.rootRunId,
          callId: input.callId,
          code: 'version_changed',
        });
        expect(put).not.toHaveBeenCalled();
        expect(
          await fixture.db`select id from allrice_deliverable_versions where series_id=${old.version.seriesId}`,
        ).toHaveLength(1);
      },
    );

    it('freezes actual reference evidence per series version and preserves it on publication replay', async () => {
      const f = await setup(),
        sql = fixture.db,
        generationId = randomUUID();
      await sql`insert into allrice_employee_content_contexts(generation_id,organization_id,workspace_id,owner_id,session_id)
        values(${generationId},${f.org},${f.workspace},${f.user},${f.session})`;
      const makeRead = (n: number) => {
        const id = randomUUID(),
          revisionId = randomUUID();
        return ReferenceReadSchema.parse({
          receiptId: id,
          origin: { kind: 'common' },
          runId: f.rootRunId,
          generationId,
          jobId: f.worker.jobId,
          workerId: f.worker.workerId,
          readAt: new Date().toISOString(),
          contentChecksum: `sha256:${'d'.repeat(64)}`,
          citation: {
            type: 'knowledge',
            id,
            label: `source-${n}.txt · v1`,
            referenceLabel: `R${n}`,
            knowledgeRevisionId: revisionId,
            documentId: randomUUID(),
            sourceKind: 'managed',
            scope: 'user',
            updatedAt: new Date().toISOString(),
            score: 1,
            locator: {
              sourceRef: 'file:' + randomUUID(),
              chunk: 0,
              start: 0,
              end: 20,
            },
            reference: {
              sourceId: randomUUID(),
              revisionId,
              revision: 1,
              fileName: `source-${n}.txt`,
              purpose: 'Synthetic source receipt',
              digest: `sha256:${'c'.repeat(64)}`,
              checksum: `sha256:${'b'.repeat(64)}`,
              ownership: { scope: 'company', organizationId: f.org },
            },
          },
        });
      };
      // Producer authorization/retrieval is covered by employee-content tests;
      // this fixture injects its exact persisted output into the real publisher.
      const first = makeRead(1),
        second = {
          ...makeRead(2),
          origin: {
            kind: 'scene' as const,
            sceneId: randomUUID(),
            sceneDigest: `sha256:${'e'.repeat(64)}` as const,
          },
        };
      await sql`update allrice_employee_runs set content_generation_id=${generationId},reference_reads=${sql.json([first])} where run_id=${f.rootRunId}`;
      const v1 = await publishWorkbenchArtifact(f.input, f.storage);
      expect(v1.provenance.referenceReads).toEqual([first]);
      await sql`update allrice_employee_runs set reference_reads=${sql.json([first, second])} where run_id=${f.rootRunId}`;
      const repeated = await publishWorkbenchArtifact(f.input, f.storage);
      expect(repeated.id).toBe(v1.id);
      expect(repeated.provenance.referenceReads).toEqual([first]);
      const v2 = await publishWorkbenchArtifact(
        {
          ...f.input,
          callId: randomUUID(),
          parentObjectId: v1.object.id,
          bytes: Buffer.from('Revised with a later scene source'),
          changeSummary: 'Use second source',
        },
        f.storage,
      );
      expect(v2.version.seriesId).toBe(v1.version.seriesId);
      expect(v2.version.version).toBe(2);
      expect(v2.provenance.referenceReads).toEqual([first, second]);
      expect(
        (await getWorkbenchArtifact(f.requestContext, f.session, v1.id))
          .provenance.referenceReads,
      ).toEqual([first]);
      expect(
        (await publishWorkbenchArtifact(f.input, f.storage)).provenance
          .referenceReads,
      ).toEqual([first]);
    });

    it('rejects a foreign file parent without disclosing or rewriting it', async () => {
      const foreign = await setup();
      const old = await seedArtifact(foreign, foreign.input, 'file');
      const f = await setup();
      const input = { ...f.input, parentObjectId: old.object.id };
      const put = vi.fn(f.storage.put.bind(f.storage));
      await expect(
        publishWorkbenchArtifact(
          input,
          storageWithPut(f.storage, put),
          fixture.db,
        ),
      ).rejects.toMatchObject({
        code: 'artifact_not_found',
        runId: f.rootRunId,
        callId: input.callId,
      });
      expect(put).not.toHaveBeenCalled();
      expect(await readArtifactBytes(foreign.storage, old.object)).toEqual(
        foreign.input.bytes,
      );
    });

    it('rejects stale or mismatched publication leases before writing immutable bytes', async () => {
      const f = await setup();
      const originating = await captureExecution(f);
      const put = vi.fn(f.storage.put.bind(f.storage));
      const storage = storageWithPut(f.storage, put);
      const before = await publicationEffects(f);
      const current = { ...originating, leaseToken: randomUUID() };
      await fixture.db`update allrice_jobs set lease_token=${current.leaseToken} where id=${current.jobId}`;

      for (const expectedExecution of [
        originating,
        { ...current, attempt: current.attempt + 1 },
        { ...current, attempt: -1 },
        { ...current, leaseToken: '' },
        { ...current, leaseToken: 'not-a-uuid' },
        { ...current, workerId: randomUUID() },
        { ...current, jobId: randomUUID() },
      ])
        await expect(
          publishWorkbenchArtifact(
            { ...f.input, expectedExecution },
            storage,
            fixture.db,
          ),
        ).rejects.toMatchObject({ code: 'run_unavailable' });

      expect(put).not.toHaveBeenCalled();
      expect(await publicationEffects(f)).toEqual(before);
      const published = await publishWorkbenchArtifact(
        { ...f.input, expectedExecution: current },
        storage,
        fixture.db,
      );
      expect(put).toHaveBeenCalledOnce();
      expect(published.object.immutable).toBe(true);
      expect(await readArtifactBytes(storage, published.object)).toEqual(
        f.input.bytes,
      );
    });

    it('rolls back a publication when its locked lease expires during real storage IO', async () => {
      const f = await setup();
      const expectedExecution = await captureExecution(f);
      const before = await publicationEffects(f);
      const put = vi.fn<StoragePort['put']>(async (object, stream) => {
        await f.storage.put(object, stream);
        // Database time can expire even while publication holds FOR SHARE.
        await fixture.db`select pg_sleep(greatest(0,extract(epoch from (lease_expires_at-clock_timestamp())))+0.05)
          from allrice_jobs where id=${f.worker.jobId}`;
      });
      await fixture.db`update allrice_jobs set lease_expires_at=clock_timestamp()+interval '5 seconds'
        where id=${f.worker.jobId}`;

      await expect(
        publishWorkbenchArtifact(
          { ...f.input, expectedExecution },
          storageWithPut(f.storage, put),
          fixture.db,
        ),
      ).rejects.toMatchObject({ code: 'run_unavailable' });
      expect(put).toHaveBeenCalledOnce();
      expect(await f.storage.exists(put.mock.calls[0]![0])).toBe(false);
      expect(await publicationEffects(f)).toEqual(before);
    }, 120000);

    it('atomically rolls back a business composition after artifact registration and rechecks cached replay before returning it', async () => {
      const f = await setup(['browser.workspace']);
      const previous = await publishWorkbenchArtifact(
        f.input,
        f.storage,
        fixture.db,
      );
      const revision = {
        ...f.input,
        callId: randomUUID(),
        parentObjectId: previous.object.id,
        bytes: Buffer.from('Composed revision'),
        changeSummary: 'Atomic business composition',
      };
      const written: StorageObject[] = [];
      const storage = storageWithPut(f.storage, async (object, stream) => {
        written.push(object);
        return f.storage.put(object, stream);
      });
      const admit = async (tx: TransactionSql) => {
        const [live] =
          await tx`select id from allrice_jobs where id=${f.worker.jobId} and lease_token=${f.worker.leaseToken} and status='running' for share`;
        if (!live) throw Error('composition_lease_lost');
      };
      const base = {
        runId: f.rootRunId,
        requiredTool: 'browser.workspace' as const,
        admit,
      };
      await expect(
        publishWorkbenchArtifact(revision, storage, fixture.db, {
          ...base,
          registered: async (tx, artifactId) => {
            // The real publisher's new version is visible here, but cannot become
            // latest if a business CAS rejects the same transaction.
            const [row] =
              await tx`select id from allrice_deliverable_versions where id=${artifactId}`;
            expect(row?.id).toBe(artifactId);
            throw Error('business_revision_conflict');
          },
        }),
      ).rejects.toThrow('business_revision_conflict');
      expect(written).toHaveLength(1);
      expect(await f.storage.exists(written[0]!)).toBe(false);
      expect(
        await fixture.db`select id from allrice_storage_objects where id=${written[0]!.id}`,
      ).toHaveLength(0);
      const [latest] =
        await fixture.db`select id from allrice_deliverable_versions where series_id=${previous.version.seriesId} order by version desc limit 1`;
      expect(latest?.id).toBe(previous.id);
      const registered = vi.fn(
        async (tx: TransactionSql, artifactId: string) => {
          await tx`insert into allrice_audit_events(organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason)
          values(${f.org},${f.workspace},${f.user},'brand.composition.fixture','brand_content',${artifactId},'recorded','same_transaction')`;
        },
      );
      const replayed = vi.fn(async (tx: TransactionSql, artifactId: string) => {
        const [receipt] =
          await tx`select resource_id from allrice_audit_events where action='brand.composition.fixture' and resource_id=${artifactId}`;
        expect(receipt?.resource_id).toBe(artifactId);
      });
      const committed = await publishWorkbenchArtifact(
        revision,
        storage,
        fixture.db,
        { ...base, registered, replayed },
      );
      expect(previous.version.fileName).toBe('recovery.txt');
      expect(committed.version.fileName).toBe('recovery（2）.txt');
      const cached = await publishWorkbenchArtifact(
        revision,
        storage,
        fixture.db,
        { ...base, registered, replayed },
      );
      expect(cached.id).toBe(committed.id);
      expect(cached.version.fileName).toBe(committed.version.fileName);
      expect(registered).toHaveBeenCalledOnce();
      expect(replayed).toHaveBeenCalledOnce();
      expect(
        await fixture.db`select id from allrice_deliverable_versions where series_id=${previous.version.seriesId}`,
      ).toHaveLength(2);
      await fixture.db`update allrice_jobs set lease_token=${randomUUID()} where id=${f.worker.jobId}`;
      await expect(
        publishWorkbenchArtifact(revision, storage, fixture.db, {
          ...base,
          registered,
          replayed,
        }),
      ).rejects.toThrow('composition_lease_lost');
      expect(replayed).toHaveBeenCalledOnce();
      expect(await f.storage.exists(committed.object)).toBe(true);
    });

    it('ordinary publication and a real Worker event finish without opposite Run/Job locks', async () => {
      // An ordinary Run has no legacy runtime-root row to serialize writers.
      // Use the same production publisher and event transaction as a native tool.
      const f = await setup([], true),
        resume = gate();
      expect(
        await fixture.db`select 1 from allrice_runtime_roots where root_run_id=${f.rootRunId}`,
      ).toHaveLength(0);
      let eventHeld = false,
        eventPid = 0,
        publisherPid = 0;
      let lockEvidence: unknown;
      const eventDb = new Proxy(fixture.db, {
        get(target, key) {
          if (key !== 'begin') return Reflect.get(target, key, target);
          return (body: (tx: TransactionSql) => Promise<unknown>) =>
            target.begin(async (tx) => {
              await tx`set local statement_timeout='8s'`;
              eventPid = (await tx`select pg_backend_pid() pid`)[0]!.pid;
              return body(
                new Proxy(tx, {
                  apply(query, receiver, args) {
                    const text = (args[0] as TemplateStringsArray).join('?');
                    const pending = Reflect.apply(query, receiver, args);
                    if (
                      /select id from allrice_runs\s+where id =.*for update/s.test(
                        text,
                      )
                    )
                      return (async () => {
                        eventHeld = true;
                        await resume.promise;
                        return await pending;
                      })();
                    return pending;
                  },
                }),
              );
            });
        },
      });
      vi.mocked(client.getDatabase).mockReturnValue(eventDb);
      const event = appendJobEvent({
        ...f.worker,
        type: 'tool.completed',
        payload: { name: 'workspace.export.create', callId: f.input.callId },
      });
      void event.catch(() => {});
      let publication: ReturnType<typeof publishWorkbenchArtifact> | undefined;
      try {
        await expect.poll(() => eventHeld, { timeout: 4000 }).toBe(true);
        const publisherDb = new Proxy(fixture.db, {
          get(target, key) {
            if (key !== 'begin') return Reflect.get(target, key, target);
            return (body: (tx: TransactionSql) => Promise<unknown>) =>
              target.begin(async (tx) => {
                await tx`set local statement_timeout='8s'`;
                publisherPid = (await tx`select pg_backend_pid() pid`)[0]!.pid;
                return body(tx);
              });
          },
        });
        publication = publishWorkbenchArtifact(f.input, f.storage, publisherDb);
        void publication.catch(() => {});
        await expect
          .poll(
            async () => {
              if (!publisherPid) return false;
              const [row] =
                await fixture.db`select ${eventPid}=any(pg_blocking_pids(${publisherPid})) blocked`;
              return row!.blocked;
            },
            { timeout: 4000, interval: 20 },
          )
          .toBe(true);
        lockEvidence =
          await fixture.db`select a.pid,a.query,l.locktype,l.mode,l.granted,c.relname
          from pg_stat_activity a join pg_locks l on l.pid=a.pid left join pg_class c on c.oid=l.relation
          where a.pid in (${eventPid},${publisherPid}) and (not l.granted or c.relname in ('allrice_runs','allrice_jobs','allrice_chat_sessions'))
          order by a.pid,l.locktype,l.mode`;
      } finally {
        resume.resolve();
        vi.mocked(client.getDatabase).mockReturnValue(fixture.db);
        const outcomes = await Promise.allSettled([event, publication]);
        for (const result of outcomes)
          if (result.status === 'rejected') {
            const cause = result.reason.cause ?? result.reason;
            console.error('ordinary publication/event failure', {
              code: cause.code,
              detail: cause.detail,
              query: cause.query,
              locks: lockEvidence,
            });
          }
        expect(outcomes.map((result) => result.status)).toEqual([
          'fulfilled',
          'fulfilled',
        ]);
      }
      const artifact = await publication!;
      expect(artifact.version.fileName).toBe('recovery.txt');
      expect(await f.storage.exists(artifact.object)).toBe(true);
      expect(
        await fixture.db`select 1 from allrice_run_events where run_id=${f.rootRunId} and event_type='tool.completed'`,
      ).toHaveLength(1);
    });

    it('publication waits before taking the session lock while an actual clock/authority check owns the job', async () => {
      const f = await setup(),
        held = gate(),
        resume = gate();
      let checkerPid = 0,
        publisherPid = 0;
      const check = fixture.db.begin(async (tx) => {
        await tx`set local statement_timeout='8s'`;
        checkerPid = (
          await tx<{ pid: number }[]>`select pg_backend_pid() as pid`
        )[0]!.pid;
        await refreshTaskClock(tx, f.rootRunId);
        held.resolve();
        await resume.promise;
      });
      void check.catch(() => {});
      await held.promise;
      const observed = new Proxy(fixture.db, {
        get(target, key) {
          if (key !== 'begin') return Reflect.get(target, key, target);
          return (body: (tx: TransactionSql) => Promise<unknown>) =>
            target.begin(async (tx) => {
              await tx`set local statement_timeout='8s'`;
              publisherPid = (
                await tx<{ pid: number }[]>`select pg_backend_pid() as pid`
              )[0]!.pid;
              return body(tx);
            });
        },
      });
      const publication = publishWorkbenchArtifact(
        f.input,
        f.storage,
        observed,
      );
      void publication.catch(() => {});
      try {
        await expect
          .poll(
            async () => {
              if (!publisherPid) return false;
              const [row] =
                await fixture.db`select ${checkerPid} = any(pg_blocking_pids(${publisherPid})) as blocked`;
              return row!.blocked;
            },
            { timeout: 4000, interval: 20 },
          )
          .toBe(true);
      } finally {
        resume.resolve();
      }
      await check;
      const artifact = await publication;
      expect(artifact.version.fileName).toBe('recovery.txt');
      expect(await f.storage.exists(artifact.object)).toBe(true);
    });

    it('delivery.publication-cancel.v1: confirmed cancellation before admission writes no artifact and late success remains canceled', async () => {
      const f = await setup();
      const put = vi.fn(f.storage.put.bind(f.storage));
      await cancelRun(f.requestContext, f.workspace, f.rootRunId, {
        reason: 'isolated cancellation before publication',
      });
      await expect(
        publishWorkbenchArtifact(
          f.input,
          storageWithPut(f.storage, put),
          fixture.db,
        ),
      ).rejects.toMatchObject({ code: 'run_unavailable' });
      expect(put).not.toHaveBeenCalled();
      expect(
        await fixture.db`select version_id from allrice_workbench_artifacts where run_id=${f.rootRunId}`,
      ).toHaveLength(0);
      await settleCanceled(f);
    });

    it('delivery.publication-cancel.v1: an admitted publication commits once before waiting cancellation, retaining its bytes without reviving the Run', async () => {
      const f = await setup(),
        resume = gate();
      let publisherPid = 0,
        written = false;
      const cancellationPids: number[] = [];
      function observe(
        bodyDb: typeof fixture.db,
        record: (pid: number) => void,
      ) {
        return new Proxy(bodyDb, {
          get(target, key) {
            if (key !== 'begin') return Reflect.get(target, key, target);
            return (body: (tx: TransactionSql) => Promise<unknown>) =>
              target.begin(async (tx) => {
                await tx`set local statement_timeout='8s'`;
                record(
                  (
                    await tx<{ pid: number }[]>`select pg_backend_pid() as pid`
                  )[0]!.pid,
                );
                return body(tx);
              });
          },
        });
      }
      const put = vi.fn(async (...args: Parameters<typeof f.storage.put>) => {
        await f.storage.put(...args);
        written = true;
        await resume.promise;
      });
      const publication = publishWorkbenchArtifact(
        f.input,
        storageWithPut(f.storage, put),
        observe(fixture.db, (pid) => {
          publisherPid = pid;
        }),
      );
      void publication.catch(() => {});
      let cancellation: ReturnType<typeof cancelRun> | undefined;
      try {
        await expect
          .poll(() => written, { timeout: 4000, interval: 20 })
          .toBe(true);
        vi.mocked(client.getDatabase).mockReturnValue(
          observe(fixture.db, (pid) => cancellationPids.push(pid)),
        );
        cancellation = cancelRun(f.requestContext, f.workspace, f.rootRunId, {
          reason: 'isolated cancellation while bytes are written',
        });
        void cancellation.catch(() => {});
        await expect
          .poll(
            async () => {
              if (!cancellationPids.length || !publisherPid) return false;
              const [row] =
                await fixture.db`select exists(select 1 from pg_stat_activity where pid=any(${cancellationPids}) and ${publisherPid}=any(pg_blocking_pids(pid))) as blocked`;
              return row!.blocked;
            },
            { timeout: 4000, interval: 20 },
          )
          .toBe(true);
      } finally {
        resume.resolve();
        await Promise.allSettled([
          publication,
          ...(cancellation ? [cancellation] : []),
        ]);
        vi.mocked(client.getDatabase).mockReturnValue(fixture.db);
      }
      const artifact = await publication;
      await cancellation;
      expect(put).toHaveBeenCalledTimes(1);
      expect(
        Buffer.from(await readArtifactBytes(f.storage, artifact.object)),
      ).toEqual(f.input.bytes);
      expect(
        await fixture.db`select version_id from allrice_workbench_artifacts where run_id=${f.rootRunId}`,
      ).toHaveLength(1);
      await settleCanceled(f);
      expect(await f.storage.exists(artifact.object)).toBe(true);
    });

    it.each([false, true])(
      'delivery.publication-recovery.v1: lost commit response preserves bytes and recovers once after cancellation (captured execution: %s)',
      async (capture) => {
        const f = await setup();
        const execution = capture ? await captureExecution(f) : undefined;
        const input = execution
          ? { ...f.input, expectedExecution: execution }
          : f.input;
        const changed = {
          ...input,
          bytes: Buffer.from('different bytes with the same identity'),
        };
        let loseReply = true;
        const observed = new Proxy(fixture.db, {
          get(target, key) {
            if (key !== 'begin') return Reflect.get(target, key, target);
            return async (body: (tx: TransactionSql) => Promise<unknown>) => {
              const committed = await target.begin(body);
              if (loseReply) {
                loseReply = false;
                throw Object.assign(
                  Error('synthetic reply lost after actual commit'),
                  { code: 'ECONNRESET' },
                );
              }
              return committed;
            };
          },
        });
        const storage = {
          put: vi.fn(f.storage.put.bind(f.storage)),
          get: f.storage.get.bind(f.storage),
          exists: f.storage.exists.bind(f.storage),
          delete: vi.fn(f.storage.delete.bind(f.storage)),
        };
        await expect(
          publishWorkbenchArtifact(input, storage, observed),
        ).rejects.toMatchObject({ code: 'ECONNRESET' });
        expect(storage.delete).not.toHaveBeenCalled();
        const artifact = await publishWorkbenchArtifact(
          input,
          storage,
          observed,
        );
        expect(storage.put).toHaveBeenCalledTimes(1);
        expect(
          Buffer.from(await readArtifactBytes(storage, artifact.object)),
        ).toEqual(f.input.bytes);
        expect(
          await fixture.db`select version_id from allrice_workbench_artifacts where run_id=${f.rootRunId}`,
        ).toHaveLength(1);
        await expect(
          publishWorkbenchArtifact(changed, storage, observed),
        ).rejects.toMatchObject({ code: 'idempotency_conflict' });
        const committed = await publicationEffects(f);
        async function verifyReplay() {
          const recovered = await publishWorkbenchArtifact(
            input,
            storage,
            observed,
          );
          expect(recovered.id).toBe(artifact.id);
          expect(recovered.object.checksum).toBe(artifact.object.checksum);
          await expect(
            publishWorkbenchArtifact(changed, storage, observed),
          ).rejects.toMatchObject({ code: 'idempotency_conflict' });
          expect(await publicationEffects(f)).toEqual(committed);
          expect(storage.put).toHaveBeenCalledTimes(1);
          expect(storage.delete).not.toHaveBeenCalled();
        }
        let currentLease = f.worker.leaseToken;
        if (execution) {
          currentLease = randomUUID();
          await fixture.db`update allrice_jobs set lease_token=${currentLease}, attempt=attempt+1
          where id=${execution.jobId}`;
        }
        await cancelRun(f.requestContext, f.workspace, f.rootRunId, {
          reason: 'isolated cancellation after confirmed commit',
        });
        if (execution) {
          const [draining] =
            await fixture.db`select status, worker_id, lease_token, attempt,
            cancel_requested_at is not null as cancel_requested
            from allrice_jobs where id=${execution.jobId}`;
          expect(draining).toMatchObject({
            status: 'running',
            worker_id: execution.workerId,
            lease_token: currentLease,
            attempt: execution.attempt + 1,
            cancel_requested: true,
          });
          await verifyReplay();
        }
        await settleCanceled(f, currentLease);
        await verifyReplay();
        await expect(
          publishWorkbenchArtifact(
            { ...input, callId: randomUUID() },
            storage,
            observed,
          ),
        ).rejects.toMatchObject({ code: 'run_unavailable' });
        await fixture.db`update allrice_memberships set active=false where id=${f.membership}`;
        await expect(
          publishWorkbenchArtifact(input, storage, observed),
        ).rejects.toMatchObject({ code: 'identity_denied' });
        expect(await publicationEffects(f)).toEqual(committed);
        expect(storage.put).toHaveBeenCalledTimes(1);
        expect(storage.delete).not.toHaveBeenCalled();
        expect(
          await fixture.db`select id from allrice_deliverable_versions where object_id=${artifact.object.id}`,
        ).toHaveLength(1);
      },
    );

    it.each([false, true])(
      'marks a SQL-aborted publication only after cleanup is confirmed (cleanup fails=%s)',
      async (cleanupFails) => {
        const f = await setup();
        await fixture.db
          .unsafe(`create or replace function reject_fixture_publication() returns trigger language plpgsql as $$ begin raise exception 'synthetic transaction abort' using errcode='40P01'; end $$;
      create trigger reject_fixture_publication before insert on allrice_workbench_artifacts for each row execute function reject_fixture_publication()`);
        const objects: Parameters<typeof f.storage.put>[0][] = [];
        const storage = {
          put: async (...args: Parameters<typeof f.storage.put>) => {
            objects.push(args[0]);
            return f.storage.put(...args);
          },
          get: f.storage.get.bind(f.storage),
          exists: f.storage.exists.bind(f.storage),
          delete: async (...args: Parameters<typeof f.storage.delete>) => {
            if (cleanupFails) throw Error('synthetic cleanup unavailable');
            return f.storage.delete(...args);
          },
        };
        try {
          const error = await publishWorkbenchArtifact(
            f.input,
            storage,
            fixture.db,
          ).catch((e: unknown) => e);
          expect(error instanceof ArtifactPublicationRollbackError).toBe(
            !cleanupFails,
          );
          if (!cleanupFails)
            expect(error).toMatchObject({
              runId: f.rootRunId,
              callId: f.input.callId,
              sqlState: '40P01',
            });
          expect(objects).toHaveLength(1);
          expect(await f.storage.exists(objects[0]!)).toBe(cleanupFails);
          expect(
            await fixture.db`select 1 from allrice_storage_objects where id=${objects[0]!.id}`,
          ).toHaveLength(0);
        } finally {
          await fixture.db.unsafe(
            'drop trigger reject_fixture_publication on allrice_workbench_artifacts; drop function reject_fixture_publication()',
          );
          for (const object of objects)
            await f.storage.delete({ ...object, immutable: false });
        }
        const recovered = await publishWorkbenchArtifact(
          f.input,
          f.storage,
          fixture.db,
        );
        expect(recovered.version.version).toBe(1);
        expect(await f.storage.exists(recovered.object)).toBe(true);
      },
    );
  },
);
