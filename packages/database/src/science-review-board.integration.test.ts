import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  MATERIALS_SCIENCE_PACK_ID,
  MATERIALS_SCIENCE_PACK_VERSION,
  makeObjectKey,
  type StorageObject,
  type ScienceAnnotationAnchor,
  type ScienceManifestType,
} from '@allrice/contracts';
import { getPrivateFileStagingReader } from './authorized-file-resource.ts';
import * as database from './core/client.ts';
import { findDEntryNativeDelivery } from './d-entry-native-delivery.ts';
import { dEntryReleasePolicyKey } from './d-entry-release-policy.ts';
import { DataAccessError } from './data.ts';
import {
  employeeManifest,
  employeeManifestChecksum,
} from './employees/employee-config.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
} from './identity.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from './runtime.fixture.ts';
import {
  setMeIndustryPackEmployees,
  setOrganizationIndustryPack,
} from './science-pack.ts';
import {
  addScienceBundleAnnotation,
  createScienceRevisionDraft,
  listScienceBundles,
  markScienceBundleAnnotationAddressed,
  openScienceDraftPreview,
  reauthorizeScienceBoard,
  readScienceBundleSeries,
} from './science-review-board.ts';

function sha256Digest(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function createCountingDatabase(db: ReturnType<typeof database.getDatabase>) {
  // postgres.js debug records statements sent to PG, excluding interpolated
  // fragments. Keep BEGIN/COMMIT separately for transaction depth assertions.
  const statements: { connection: number; query: string; params: unknown[] }[] =
    [];
  db.options.debug = (connection, query, params) =>
    statements.push({ connection, query, params });
  return {
    db,
    statements,
    reset: () => {
      statements.length = 0;
    },
    getCount: () =>
      statements.filter(({ query }) => /^\s*(?:select|with)\b/i.test(query))
        .length,
  };
}

const suite =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

suite('4.2.5 PR-2B science review board PostgreSQL integration', () => {
  let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;

  async function createPrincipal(
    displayName: string,
    role: 'admin' | 'member',
    options?: { platformOrg?: boolean },
  ) {
    const slug = `scirb-${randomUUID().slice(0, 8)}`;
    const principal = await ensureBootstrapPortalPrincipal(
      {
        organizationSlug: slug,
        organizationName: displayName,
        workspaceSlug: 'default',
        workspaceName: 'Default Workspace',
        email: `${slug}@example.test`,
        displayName,
        role,
      },
      fixture.db,
    );
    if (options?.platformOrg) {
      await fixture.db`
        update allrice_organizations
        set slug = 'allrice-platform'
        where id = ${principal.organizationId}`;
    }
    const login = await createSession(principal.user.id);
    const context = await authenticateSession(login.token, {
      organizationId: principal.organizationId,
      workspaceId: principal.workspaceId,
    });
    if (!context) throw new Error('Failed to authenticate fixture session');
    return { ...principal, login, context };
  }

  async function seedEmployeeAndThread(scope: {
    organizationId: string;
    workspaceId: string;
    ownerId: string;
  }) {
    const { db } = fixture;
    const employeeId = randomUUID();
    const versionId = randomUUID();
    const assignmentId = randomUUID();
    const threadId = randomUUID();
    const runId = randomUUID();
    const manifest = employeeManifest({
      key: `mat-rev-${randomUUID().slice(0, 8)}`,
      name: '林栖 · 材料科研',
      description: 'Materials Science Review Board fixture employee',
      role: 'Materials science researcher',
    });

    await db`
      insert into allrice_employees
        (id, organization_id, workspace_id, employee_key, name)
      values
        (${employeeId}, ${scope.organizationId}, ${scope.workspaceId}, ${manifest.key}, ${manifest.name})`;
    await db`
      insert into allrice_employee_versions
        (id, organization_id, workspace_id, employee_id, version, name, model, system_prompt,
         capabilities, description, manifest, provider_snapshot, skill_version_ids, config_checksum)
      values
        (${versionId}, ${scope.organizationId}, ${scope.workspaceId}, ${employeeId}, 1,
         ${manifest.name}, ${manifest.provider.model}, ${manifest.systemPrompt},
         ${db.json(manifest.capabilities)}, ${manifest.description}, ${db.json(manifest)},
         ${db.json(manifest.provider)}, '[]', ${employeeManifestChecksum(manifest)})`;
    await db`
      insert into allrice_employee_assignments
        (id, organization_id, workspace_id, employee_id, employee_version_id, user_id, active, is_default)
      values
        (${assignmentId}, ${scope.organizationId}, ${scope.workspaceId}, ${employeeId}, ${versionId}, ${scope.ownerId}, true, false)`;
    await db`
      insert into allrice_employee_instances
        (id, organization_id, workspace_id, owner_id, assignment_id, kind, creation_version_id, profile)
      values
        (${assignmentId}, ${scope.organizationId}, ${scope.workspaceId}, ${scope.ownerId}, ${assignmentId}, 'general', ${versionId}, ${db.json({ name: manifest.name })})`;
    await db`
      insert into allrice_chat_sessions
        (id, organization_id, workspace_id, owner_id, title, visibility,
         employee_assignment_id, employee_version_id, employee_instance_id, execution_generation)
      values
        (${threadId}, ${scope.organizationId}, ${scope.workspaceId}, ${scope.ownerId},
         'NCM811 & QE Review Session', 'private',
         ${assignmentId}, ${versionId}, ${assignmentId}, '4.0')`;
    await db`
      insert into allrice_runs
        (id, organization_id, workspace_id, owner_id, state)
      values
        (${runId}, ${scope.organizationId}, ${scope.workspaceId}, ${scope.ownerId}, 'succeeded')`;

    return { employeeInstanceId: assignmentId, threadId, runId };
  }

  async function seedBundleVersion(input: {
    organizationId: string;
    workspaceId: string;
    ownerId: string;
    threadId: string;
    runId: string;
    seriesId: string;
    version: number;
    parentVersionId?: string | null;
    fileName: string;
    format?: 'zip' | 'png' | 'json' | 'docx' | 'markdown';
    mediaType?: string;
    manifestType?: ScienceManifestType | null;
    title?: string;
    preview?: Record<string, unknown>;
    replacesFeedbackIds?: string[];
    withReceipt?: boolean;
    legacy?: boolean;
    citationVerdict?: 'not_applicable' | 'pass' | 'warn' | 'blocked';
    citationSummary?: Record<string, unknown>;
    envLock?: Record<string, unknown>;
    createdAt?: Date;
  }) {
    const { db } = fixture;
    const objectId = randomUUID();
    const versionId = randomUUID();
    const checksum = sha256Digest(
      `${input.seriesId}:v${input.version}:${versionId}`,
    );
    const format = input.format ?? 'png';
    const mediaType = input.mediaType ?? 'image/png';
    const createdAt = input.createdAt ?? new Date();

    await db`
      insert into allrice_storage_objects
        (id, organization_id, workspace_id, owner_id, category, object_key, media_type,
         size_bytes, checksum, visibility, immutable, state, created_at)
      values
        (${objectId}, ${input.organizationId}, ${input.workspaceId}, ${input.ownerId},
         'exports', ${`exports/${input.organizationId}/${objectId}`}, ${mediaType},
         4096, ${checksum}, 'private', true, 'ready', ${createdAt})`;

    await db`
      insert into allrice_deliverable_versions
        (id, organization_id, workspace_id, owner_id, object_id, series_id, version,
         parent_version_id, session_id, file_name, format, change_summary, created_at)
      values
        (${versionId}, ${input.organizationId}, ${input.workspaceId}, ${input.ownerId},
         ${objectId}, ${input.seriesId}, ${input.version}, ${input.parentVersionId ?? null},
         ${input.threadId}, ${input.fileName}, ${format}, ${`v${input.version} delivery`}, ${createdAt})`;

    if (input.manifestType !== null) {
      const provenance = {
        scienceBundle: {
          manifestType: input.manifestType ?? 'research-figure-bundle',
          title: input.title ?? input.fileName,
          ...(!input.legacy &&
            (format === 'png' || format === 'json') && { visual: true }),
          ...(input.preview ? { preview: input.preview } : {}),
          ...(input.replacesFeedbackIds
            ? {
                replacesFeedbackIds: input.replacesFeedbackIds,
                parentVersionId: input.parentVersionId,
                manifestObjectId: randomUUID(),
              }
            : {}),
        },
      };
      await db`
        insert into allrice_workbench_artifacts
          (version_id, organization_id, workspace_id, owner_id, run_id, kind, provenance,
           request_id, request_digest, created_at)
        values
          (${versionId}, ${input.organizationId}, ${input.workspaceId}, ${input.ownerId},
           ${input.runId}, 'file', ${db.json(provenance as never)},
           ${`req-${versionId}`}, ${sha256Digest(`req-${versionId}`)}, ${createdAt})`;
    }

    let receiptId: string | null = null;
    if (input.withReceipt) {
      receiptId = randomUUID();
      await db`
        insert into allrice_science_delivery_receipts
          (id, organization_id, workspace_id, owner_id, thread_id, run_id, request_id,
           pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
           output_tree_digest, deliverable_version_id, draft_object_id, citation_verdict,
           citation_summary, env_lock, created_at)
        values
          (${receiptId}, ${input.organizationId}, ${input.workspaceId}, ${input.ownerId},
           ${input.threadId}, ${input.runId}, ${`receipt-${versionId}`},
           ${MATERIALS_SCIENCE_PACK_ID}, ${MATERIALS_SCIENCE_PACK_VERSION},
           ${input.manifestType ?? 'research-figure-bundle'}, ${checksum},
           ${sha256Digest(`in-${versionId}`)}, ${sha256Digest(`out-${versionId}`)},
           ${versionId}, null, ${input.citationVerdict ?? 'pass'},
           ${db.json((input.citationSummary ?? {}) as never)}, ${db.json((input.envLock ?? {}) as never)},
           ${createdAt})`;
    }

    return { versionId, objectId, checksum, receiptId };
  }

  let platformAdmin: Awaited<ReturnType<typeof createPrincipal>>;

  beforeAll(async () => {
    fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    vi.spyOn(database, 'getDatabase').mockReturnValue(fixture.db);
    platformAdmin = await createPrincipal('Platform Admin', 'admin', {
      platformOrg: true,
    });
    vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', platformAdmin.user.email);
  }, 120_000);

  afterAll(async () => {
    try {
      await fixture?.close();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });

  async function enableReviewPack(organizationId: string) {
    await setOrganizationIndustryPack(
      platformAdmin.context,
      organizationId,
      {
        packId: MATERIALS_SCIENCE_PACK_ID,
        enabled: true,
        memoryTierMiB: 4096,
        expectedRevision: 0,
        reason: 'Enable materials science pack for review tests',
      },
      undefined,
      fixture.db,
    );
  }

  it('works safely with 0 rows in allrice_science_delivery_receipts and excludes non-science deliverables', async () => {
    const member = await createPrincipal('Zero Receipts Lab', 'member');
    await setOrganizationIndustryPack(
      platformAdmin.context,
      member.organizationId,
      {
        packId: MATERIALS_SCIENCE_PACK_ID,
        enabled: true,
        memoryTierMiB: 4096,
        expectedRevision: 0,
        reason: 'Enable materials science pack for zero-receipt board test',
      },
      undefined,
      fixture.db,
    );

    const { employeeInstanceId, threadId, runId } = await seedEmployeeAndThread(
      {
        organizationId: member.organizationId,
        workspaceId: member.workspaceId,
        ownerId: member.user.id,
      },
    );

    const scienceSeriesId = randomUUID();

    const v1 = await seedBundleVersion({
      organizationId: member.organizationId,
      workspaceId: member.workspaceId,
      ownerId: member.user.id,
      threadId,
      runId,
      seriesId: scienceSeriesId,
      version: 1,
      fileName: 'ncm811-cycles-v1.json',
      format: 'json',
      mediaType: 'application/json',
      manifestType: 'research-figure-bundle',
      title: 'NCM811 电芯循环容量保持率期刊图',
      withReceipt: false,
      preview: {
        panelId: 'main',
        axes: {
          xLabel: 'Cycle Number',
          yLabel: 'Retention (%)',
          xUnit: 'cycle',
          yUnit: '%',
          xMin: 1,
          xMax: 20,
          yMin: 80,
          yMax: 100,
        },
        figure: {
          curves: [
            {
              id: 'group-a',
              label: 'A 组',
              points: [
                { x: 1, y: 99.5 },
                { x: 10, y: 95.2 },
                { x: 20, y: 90.6 },
              ],
            },
          ],
          sourceCsv: 'ncm811_cycles.csv',
          sourceCsvSha256: sha256Digest('ncm811_cycles.csv'),
          renderScript: 'render.py (v1)',
          dpi: 300,
        },
      },
    });

    const nonScienceSeriesId = randomUUID();
    // Both shape and object provenance have to qualify before ranking.
    for (const invalid of [
      {
        fileName: 'ordinary.png',
        format: 'png',
        mediaType: 'image/png',
        manifestType: null,
      },
      {
        legacy: true,
        fileName: 'legacy-default.png',
        format: 'png',
        mediaType: 'image/png',
        manifestType: 'research-report-delivery',
      },
      {
        legacy: true,
        fileName: 'legacy-typed-companion.png',
        format: 'png',
        mediaType: 'image/png',
        manifestType: 'research-figure-bundle',
      },
      {
        fileName: 'report.docx',
        format: 'docx',
        mediaType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      },
      { fileName: 'report.md', format: 'markdown', mediaType: 'text/markdown' },
      { fileName: 'bad-head.zip', format: 'zip', mediaType: 'application/zip' },
    ] as const) {
      const isZip = invalid.format === 'zip';
      const excluded = await seedBundleVersion({
        organizationId: member.organizationId,
        workspaceId: member.workspaceId,
        ownerId: member.user.id,
        threadId,
        runId,
        seriesId: isZip
          ? scienceSeriesId
          : invalid.fileName === 'ordinary.png'
            ? nonScienceSeriesId
            : randomUUID(),
        version: isZip ? 2 : 1,
        ...(isZip && { parentVersionId: v1.versionId }),
        ...invalid,
        ...((invalid.format === 'zip' ||
          invalid.format === 'markdown' ||
          invalid.format === 'docx') && {
          preview: {
            panelId: 'main',
            figure: {
              curves: [
                { id: 'fake', label: 'copied', points: [{ x: 1, y: 2 }] },
              ],
            },
          },
        }),
      });
      await expect(
        addScienceBundleAnnotation(
          member.context,
          employeeInstanceId,
          excluded.versionId,
          {
            workspaceId: member.workspaceId,
            checksum: excluded.checksum,
            body: '不允许批注',
            anchor: {
              kind: 'rect',
              panelId: 'main',
              x0: 0,
              y0: 0,
              x1: 1,
              y1: 1,
            },
          },
          fixture.db,
        ),
      ).rejects.toMatchObject({ code: 'bundle_not_found' });
    }

    const receiptCount = await fixture.db<{ total: string }[]>`
      select count(*)::text as total from allrice_science_delivery_receipts`;
    expect(Number(receiptCount[0]?.total ?? -1)).toBe(0);

    const listed = await listScienceBundles(
      member.context,
      employeeInstanceId,
      { workspaceId: member.workspaceId, threadId },
      fixture.db,
    );
    expect(listed.bundles).toHaveLength(1);
    expect(listed.bundles[0]).toMatchObject({
      seriesId: scienceSeriesId,
      versionCount: 1,
      latestVersion: 1,
    });
    expect(listed.bundles[0]!.receiptId).toBeNull();
    expect(listed.bundles[0]!.citationVerdict).toBeNull();
    expect(listed.draftReceipts).toEqual([]);

    const series = await readScienceBundleSeries(
      member.context,
      employeeInstanceId,
      scienceSeriesId,
      { workspaceId: member.workspaceId },
      fixture.db,
    );
    expect(series.versions).toHaveLength(1);
    expect(series.versions[0]!.versionId).toBe(v1.versionId);
    expect(series.versions[0]!.receipt).toBeNull();
    expect(series.versions[0]!.preview.figure?.curves).toHaveLength(1);

    await expect(
      readScienceBundleSeries(
        member.context,
        employeeInstanceId,
        nonScienceSeriesId,
        { workspaceId: member.workspaceId },
        fixture.db,
      ),
    ).rejects.toMatchObject({
      name: 'ScienceReviewBoardError',
      code: 'bundle_not_found',
    });
    // Pre-change PNGs with only the implicit report type are recoverable
    // when persisted revision evidence identifies them as exact visual parents.
    const oldSeries = randomUUID();
    const owner = {
      organizationId: member.organizationId,
      workspaceId: member.workspaceId,
      ownerId: member.user.id,
      threadId,
      runId,
      seriesId: oldSeries,
    };
    const oldFigure = await seedBundleVersion({
      ...owner,
      version: 1,
      legacy: true,
      fileName: 'legacy-parent.png',
      manifestType: 'research-report-delivery',
    });
    await seedBundleVersion({
      ...owner,
      version: 2,
      fileName: 'old-revision.zip',
      format: 'zip',
      mediaType: 'application/zip',
      parentVersionId: oldFigure.versionId,
      replacesFeedbackIds: [randomUUID()],
    });
    const history = await readScienceBundleSeries(
      member.context,
      employeeInstanceId,
      oldSeries,
      { workspaceId: member.workspaceId },
      fixture.db,
    );
    expect(history.versions.map(({ versionId }) => versionId)).toEqual([
      oldFigure.versionId,
    ]);

    const receiptIds = [randomUUID(), randomUUID()];
    for (const [index, verdict] of ['warn', 'blocked'].entries()) {
      await fixture.db`insert into allrice_science_delivery_receipts
        (id,organization_id,workspace_id,owner_id,thread_id,run_id,request_id,pack_id,pack_version,
          manifest_type,candidate_digest,input_tree_digest,output_tree_digest,citation_verdict,citation_summary,env_lock)
        values (${receiptIds[index]!},${member.organizationId},${member.workspaceId},${member.user.id},${threadId},${runId},
          ${'awaiting-live-disclosure-' + verdict},${MATERIALS_SCIENCE_PACK_ID},${MATERIALS_SCIENCE_PACK_VERSION},
          'research-report-delivery',${sha256Digest('candidate')},${sha256Digest('input')},${sha256Digest('output')},
          ${verdict},'{}','{}')`;
    }
    const disclosure = {
      workspaceId: member.workspaceId,
      employeeInstanceId,
      versionIds: [v1.versionId],
    };
    const signal = new AbortController().signal;
    expect(
      await reauthorizeScienceBoard(
        member.context,
        disclosure,
        signal,
        fixture.db,
      ),
    ).toBe(true);
    const drafts = { ...disclosure, versionIds: [], receiptIds };
    expect(
      await reauthorizeScienceBoard(member.context, drafts, signal, fixture.db),
    ).toBe(true);
    await fixture.db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${threadId}`;
    await expect(
      reauthorizeScienceBoard(member.context, disclosure, signal, fixture.db),
    ).rejects.toMatchObject({ code: 'bundle_not_found' });
    await expect(
      reauthorizeScienceBoard(member.context, drafts, signal, fixture.db),
    ).rejects.toMatchObject({ code: 'bundle_not_found' });
  });

  it('enforces strict O(1) SQL budget (<= 3 queries) across 0 / 1 / 8 / 50 bundles & annotations + cursor pagination LIMIT 20', async () => {
    const member = await createPrincipal('Scale Budget Lab', 'member');
    await setOrganizationIndustryPack(
      platformAdmin.context,
      member.organizationId,
      {
        packId: MATERIALS_SCIENCE_PACK_ID,
        enabled: true,
        memoryTierMiB: 4096,
        expectedRevision: 0,
        reason: 'Enable materials science pack for O(1) scale budget test',
      },
      undefined,
      fixture.db,
    );

    const { employeeInstanceId, threadId, runId } = await seedEmployeeAndThread(
      {
        organizationId: member.organizationId,
        workspaceId: member.workspaceId,
        ownerId: member.user.id,
      },
    );

    const counter = createCountingDatabase(fixture.db);
    const listCounts: number[] = [];
    const seriesCounts: number[] = [];

    // Sample 0 bundles
    counter.reset();
    const emptyList = await listScienceBundles(
      member.context,
      employeeInstanceId,
      { workspaceId: member.workspaceId },
      counter.db,
    );
    listCounts.push(counter.getCount());
    expect(emptyList.bundles).toHaveLength(0);
    expect(counter.getCount()).toBeLessThanOrEqual(3);

    // Seed a target multi-version series to measure readScienceBundleSeries across 1 / 8 / 50 annotations
    const focusSeriesId = randomUUID();
    let parentId: string | null = null;
    let oldestFocusVersionId = '';
    let latestFocusVersionId = '';
    let latestFocusChecksum = '';
    const baseTime = Date.now() - 100_000;

    for (let v = 1; v <= 21; v += 1) {
      const seeded = await seedBundleVersion({
        organizationId: member.organizationId,
        workspaceId: member.workspaceId,
        ownerId: member.user.id,
        threadId,
        runId,
        seriesId: focusSeriesId,
        version: v,
        parentVersionId: parentId,
        fileName: `focus-bundle-v${v}.png`,
        manifestType: 'research-computation-bundle',
        withReceipt: true,
        citationVerdict: 'pass',
        createdAt: new Date(baseTime + v * 1000),
      });
      parentId = seeded.versionId;
      if (v === 1) oldestFocusVersionId = seeded.versionId;
      latestFocusVersionId = seeded.versionId;
      latestFocusChecksum = seeded.checksum;
    }

    const exactHistory = await readScienceBundleSeries(
      member.context,
      employeeInstanceId,
      focusSeriesId,
      { workspaceId: member.workspaceId, versionId: oldestFocusVersionId },
      fixture.db,
    );
    expect(exactHistory.versions).toHaveLength(20);
    expect(exactHistory.versions[0]?.versionId).toBe(latestFocusVersionId);
    expect(exactHistory.versions.at(-1)?.versionId).toBe(oldestFocusVersionId);
    await expect(
      readScienceBundleSeries(
        member.context,
        employeeInstanceId,
        focusSeriesId,
        { workspaceId: member.workspaceId, versionId: randomUUID() },
        fixture.db,
      ),
    ).rejects.toMatchObject({ code: 'bundle_not_found' });

    const totalSeededSeries = [focusSeriesId];
    for (const targetSize of [1, 8, 50]) {
      while (totalSeededSeries.length < targetSize) {
        const sid = randomUUID();
        await seedBundleVersion({
          organizationId: member.organizationId,
          workspaceId: member.workspaceId,
          ownerId: member.user.id,
          threadId,
          runId,
          seriesId: sid,
          version: 1,
          fileName: `scale-series-${totalSeededSeries.length}.png`,
          manifestType: 'research-figure-bundle',
          withReceipt: totalSeededSeries.length % 2 === 0,
          createdAt: new Date(baseTime + (totalSeededSeries.length + 5) * 1000),
        });
        totalSeededSeries.push(sid);
      }

      // Also scale annotations on focusSeriesId up to targetSize
      const existingAnnots = await fixture.db<{ total: string }[]>`
        select count(*)::text as total
        from allrice_artifact_feedback
        where artifact_id = ${latestFocusVersionId}`;
      let curAnnots = Number(existingAnnots[0]?.total ?? 0);
      while (curAnnots < targetSize) {
        await addScienceBundleAnnotation(
          member.context,
          employeeInstanceId,
          latestFocusVersionId,
          {
            workspaceId: member.workspaceId,
            checksum: latestFocusChecksum,
            anchor: {
              kind: 'rect',
              panelId: 'main',
              x0: 0.1,
              y0: 0.2,
              x1: 0.4,
              y1: 0.5,
            },
            body: `Scale annotation #${curAnnots + 1}`,
          },
          fixture.db,
        );
        curAnnots += 1;
      }

      counter.reset();
      const page1 = await listScienceBundles(
        member.context,
        employeeInstanceId,
        { workspaceId: member.workspaceId },
        counter.db,
      );
      listCounts.push(counter.getCount());
      expect(counter.getCount()).toBeLessThanOrEqual(3);
      expect(page1.bundles.length).toBeLessThanOrEqual(20);

      counter.reset();
      const readSeries = await readScienceBundleSeries(
        member.context,
        employeeInstanceId,
        focusSeriesId,
        { workspaceId: member.workspaceId },
        counter.db,
      );
      seriesCounts.push(counter.getCount());
      expect(counter.getCount()).toBeLessThanOrEqual(3);
      expect(readSeries.versions[0]!.annotations.length).toBe(targetSize);
    }

    // Constant O(1) SQL across 0 / 1 / 8 / 50
    expect(new Set(listCounts).size).toBe(1);
    expect(new Set(seriesCounts).size).toBe(1);

    // Exhaustive cursor pagination across all 50 series (LIMIT 20 -> 20 + 20 + 10)
    const seenSeries = new Set<string>();
    let cursor: { createdAt: string; seriesId: string } | undefined;
    let pages = 0;
    while (true) {
      counter.reset();
      const page = await listScienceBundles(
        member.context,
        employeeInstanceId,
        {
          workspaceId: member.workspaceId,
          limit: 20,
          ...(cursor ? { cursor } : {}),
        },
        counter.db,
      );
      expect(counter.getCount()).toBeLessThanOrEqual(3);
      pages += 1;
      for (const item of page.bundles) {
        expect(seenSeries.has(item.seriesId)).toBe(false);
        seenSeries.add(item.seriesId);
      }
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
      expect(pages).toBeLessThan(10);
    }
    expect(pages).toBe(3);
    expect(seenSeries.size).toBe(50);

    // Verify EXPLAIN (ANALYZE, BUFFERS) uses lineage index on representative 1,500+ row volume (D4.7)
    const noiseChecksum = sha256Digest('noise-obj');
    await fixture.db`
      with objs as (
        insert into allrice_storage_objects
          (id, organization_id, workspace_id, owner_id, category, object_key, media_type,
           size_bytes, checksum, visibility, immutable, state)
        select
          gen_random_uuid(),
          ${member.organizationId},
          ${member.workspaceId},
          ${member.user.id},
          'exports',
          'exports/noise/' || gs::text || '-' || gen_random_uuid()::text,
          'application/zip',
          128,
          ${noiseChecksum},
          'private',
          true,
          'ready'
        from generate_series(1, 1500) as gs
        returning id
      )
      insert into allrice_deliverable_versions
        (id, organization_id, workspace_id, owner_id, object_id, series_id, version,
         session_id, file_name, format, created_at)
      select
        gen_random_uuid(),
        ${member.organizationId},
        ${member.workspaceId},
        ${member.user.id},
        objs.id,
        gen_random_uuid(),
        1,
        ${threadId},
        'noise-' || objs.id::text || '.zip',
        'zip',
        clock_timestamp()
      from objs`;
    await fixture.db`analyze allrice_deliverable_versions, allrice_artifact_feedback, allrice_science_delivery_receipts`;
    const explainLineage = await fixture.db<{ 'QUERY PLAN': unknown }[]>`
      explain (analyze, buffers, format json)
      select d.id
      from allrice_deliverable_versions d
      where d.organization_id = ${member.organizationId}
        and d.workspace_id = ${member.workspaceId}
        and d.series_id = ${focusSeriesId}
      order by d.version desc
      limit 20`;
    expect(JSON.stringify(explainLineage[0]?.['QUERY PLAN'])).toContain(
      'allrice_deliverable_versions_lineage',
    );
  });

  it('supports rect/ellipse/axis_range/peak annotations, signed revision draft, v1->v2 addressing, and strict isolation/revocation', async () => {
    const labA = await createPrincipal('Lab Alpha', 'member');
    const labB = await createPrincipal('Lab Beta', 'member');

    await setOrganizationIndustryPack(
      platformAdmin.context,
      labA.organizationId,
      {
        packId: MATERIALS_SCIENCE_PACK_ID,
        enabled: true,
        memoryTierMiB: 4096,
        expectedRevision: 0,
        reason: 'Enable materials science pack for Lab Alpha lifecycle test',
      },
      undefined,
      fixture.db,
    );

    const empA = await seedEmployeeAndThread({
      organizationId: labA.organizationId,
      workspaceId: labA.workspaceId,
      ownerId: labA.user.id,
    });
    const empB = await seedEmployeeAndThread({
      organizationId: labB.organizationId,
      workspaceId: labB.workspaceId,
      ownerId: labB.user.id,
    });

    const seriesId = randomUUID();
    const v1 = await seedBundleVersion({
      organizationId: labA.organizationId,
      workspaceId: labA.workspaceId,
      ownerId: labA.user.id,
      threadId: empA.threadId,
      runId: empA.runId,
      seriesId,
      version: 1,
      fileName: 'xrd-rietveld-v1.png',
      manifestType: 'research-characterization-bundle',
      title: 'Si/NaCl 粉末 XRD Rietveld 全谱精修',
      preview: {
        panelId: 'main',
        characterization: {
          instrument: 'XRD',
          xUnit: '2theta_deg',
          raw: [
            { x: 46.8, y: 165 },
            { x: 47.3, y: 888 },
            { x: 48.4, y: 140 },
          ],
          baseline: [],
          fit: [],
          residual: [],
          peaks: [{ id: 'si-220', label: 'Si (220)', position: 47.3 }],
        },
      },
      withReceipt: true,
      citationVerdict: 'pass',
      citationSummary: {
        total: 2,
        verified: 2,
        warn: 0,
        blocked: 0,
        items: [
          {
            doi: '10.1038/s41560-021-00782-0',
            title: 'High-nickel NCM811 capacity retention benchmark',
            verdict: 'verified',
            source: 'CrossRef · RW 零撤稿',
          },
        ],
      },
    });

    // Seed a pending blocked draft receipt (deliverable_version_id IS NULL)
    const blockedReceiptId = randomUUID();
    await fixture.db`
      insert into allrice_science_delivery_receipts
        (id, organization_id, workspace_id, owner_id, thread_id, run_id, request_id,
         pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
         output_tree_digest, deliverable_version_id, draft_object_id, citation_verdict,
         citation_summary, env_lock)
      values
        (${blockedReceiptId}, ${labA.organizationId}, ${labA.workspaceId}, ${labA.user.id},
         ${empA.threadId}, ${empA.runId}, 'blocked-draft-req-1',
         ${MATERIALS_SCIENCE_PACK_ID}, ${MATERIALS_SCIENCE_PACK_VERSION},
         'research-report-delivery', ${sha256Digest('blocked-cand')},
         ${sha256Digest('blocked-in')}, ${sha256Digest('blocked-out')},
         null, null, 'blocked',
         ${fixture.db.json({
           total: 1,
           verified: 0,
           warn: 0,
           blocked: 1,
           items: [
             {
               doi: '10.1038/s41586-023-05742-0',
               verdict: 'blocked_retracted',
               source: 'Retraction Watch',
               reasons: ['   ', '  retracted  ', '', '  notice  '],
             },
           ],
         })},
         ${fixture.db.json({ title: 'Blocked Draft Report' })})`;

    // Seed an unlinked warn draft receipt WITH an override record + an unlinked pass receipt (P1-2)
    const warnDraftReceiptId = randomUUID();
    const warnCandDigest = sha256Digest('warn-draft-cand');
    const overrideId = randomUUID();
    await fixture.db`
      insert into allrice_science_delivery_receipts
        (id, organization_id, workspace_id, owner_id, thread_id, run_id, request_id,
         pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
         output_tree_digest, deliverable_version_id, draft_object_id, citation_verdict,
         citation_summary, env_lock)
      values
        (${warnDraftReceiptId}, ${labA.organizationId}, ${labA.workspaceId}, ${labA.user.id},
         ${empA.threadId}, ${empA.runId}, 'warn-draft-req-1',
         ${MATERIALS_SCIENCE_PACK_ID}, ${MATERIALS_SCIENCE_PACK_VERSION},
         'research-figure-bundle', ${warnCandDigest},
         ${sha256Digest('warn-in')}, ${sha256Digest('warn-out')},
         null, null, 'warn',
         ${fixture.db.json({
           total: 1,
           verified: 0,
           warn: 1,
           blocked: 0,
           citations: [
             {
               doi: '10.48550/arXiv.2602.00001',
               verdict: 'warn_unverified',
               source: 'CrossRef',
               warningId: 'warn-arxiv-1',
             },
           ],
         })},
         ${fixture.db.json({ title: 'Pending Warn Draft Figure' })}),
        (${randomUUID()}, ${labA.organizationId}, ${labA.workspaceId}, ${labA.user.id},
         ${empA.threadId}, ${empA.runId}, 'pass-unlinked-req-1',
         ${MATERIALS_SCIENCE_PACK_ID}, ${MATERIALS_SCIENCE_PACK_VERSION},
         'research-figure-bundle', ${sha256Digest('pass-unlinked-cand')},
         ${sha256Digest('pass-in')}, ${sha256Digest('pass-out')},
         null, null, 'pass',
         ${fixture.db.json({ total: 1, verified: 1, warn: 0, blocked: 0, items: [] })},
         ${fixture.db.json({ title: 'Unlinked Pass Should Not Appear' })})`;
    await fixture.db`
      insert into allrice_science_gate_overrides
        (id, receipt_id, organization_id, workspace_id, actor_id,
         candidate_digest, warning_ids, reason)
      values
        (${overrideId}, ${warnDraftReceiptId}, ${labA.organizationId},
         ${labA.workspaceId}, ${labA.user.id}, ${warnCandDigest},
         ${fixture.db.json(['warn-arxiv-1'])}, 'Verified preprint PDF manually')`;

    // Seed a non-ready storage object bundle version -> MUST be excluded from list & read (P2-3)
    const pendingObjId = randomUUID();
    const pendingSeriesId = randomUUID();
    const pendingVerId = randomUUID();
    await fixture.db`
      insert into allrice_storage_objects
        (id, organization_id, workspace_id, owner_id, category, object_key, media_type,
         size_bytes, checksum, visibility, immutable, state)
      values
        (${pendingObjId}, ${labA.organizationId}, ${labA.workspaceId}, ${labA.user.id},
         'exports', ${'exports/pending-' + pendingObjId + '.zip'}, 'application/zip',
         512, ${sha256Digest('pending-obj')}, 'private', true, 'pending')`;
    await fixture.db`
      insert into allrice_deliverable_versions
        (id, organization_id, workspace_id, owner_id, object_id, series_id, version,
         session_id, file_name, format)
      values
        (${pendingVerId}, ${labA.organizationId}, ${labA.workspaceId}, ${labA.user.id},
         ${pendingObjId}, ${pendingSeriesId}, 1, ${empA.threadId}, 'pending-fig.zip', 'zip')`;
    await fixture.db`
      insert into allrice_workbench_artifacts
        (version_id, organization_id, workspace_id, owner_id, run_id, kind, provenance,
         request_id, request_digest)
      values
        (${pendingVerId}, ${labA.organizationId}, ${labA.workspaceId}, ${labA.user.id},
         ${empA.runId}, 'file',
         ${fixture.db.json({ scienceBundle: { manifestType: 'research-figure-bundle', title: 'Not Ready' } })},
         ${`req-${pendingVerId}`}, ${sha256Digest(`req-${pendingVerId}`)})`;

    const listed = await listScienceBundles(
      labA.context,
      empA.employeeInstanceId,
      { workspaceId: labA.workspaceId, threadId: empA.threadId },
      fixture.db,
    );
    expect(listed.bundles).toHaveLength(1);
    expect(listed.bundles[0]!.seriesId).toBe(seriesId);
    expect(listed.bundles[0]!.citationCounts).toEqual({
      total: 2,
      verified: 2,
      warn: 0,
      blocked: 0,
    });
    const history = await listScienceBundles(
      labA.context,
      empA.employeeInstanceId,
      {
        workspaceId: labA.workspaceId,
        threadId: empA.threadId,
        partition: 'blocked',
      },
      fixture.db,
    );
    expect(history.draftReceipts).toHaveLength(1);
    expect(history.draftReceipts[0]).toMatchObject({
      receiptId: blockedReceiptId,
      citationVerdict: 'blocked',
      citationSummary: {
        items: [
          {
            verdict: 'blocked_retracted',
            detail: 'retracted · notice',
            source: 'Retraction Watch',
          },
        ],
      },
    });
    // Unlinked passes remain excluded. Legacy audit-only overrides are visible.
    expect(listed.draftReceipts).toHaveLength(1);
    const warnDraft = listed.draftReceipts.find(
      (r) => r.receiptId === warnDraftReceiptId,
    );
    expect(warnDraft?.citationVerdict).toBe('warn');
    expect(warnDraft?.citationSummary.items[0]?.warningId).toBe('warn-arxiv-1');
    expect(warnDraft?.override?.id).toBe(overrideId);
    expect(warnDraft?.override?.reason).toBe('Verified preprint PDF manually');

    // Checksum mismatch rejected with 409 domain error
    await expect(
      addScienceBundleAnnotation(
        labA.context,
        empA.employeeInstanceId,
        v1.versionId,
        {
          workspaceId: labA.workspaceId,
          checksum: sha256Digest('wrong-checksum'),
          anchor: {
            kind: 'rect',
            panelId: 'main',
            x0: 0.1,
            y0: 0.1,
            x1: 0.5,
            y1: 0.5,
          },
          body: 'Should fail checksum guard',
        },
        fixture.db,
      ),
    ).rejects.toMatchObject({
      name: 'ScienceReviewBoardError',
      code: 'checksum_mismatch',
    });

    // Add all 4 anchor kinds (rect, ellipse, axis_range, peak) + test idempotency
    const anchors: ScienceAnnotationAnchor[] = [
      {
        kind: 'rect',
        panelId: 'main',
        x0: 0.41,
        y0: 0.16,
        x1: 0.55,
        y1: 0.88,
        axisBounds: { xMin: 46.8, xMax: 48.4, yMin: 0, yMax: 1000 },
      },
      { kind: 'ellipse', panelId: 'main', cx: 0.3, cy: 0.4, rx: 0.08, ry: 0.1 },
      {
        kind: 'axis_range',
        panelId: 'residual',
        xWindow: [46.8, 48.4],
        unit: '2theta_deg',
        peakId: 'si-220',
      },
      {
        kind: 'peak',
        spectrumId: 'xrd-main',
        position: 47.3,
        unit: '2theta_deg',
        peakId: 'si-220',
      },
    ];

    const createdIds: string[] = [];
    const fixedRectId = randomUUID().toLowerCase();
    for (let i = 0; i < anchors.length; i += 1) {
      const saved = await addScienceBundleAnnotation(
        labA.context,
        empA.employeeInstanceId,
        v1.versionId,
        {
          workspaceId: labA.workspaceId,
          checksum: v1.checksum,
          anchor: anchors[i]!,
          body: `Revision comment #${i + 1}`,
          axisLabel: '2θ = 46.8°–48.4°',
          ...(i === 0 ? { annotationId: fixedRectId } : {}),
        },
        fixture.db,
      );
      expect(saved.idempotentReplay).toBe(false);
      createdIds.push(saved.annotation.id);
    }

    // Exact idempotent replay with same annotationId + payload succeeds
    const replayed = await addScienceBundleAnnotation(
      labA.context,
      empA.employeeInstanceId,
      v1.versionId,
      {
        workspaceId: labA.workspaceId,
        checksum: v1.checksum,
        anchor: anchors[0]!,
        body: 'Revision comment #1',
        axisLabel: '2θ = 46.8°–48.4°',
        annotationId: fixedRectId,
      },
      fixture.db,
    );
    expect(replayed.idempotentReplay).toBe(true);
    expect(replayed.annotation.id).toBe(fixedRectId);

    const priorProfile = process.env.ALLRICE_DEPLOYMENT_PROFILE;
    const priorCaps = process.env.ALLRICE_INSTALLATION_CAPABILITIES;
    vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', 'onprem');
    vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', 'cloudMcp');
    try {
      const scope = {
        workspaceId: labA.workspaceId,
        employeeInstanceId: empA.employeeInstanceId,
      };
      const blocked = { code: 'pack_not_enabled' };
      await expect(
        listScienceBundles(
          labA.context,
          empA.employeeInstanceId,
          {
            workspaceId: labA.workspaceId,
            threadId: empA.threadId,
          },
          fixture.db,
        ),
      ).rejects.toMatchObject(blocked);
      await expect(
        readScienceBundleSeries(
          labA.context,
          empA.employeeInstanceId,
          seriesId,
          { workspaceId: labA.workspaceId, versionId: v1.versionId },
          fixture.db,
        ),
      ).rejects.toMatchObject(blocked);
      await expect(
        reauthorizeScienceBoard(
          labA.context,
          scope,
          new AbortController().signal,
          fixture.db,
        ),
      ).rejects.toMatchObject(blocked);
      const annotationId = randomUUID();
      await expect(
        addScienceBundleAnnotation(
          labA.context,
          empA.employeeInstanceId,
          v1.versionId,
          {
            workspaceId: labA.workspaceId,
            checksum: v1.checksum,
            anchor: anchors[0]!,
            body: 'Disallowed while the installation omits the pack',
            annotationId,
          },
          fixture.db,
        ),
      ).rejects.toMatchObject(blocked);
      expect(
        await fixture.db`select id from allrice_artifact_feedback where id=${annotationId}`,
      ).toEqual([]);
    } finally {
      vi.stubEnv('ALLRICE_INSTALLATION_CAPABILITIES', priorCaps);
      vi.stubEnv('ALLRICE_DEPLOYMENT_PROFILE', priorProfile);
    }

    // Empty axisLabel: "" normalizes to undefined and replays idempotently without 409 conflict (P2-4)
    const emptyAxisAnnotId = randomUUID().toLowerCase();
    const savedEmptyAxis = await addScienceBundleAnnotation(
      labA.context,
      empA.employeeInstanceId,
      v1.versionId,
      {
        workspaceId: labA.workspaceId,
        checksum: v1.checksum,
        anchor: anchors[1]!,
        body: 'Empty axisLabel replay check',
        axisLabel: '   ',
        annotationId: emptyAxisAnnotId,
      },
      fixture.db,
    );
    expect(savedEmptyAxis.idempotentReplay).toBe(false);
    expect(savedEmptyAxis.annotation.axisLabel).toBeNull();
    const replayedEmptyAxis = await addScienceBundleAnnotation(
      labA.context,
      empA.employeeInstanceId,
      v1.versionId,
      {
        workspaceId: labA.workspaceId,
        checksum: v1.checksum,
        anchor: anchors[1]!,
        body: 'Empty axisLabel replay check',
        axisLabel: '',
        annotationId: emptyAxisAnnotId,
      },
      fixture.db,
    );
    expect(replayedEmptyAxis.idempotentReplay).toBe(true);
    expect(replayedEmptyAxis.annotation.id).toBe(emptyAxisAnnotId);

    // Same annotationId with mutated body rejected with annotation_conflict
    await expect(
      addScienceBundleAnnotation(
        labA.context,
        empA.employeeInstanceId,
        v1.versionId,
        {
          workspaceId: labA.workspaceId,
          checksum: v1.checksum,
          anchor: anchors[0]!,
          body: 'Mutated conflicting comment',
          annotationId: fixedRectId,
        },
        fixture.db,
      ),
    ).rejects.toMatchObject({
      name: 'ScienceReviewBoardError',
      code: 'annotation_conflict',
    });

    // Generate signed revision draft (read-only, <= 3 SQL, zero deliverable mutation)
    const counter = createCountingDatabase(fixture.db);
    counter.reset();
    const draft = await createScienceRevisionDraft(
      labA.context,
      empA.employeeInstanceId,
      v1.versionId,
      {
        workspaceId: labA.workspaceId,
        annotationIds: createdIds,
        extraNote: '请同时保留残差图例',
      },
      counter.db,
    );
    expect(counter.getCount()).toBeLessThanOrEqual(3);
    expect(draft.sourceVersion).toBe(1);
    expect(draft.targetVersion).toBe(2);
    expect(draft.draftDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(draft.draftText).toContain(
      '保留 v1 原文件。将使用新文件名的新版图谱 PNG',
    );
    expect(draft.draftText).toContain(
      '同目录的 manifest.json 一起作为顶层文件用一次 present 交付',
    );
    expect(draft.draftText).toContain('完整的 36 位 UUID');
    expect(draft.draftText).toContain(
      JSON.stringify({
        type: 'research-characterization-bundle',
        seriesId,
        parentVersionId: v1.versionId,
        replacesFeedbackIds: draft.annotationIds,
      }),
    );
    for (const id of createdIds)
      expect(draft.draftText).toContain(`[批注 ${id}]`);
    expect(draft.draftText).not.toContain(emptyAxisAnnotId);
    expect(draft.draftText).toContain('0.4100, 0.1600 -> 0.5500, 0.8800');
    expect(draft.draftText).toContain('47.3 2theta_deg');
    expect(draft.draftText).toContain('请同时保留残差图例');

    // Add immutable v2 (parent = v1) and mark first annotation addressed
    const v2 = await seedBundleVersion({
      organizationId: labA.organizationId,
      workspaceId: labA.workspaceId,
      ownerId: labA.user.id,
      threadId: empA.threadId,
      runId: empA.runId,
      seriesId,
      version: 2,
      parentVersionId: v1.versionId,
      fileName: 'xrd-rietveld-v2.png',
      manifestType: 'research-characterization-bundle',
      replacesFeedbackIds: [fixedRectId],
      withReceipt: true,
    });

    await expect(
      createScienceRevisionDraft(
        labA.context,
        empA.employeeInstanceId,
        v1.versionId,
        { workspaceId: labA.workspaceId, annotationIds: [fixedRectId] },
        fixture.db,
      ),
    ).rejects.toMatchObject({ code: 'invalid_annotation_state' });

    // Linking to self or older version rejected
    await expect(
      markScienceBundleAnnotationAddressed(
        labA.context,
        empA.employeeInstanceId,
        v1.versionId,
        {
          workspaceId: labA.workspaceId,
          annotationId: fixedRectId,
          resultVersionId: v1.versionId,
          resolution: 'Invalid self link',
        },
        fixture.db,
      ),
    ).rejects.toMatchObject({
      name: 'ScienceReviewBoardError',
      code: 'invalid_annotation_state',
    });

    const addressed = await markScienceBundleAnnotationAddressed(
      labA.context,
      empA.employeeInstanceId,
      v1.versionId,
      {
        workspaceId: labA.workspaceId,
        annotationId: fixedRectId,
        resultVersionId: v2.versionId,
        resolution: 'Confirmed Rwp improved in v2',
      },
      fixture.db,
    );
    expect(addressed.annotation.state).toBe('addressed');
    expect(addressed.annotation.resultVersionId).toBe(v2.versionId);

    // Cross-tenant isolation: Lab Beta cannot read Lab Alpha's employee or series
    await expect(
      listScienceBundles(
        labB.context,
        empA.employeeInstanceId,
        { workspaceId: labA.workspaceId },
        fixture.db,
      ),
    ).rejects.toBeInstanceOf(DataAccessError);
    await expect(
      readScienceBundleSeries(
        labB.context,
        empB.employeeInstanceId,
        seriesId,
        { workspaceId: labB.workspaceId },
        fixture.db,
      ),
    ).rejects.toMatchObject({
      name: 'ScienceReviewBoardError',
      code: 'pack_not_enabled',
    });

    // Single-employee opt-out immediately revokes board read & write (S1)
    await setMeIndustryPackEmployees(
      labA.context,
      MATERIALS_SCIENCE_PACK_ID,
      {
        workspaceId: labA.workspaceId,
        employeeIds: [empA.employeeInstanceId],
        enabled: false,
      },
      fixture.db,
    );

    await expect(
      listScienceBundles(
        labA.context,
        empA.employeeInstanceId,
        { workspaceId: labA.workspaceId },
        fixture.db,
      ),
    ).rejects.toMatchObject({
      name: 'ScienceReviewBoardError',
      code: 'pack_not_enabled',
    });
    await expect(
      addScienceBundleAnnotation(
        labA.context,
        empA.employeeInstanceId,
        v1.versionId,
        {
          workspaceId: labA.workspaceId,
          checksum: v1.checksum,
          anchor: anchors[0]!,
          body: 'Blocked after opt-out',
        },
        fixture.db,
      ),
    ).rejects.toMatchObject({
      name: 'ScienceReviewBoardError',
      code: 'pack_not_enabled',
    });
  });

  it('handles deterministic two-connection concurrent duplicate annotation inserts without 23505 or deadlock (D4)', async () => {
    const member = await createPrincipal('Concurrency Lab', 'member');
    await setOrganizationIndustryPack(
      platformAdmin.context,
      member.organizationId,
      {
        packId: MATERIALS_SCIENCE_PACK_ID,
        enabled: true,
        memoryTierMiB: 4096,
        expectedRevision: 0,
        reason: 'Enable materials science pack for concurrency test',
      },
      undefined,
      fixture.db,
    );

    const { employeeInstanceId, threadId, runId } = await seedEmployeeAndThread(
      {
        organizationId: member.organizationId,
        workspaceId: member.workspaceId,
        ownerId: member.user.id,
      },
    );
    const seriesId = randomUUID();
    const v1 = await seedBundleVersion({
      organizationId: member.organizationId,
      workspaceId: member.workspaceId,
      ownerId: member.user.id,
      threadId,
      runId,
      seriesId,
      version: 1,
      fileName: 'concurrent-fig-v1.png',
      manifestType: 'research-figure-bundle',
      withReceipt: true,
    });

    // Deterministic barrier: hold tx1 right after INSERT before COMMIT while tx2 executes INSERT ON CONFLICT DO NOTHING
    const sharedId = randomUUID().toLowerCase();
    const anchor: ScienceAnnotationAnchor = {
      kind: 'rect',
      panelId: 'main',
      x0: 0.2,
      y0: 0.2,
      x1: 0.6,
      y1: 0.6,
    };

    let releaseTx1!: () => void;
    const tx1Gate = new Promise<void>((resolve) => {
      releaseTx1 = resolve;
    });
    let markTx1Inserted!: () => void;
    const tx1Inserted = new Promise<void>((resolve) => {
      markTx1Inserted = resolve;
    });

    let tx1Pid = 0;
    const tx1Promise = fixture.db.begin(async (tx) => {
      const [pidRow] = await tx<
        { pid: number }[]
      >`select pg_backend_pid() as pid`;
      tx1Pid = pidRow!.pid;
      await tx`
        insert into allrice_artifact_feedback (
          id, organization_id, workspace_id, actor_id, artifact_id, checksum,
          revision, comments, state, submitted_at
        )
        values (
          ${sharedId}, ${member.organizationId}, ${member.workspaceId}, ${member.user.id},
          ${v1.versionId}, ${v1.checksum}, 1,
          ${tx.json([
            {
              kind: 'science_annotation_v1',
              id: sharedId,
              anchor,
              body: 'Concurrent annotation',
              createdAt: new Date().toISOString(),
            },
          ])},
          'submitted', clock_timestamp()
        )`;
      markTx1Inserted();
      await tx1Gate;
    });

    await tx1Inserted;

    // Launch product addScienceBundleAnnotation with SAME annotationId while tx1 holds uncommitted row
    const tx2Promise = addScienceBundleAnnotation(
      member.context,
      employeeInstanceId,
      v1.versionId,
      {
        workspaceId: member.workspaceId,
        checksum: v1.checksum,
        anchor,
        body: 'Concurrent annotation',
        annotationId: sharedId,
      },
      fixture.db,
    );

    // Deterministically observe tx2 blocked on tx1's unique-index transaction lock via pg_blocking_pids
    let sawBlocked = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const blocked = await fixture.db<{ pid: number }[]>`
        select pid
        from pg_stat_activity
        where ${tx1Pid} = any(pg_blocking_pids(pid))`;
      if (blocked.length > 0) {
        sawBlocked = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(sawBlocked).toBe(true);
    releaseTx1();

    const [, tx2Result] = await Promise.all([tx1Promise, tx2Promise]);
    expect(tx2Result.idempotentReplay).toBe(true);
    expect(tx2Result.annotation.id).toBe(sharedId);
  });
  it('keeps warning and history cursors independent and locates only the complete request ID', async () => {
    const member = await createPrincipal('Receipt Pages Lab', 'member');
    const scope = {
      organizationId: member.organizationId,
      workspaceId: member.workspaceId,
      ownerId: member.user.id,
    };
    await enableReviewPack(scope.organizationId);
    const employee = await seedEmployeeAndThread(scope);
    const { db } = fixture;
    const oldRequest = 'dsh-delivery:' + 'a'.repeat(64) + ':' + 'f'.repeat(64);
    await db`
      insert into allrice_science_delivery_receipts
        (id, organization_id, workspace_id, owner_id, thread_id, run_id, request_id,
         pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
         output_tree_digest, citation_verdict, citation_summary, created_at)
      select gen_random_uuid(), ${scope.organizationId}, ${scope.workspaceId}, ${scope.ownerId},
        ${employee.threadId}, ${employee.runId}, case when n = 0 then ${oldRequest} else 'receipt-' || n end,
        ${MATERIALS_SCIENCE_PACK_ID}, ${MATERIALS_SCIENCE_PACK_VERSION}, 'research-figure-bundle',
        ${sha256Digest('candidate')}, ${sha256Digest('input')}, ${sha256Digest('output')},
        case when n <= 21 then 'warn' else 'blocked' end,
        ${db.json({
          items: [
            {
              doi: '10.1000/246',
              status: 'warn_unverified',
              title:
                '<jats:title>Cs&lt;sub&gt;2&lt;/sub&gt;AgBiBr<sub>6</sub> Fe<sup>3+</sup> &alpha; &#945; &#x3b2; <mml:math><mml:mi>x</mml:mi><mml:annotation>duplicate</mml:annotation></mml:math> x < y <script>hidden</script></jats:title>',
            },
          ],
        })},
        '2026-12-01T00:00:00Z'::timestamptz + n * interval '1 microsecond'
      from generate_series(0, 1521) n`;
    const options = {
      workspaceId: scope.workspaceId,
      threadId: employee.threadId,
    };
    const list = (query = {}) =>
      listScienceBundles(
        member.context,
        employee.employeeInstanceId,
        { ...options, ...query },
        db,
      );
    await db`analyze allrice_science_delivery_receipts`;
    const counter = createCountingDatabase(db);
    const warn = await list();
    expect(counter.getCount()).toBe(3);
    const draftQuery = counter.statements.find(
      ({ query }) =>
        query.includes('from allrice_science_delivery_receipts r\n') &&
        query.includes('as cursor_created_at'),
    )!;
    const plan = await db.unsafe(
      'explain (analyze, buffers, format json) ' + draftQuery.query,
      draftQuery.params as never[],
    );
    expect(JSON.stringify(plan)).toContain(
      'allrice_science_receipts_pending_page_idx',
    );
    console.info('Science draft pages EXPLAIN', JSON.stringify(plan));
    expect(warn.draftReceipts.map(({ requestId }) => requestId)).toEqual(
      Array.from({ length: 20 }, (_, i) => 'receipt-' + (21 - i)),
    );
    const older = await list({
      partition: 'warn',
      draftCursor: warn.nextDraftCursor,
    });
    expect(older.draftReceipts.map(({ requestId }) => requestId)).toEqual([
      'receipt-1',
      oldRequest,
    ]);
    expect(older.nextDraftCursor).toBeNull();
    expect(older.draftReceipts[1]?.citationSummary.items[0]?.title).toBe(
      'Cs₂AgBiBr₆ Fe³⁺ α α β x x < y',
    );
    const history = await list({ partition: 'blocked' });
    expect(history.draftReceipts).toHaveLength(20);
    expect(
      history.draftReceipts.every(
        ({ citationVerdict }) => citationVerdict === 'blocked',
      ),
    ).toBe(true);
    const next = await list({
      partition: 'blocked',
      draftCursor: history.nextDraftCursor,
    });
    expect(next.draftReceipts).toHaveLength(20);
    expect(
      next.draftReceipts.some(({ receiptId }) =>
        history.draftReceipts.some((r) => r.receiptId === receiptId),
      ),
    ).toBe(false);
    const exact = await list({ requestId: oldRequest });
    expect(exact.draftReceipts.map(({ requestId }) => requestId)).toEqual([
      oldRequest,
    ]);
    expect(exact.bundles).toEqual([]);
    expect(
      (await list({ requestId: oldRequest.slice(0, -1) })).draftReceipts,
    ).toEqual([]);
  });

  it('stages exact candidate bytes with four lock-free snapshots independently of file size and stops on revocation', async () => {
    const member = await createPrincipal('Candidate Bytes Lab', 'member');
    const scope = {
      organizationId: member.organizationId,
      workspaceId: member.workspaceId,
      ownerId: member.user.id,
    };
    await enableReviewPack(scope.organizationId);
    const employee = await seedEmployeeAndThread(scope);
    const { db } = fixture;
    const storage = runtimeFixtureStorage(db);
    const counter = createCountingDatabase(db);
    const signal = new AbortController().signal;
    const input = async (text: string) => {
      const objectId = randomUUID();
      const receiptId = randomUUID();
      const object: StorageObject = {
        ...scope,
        id: objectId,
        key: makeObjectKey({ ...scope, category: 'exports', objectId }),
        sizeBytes: Buffer.byteLength(text),
        checksum: sha256Digest(text),
        mediaType: 'text/markdown',
        immutable: true,
        deletedAt: null,
        retentionUntil: null,
      };
      await storage.put(object, new Blob([text]).stream());
      const prefix = 'dsh-delivery:' + 'a'.repeat(64) + ':';
      const requestId =
        prefix + createHash('sha256').update(receiptId).digest('hex');
      await db`
        insert into allrice_storage_objects
          (id, organization_id, workspace_id, owner_id, category, object_key, media_type,
           size_bytes, checksum, visibility, immutable, state)
        values (${objectId}, ${scope.organizationId}, ${scope.workspaceId}, ${scope.ownerId},
          'exports', ${object.key}, 'text/markdown', ${object.sizeBytes}, ${object.checksum}, 'private', true, 'ready')`;
      await db`
        insert into allrice_science_delivery_receipts
          (id, organization_id, workspace_id, owner_id, thread_id, run_id, request_id,
           pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
           output_tree_digest, draft_object_id, citation_verdict, citation_summary)
        values (${receiptId}, ${scope.organizationId}, ${scope.workspaceId}, ${scope.ownerId},
          ${employee.threadId}, ${employee.runId}, ${requestId}, ${MATERIALS_SCIENCE_PACK_ID},
          ${MATERIALS_SCIENCE_PACK_VERSION}, 'research-report-delivery',
          ${object.checksum}, ${sha256Digest('input')}, ${sha256Digest('output')}, ${objectId}, 'warn',
          ${db.json({
            totalCitations: 1,
            verifiedCount: 0,
            warnCount: 1,
            blockedCount: 0,
            retractedCount: 0,
            fabricatedCount: 0,
            warningIds: ['warn-1'],
            entries: [],
            draftDelivery: {
              path: '/work/report.md',
              fileName: 'report.md',
              requestPrefix: prefix,
              executionId: randomUUID(),
              format: 'markdown',
              mediaType: object.mediaType,
              sizeBytes: object.sizeBytes,
            },
          })})`;
      return {
        requestId,
        value: {
          employeeInstanceId: employee.employeeInstanceId,
          threadId: employee.threadId,
          workspaceId: scope.workspaceId,
          receiptId,
          candidateDigest: object.checksum,
        },
      };
    };
    const small = '# 审阅\n';
    const large = small.repeat(90_000);
    const inputs = [await input(small), await input(large)];
    const open = (
      value = inputs[0]!.value,
      source: Pick<typeof storage, 'get'> = storage,
      context = member.context,
    ) => openScienceDraftPreview(context, value, source, signal, db);
    const stage = async (preview: Awaited<ReturnType<typeof open>>) => {
      const reader = getPrivateFileStagingReader(await preview.open());
      expect(reader.verifiesAtEof).toBe(true);
      const chunks: Uint8Array[] = [];
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) return Buffer.concat(chunks);
          chunks.push(next.value);
        }
      } finally {
        reader.releaseLock();
      }
    };

    for (const [index, text] of [small, large].entries()) {
      const { value } = inputs[index]!;
      counter.reset();
      const started = performance.now();
      const preview = await open(value, {
        get: (object) => {
          expect(counter.statements.at(-1)?.query).toBe('commit');
          return storage.get(object);
        },
      });
      expect(await stage(preview)).toEqual(Buffer.from(text));
      await preview.reauthorize(signal);
      expect(counter.getCount()).toBe(4);
      const statements = counter.statements.map(({ query }) => query);
      expect(statements).toHaveLength(12);
      for (let i = 0; i < statements.length; i += 3) {
        const snapshot = counter.statements.slice(i, i + 3);
        expect(new Set(snapshot.map(({ connection }) => connection)).size).toBe(
          1,
        );
        expect(statements[i]).toMatch(
          /^begin isolation level repeatable read read only/i,
        );
        expect(statements[i + 1]).not.toMatch(
          /\bfor\s+(?:(?:no\s+key\s+)?update|(?:key\s+)?share)\b|pg_advisory/i,
        );
        expect(statements[i + 2]).toBe('commit');
      }
      console.info('Science preview PG budget', {
        bytes: preview.sizeBytes,
        queries: counter.getCount(),
        elapsedMs: Math.round(performance.now() - started),
      });
    }

    const { requestId, value } = inputs[0]!;
    const noTouch = { get: vi.fn(storage.get.bind(storage)) };
    await expect(
      open({ ...value, candidateDigest: sha256Digest('wrong') }, noTouch),
    ).rejects.toMatchObject({ code: 'bundle_not_found' });
    await expect(
      open({ ...value, threadId: randomUUID() }, noTouch),
    ).rejects.toMatchObject({ code: 'bundle_not_found' });
    const [org] = await db<{ slug: string }[]>`
      select slug from allrice_organizations where id = ${scope.organizationId}`;
    const colleague = await ensureBootstrapPortalPrincipal(
      {
        organizationSlug: org!.slug,
        organizationName: 'Candidate Bytes Lab',
        workspaceSlug: 'default',
        workspaceName: 'Default Workspace',
        email: 'candidate-' + randomUUID() + '@example.test',
        displayName: 'Colleague',
        role: 'admin',
      },
      db,
    );
    const colleagueLogin = await createSession(colleague.user.id);
    const colleagueContext = await authenticateSession(colleagueLogin.token, {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
    });
    expect(colleagueContext).not.toBeNull();
    await expect(open(value, noTouch, colleagueContext!)).rejects.toMatchObject(
      { code: 'not_found' },
    );
    const outsider = await createPrincipal('Outside Preview Tenant', 'admin');
    await expect(open(value, noTouch, outsider.context)).rejects.toBeInstanceOf(
      DataAccessError,
    );
    expect(noTouch.get).not.toHaveBeenCalled();
    await expect(
      findDEntryNativeDelivery(
        member.context,
        value,
        ...(requestId.split(':').slice(1) as [string, string]),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });

    const corrupt = await open(value, {
      get: async () =>
        new Blob([Buffer.alloc(Buffer.byteLength(small), 0x61)]).stream(),
    });
    await expect(stage(corrupt)).rejects.toMatchObject({
      code: 'bundle_not_found',
    });

    const role = (
      role: 'member' | 'viewer',
    ) => db`update allrice_memberships set role = ${role}
      where organization_id = ${scope.organizationId} and user_id = ${scope.ownerId}`;
    try {
      await expect(
        open(value, {
          get: async (object) => {
            const stream = await storage.get(object);
            await role('viewer');
            return stream;
          },
        }),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      await expect(open(value, noTouch)).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await role('member');
      const beforeEof = await open(value, {
        get: async () =>
          new ReadableStream<Uint8Array>(
            {
              start(controller) {
                controller.enqueue(Buffer.from(small));
              },
              async pull(controller) {
                await role('viewer');
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
      });
      await expect(stage(beforeEof)).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await role('member');
      const staged = await open(value);
      await stage(staged);
      await db`insert into allrice_settings (scope_type, key, value)
        values ('system', ${dEntryReleasePolicyKey}, ${db.json({ revision: 'closed', defaultGeneration: '3.x', selections: [] })})`;
      await expect(staged.reauthorize(signal)).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      await expect(open(value, noTouch)).rejects.toMatchObject({
        code: 'authorization_denied',
      });
    } finally {
      await role('member');
      await db`delete from allrice_settings where scope_type='system' and key=${dEntryReleasePolicyKey}`;
    }
    expect(noTouch.get).not.toHaveBeenCalled();
  }, 30_000);
});
