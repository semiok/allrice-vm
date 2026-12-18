import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  MATERIALS_SCIENCE_PACK_ID,
  MATERIALS_SCIENCE_PACK_VERSION,
  makeObjectKey,
  scienceReviewPackDisabledHeader,
  type ScienceCitationRecheckEntry,
} from '@allrice/contracts';
import type {
  Browser,
  Page,
} from '../../../worker/node_modules/playwright-core/index.js';
import { deferred } from '../../../worker/src/d-entry/native-entry.fixture.js';
import { createScienceCitationRecheckHttp } from '../../../worker/src/science/board-citation-recheck.js';
import {
  CROSSREF_ORIGIN,
  createCitationL1Verifier,
  createInMemoryRetractionWatchReader,
} from '../../../worker/src/science/citation-l1-verifier.js';
import * as client from '../../../../packages/database/src/core/client.ts';
import {
  readDEntryNativeDeliveryBatch,
  resolveDEntryNativeDelivery,
} from '../../../../packages/database/src/d-entry-native-delivery.ts';
import {
  bindDEntryAccountHttpPublication,
  DEntryAccountPublicationSourceDenied,
  publishDEntryAccountOutput,
} from '../../../../packages/database/src/d-entry-account-publication.ts';
import { createEmployeeInstance } from '../../../../packages/database/src/employees/employee-instances.ts';
import {
  authenticateSession,
  createSession,
  ensureBootstrapPortalPrincipal,
} from '../../../../packages/database/src/identity.ts';
import {
  createRuntimeFixtureDatabase,
  runtimeFixtureStorage,
} from '../../../../packages/database/src/runtime.fixture.ts';
import {
  listMeIndustryPacks,
  setMeIndustryPackEmployees,
  setOrganizationIndustryPack,
} from '../../../../packages/database/src/science-pack.ts';
import { reauthorizeScienceBoard } from '../../../../packages/database/src/science-review-board.ts';
import { ScienceReviewBoardError } from '../../../../packages/database/src/science-review-board-error.ts';
import { createEmployeePanelsHandlers } from '../../lib/d-entry/employee-panels-http';
import { employeePanelsDependencies } from '../../lib/d-entry/employee-panels-context';
import { createScienceReviewBoardHandlers } from '../../lib/d-entry/science-review-board-http';
import { handleDEntryBrowserHttp } from '../../server.mjs';

const ports = vi.hoisted(() => ({ context: vi.fn(), storage: vi.fn() }));
vi.mock('../../lib/storage/runtime', () => ({
  getStorageAdapter: ports.storage,
}));
vi.mock('../../lib/identity/session', () => ({
  getRequestContext: ports.context,
  bindRequestContext: (request: Request) => () => ports.context(request),
}));

const integration =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' &&
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

function sha256Digest(text: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

function grayscalePng(width: number, height = width, panels = false) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  const chunk = (type: string, data: Buffer) => {
    const bytes = Buffer.alloc(12 + data.length);
    bytes.writeUInt32BE(data.length);
    bytes.write(type, 4, 'ascii');
    data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const pixels = Buffer.alloc((width + 1) * height);
  if (panels) {
    const rows = width + 1;
    for (let y = 0; y < height; y++)
      pixels.fill(248, y * rows + 1, (y + 1) * rows);
    for (const pane of [0, 1]) {
      const left = Math.floor(width * (0.07 + pane * 0.5));
      const span = Math.floor(width * 0.36);
      const bottom = Math.floor(height * 0.83);
      for (let y = Math.floor(height * 0.16); y <= bottom; y++)
        pixels.fill(60, y * rows + left, y * rows + left + 12);
      for (let x = 0; x < span; x++) {
        const wave = Math.sin((x / span) * (pane + 2) * Math.PI);
        const y = Math.floor(height * (0.62 + wave * 0.12 - (x / span) * 0.24));
        for (let dy = 0; dy < 12; dy++) pixels[(y + dy) * rows + left + x] = 85;
        for (let dy = 0; dy < 8; dy++)
          pixels[(bottom - dy) * rows + left + x] = 60;
      }
    }
  }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

integration(
  '4.2.5 PR-2B Science Review Board full-stack Chromium + PostgreSQL E2E',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let browser: Browser;
    let server: Server;
    const workerLifetime = new AbortController();
    const declaredDoi = '10.1000/original-declaration';
    const retainedDoi = '10.1000/retained-without-declaration';
    let origin: string;
    let dshCss = '';
    const failures: string[] = [];

    let platformAdmin: Awaited<ReturnType<typeof createPrincipal>>;
    let memberUser: Awaited<ReturnType<typeof createPrincipal>>;
    let empEnabled: { id: string; name: string };
    let empOptedOut: { id: string; name: string };
    let threadId = '';
    const candidatePath = '/work/NaCl_XRD.png';
    const formalPath = '/work/science-preview.png';
    const reportPath = '/work/NaCl_XRD_计算报告.docx';
    const ordinaryPath = '/work/ordinary-report.md';
    const ordinaryBytes = Buffer.from('# 普通工作交付');
    let runId: string;
    const candidateId = randomUUID();
    let rasterObjectId: string;
    let rasterVersionId: string;
    let rasterReceiptId: string;
    let figureV1Id: string;
    const rasterSeriesId = randomUUID();
    const figSeries = randomUUID();
    const reportStep = randomUUID();
    const unlinkedReportPath = '/work/unlinked-report.docx';
    const wordType =
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    let structuredRasterObjectId: string;
    const candidateBytes = grayscalePng(12, 8);
    const highResolutionBytes = grayscalePng(6400, 3440, true);
    const requestFor = (path: string) =>
      `dsh-delivery:${sha256Digest(JSON.stringify(['science-pane', path])).slice(7)}:` +
      sha256Digest(JSON.stringify([1, 3, 'present-2', 0])).slice(7);

    const screenshotDir =
      process.env.ALLRICE_SCIENCE_BOARD_SCREENSHOT_DIR?.trim();

    async function createPrincipal(
      displayName: string,
      role: 'admin' | 'member',
      options?: { platformOrg?: boolean },
    ) {
      const slug = `sci-rb-${randomUUID().slice(0, 8)}`;
      const p = await ensureBootstrapPortalPrincipal(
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
          where id = ${p.organizationId}`;
      }
      const session = await createSession(p.user.id);
      const context = await authenticateSession(session.token, {
        organizationId: p.organizationId,
        workspaceId: p.workspaceId,
      });
      if (!context) throw new Error('Failed to authenticate E2E session');
      return { ...p, session, context };
    }

    async function setTheme(page: Page, theme: 'light' | 'dark') {
      await page.evaluate((mode) => {
        document.documentElement.dataset.theme = mode;
        if (mode === 'dark') {
          document.body.setAttribute('data-ds-dark-theme', '');
          document.body.style.colorScheme = 'dark';
        } else {
          document.body.removeAttribute('data-ds-dark-theme');
          document.body.style.colorScheme = 'light';
        }
      }, theme);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        );
      });
    }

    async function assertNoOverflowAndCapture(
      page: Page,
      options: {
        width: number;
        height: number;
        theme: 'light' | 'dark';
        fileName: string;
      },
    ) {
      await page.setViewportSize({
        width: options.width,
        height: options.height,
      });
      await setTheme(page, options.theme);
      const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
      if (screenshotDir) {
        await mkdir(screenshotDir, { recursive: true });
        await page.screenshot({
          path: join(screenshotDir, options.fileName),
          fullPage: false,
        });
      }
    }

    async function seedVersion(input: {
      seriesId: string;
      version: number;
      parentVersionId?: string | null;
      runId: string;
      fileName: string;
      title: string;
      changeSummary?: string | null;
      manifestType:
        | 'research-figure-bundle'
        | 'research-computation-bundle'
        | 'research-characterization-bundle';
      preview: Record<string, unknown>;
      mediaType?: 'image/png' | 'text/markdown' | typeof wordType;
      bytes?: Buffer;
      requestId?: string;
      stepId?: string;
      reviewVersionId?: string;
      visual?: boolean;
      createdAt: string;
      receipt?: {
        verdict: 'pass' | 'warn' | 'blocked' | 'not_applicable';
        summary: Record<string, unknown>;
      };
    }) {
      const db = fixture.db;
      const versionId = randomUUID();
      const objectId = randomUUID();
      const checksum = sha256Digest(
        input.bytes ?? `${versionId}:${input.fileName}`,
      );
      const mediaType = input.mediaType ?? 'application/json';
      const format =
        mediaType === 'image/png'
          ? 'png'
          : mediaType === 'text/markdown'
            ? 'markdown'
            : mediaType === wordType
              ? 'docx'
              : 'json';
      const object = {
        id: objectId,
        organizationId: memberUser.organizationId,
        workspaceId: memberUser.workspaceId,
        ownerId: memberUser.user.id,
        key: makeObjectKey({
          organizationId: memberUser.organizationId,
          workspaceId: memberUser.workspaceId,
          ownerId: memberUser.user.id,
          category: 'exports',
          objectId,
        }),
        checksum,
        mediaType,
        sizeBytes: input.bytes?.byteLength ?? 1024,
        retentionUntil: null,
        deletedAt: null,
        immutable: true,
      };
      if (input.bytes)
        await runtimeFixtureStorage(db).put(
          object,
          new Blob([new Uint8Array(input.bytes)]).stream(),
        );
      await db`
        insert into allrice_storage_objects
          (id, organization_id, workspace_id, owner_id, category, object_key, media_type,
           size_bytes, checksum, visibility, immutable, state, created_at)
        values
          (${objectId}, ${memberUser.organizationId}, ${memberUser.workspaceId},
           ${memberUser.user.id}, 'exports', ${object.key}, ${object.mediaType},
           ${object.sizeBytes}, ${checksum}, 'private', true, 'ready', ${input.createdAt})`;

      await db`
        insert into allrice_deliverable_versions
          (id, organization_id, workspace_id, owner_id, object_id, series_id, version,
           parent_version_id, session_id, file_name, format, change_summary, created_at)
        values
          (${versionId}, ${memberUser.organizationId}, ${memberUser.workspaceId},
           ${memberUser.user.id}, ${objectId}, ${input.seriesId}, ${input.version},
           ${input.parentVersionId ?? null}, ${threadId}, ${input.fileName}, ${format},
           ${input.changeSummary ?? null}, ${input.createdAt})`;

      const provenance = {
        stepId: input.stepId,
        scienceBundle: {
          reviewVersionId: input.reviewVersionId,
          manifestType: input.manifestType,
          title: input.title,
          preview: input.preview,
          visual: input.visual ?? true,
        },
      };
      await db`
        insert into allrice_workbench_artifacts
          (version_id, organization_id, workspace_id, owner_id, run_id, kind,
           provenance, request_id, request_digest, created_at)
        values
          (${versionId}, ${memberUser.organizationId}, ${memberUser.workspaceId},
           ${memberUser.user.id}, ${input.runId}, 'file', ${db.json(provenance as never)},
           ${input.requestId ?? `req-${versionId}`}, ${sha256Digest(`req-${versionId}`)}, ${input.createdAt})`;

      const receiptId = input.receipt ? randomUUID() : undefined;
      if (input.receipt && receiptId) {
        await db`
          insert into allrice_science_delivery_receipts
            (id, organization_id, workspace_id, owner_id, thread_id, run_id, request_id,
             pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
             output_tree_digest, deliverable_version_id, draft_object_id, citation_verdict,
             citation_summary, env_lock, created_at)
          values
            (${receiptId}, ${memberUser.organizationId}, ${memberUser.workspaceId},
             ${memberUser.user.id}, ${threadId}, ${input.runId}, ${`rcpt-${versionId}`},
             ${MATERIALS_SCIENCE_PACK_ID}, ${MATERIALS_SCIENCE_PACK_VERSION},
             ${input.manifestType}, ${checksum},
             ${sha256Digest(`in-${versionId}`)}, ${sha256Digest(`out-${versionId}`)},
             ${versionId}, null, ${input.receipt.verdict},
             ${db.json(input.receipt.summary as never)}, ${db.json({ env: 'materials-phase1-native' } as never)},
             ${input.createdAt})`;
      }
      return { versionId, objectId, checksum, receiptId };
    }

    async function seedPngCandidate(input: {
      threadId: string;
      runId: string;
      receiptId: string;
      path: string;
      requestId: string;
      bytes: Uint8Array;
      createdAt: string;
    }) {
      const objectId = randomUUID();
      const object = {
        id: objectId,
        organizationId: memberUser.organizationId,
        workspaceId: memberUser.workspaceId,
        ownerId: memberUser.user.id,
        key: makeObjectKey({
          organizationId: memberUser.organizationId,
          workspaceId: memberUser.workspaceId,
          ownerId: memberUser.user.id,
          category: 'exports',
          objectId,
        }),
        checksum: sha256Digest(input.bytes),
        mediaType: 'image/png',
        sizeBytes: input.bytes.length,
        retentionUntil: null,
        deletedAt: null,
        immutable: true,
      };
      await runtimeFixtureStorage(fixture.db).put(
        object,
        new Blob([new Uint8Array(input.bytes)]).stream(),
      );
      await fixture.db`
        insert into allrice_storage_objects
          (id, organization_id, workspace_id, owner_id, category, object_key, media_type,
           size_bytes, checksum, visibility, immutable, state)
        values (${objectId}, ${object.organizationId}, ${object.workspaceId}, ${object.ownerId},
          'exports', ${object.key}, ${object.mediaType}, ${object.sizeBytes}, ${object.checksum}, 'private', true, 'ready')`;
      await fixture.db`
        insert into allrice_science_delivery_receipts
          (id, organization_id, workspace_id, owner_id, thread_id, run_id, request_id,
           pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
           output_tree_digest, draft_object_id, citation_verdict, citation_summary, created_at)
        values (${input.receiptId}, ${object.organizationId}, ${object.workspaceId}, ${object.ownerId},
          ${input.threadId}, ${input.runId}, ${input.requestId}, ${MATERIALS_SCIENCE_PACK_ID},
          ${MATERIALS_SCIENCE_PACK_VERSION}, 'research-figure-bundle', ${object.checksum},
          ${sha256Digest('in')}, ${sha256Digest('out')}, ${objectId}, 'warn',
          ${fixture.db.json({
            totalCitations: 1,
            verifiedCount: 0,
            warnCount: 1,
            blockedCount: 0,
            retractedCount: 0,
            fabricatedCount: 0,
            warningIds: ['warn-candidate'],
            entries: [
              {
                id: 'legacy-warn',
                doi: '10.1038/example-legacy',
                status: 'warn_unverified',
                reasons: ['crossref_timeout'],
                sources: { crossref: 'timeout' },
              },
            ],
            draftDelivery: {
              path: input.path,
              fileName: input.path.split('/').at(-1)!,
              requestPrefix: input.requestId.slice(0, -64),
              executionId: randomUUID(),
              format: 'png',
              mediaType: object.mediaType,
              sizeBytes: object.sizeBytes,
            },
          })}, ${input.createdAt})`;
    }

    beforeAll(async () => {
      fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
      ports.storage.mockReturnValue(runtimeFixtureStorage(fixture.db));
      vi.spyOn(client, 'getDatabase').mockReturnValue(fixture.db);

      platformAdmin = await createPrincipal('Platform Control Plane', 'admin', {
        platformOrg: true,
      });
      memberUser = await createPrincipal('Alpha Materials Lab', 'member');
      vi.stubEnv('ALLRICE_PLATFORM_ADMIN_EMAILS', platformAdmin.user.email);

      const empA = await createEmployeeInstance(memberUser.context, {
        expectedOwnerId: memberUser.user.id,
        workspaceId: memberUser.workspaceId,
        requestId: randomUUID(),
        profile: { name: '材料计算助手 A' },
      });
      const empB = await createEmployeeInstance(memberUser.context, {
        expectedOwnerId: memberUser.user.id,
        workspaceId: memberUser.workspaceId,
        requestId: randomUUID(),
        profile: { name: '普通客服助手 B（停用科研包）' },
      });
      empEnabled = { id: empA.id, name: '材料计算助手 A' };
      empOptedOut = { id: empB.id, name: '普通客服助手 B（停用科研包）' };

      await setOrganizationIndustryPack(
        platformAdmin.context,
        memberUser.organizationId,
        {
          packId: MATERIALS_SCIENCE_PACK_ID,
          enabled: true,
          memoryTierMiB: 4096,
          expectedRevision: 0,
          reason: 'Enable materials science pack for PR-2B Chromium E2E',
        },
      );
      await setMeIndustryPackEmployees(
        memberUser.context,
        MATERIALS_SCIENCE_PACK_ID,
        {
          workspaceId: memberUser.workspaceId,
          employeeIds: [empOptedOut.id],
          enabled: false,
        },
      );

      // Seed chat session + run + 3 bundle types (Figure v1/v2, Computation non-converged, Characterization XRD) + 1 blocked draft receipt.
      threadId = randomUUID();
      runId = randomUUID();
      const [assignRow] = await fixture.db<{ employee_version_id: string }[]>`
        select employee_version_id
        from allrice_employee_assignments
        where id = ${empEnabled.id}`;
      if (!assignRow) {
        throw new Error('Missing employee assignment row for empEnabled');
      }
      await fixture.db`
        insert into allrice_chat_sessions
          (id, organization_id, workspace_id, owner_id, title, visibility,
           employee_assignment_id, employee_version_id, employee_instance_id, execution_generation)
        values
          (${threadId}, ${memberUser.organizationId}, ${memberUser.workspaceId},
           ${memberUser.user.id}, 'PR-2B 科研评审板实测会话', 'private',
           ${empEnabled.id}, ${assignRow.employee_version_id}, ${empEnabled.id}, '4.0')`;
      await fixture.db`
        insert into allrice_runs (id, organization_id, workspace_id, owner_id, state)
        values (${runId}, ${memberUser.organizationId}, ${memberUser.workspaceId},
                ${memberUser.user.id}, 'succeeded')`;

      const preset = `allrice-employee-${empEnabled.id}-r1-${assignRow.employee_version_id}`;
      const vmId = randomUUID();
      await fixture.db`insert into allrice_d_entry_employee_presets
        (id, organization_id, workspace_id, person_id, employee_instance_id,
         employee_revision, employee_version_id, instructions)
        values (${preset}, ${memberUser.organizationId}, ${memberUser.workspaceId}, ${memberUser.user.id},
        ${empEnabled.id}, 1, ${assignRow.employee_version_id}, 'Test employee')`;
      await fixture.db`insert into person_virtual_machines
        (person_id, vm_id, organization_id, phase, disk_tier, disk_retained, native_created, instance_id, lease_epoch, egress_receipt)
        values (${memberUser.user.id}, ${vmId}, ${memberUser.organizationId}, 'running', 'warm',
          true, true, ${randomUUID()}, 1, '{}')`;
      await fixture.db`insert into allrice_d_entry_employee_root_claims
        (thread_id, operation_id, vm_id, native_workspace_id, preset_id)
        values (${threadId}, ${randomUUID()}, ${vmId}, 'test-native-workspace', ${preset})`;
      await fixture.db`insert into allrice_d_entry_employee_sessions
        (vm_id, native_session_id, organization_id, workspace_id, person_id,
         employee_instance_id, thread_id, native_workspace_id, cwd, preset_id)
        values (${vmId}, 'science-pane', ${memberUser.organizationId}, ${memberUser.workspaceId},
         ${memberUser.user.id}, ${empEnabled.id}, ${threadId}, 'test-native-workspace',
         ${'/work/employees/' + empEnabled.id}, ${preset})`;

      // 1) Research Figure Bundle (v1 & v2 with identical axes so overlay compare is unlocked!)
      const figV1 = await seedVersion({
        seriesId: figSeries,
        version: 1,
        runId,
        fileName: 'lifepo4_rate_v1.png',
        title: 'LiFePO4 倍率充放电曲线',
        manifestType: 'research-figure-bundle',
        mediaType: 'image/png',
        bytes: grayscalePng(32, 18),
        createdAt: '2026-12-11T08:00:00.000Z',
        preview: {
          panelId: 'fig-rate-main',
          axes: {
            xLabel: 'Specific Capacity',
            yLabel: 'Voltage',
            xUnit: 'mAh/g',
            yUnit: 'V',
            xMin: 0,
            xMax: 170,
            yMin: 2.5,
            yMax: 4.1,
          },
          figure: {
            sourceCsv: 'lifepo4_01c_1c_v1.csv',
            sourceCsvSha256: sha256Digest('csv-v1'),
            renderScript: 'render_rate_plot.py',
            dpi: 600,
            numericCheck: {
              status: 'pass',
              summary: '库仑效率 99.4%，误差棒 3σ 校验通过',
            },
            curves: [
              {
                id: 'c-01',
                label: '0.1C 放电',
                points: [
                  { x: 0, y: 3.92, err: 0.04 },
                  { x: 40, y: 3.43, err: 0.03 },
                  { x: 80, y: 3.41, err: 0.03 },
                  { x: 120, y: 3.38, err: 0.04 },
                  { x: 158, y: 2.75, err: 0.06 },
                ],
              },
              {
                id: 'c-10',
                label: '1.0C 放电',
                points: [
                  { x: 0, y: 3.85, err: 0.05 },
                  { x: 40, y: 3.31, err: 0.04 },
                  { x: 80, y: 3.26, err: 0.04 },
                  { x: 120, y: 3.12, err: 0.05 },
                  { x: 142, y: 2.65, err: 0.07 },
                ],
              },
            ],
          },
        },
        receipt: {
          verdict: 'pass',
          summary: {
            total: 2,
            verified: 2,
            warn: 0,
            blocked: 0,
            items: [
              {
                doi: '10.1038/nmat1000',
                title: 'Olivine LiFePO4 cathode rate kinetics',
                verdict: 'verified',
                source: 'Crossref',
              },
              {
                doi: '10.1021/cm0504998',
                title: 'Carbon-coated LiFePO4 nanoscale transport',
                verdict: 'verified',
                source: 'OpenAlex',
              },
            ],
          },
        },
      });
      figureV1Id = figV1.versionId;

      await seedVersion({
        seriesId: figSeries,
        version: 2,
        parentVersionId: figV1.versionId,
        runId,
        fileName: 'lifepo4_rate_v2.json',
        title: 'LiFePO4 倍率充放电曲线',
        changeSummary: '补齐 0.5C 曲线并缩小末端误差棒',
        manifestType: 'research-figure-bundle',
        createdAt: '2026-12-11T09:00:00.000Z',
        preview: {
          panelId: 'fig-rate-main',
          axes: {
            xLabel: 'Specific Capacity',
            yLabel: 'Voltage',
            xUnit: 'mAh/g',
            yUnit: 'V',
            xMin: 0,
            xMax: 170,
            yMin: 2.5,
            yMax: 4.1,
          },
          figure: {
            sourceCsv: 'lifepo4_01c_1c_v2.csv',
            sourceCsvSha256: sha256Digest('csv-v2'),
            renderScript: 'render_rate_plot.py',
            dpi: 600,
            numericCheck: {
              status: 'pass',
              summary: '全倍率曲线数值校验通过（含 0.5C）',
            },
            curves: [
              {
                id: 'c-01',
                label: '0.1C 放电',
                points: [
                  { x: 0, y: 3.94, err: 0.02 },
                  { x: 40, y: 3.44, err: 0.02 },
                  { x: 80, y: 3.42, err: 0.02 },
                  { x: 120, y: 3.39, err: 0.02 },
                  { x: 162, y: 2.82, err: 0.03 },
                ],
              },
              {
                id: 'c-05',
                label: '0.5C 放电',
                points: [
                  { x: 0, y: 3.89, err: 0.03 },
                  { x: 40, y: 3.37, err: 0.02 },
                  { x: 80, y: 3.34, err: 0.02 },
                  { x: 120, y: 3.25, err: 0.03 },
                  { x: 151, y: 2.71, err: 0.04 },
                ],
              },
            ],
          },
        },
        receipt: {
          verdict: 'warn',
          summary: {
            total: 2,
            verified: 1,
            warn: 1,
            blocked: 0,
            warningIds: ['warn-preprint-1'],
            items: [
              {
                doi: '10.1038/nmat1000',
                title: 'Olivine LiFePO4 cathode rate kinetics',
                verdict: 'verified',
                source: 'Crossref',
              },
              {
                doi: '10.48550/arXiv.2601.00123',
                title: 'Preprint benchmark on fast-charging LFP',
                verdict: 'warn_unverified',
                source: 'Crossref (404)',
                warningId: 'warn-preprint-1',
                detail: 'crossref_rate_limited',
              },
            ],
          },
        },
      });

      // 2) Research Computation Bundle (non-converged warning + pw.in read-only script)
      const compSeries = randomUUID();
      await seedVersion({
        seriesId: compSeries,
        version: 1,
        runId,
        fileName: 'si_dft_scf_v1.json',
        title: 'Si 晶胞 QE SCF 收敛曲线',
        manifestType: 'research-computation-bundle',
        createdAt: '2026-12-11T08:30:00.000Z',
        receipt: {
          verdict: 'not_applicable',
          summary: {
            totalCitations: 0,
            verifiedCount: 0,
            blockedCount: 0,
            warnCount: 0,
            entries: [],
          },
        },
        preview: {
          panelId: 'comp-scf-main',
          axes: {
            xLabel: 'SCF Iteration',
            yLabel: 'log10(|ΔE|)',
            xUnit: 'step',
            yUnit: 'Ry',
            xMin: 1,
            xMax: 12,
            yMin: -8,
            yMax: 0,
          },
          computation: {
            solver: 'Quantum ESPRESSO pw.x 7.3',
            envVersion: 'materials-phase1-native@1.0.0',
            pseudopotential: 'Si.pbe-n-rrkjus_psl.1.0.0.UPF',
            pseudopotentialSha256: sha256Digest('Si.UPF'),
            memoryTierMiB: 4096,
            converged: false,
            stopReason: '达到最大迭代步数 (12 steps)，最终 ΔE = 3.2e-5 Ry',
            deltaSummary: '目标阈值 1.0e-6 Ry',
            thresholdY: -6,
            thresholdLabel: '收敛阈值 1e-6 Ry',
            inputScriptName: 'pw.in',
            inputScriptPreview:
              "&CONTROL\n  calculation = 'scf'\n  prefix = 'si_diamond'\n/\n&SYSTEM\n  ibrav = 2, celldm(1) = 10.26, nat = 2, ntyp = 1\n  ecutwfc = 60.0\n/",
            series: [
              {
                id: 'scf-dE',
                label: 'SCF log10(|ΔE|)',
                points: [
                  { x: 1, y: -0.5 },
                  { x: 3, y: -1.8 },
                  { x: 6, y: -3.2 },
                  { x: 9, y: -4.1 },
                  { x: 12, y: -4.49 },
                ],
              },
            ],
          },
        },
      });

      // 3) Research Characterization Bundle (Si XRD linked dual-panel + peaks)
      const charSeries = randomUUID();
      const xVals = [20, 24, 28.44, 32, 40, 47.3, 52, 56.12, 60];
      const rawPts = [
        { x: 20, y: 120 },
        { x: 24, y: 135 },
        { x: 28.44, y: 980 },
        { x: 32, y: 140 },
        { x: 40, y: 125 },
        { x: 47.3, y: 640 },
        { x: 52, y: 130 },
        { x: 56.12, y: 420 },
        { x: 60, y: 118 },
      ];
      await seedVersion({
        seriesId: charSeries,
        version: 1,
        runId,
        fileName: 'si_xrd_fit_v1.json',
        title: 'Si 多晶 XRD Rietveld 拟合',
        manifestType: 'research-characterization-bundle',
        createdAt: '2026-12-11T08:45:00.000Z',
        preview: {
          panelId: 'char-xrd-main',
          axes: {
            xLabel: '2θ',
            yLabel: 'Intensity',
            xUnit: '2theta_deg',
            yUnit: 'counts',
            xMin: 20,
            xMax: 60,
            yMin: 0,
            yMax: 1050,
          },
          characterization: {
            instrument: 'Rigaku SmartLab 9kW',
            wavelengthOrSource: 'Cu Kα1 (1.5406 Å)',
            calibrationVersion: 'NIST-660c-2026',
            softwareVersion: 'lmfit 1.3 + pybaselines 1.1',
            rawDataFile: 'si_powder_20_60.xy',
            rawDataSha256: sha256Digest('si-xrd-raw'),
            rwp: 4.18,
            chi2: 1.42,
            xUnit: '2theta_deg',
            raw: rawPts,
            baseline: xVals.map((x) => ({ x, y: 115 })),
            fit: rawPts.map((pt) => ({ x: pt.x, y: pt.y - 12 })),
            residual: [
              { x: 20, y: 4 },
              { x: 24, y: -3 },
              { x: 28.44, y: 18 },
              { x: 32, y: -5 },
              { x: 40, y: 2 },
              { x: 47.3, y: -14 },
              { x: 52, y: 6 },
              { x: 56.12, y: 9 },
              { x: 60, y: -2 },
            ],
            peaks: [
              {
                id: 'si-111',
                label: 'Si(111)',
                position: 28.44,
                phase: 'Fd-3m',
              },
              {
                id: 'si-220',
                label: 'Si(220)',
                position: 47.3,
                phase: 'Fd-3m',
              },
              {
                id: 'si-311',
                label: 'Si(311)',
                position: 56.12,
                phase: 'Fd-3m',
              },
            ],
          },
        },
      });

      structuredRasterObjectId = figV1.objectId;
      const raster = await seedVersion({
        seriesId: rasterSeriesId,
        version: 1,
        runId,
        fileName: 'NaCl_XRD.png',
        title: '同名旧版 NaCl_XRD.png',
        manifestType: 'research-figure-bundle',
        preview: { panelId: 'nacl-xrd' },
        mediaType: 'image/png',
        bytes: highResolutionBytes,
        requestId: requestFor(formalPath),
        stepId: reportStep,
        createdAt: '2026-12-11T07:00:00.000Z',
        receipt: {
          verdict: 'warn',
          summary: {
            totalCitations: 3,
            verifiedCount: 1,
            warnCount: 2,
            blockedCount: 0,
            retractedCount: 0,
            fabricatedCount: 0,
            warningIds: [],
            entries: [declaredDoi, retainedDoi, retainedDoi].map(
              (doi, index) => ({
                id: `saved-${index}`,
                doi,
                status: index === 2 ? 'verified' : 'warn_unverified',
                reasons: index === 2 ? [] : ['crossref_rate_limited'],
                sources: { crossref: index === 2 ? 'found' : 'rate_limited' },
                ...(index === 0 && {
                  declaration: {
                    title: 'Lattice Dynamics in Sodium Chloride',
                    firstAuthor: 'Curie',
                    year: 2024,
                  },
                }),
              }),
            ),
          },
        },
      });
      await seedVersion({
        seriesId: randomUUID(),
        version: 1,
        runId,
        fileName: 'NaCl_XRD_计算报告.docx',
        title: '计算报告',
        manifestType: 'research-figure-bundle',
        preview: {},
        visual: false,
        mediaType: wordType,
        requestId: requestFor(reportPath),
        stepId: reportStep,
        reviewVersionId: raster.versionId,
        createdAt: '2026-12-11T07:00:00.000Z',
      });
      await seedVersion({
        seriesId: randomUUID(),
        version: 1,
        runId,
        fileName: 'unlinked-report.docx',
        title: '无确定图谱的历史报告',
        manifestType: 'research-figure-bundle',
        preview: {},
        visual: false,
        mediaType: wordType,
        requestId: requestFor(unlinkedReportPath),
        stepId: reportStep,
        createdAt: '2026-12-11T06:59:00.000Z',
      });
      rasterObjectId = raster.objectId;
      rasterVersionId = raster.versionId;
      rasterReceiptId = raster.receiptId!;
      await seedVersion({
        seriesId: rasterSeriesId,
        version: 2,
        parentVersionId: rasterVersionId,
        runId,
        title: '独立第二版',
        fileName: 'high-resolution-v2.png',
        manifestType: 'research-figure-bundle',
        preview: { panelId: 'main' },
        mediaType: 'image/png',
        bytes: highResolutionBytes,
        createdAt: '2026-12-11T07:01:00.000Z',
      });
      await seedPngCandidate({
        threadId,
        runId,
        receiptId: candidateId,
        path: candidatePath,
        requestId: requestFor(candidatePath),
        bytes: candidateBytes,
        createdAt: '2026-12-11T07:05:00.000Z',
      });
      await seedVersion({
        seriesId: randomUUID(),
        version: 1,
        runId,
        fileName: 'ordinary-report.md',
        title: '普通工作交付',
        manifestType: 'research-figure-bundle',
        preview: { panelId: 'main' },
        visual: false,
        bytes: ordinaryBytes,
        mediaType: 'text/markdown',
        requestId: requestFor(ordinaryPath),
        createdAt: '2026-12-11T10:00:00.000Z',
      });

      // 5) Pending Blocked Draft Receipt (retracted DOI -> hard-blocked, ZERO override allowed)
      await fixture.db`
        insert into allrice_science_delivery_receipts
          (id, organization_id, workspace_id, owner_id, thread_id, run_id, request_id,
           pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
           output_tree_digest, deliverable_version_id, draft_object_id, citation_verdict,
           citation_summary, env_lock, created_at)
        values
          (${randomUUID()}, ${memberUser.organizationId}, ${memberUser.workspaceId},
           ${memberUser.user.id}, ${threadId}, ${runId}, 'rcpt-blocked-draft',
           ${MATERIALS_SCIENCE_PACK_ID}, ${MATERIALS_SCIENCE_PACK_VERSION},
           'research-figure-bundle', ${sha256Digest('blocked-draft')},
           ${sha256Digest('blocked-in')}, ${sha256Digest('blocked-out')},
           null, null, 'blocked',
           ${fixture.db.json({
             title: '含撤稿文献的候选报告',
             total: 1,
             verified: 0,
             warn: 0,
             blocked: 1,
             items: [
               {
                 doi: '10.1038/s41586-023-05742-0',
                 title: 'Retracted room-temperature superconductor claim',
                 verdict: 'blocked_retracted',
                 source: 'Retraction Watch',
                 retractedAt: '2023-11-07',
               },
             ],
           } as never)},
           ${fixture.db.json({} as never)},
           '2026-12-11T09:10:00.000Z')`;

      ports.context.mockImplementation(async (request: Request) => {
        const token = request.headers
          .get('cookie')
          ?.match(/fixture_session=([^;]+)/)?.[1];
        return token ? authenticateSession(token) : null;
      });

      const cssParts: string[] = [];
      for (const name of [
        'design-platform',
        'base',
        'ui-radius-tokens',
        'ui-focus-tokens',
        'ui-surface-tokens',
        'ui-content-tokens',
      ]) {
        cssParts.push(
          await readFile(
            resolve(process.cwd(), `apps/web/app/dsh-upstream/${name}.css`),
            'utf8',
          ),
        );
      }
      cssParts.push(
        await readFile(
          resolve(process.cwd(), 'packages/ui/src/tokens.css'),
          'utf8',
        ),
      );
      dshCss = cssParts.join('\n');

      const require = createRequire(import.meta.url);
      const { build } = createRequire(require.resolve('tsx'))('esbuild');
      const fixtureEntry = resolve(
        'apps/web/test/science-review-board-e2e-page.tsx',
      );
      const fixtureSource = await readFile(fixtureEntry, 'utf8');
      // The formal action test drives the same chat tail used by conversation
      // delivery cards. Other fixture modes keep the single-occurrence action.
      const actionImport = '  NativeDeliveryVersionAction,';
      expect(fixtureSource).toContain(actionImport);
      const built = await build({
        absWorkingDir: process.cwd(),
        stdin: {
          sourcefile: fixtureEntry,
          resolveDir: dirname(fixtureEntry),
          loader: 'tsx',
          contents:
            fixtureSource.replace(
              actionImport,
              '  EmployeeDeliveryGroups,\n  NativeDeliveryVersionAction as SingleDeliveryAction,',
            ) +
            `
            function NativeDeliveryVersionAction(props: React.ComponentProps<typeof SingleDeliveryAction>) {
              if (location.search !== '?formal-actions') return <SingleDeliveryAction {...props} />;
              const { ctx, binding, sessionId } = props;
              const presented = [{ path: readBootstrap().formalPath, seq: 4, index: 0 }];
              return (
                <EmployeeDeliveryGroups
                  ctx={ctx}
                  binding={binding}
                  sessionId={sessionId}
                  turn={{ data: { get: () => ({ presented }) } } as React.ComponentProps<typeof EmployeeDeliveryGroups>['turn']}
                  seq={5}
                />
              );
            }
          `,
        },
        entryNames: 'science-review-board-e2e-page',
        bundle: true,
        format: 'esm',
        splitting: true,
        platform: 'browser',
        write: false,
        outdir: '/unused-science-board-e2e',
        jsx: 'automatic',
        loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
        define: {
          'process.env.NODE_ENV': '"development"',
          'process.env': '{}',
        },
      });
      const js = built.outputFiles.find((f: { path: string }) =>
        f.path.endsWith('/science-review-board-e2e-page.js'),
      ).contents;
      const bundleCss =
        built.outputFiles.find((f: { path: string }) =>
          f.path.endsWith('/science-review-board-e2e-page.css'),
        )?.contents ?? Buffer.from('');
      const assets = new Map<string, Uint8Array>(
        built.outputFiles.map(
          (file: { path: string; contents: Uint8Array }) => [
            file.path.slice(file.path.lastIndexOf('/')),
            file.contents,
          ],
        ),
      );

      const handlers = createScienceReviewBoardHandlers();
      const panels = createEmployeePanelsHandlers({
        ...employeePanelsDependencies,
        // This harness mounts the real panel controller without a build-time host.
        builtinModules: {
          require: async () => undefined,
        } as typeof employeePanelsDependencies.builtinModules,
      });
      const recheckWorker = createScienceCitationRecheckHttp(
        workerLifetime.signal,
        () =>
          createCitationL1Verifier({
            retractionWatchReader: createInMemoryRetractionWatchReader([]),
            fetcher: async (url) => ({
              kind: 'ok',
              status: 200,
              byteLength: 100,
              data:
                url.origin === CROSSREF_ORIGIN
                  ? {
                      message: {
                        title: ['Current Provider Record'],
                        author: [{ family: 'Smith' }],
                        issued: { 'date-parts': [[2011]] },
                      },
                    }
                  : {
                      title: 'Current Provider Record',
                      authorships: [{ author: { display_name: 'Smith' } }],
                      publication_year: 2011,
                      is_retracted: false,
                    },
            }),
          }),
      );

      server = createServer(async (req, res) => {
        try {
          const url = new URL(req.url!, origin);
          const path = url.pathname;
          if (await recheckWorker(req, res, false)) return;
          if (path.startsWith('/api/')) {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            const headers = new Headers();
            for (const [key, value] of Object.entries(req.headers)) {
              if (typeof value === 'string') headers.set(key, value);
            }
            const request = new Request(url, {
              method: req.method,
              headers,
              ...(chunks.length
                ? { body: Buffer.concat(chunks).toString('utf8') }
                : {}),
            });
            // /api/v1/d-entry/employees/:empId/science/...
            const parts = path.split('/');
            let result: Response;
            if (
              parts[3] === 'd-entry' &&
              parts[4] === 'panels' &&
              parts[5] &&
              parts[6] === 'deliverables'
            ) {
              const params = {
                params: Promise.resolve({
                  panelEmployeeInstanceId: parts[5],
                  objectId: parts[7],
                }),
              };
              if (parts[7] === 'native')
                result =
                  request.method === 'POST'
                    ? await panels.restoreNativeDelivery(request, params)
                    : await panels.resolveNativeDelivery(request, params);
              else if (parts[8] === 'preview')
                result = await panels.previewDeliverable(request, params);
              else result = await panels.listDeliverables(request, params);
            } else if (
              parts[3] === 'd-entry' &&
              parts[4] === 'employees' &&
              parts[5] &&
              parts[6] === 'science' &&
              parts[7] === 'rasters' &&
              parts[8]
            ) {
              result = await handlers.previewRaster(request, {
                params: Promise.resolve({
                  panelEmployeeInstanceId: parts[5],
                  objectId: parts[8],
                }),
              });
            } else if (
              parts[3] === 'd-entry' &&
              parts[4] === 'employees' &&
              parts[5] &&
              parts[6] === 'science' &&
              parts[7] === 'bundles' &&
              !parts[8]
            ) {
              result = await handlers.listBundles(request, {
                params: Promise.resolve({ panelEmployeeInstanceId: parts[5] }),
              });
            } else if (
              parts[3] === 'd-entry' &&
              parts[4] === 'employees' &&
              parts[5] &&
              parts[6] === 'science' &&
              parts[7] === 'bundles' &&
              parts[8] &&
              !parts[9]
            ) {
              result = await handlers.readBundleSeries(request, {
                params: Promise.resolve({
                  panelEmployeeInstanceId: parts[5],
                  bundleId: parts[8],
                }),
              });
            } else if (
              parts[3] === 'd-entry' &&
              parts[4] === 'employees' &&
              parts[5] &&
              parts[6] === 'science' &&
              parts[7] === 'bundles' &&
              parts[8] &&
              parts[9] === 'annotations'
            ) {
              result =
                request.method === 'PATCH'
                  ? await handlers.patchAnnotation(request, {
                      params: Promise.resolve({
                        panelEmployeeInstanceId: parts[5],
                        bundleId: parts[8],
                      }),
                    })
                  : await handlers.postAnnotation(request, {
                      params: Promise.resolve({
                        panelEmployeeInstanceId: parts[5],
                        bundleId: parts[8],
                      }),
                    });
            } else if (
              parts[3] === 'd-entry' &&
              parts[4] === 'employees' &&
              parts[5] &&
              parts[6] === 'science' &&
              parts[7] === 'bundles' &&
              parts[8] &&
              parts[9] === 'revision-draft'
            ) {
              result = await handlers.postRevisionDraft(request, {
                params: Promise.resolve({
                  panelEmployeeInstanceId: parts[5],
                  bundleId: parts[8],
                }),
              });
            } else if (
              parts[3] === 'd-entry' &&
              parts[4] === 'employees' &&
              parts[5] &&
              parts[6] === 'science' &&
              parts[7] === 'receipts' &&
              parts[8] &&
              parts[9] === 'preview' &&
              request.method === 'GET'
            ) {
              result = await handlers.previewDraft(request, {
                params: Promise.resolve({
                  panelEmployeeInstanceId: parts[5],
                  receiptId: parts[8],
                }),
              });
            } else {
              result = Response.json({ error: 'not_found' }, { status: 404 });
            }
            res.writeHead(result.status, Object.fromEntries(result.headers));
            res.end(Buffer.from(await result.arrayBuffer()));
            return;
          }

          if (path === '/app.js') {
            res.writeHead(200, { 'Content-Type': 'application/javascript' });
            res.end(js);
            return;
          }
          if (path === '/dsh.css') {
            res.writeHead(200, { 'Content-Type': 'text/css' });
            res.end(dshCss);
            return;
          }
          if (path === '/app.css') {
            res.writeHead(200, { 'Content-Type': 'text/css' });
            res.end(bundleCss);
            return;
          }
          if (assets.has(path)) {
            res.writeHead(200, {
              'Content-Type': path.endsWith('.js')
                ? 'application/javascript'
                : 'application/octet-stream',
            });
            res.end(assets.get(path));
            return;
          }

          const bootstrapJson = JSON.stringify({
            organizationId: memberUser.organizationId,
            workspaceId: memberUser.workspaceId,
            viewerId: memberUser.user.id,
            loginSessionId: memberUser.context.sessionId,
            threadId,
            employees: [empEnabled, empOptedOut],
            candidatePath,
            formalPath,
            ordinaryPath,
          });
          const shellCss = `
            html, body, #root { margin: 0; padding: 0; height: 100%; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: var(--dsw-font-s-14); }
            .e2e-shell { display: grid; grid-template-columns: minmax(0, 1fr) minmax(360px, 600px); height: 100vh; width: 100%; overflow: hidden; }
            .e2e-chat-pane { display: flex; flex-direction: column; min-width: 0; border-right: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-base); }
            .e2e-chat-head { padding: 12px 16px; border-bottom: 1px solid var(--dsw-alias-border-l1); display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
            .e2e-chat-title-row { display: flex; align-items: center; gap: 8px; }
            .e2e-emp-switch { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
            .e2e-chat-feed { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 12px; }
            .e2e-msg-card { padding: 12px 14px; border-radius: var(--dsw-radius-md); border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); }
            .e2e-msg-meta { font: var(--ar-font-caption); color: var(--dsw-alias-label-tertiary); margin-bottom: 6px; }
            .e2e-msg-body { margin: 0; font: var(--dsw-font-s-14); color: var(--dsw-alias-label-primary); }
            .e2e-queue-dock { padding: 8px 12px; border-radius: var(--dsw-radius-sm); border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; font: var(--ar-font-caption); color: var(--dsw-alias-label-secondary); }
            .e2e-composer { padding: 12px 16px; border-top: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); display: flex; flex-direction: column; gap: 8px; }
            .e2e-composer-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; font: var(--ar-font-caption); color: var(--dsw-alias-label-secondary); }
            .e2e-board-pane { min-width: 0; min-height: 0; height: 100%; overflow: hidden; }
            @media (max-width: 820px) {
              .e2e-shell { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); height: auto; min-height: 100vh; overflow: visible; }
              .e2e-chat-pane { border-right: none; border-bottom: 1px solid var(--dsw-alias-border-l1); }
              .e2e-board-pane { height: auto; overflow: visible; }
            }
          `;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/dsh.css"><link rel="stylesheet" href="/app.css"><style>${shellCss}</style></head><body><div id="root"></div><script id="science-board-e2e-bootstrap" type="application/json">${bootstrapJson}</script><script type="module" src="/app.js"></script></body></html>`,
          );
        } catch (error) {
          failures.push(
            error instanceof Error
              ? (error.stack ?? error.message)
              : String(error),
          );
          res.writeHead(500);
          res.end('{}');
        }
      });

      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Failed to bind E2E server address');
      }
      origin = `http://127.0.0.1:${address.port}`;

      const { chromium } = createRequire(
        resolve(process.cwd(), 'apps/worker/package.json'),
      )('playwright-core');
      browser = await chromium.launch({
        headless: true,
        executablePath:
          process.env.ALLRICE_TEST_CHROME_EXECUTABLE ??
          process.env.ALLRICE_BROWSER_EXECUTABLE ??
          (process.platform === 'darwin'
            ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
            : chromium.executablePath()),
      });
    }, 120_000);

    afterAll(async () => {
      await browser?.close();
      workerLifetime.abort();
      server?.closeAllConnections();
      if (server) await new Promise<void>((done) => server.close(() => done()));
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      if (fixture) await fixture.close();
      expect(failures).toEqual([]);
    }, 30_000);

    it('links the Word and raster batch projections to the exact same review version', async () => {
      const coords = [formalPath, reportPath, unlinkedReportPath].map(
        (path) => {
          const [, coordinate, occurrence] = requestFor(path).split(':');
          return { coordinate: coordinate!, occurrence: occurrence! };
        },
      );
      const selection = {
        workspaceId: memberUser.workspaceId,
        employeeInstanceId: empEnabled.id,
        threadId,
      };
      const result = await readDEntryNativeDeliveryBatch(
        memberUser.context,
        selection,
        coords,
      );
      const board = { seriesId: rasterSeriesId, versionId: rasterVersionId };
      expect(result).toMatchObject([
        {
          objectId: rasterObjectId,
          scienceBundle: board,
          previewFile: { sizeBytes: highResolutionBytes.length },
        },
        {
          scienceBundle: board,
          previewFile: { fileName: 'NaCl_XRD_计算报告.docx', sizeBytes: 1024 },
        },
        { previewFile: { fileName: 'unlinked-report.docx' } },
      ]);
      expect(result[2]?.scienceBundle).toBeUndefined();
      const { coordinate, occurrence } = coords[1]!;
      expect(
        await resolveDEntryNativeDelivery(
          memberUser.context,
          selection,
          coordinate,
          occurrence,
        ),
      ).toEqual({ objectId: result[1]!.objectId, scienceBundle: board });
      expect(
        await readDEntryNativeDeliveryBatch(
          memberUser.context,
          {
            ...selection,
            employeeInstanceId: empOptedOut.id,
          },
          coords,
        ),
      ).toEqual([null, null, null]);
    });

    it('rechecks each retained declaration independently, even when two rows have the same DOI', async () => {
      const response = await fetch(
        `${origin}/internal/d-entry/science-citations/recheck`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${memberUser.session.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            organizationId: memberUser.organizationId,
            workspaceId: memberUser.workspaceId,
            employeeInstanceId: empEnabled.id,
            seriesId: rasterSeriesId,
            versionId: rasterVersionId,
            receiptId: rasterReceiptId,
            entries: [declaredDoi, retainedDoi, retainedDoi].map(
              (doi, entryIndex) => ({ entryIndex, doi }),
            ),
          }),
        },
      );
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result.receiptId).toBe(rasterReceiptId);
      expect(result.items).toMatchObject([
        { entryIndex: 0, doi: declaredDoi, verdict: 'blocked_fabricated' },
        {
          entryIndex: 1,
          doi: retainedDoi,
          verdict: 'warn_unverified',
          detail: 'citation_declaration_unavailable',
        },
        { entryIndex: 2, doi: retainedDoi, verdict: 'verified' },
      ]);
    });

    it.each(['item', 'employee', 'pack'] as const)(
      'sends zero DOI result bytes for %s withdrawal before the HTTP handoff',
      async (loss) => {
        const bytes = JSON.stringify({ doi: declaredDoi, verdict: 'verified' });
        const enteredPublication = deferred<void>();
        const releasePublication = deferred<void>();
        let pause = false;
        let publicationFailure: unknown;
        const publication = {
          organizationId: memberUser.organizationId,
          workspaceId: memberUser.workspaceId,
          personId: memberUser.user.id,
          loginSessionId: memberUser.context.sessionId!,
          sources: [],
          scienceCitation: {
            employeeInstanceId: empEnabled.id,
            versionId: rasterVersionId,
            receiptId: rasterReceiptId,
          },
        };
        const http = createServer((request, response) => {
          void handleDEntryBrowserHttp(
            request,
            response,
            () => {
              bindDEntryAccountHttpPublication(publication);
              response.writeHead(200, { 'content-type': 'application/json' });
              response.end(bytes);
            },
            async (proof, token, signal, enqueue) => {
              if (pause) {
                enteredPublication.resolve();
                await releasePublication.promise;
              }
              try {
                await publishDEntryAccountOutput(
                  proof,
                  token,
                  signal,
                  enqueue,
                  fixture.db,
                );
              } catch (cause) {
                publicationFailure = cause;
                throw cause;
              }
            },
          );
        });
        http.listen(0, '127.0.0.1');
        await once(http, 'listening');
        const address = http.address();
        if (!address || typeof address === 'string')
          throw new Error('Missing test HTTP port');
        const recheck = (signal: AbortSignal) =>
          fetch(
            `http://127.0.0.1:${address.port}/api/v1/d-entry/employees/${empEnabled.id}/science/bundles/${rasterSeriesId}/recheck`,
            {
              method: 'POST',
              headers: {
                cookie: 'allrice_session=' + memberUser.session.token,
              },
              signal,
            },
          );
        let restore: (() => Promise<unknown>) | undefined;
        const stop = new AbortController();
        try {
          const signal = AbortSignal.any([
            stop.signal,
            AbortSignal.timeout(7000),
          ]);
          const allowed = await recheck(signal);
          expect(allowed.status, String(publicationFailure)).toBe(200);
          expect(await allowed.text()).toBe(bytes);

          pause = true;
          const pending = recheck(signal);
          expect(
            await Promise.race([
              enteredPublication.promise.then(() => true),
              pending.then(() => false),
            ]),
          ).toBe(true);
          if (loss === 'item') {
            await fixture.db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${threadId}`;
            restore = () =>
              fixture.db`update allrice_chat_sessions set archived_at=null where id=${threadId}`;
          } else if (loss === 'employee') {
            await fixture.db`update allrice_employee_instances set archived_at=clock_timestamp() where id=${empEnabled.id}`;
            restore = () =>
              fixture.db`update allrice_employee_instances set archived_at=null where id=${empEnabled.id}`;
          } else {
            await fixture.db`update allrice_organization_industry_packs set enabled=false
            where organization_id=${memberUser.organizationId} and pack_id=${MATERIALS_SCIENCE_PACK_ID}`;
            restore = () =>
              fixture.db`update allrice_organization_industry_packs set enabled=true
              where organization_id=${memberUser.organizationId} and pack_id=${MATERIALS_SCIENCE_PACK_ID}`;
          }
          releasePublication.resolve();
          const refused = await pending;
          expect(refused.status).toBe(403);
          expect(refused.headers.get('x-allrice-panel-access-loss')).toBe(
            loss === 'item' ? 'item' : 'employee',
          );
          expect(refused.headers.get(scienceReviewPackDisabledHeader)).toBe(
            loss === 'pack' ? '1' : null,
          );
          expect(publicationFailure).toBeInstanceOf(
            loss === 'pack'
              ? ScienceReviewBoardError
              : DEntryAccountPublicationSourceDenied,
          );
          expect((await refused.arrayBuffer()).byteLength).toBe(0);
        } finally {
          stop.abort();
          releasePublication.resolve();
          await restore?.();
          http.closeAllConnections();
          await new Promise<void>((resolve) => http.close(() => resolve()));
        }
      },
    );

    it('annotates a raster-only delivery and restores the last selection while revalidating', async () => {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 900 },
      });
      page.setDefaultTimeout(8_000);
      let release!: () => void;
      const heldList = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holdList = false;
      let rasterRevoked = false;
      let releaseRaster!: () => void;
      const rasterLoad = new Promise<void>((resolve) => {
        releaseRaster = resolve;
      });
      let failRaster = true;
      let interruptedRequests = 0;
      let comparison: 'rasters' | 'mixed' | undefined;
      const listUrl = '**/science/bundles?*';
      try {
        await page.context().addCookies([
          {
            name: 'fixture_session',
            value: memberUser.session.token,
            url: origin,
          },
        ]);
        await page.route('**/science/rasters/*?*', async (route) => {
          const request = route.request();
          expect(request.headers()['x-allrice-expected-viewer-id']).toBe(
            memberUser.user.id,
          );
          if (rasterRevoked) return route.fulfill({ status: 403 });
          if (failRaster) {
            expect(new URL(request.url()).pathname.split('/').at(-1)).toBe(
              structuredRasterObjectId,
            );
            interruptedRequests += 1;
            await rasterLoad;
            return route.fulfill({ status: 503 });
          }
          return route.continue();
        });
        await page.route(
          `**/science/bundles/${rasterSeriesId}?*`,
          async (route) => {
            if (comparison !== 'mixed') return route.continue();
            const response = await route.fetch();
            const payload = await response.json();
            const newer = payload.versions.find(
              (version: { version: number }) => version.version === 2,
            );
            newer.preview.figure = {
              curves: [
                {
                  id: 'curve',
                  label: '曲线',
                  points: [
                    { x: 1, y: 2 },
                    { x: 2, y: 3 },
                  ],
                },
              ],
            };
            return route.fulfill({ response, json: payload });
          },
        );
        await page.route(listUrl, async (route) => {
          if (holdList) await heldList;
          await route.continue();
        });
        await page.goto(origin);
        await page
          .getByRole('button', { name: /LiFePO4 倍率充放电曲线 · v2/ })
          .click();
        await page.getByRole('button', { name: 'v1', exact: true }).click();
        await page.getByRole('button', { name: '查看高分静态图' }).click();
        const progress = page
          .getByRole('status')
          .filter({ hasText: '正在加载高清图谱' });
        await progress.waitFor();
        expect((await progress.boundingBox())!.height).toBeGreaterThanOrEqual(
          238,
        );
        await expect.poll(() => interruptedRequests).toBeGreaterThan(0);
        releaseRaster();
        const failed = page
          .getByRole('status')
          .filter({ hasText: '此静态图当前无法预览' });
        await failed.waitFor();
        failRaster = false;
        await failed.getByRole('button', { name: '重试' }).click();
        await page
          .getByRole('img', { name: /LiFePO4.*高分辨率静态渲染图/ })
          .waitFor();
        await page.getByRole('button', { name: '切回交互图谱' }).click();
        await page.getByRole('img', { name: /LiFePO4.*科学图谱/ }).waitFor();
        await page.getByRole('button', { name: /独立第二版 · v2/ }).click();
        await page.getByRole('button', { name: 'v1', exact: true }).click();
        const canvas = page.getByRole('region', { name: '科学可视化画布' });
        const raster = canvas.getByRole('img', { name: /高分辨率静态渲染图/ });
        await raster.waitFor();
        expect(
          await canvas
            .getByRole('button', { name: /切回交互图谱|查看高分静态图/ })
            .count(),
        ).toBe(0);
        const overlay = canvas.locator('svg[data-drawing]');
        await overlay.waitFor();
        await page.getByRole('button', { name: '矩形框选' }).click();
        await raster.scrollIntoViewIfNeeded();
        const box = (await raster.boundingBox())!;
        const overlayBox = (await overlay.boundingBox())!;
        for (const edge of ['x', 'y', 'width', 'height'] as const)
          expect(Math.abs(overlayBox[edge] - box[edge])).toBeLessThanOrEqual(
            0.5,
          );
        await page.mouse.move(
          box.x + box.width * 0.2,
          box.y + box.height * 0.25,
        );
        await page.mouse.down();
        await page.mouse.move(
          box.x + box.width * 0.5,
          box.y + box.height * 0.55,
        );
        await page.mouse.up();
        const comment = '请核对静态图框选区域的标注。';
        const annotationForm = page.getByRole('region', {
          name: '新建锚定批注表单',
        });
        await annotationForm.waitFor();
        expect(
          await annotationForm.getByText('坐标区间', { exact: true }).count(),
        ).toBe(0);
        expect(
          await annotationForm.getByText('特征峰', { exact: true }).count(),
        ).toBe(0);
        await page.getByRole('textbox', { name: '修订意见内容' }).fill(comment);
        await page.getByRole('button', { name: '保存标注' }).click();
        await page.getByText(comment, { exact: true }).waitFor();
        const draftButton = page.getByRole('button', {
          name: '填入对话草稿（零误发）',
        });
        expect(await draftButton.isDisabled()).toBe(true);
        await page.getByRole('button', { name: 'v2', exact: true }).click();
        await page.getByRole('button', { name: '坐标表单' }).click();
        const latestComment = '请核对最新静态图中的同一标注区域。';
        await page
          .getByRole('textbox', { name: '修订意见内容' })
          .fill(latestComment);
        await page.getByRole('button', { name: '保存标注' }).click();
        await page.getByText(latestComment, { exact: true }).waitFor();
        await draftButton.click();
        await expect
          .poll(() => page.getByTestId('native-composer-input').inputValue())
          .toContain(latestComment);
        expect(
          await page.getByTestId('composer-submit-count').textContent(),
        ).toContain('自动发送次数：0');
        await page.getByRole('button', { name: 'v1', exact: true }).click();

        for (const width of [1280, 390]) {
          for (const theme of ['light', 'dark'] as const) {
            await page.setViewportSize({
              width,
              height: width === 390 ? 844 : 900,
            });
            await raster.scrollIntoViewIfNeeded();
            await assertNoOverflowAndCapture(page, {
              width,
              height: width === 390 ? 844 : 900,
              theme,
              fileName: `prc2-raster-${width}-${theme}.png`,
            });
          }
        }
        const toggle = page.getByRole('button', { name: '切换侧栏' });
        await toggle.click();
        await canvas.waitFor({ state: 'detached' });
        holdList = true;
        const refresh = page.waitForRequest(listUrl);
        await toggle.click();
        await refresh;
        expect(
          await canvas
            .getByRole('heading', { name: /同名旧版 NaCl_XRD/ })
            .isVisible(),
        ).toBe(true);
        expect(await page.getByText('正在加载科研产物…').count()).toBe(0);
        const refreshed = page.waitForResponse(listUrl);
        holdList = false;
        release();
        expect((await refreshed).ok()).toBe(true);
        const manual = page.waitForResponse(listUrl);
        await page.getByRole('button', { name: '刷新科研评审板' }).click();
        expect((await manual).ok()).toBe(true);
        await raster.waitFor();
        comparison = 'rasters';
        await page.getByRole('button', { name: '刷新科研评审板' }).click();
        await page.getByRole('button', { name: 'v2', exact: true }).click();
        await page.getByRole('tab', { name: '并排对比' }).click();
        const olderImage = canvas.getByRole('img', {
          name: /同名旧版.*高分辨率静态渲染图/,
        });
        const newerImage = canvas.getByRole('img', {
          name: /独立第二版.*高分辨率静态渲染图/,
        });
        await expect
          .poll(() =>
            olderImage.evaluate((img: HTMLImageElement) => img.naturalWidth),
          )
          .toBe(6400);
        await expect
          .poll(() =>
            newerImage.evaluate((img: HTMLImageElement) => img.naturalWidth),
          )
          .toBe(6400);
        comparison = 'mixed';
        await page.getByRole('button', { name: '刷新科研评审板' }).click();
        await canvas
          .getByRole('img', { name: /独立第二版.*科学图谱/ })
          .waitFor();
        await olderImage.waitFor();
        comparison = undefined;
        await page.getByRole('button', { name: 'v1', exact: true }).click();
        await toggle.click();
        await canvas.waitFor({ state: 'detached' });
        rasterRevoked = true;
        await toggle.click();
        await expect
          .poll(() => page.getByTestId('access-loss-count').textContent())
          .toContain('：1');
        await canvas.waitFor({ state: 'detached' });
        expect(
          await page.getByRole('button', { name: /独立第二版 · v2/ }).count(),
        ).toBe(0);
      } finally {
        release();
        releaseRaster();
        await page.close();
      }
    }, 30_000);

    it(
      'restores each live board tab while its list revalidates',
      { timeout: 15_000 },
      async () => {
        const page = await browser.newPage();
        const listUrl = '**/science/bundles?*';
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        try {
          await page.context().addCookies([
            {
              name: 'fixture_session',
              value: memberUser.session.token,
              url: origin,
            },
          ]);
          await page.goto(`${origin}/?board-tabs`);
          const toggle = page.getByRole('button', { name: '切换评审标签页' });
          const figure = page.getByRole('button', {
            name: /LiFePO4 倍率充放电曲线 · v2/,
          });
          await figure.click();
          await page.getByRole('button', { name: 'v1', exact: true }).click();
          const selectedFigure = page.getByRole('heading', {
            name: /LiFePO4 倍率充放电曲线 · v1/,
          });
          await selectedFigure.waitFor();
          await toggle.click();
          await page
            .getByRole('button', { name: /Si 多晶 XRD Rietveld 拟合 · v1/ })
            .click();
          await page
            .getByRole('heading', { name: /Si 多晶 XRD Rietveld 拟合 · v1/ })
            .waitFor();
          await page.route(listUrl, async (route) => {
            await held;
            await route.continue();
          });
          const refresh = page.waitForRequest(listUrl);
          await toggle.click();
          await refresh;
          expect(await selectedFigure.isVisible()).toBe(true);
          expect(await page.getByText('正在加载科研产物…').count()).toBe(0);
        } finally {
          release();
          await page.close();
        }
      },
    );

    it('keeps hidden science idle and discards old login and revoked workspace responses', async () => {
      const packs = await listMeIndustryPacks(
        memberUser.context,
        memberUser.workspaceId,
        {},
        fixture.db,
      );
      const enabled = {
        ...packs,
        packs: packs.packs.map((pack) => ({
          ...pack,
          employees: pack.employees.map((employee) => ({
            ...employee,
            enabled: true,
          })),
        })),
      };
      const page = await browser.newPage();
      const oldRead = deferred<string>();
      const releaseOld = deferred<void>();
      const oldFinished = deferred<void>();
      const revokedRead = deferred<void>();
      const releaseRevoked = deferred<void>();
      const revokedFinished = deferred<void>();
      const logins: string[] = [];
      const bundleReads: string[] = [];
      page.on('request', (request) => {
        if (new URL(request.url()).pathname.includes('/science/bundles'))
          bundleReads.push(request.url());
      });
      try {
        await page.route('**/api/v1/me/industry-packs?*', async (route) => {
          const login = route.request().headers()[
            'x-allrice-expected-session-id'
          ];
          logins.push(login ?? '');
          if (logins.length === 1) {
            oldRead.resolve(login ?? '');
            await releaseOld.promise;
            await route.fulfill({ json: enabled }).catch(() => {});
            oldFinished.resolve();
          } else if (logins.length === 2) {
            await route.fulfill({ json: packs });
          } else {
            revokedRead.resolve();
            await releaseRevoked.promise;
            await route.fulfill({ json: enabled }).catch(() => {});
            revokedFinished.resolve();
          }
        });
        await page.goto(`${origin}/?pack-authority`);
        const change = page.getByRole('button', { name: '变更科研能力' });
        await change.click();
        expect(logins).toEqual([]);
        const toggle = page.getByRole('button', { name: '切换侧栏' });
        await toggle.click();
        const oldLogin = await oldRead.promise;
        expect(oldLogin).not.toBe('');
        await page.getByRole('button', { name: '切换测试登录' }).click();
        const disabled = page.getByText('当前员工未启用材料科研能力包');
        await disabled.waitFor();
        expect(logins).toHaveLength(2);
        expect(logins[1]).not.toBe(oldLogin);
        releaseOld.resolve();
        await oldFinished.promise;
        expect(await disabled.isVisible()).toBe(true);
        await change.click();
        await revokedRead.promise;
        await page.getByRole('button', { name: '撤销测试工作区' }).click();
        releaseRevoked.resolve();
        await revokedFinished.promise;
        const denied = page.getByRole('alert').getByText(/确认你仍有权访问/);
        await denied.waitFor();
        expect(await disabled.count()).toBe(0);
        await toggle.click();
        await toggle.click();
        await denied.waitFor();
        expect(logins).toHaveLength(3);
        expect(bundleReads).toEqual([]);
      } finally {
        releaseOld.resolve();
        releaseRevoked.resolve();
        await page.close();
      }
    });

    it('keeps an anchored draft under employee details and drops the pack on board workspace denial', async () => {
      const packs = await listMeIndustryPacks(
        memberUser.context,
        memberUser.workspaceId,
        {},
        fixture.db,
      );
      const page = await browser.newPage();
      const reads: string[] = [];
      const revokedMemberships: string[] = [];
      const enteredVersionRefresh = deferred<void>();
      const releaseVersionRefresh = deferred<void>();
      page.on('request', (request) => {
        const { pathname } = new URL(request.url());
        if (
          pathname.includes('/industry-packs') ||
          pathname.includes('/science/')
        )
          reads.push(pathname);
      });
      try {
        const now = Date.now();
        await page.clock.setFixedTime(new Date(now));
        await page.context().addCookies([
          {
            name: 'fixture_session',
            value: memberUser.session.token,
            url: origin,
          },
        ]);
        await page.route('**/api/v1/me/industry-packs?*', (route) =>
          route.fulfill({ json: packs }),
        );
        await page.goto(`${origin}/?pack-feature`);
        await page.getByRole('heading', { name: '科研评审板' }).waitFor();
        await page
          .getByRole('button', { name: /LiFePO4 倍率充放电曲线 · v2/ })
          .click();
        await page.getByRole('button', { name: 'v1', exact: true }).click();
        const seriesPath = '/science/bundles/' + figSeries;
        const pinnedVersion = () =>
          page.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
              url.pathname.endsWith(seriesPath) &&
              url.searchParams.get('versionId') === figureV1Id
            );
          });
        await page.route(`**${seriesPath}?*`, async (route) => {
          if (new URL(route.request().url()).searchParams.has('versionId'))
            return route.continue();
          enteredVersionRefresh.resolve();
          await releaseVersionRefresh.promise;
          const response = await route.fetch();
          const series = await response.json();
          // Simulate the old version falling out of the latest-version window.
          await route.fulfill({
            response,
            json: {
              ...series,
              versions: series.versions.filter(
                ({ versionId }: { versionId: string }) =>
                  versionId !== figureV1Id,
              ),
            },
          });
        });
        await page.getByRole('button', { name: '刷新科研评审板' }).click();
        await enteredVersionRefresh.promise;
        await page.getByRole('button', { name: '坐标表单' }).click();
        const form = page.getByRole('region', { name: '新建锚定批注表单' });
        await form
          .getByRole('textbox', { name: '修订意见内容' })
          .fill('暂存对这张原图的批注');
        const values = () =>
          form
            .locator('input')
            .evaluateAll((inputs) =>
              inputs.map((input) => (input as HTMLInputElement).value),
            );
        const original = await values();
        expect(original).toContain('暂存对这张原图的批注');
        const repinnedVersion = pinnedVersion();
        releaseVersionRefresh.resolve();
        expect((await repinnedVersion).ok()).toBe(true);
        expect(await values()).toEqual(original);
        const mentions = page.getByRole('button', { name: '读取科研提及' });
        await mentions.click();
        await page.getByText('科研提及：材料科研', { exact: true }).waitFor();

        const beforeDialog = reads.slice();
        await page.getByRole('button', { name: '打开测试员工详情' }).click();
        await page.getByRole('dialog').waitFor();
        await mentions.click();
        await page.getByText('科研提及：无', { exact: true }).waitFor();
        expect(reads).toEqual(beforeDialog);
        await page.clock.setFixedTime(new Date(now + 21_000));
        const reread = pinnedVersion();
        await page.getByRole('button', { name: '关闭测试员工详情' }).click();
        const resumed = await reread;
        expect(resumed.ok()).toBe(true);
        expect(new URL(resumed.url()).searchParams.get('versionId')).toBe(
          figureV1Id,
        );
        expect(await values()).toEqual(original);
        await mentions.click();
        await page.getByText('科研提及：材料科研', { exact: true }).waitFor();

        const handlers = createScienceReviewBoardHandlers({
          memberContext: async () => memberUser.context,
          async reauthorizeBoard(context, input, signal) {
            const revoked = await fixture.db<{ id: string }[]>`
              update allrice_memberships set active=false
              where organization_id=${memberUser.organizationId}
                and user_id=${memberUser.user.id}
                and active
              returning id`;
            revokedMemberships.push(...revoked.map(({ id }) => id));
            return reauthorizeScienceBoard(context, input, signal, fixture.db);
          },
        });
        await page.route('**/science/bundles?*', async (route) => {
          const request = route.request();
          const denied = await handlers.listBundles(
            new Request(request.url(), { headers: request.headers() }),
            {
              params: Promise.resolve({
                panelEmployeeInstanceId: empEnabled.id,
              }),
            },
          );
          expect(denied.status).toBe(403);
          expect(denied.headers.get('x-allrice-panel-access-loss')).toBe(
            'workspace',
          );
          await route.fulfill({
            status: denied.status,
            headers: Object.fromEntries(denied.headers),
            body: await denied.text(),
          });
        });
        const beforeRevocation = reads.filter((path) =>
          path.includes('/industry-packs'),
        );
        await page.getByRole('button', { name: '刷新科研评审板' }).click();
        await page.getByText(/确认你仍有权访问此员工/).waitFor();
        expect(await form.count()).toBe(0);
        await mentions.click();
        await page.getByText('科研提及：无', { exact: true }).waitFor();
        expect(
          reads.filter((path) => path.includes('/industry-packs')),
        ).toEqual(beforeRevocation);
      } finally {
        releaseVersionRefresh.resolve();
        await page.close();
        if (revokedMemberships.length)
          await fixture.db`update allrice_memberships set active=true
            where id in ${fixture.db(revokedMemberships)}`;
      }
    });

    it('rechecks a re-enabled pack on reopen without reading while closed', async () => {
      const packs = await listMeIndustryPacks(
        memberUser.context,
        memberUser.workspaceId,
        {},
        fixture.db,
      );
      const page = await browser.newPage();
      let rejectBoard = false;
      let packReads = 0;
      try {
        await page.context().addCookies([
          {
            name: 'fixture_session',
            value: memberUser.session.token,
            url: origin,
          },
        ]);
        await page.route('**/api/v1/me/industry-packs?*', (route) => {
          packReads++;
          return route.fulfill({ json: packs });
        });
        await page.route('**/science/bundles?*', (route) =>
          rejectBoard
            ? route.fulfill({
                status: 403,
                headers: {
                  'x-allrice-panel-access-loss': 'employee',
                  [scienceReviewPackDisabledHeader]: '1',
                },
                json: { error: { message: '材料科研能力包已停止' } },
              })
            : route.continue(),
        );
        await page.goto(`${origin}/?pack-feature`);
        const board = page.getByRole('heading', { name: '科研评审板' });
        const toggle = page.getByRole('button', { name: '切换侧栏' });
        for (const notifyPage of [true, false]) {
          await board.waitFor();
          rejectBoard = true;
          await page.getByRole('button', { name: '刷新科研评审板' }).click();
          await page.getByText('当前员工未启用材料科研能力包').waitFor();
          await toggle.click();
          await page
            .getByText('当前员工未启用材料科研能力包')
            .waitFor({ state: 'hidden' });
          const before = packReads;
          rejectBoard = false;
          if (notifyPage) {
            await page.evaluate(async () => {
              window.dispatchEvent(new Event('allrice:industry-pack-changed'));
              await new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              );
            });
          }
          expect(packReads).toBe(before);
          await toggle.click();
          await board.waitFor();
          expect(packReads).toBe(before + 1);
        }
      } finally {
        await page.close();
      }
    });

    it('keeps the last pack state on refresh and clears it on access loss', async () => {
      const packs = await listMeIndustryPacks(
        memberUser.context,
        memberUser.workspaceId,
        {},
        fixture.db,
      );
      const page = await browser.newPage();
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reads = 0;
      try {
        const now = Date.now();
        await page.clock.setFixedTime(new Date(now));
        await page.route('**/api/v1/me/industry-packs?*', async (route) => {
          reads++;
          if (reads === 1) {
            await pending;
            return route.fulfill({ json: packs });
          }
          return route.fulfill({ status: reads === 2 ? 503 : 403 });
        });
        await page.goto(`${origin}/?pack-slot`);
        const disabled = page.getByText('当前员工未启用材料科研能力包');
        await page.getByText('正在加载科研评审板…').waitFor();
        release();
        await disabled.waitFor();
        const toggle = page.getByRole('button', { name: '切换侧栏' });
        const packRead = '**/api/v1/me/industry-packs?*';
        await toggle.click();
        await page.clock.setFixedTime(new Date(now + 30_000));
        const refreshed = page.waitForResponse(packRead);
        await toggle.click();
        expect((await refreshed).status()).toBe(503);
        expect(await disabled.isVisible()).toBe(true);
        expect(await page.getByText('正在加载科研评审板…').count()).toBe(0);
        await toggle.click();
        await toggle.click();
        await page
          .getByRole('alert')
          .getByText(/确认你仍有权访问/)
          .waitFor();
        expect(await disabled.count()).toBe(0);
        expect(
          await page.getByRole('button', { name: '重试加载' }).count(),
        ).toBe(0);
        expect(reads).toBe(3);
      } finally {
        release();
        await page.close();
      }
    });

    it('restores the exact historical warning through the original delivery and previews its original bytes', async () => {
      const page = await browser.newPage();
      page.setDefaultTimeout(7_000);
      try {
        const packs = await listMeIndustryPacks(
          memberUser.context,
          memberUser.workspaceId,
          {},
          fixture.db,
        );
        await page.route('**/api/v1/me/industry-packs?*', (route) =>
          route.fulfill({ json: packs }),
        );
        await page.context().addCookies([
          {
            name: 'fixture_session',
            value: memberUser.session.token,
            url: origin,
          },
        ]);
        await page.goto(`${origin}/?pack-actions`);
        await page.getByRole('button', { name: '切换交付卡片' }).click();
        const restore = page.waitForResponse(
          (response) =>
            response.url().includes('/deliverables/native?') &&
            response.request().method() === 'POST',
        );
        await page.getByRole('button', { name: '查看详情' }).click();
        const restoredResponse = await restore;
        expect(restoredResponse.status()).toBe(200);
        const restored = await restoredResponse.json();
        expect(restored.scienceBundle).toBeUndefined();
        await page.getByRole('button', { name: '交付成果' }).waitFor();
        expect(
          await page.getByRole('button', { name: '查看评审板' }).count(),
        ).toBe(0);
        expect(await page.getByText('此版本待核验。').count()).toBe(0);
        const image = page.getByRole('img', { name: /NaCl_XRD（2）\.png/ });
        await image.waitFor();
        await vi.waitFor(async () =>
          expect(
            await image.evaluate(
              (node) => (node as HTMLImageElement).naturalWidth,
            ),
          ).toBe(12),
        );
        const bytes = await image.evaluate(async (node) =>
          Array.from(
            new Uint8Array(
              await (await fetch((node as HTMLImageElement).src)).arrayBuffer(),
            ),
          ),
        );
        expect(bytes).toEqual([...candidateBytes]);
        const [receipt] =
          await fixture.db`select deliverable_version_id, draft_object_id, citation_verdict
          from allrice_science_delivery_receipts where id=${candidateId}`;
        const [version] =
          await fixture.db`select id from allrice_deliverable_versions where object_id=${restored.objectId}`;
        expect(version?.id).toBeTruthy();
        expect(receipt).toEqual({
          deliverable_version_id: version?.id,
          draft_object_id: restored.objectId,
          citation_verdict: 'warn',
        });
        expect(
          await fixture.db`select id from allrice_science_gate_overrides where receipt_id=${candidateId}`,
        ).toEqual([]);
        await page.getByRole('button', { name: '切换交付卡片' }).click();
        await image.waitFor({ state: 'detached' });
      } finally {
        await page.close();
      }
    }, 20_000);

    it(
      'opens the board from the right guide and the exact formal delivery, and clears on another panel withdrawal',
      { timeout: 25_000 },
      async () => {
        const page = await browser.newPage({
          viewport: { width: 1280, height: 900 },
        });
        page.setDefaultTimeout(7_000);
        try {
          const packs = await listMeIndustryPacks(
            memberUser.context,
            memberUser.workspaceId,
            {},
            fixture.db,
          );
          await page.route('**/api/v1/me/industry-packs?*', (route) =>
            route.fulfill({ json: packs }),
          );
          await page.context().addCookies([
            {
              name: 'fixture_session',
              value: memberUser.session.token,
              url: origin,
            },
          ]);
          await page.goto(`${origin}/?formal-actions`);
          const guide = page.getByRole('button', {
            name: /科研评审板.*查看、标注和对比科研图谱/,
          });
          await guide.waitFor();
          for (const width of [1280, 390])
            for (const theme of ['light', 'dark'] as const)
              await assertNoOverflowAndCapture(page, {
                width,
                height: width === 390 ? 844 : 900,
                theme,
                fileName: `prc2-guide-${width}-${theme}.png`,
              });
          await guide.click();
          await page.getByRole('button', { name: /独立第二版 · v2/ }).waitFor();

          await page.getByRole('button', { name: '切换交付卡片' }).click();
          const details = page.getByRole('button', { name: /^查看详情 / });
          const appearance = (button: Element) => {
            const style = getComputedStyle(button);
            const surface = getComputedStyle(button, '::before');
            return {
              geometry: {
                height: button.getBoundingClientRect().height,
                radius: style.borderRadius,
                fontSize: style.fontSize,
                fontWeight: style.fontWeight,
                lineHeight: style.lineHeight,
                padding: style.padding,
              },
              text: style.color,
              border: surface.borderColor,
              fill: surface.backgroundColor,
            };
          };
          const neutral = await details.evaluate(appearance);
          expect(neutral.geometry).toMatchObject({
            height: 28,
            radius: '8px',
            fontSize: '12px',
            fontWeight: '400',
            lineHeight: '18px',
            padding: '0px 10px',
          });
          const cardEntry = page
            .locator('[data-allrice-delivery-groups]')
            .getByRole('button', { name: '查看评审板', exact: true });
          const cardGreen = await cardEntry.evaluate(appearance);
          await details.click();
          const back = page.getByRole('button', { name: '‹ 交付成果' });
          const bar = back.locator('..');
          const entry = bar.getByRole('button', {
            name: '查看评审板',
            exact: true,
          });
          await entry.waitFor();
          const green = await entry.evaluate(appearance);
          expect(green).toEqual(cardGreen);
          expect(green.geometry).toEqual(neutral.geometry);
          expect(green.text).not.toBe(neutral.text);
          expect(green.border).not.toBe(neutral.border);
          expect(green.fill).not.toBe(neutral.fill);
          const assertSameRow = async () => {
            const left = (await back.boundingBox())!;
            const right = (await entry.boundingBox())!;
            const row = (await bar.boundingBox())!;
            expect(right.x).toBeGreaterThan(left.x + left.width);
            expect(
              Math.abs(left.y + left.height / 2 - right.y - right.height / 2),
            ).toBeLessThanOrEqual(0.5);
            expect(row.x + row.width - right.x - right.width).toBeCloseTo(
              12,
              1,
            );
            expect((await entry.evaluate(appearance)).geometry).toEqual(
              (await cardEntry.evaluate(appearance)).geometry,
            );
          };
          for (const width of [1440, 390])
            for (const theme of ['light', 'dark'] as const) {
              await assertNoOverflowAndCapture(page, {
                width,
                height: 900,
                theme,
                fileName: `pr4-delivery-${width}-${theme}.png`,
              });
              await assertSameRow();
            }
          let releasePack!: () => void;
          const holdPack = new Promise<void>((resolve) => {
            releasePack = resolve;
          });
          await page.unroute('**/api/v1/me/industry-packs?*');
          await page.route('**/api/v1/me/industry-packs?*', async (route) => {
            await holdPack;
            await route.fulfill({ json: packs });
          });
          try {
            const refreshing = page.waitForRequest(
              '**/api/v1/me/industry-packs?*',
            );
            await page
              .getByRole('button', { name: '后台刷新科研能力' })
              .click();
            await refreshing;
            await assertSameRow();
            expect(await page.getByText('正在加载交付成果…').count()).toBe(0);
          } finally {
            releasePack();
          }
          const exactRead = page.waitForResponse(
            `**/science/bundles/${rasterSeriesId}?*`,
          );
          await entry.click();
          expect((await exactRead).ok()).toBe(true);
          const image = page.getByRole('img', {
            name: /同名旧版 NaCl_XRD.png.*高分辨率静态渲染图/,
          });
          await image.waitFor();
          await page
            .getByRole('button', { name: /LiFePO4 倍率充放电曲线 · v2/ })
            .click();
          await image.waitFor({ state: 'detached' });
          const toggle = page.getByRole('button', { name: '切换交付卡片' });
          await toggle.click();
          await toggle.click();
          await page.getByRole('button', { name: /^查看详情 / }).click();
          await entry.click();
          await image.waitFor();
          await page
            .getByRole('button', { name: '模拟交付侧栏确认撤权' })
            .click();
          await image.waitFor({ state: 'detached' });
          expect(
            await page.getByRole('button', { name: /独立第二版 · v2/ }).count(),
          ).toBe(0);
        } finally {
          await page.close();
        }
      },
    );

    it('keeps an ordinary delivery in its normal preview without a board destination', async () => {
      const page = await browser.newPage();
      try {
        const packs = await listMeIndustryPacks(
          memberUser.context,
          memberUser.workspaceId,
          {},
          fixture.db,
        );
        await page.route('**/api/v1/me/industry-packs?*', (route) =>
          route.fulfill({ json: packs }),
        );
        await page.context().addCookies([
          {
            name: 'fixture_session',
            value: memberUser.session.token,
            url: origin,
          },
        ]);
        await page.goto(`${origin}/?ordinary-actions`);
        await page.getByRole('button', { name: '切换交付卡片' }).click();
        const resolution = page.waitForResponse('**/deliverables/native?*');
        await page.getByRole('button', { name: '查看详情' }).click();
        expect(await (await resolution).json()).toEqual({
          objectId: expect.any(String),
          previewFile: {
            fileName: 'ordinary-report.md',
            mediaType: 'text/markdown',
            sizeBytes: ordinaryBytes.byteLength,
          },
        });
        await page.getByRole('button', { name: '‹ 交付成果' }).waitFor();
        await page.getByText('ordinary-report.md', { exact: true }).waitFor();
        expect(
          await page.getByRole('button', { name: '查看评审板' }).count(),
        ).toBe(0);
        expect(
          await page.getByRole('region', { name: '科学可视化画布' }).count(),
        ).toBe(0);
      } finally {
        await page.close();
      }
    });

    it(
      'verifies 3 bundle views, drag/keyboard annotations, v1/v2 compare, read-only citation badge and hidden legacy partitions, Option A draft (0 auto-send), 403 cache clearing, and 4 viewports',
      { timeout: 120_000 },
      async () => {
        const context = await browser.newContext({
          viewport: { width: 1440, height: 900 },
          reducedMotion: 'reduce',
        });
        await context.addCookies([
          {
            name: 'fixture_session',
            value: memberUser.session.token,
            url: origin,
          },
        ]);
        const page = await context.newPage();
        const pageErrors: string[] = [];
        const unexpectedConsoleErrors: string[] = [];
        const recheckPath = `/api/v1/d-entry/employees/${empEnabled.id}/science/bundles/${figSeries}/recheck`;
        let recheckUnavailableCount = 0;
        let forbiddenApiCount = 0;
        const apiTrace: string[] = [];
        page.on('pageerror', (err) => pageErrors.push(err.message));
        page.on('console', (msg) => {
          if (
            msg.type() === 'error' &&
            msg.location().url === origin + recheckPath &&
            msg.text().includes('status of 503')
          ) {
            recheckUnavailableCount += 1;
            return;
          }
          if (msg.type() === 'error' && !msg.text().includes('status of 403')) {
            unexpectedConsoleErrors.push(`console: ${msg.text()}`);
          }
        });
        page.on('response', async (resp) => {
          if (resp.url().includes('/api/')) {
            if (resp.status() === 403) forbiddenApiCount += 1;
            apiTrace.push(
              `${resp.status()} ${resp.url()} :: ${(await resp.text().catch(() => '')).slice(0, 200)}`,
            );
          }
        });

        await page.goto(origin, { waitUntil: 'networkidle' });

        // 1) Initial load: Figure bundle v2 (latest) visible with L1 warn badge.
        await page.getByRole('heading', { name: '科研评审板' }).waitFor({
          state: 'visible',
        });
        await page
          .getByRole('button', { name: /LiFePO4 倍率充放电曲线 · v2/ })
          .click();
        try {
          await page
            .getByRole('heading', { name: /LiFePO4 倍率充放电曲线 · v2/ })
            .waitFor({ state: 'visible', timeout: 8_000 });
        } catch (err) {
          const boardText = await page
            .locator('[data-slot="science-review-board"]')
            .innerText()
            .catch(() => '(unreadable)');
          throw new Error(
            `Board failed to load v2 heading.\nBoardText:\n${boardText}\nAPI:\n${apiTrace.join('\n')}\nPageErrors:\n${pageErrors.join('\n')}\nOriginal: ${err}`,
          );
        }

        // Open keyboard form, verify Esc closes composer
        await page.getByRole('button', { name: '坐标表单' }).click();
        await page
          .getByRole('region', { name: '新建锚定批注表单' })
          .waitFor({ state: 'visible' });
        await page.keyboard.press('Escape');
        await page
          .getByRole('region', { name: '新建锚定批注表单' })
          .waitFor({ state: 'detached' });

        // Open keyboard form again & save a real rect annotation persisted to PG
        await page.getByRole('button', { name: '坐标表单' }).click();
        await page
          .getByRole('textbox', { name: '修订意见内容' })
          .fill('请增大 0.5C 曲线图例字号并标注 120 mAh/g 平台电压');
        await page.getByRole('button', { name: '保存标注' }).click();
        await page
          .getByText('请增大 0.5C 曲线图例字号并标注 120 mAh/g 平台电压')
          .waitFor({ state: 'visible' });

        // Also test pointer drag on SVG canvas to create a rect anchor
        await page.getByRole('button', { name: '矩形框选' }).click();
        const svgBox = await page
          .locator('[data-slot="science-review-board"] svg[role="img"]')
          .first()
          .boundingBox();
        expect(svgBox).not.toBeNull();
        if (svgBox) {
          await page.mouse.move(
            svgBox.x + svgBox.width * 0.3,
            svgBox.y + svgBox.height * 0.3,
          );
          await page.mouse.down();
          await page.mouse.move(
            svgBox.x + svgBox.width * 0.55,
            svgBox.y + svgBox.height * 0.55,
          );
          await page.mouse.up();
        }
        await page
          .getByRole('region', { name: '新建锚定批注表单' })
          .waitFor({ state: 'visible' });
        await page
          .getByRole('textbox', { name: '修订意见内容' })
          .fill('拖拽框选：确认 1.0C 末端压降数据点');
        await page.getByRole('button', { name: '保存标注' }).click();
        await page
          .getByText('拖拽框选：确认 1.0C 末端压降数据点')
          .waitFor({ state: 'visible' });

        // Option A primary CTA: insert signed revision draft into composer (ZERO auto-send!)
        const draftResponse = page.waitForResponse(
          (response) =>
            response.url().endsWith('/revision-draft') &&
            response.request().method() === 'POST',
        );
        await page
          .getByRole('button', { name: '填入对话草稿（零误发）' })
          .click();
        await page
          .getByText('已填入对话草稿（不会自动发送）')
          .waitFor({ state: 'visible' });
        const composerValue = await page
          .getByTestId('native-composer-input')
          .inputValue();
        const draft = await (await draftResponse).json();
        expect(draft.annotationIds).toHaveLength(2);
        expect(composerValue).toContain(
          '保留 v2 原文件。将使用新文件名的新版图谱 PNG',
        );
        expect(composerValue).toContain(
          'manifest.json 一起作为顶层文件用一次 present 交付',
        );
        expect(composerValue).toContain(
          JSON.stringify({
            type: 'research-figure-bundle',
            seriesId: draft.seriesId,
            parentVersionId: draft.sourceVersionId,
            replacesFeedbackIds: draft.annotationIds,
          }),
        );
        for (const id of draft.annotationIds) {
          expect(id).toHaveLength(36);
          expect(composerValue).toContain(`[批注 ${id}]`);
        }
        expect(composerValue).toContain('LiFePO4 倍率充放电曲线');
        expect(composerValue).toContain('请增大 0.5C 曲线图例字号');
        expect(
          await page.getByTestId('composer-submit-count').textContent(),
        ).toContain('自动发送次数：0');

        // Capture Screenshot 1: 1440x900 Light (Figure bundle + 2 persisted annotations + Option A draft in composer)
        await assertNoOverflowAndCapture(page, {
          width: 1440,
          height: 900,
          theme: 'light',
          fileName: 'pr2b-board-1440-light.png',
        });

        // 2) Test v1/v2 side-by-side AND guarded overlay compare + v1->v2 addressing
        await page.getByRole('tab', { name: '并排对比' }).click();
        await page.getByText(/v1/).first().waitFor({ state: 'visible' });
        await page.getByRole('tab', { name: '叠图对比' }).click();
        await page.getByText(/叠图对照 v1/).waitFor({ state: 'visible' });

        // Switch back to single mode on v1, add annotation on v1, then mark addressed in v2!
        await page.getByRole('tab', { name: '单版标注' }).click();
        await page.getByRole('button', { name: 'v1', exact: true }).click();
        await page.getByRole('button', { name: '坐标表单' }).click();
        await page
          .getByRole('textbox', { name: '修订意见内容' })
          .fill('v1 缺少 0.5C 倍率曲线');
        await page.getByRole('button', { name: '保存标注' }).click();
        await page
          .getByText('v1 缺少 0.5C 倍率曲线')
          .waitFor({ state: 'visible' });
        await page
          .getByRole('button', { name: '确认已在 v2 解决' })
          .first()
          .click();
        await page.getByText('已解决').first().waitFor({ state: 'visible' });

        await page.getByRole('button', { name: 'v2', exact: true }).click();
        await page.getByRole('button', { name: '坐标表单' }).click();
        const annotationDraft = page.getByRole('textbox', {
          name: '修订意见内容',
        });
        await annotationDraft.fill('DOI 复验期间保留的批注草稿');
        const rechecks: string[][] = [];
        await page.route(`**${recheckPath}`, async (route) => {
          const { versionId, receiptId, entries } = route
            .request()
            .postDataJSON() as {
            versionId: string;
            receiptId: string;
            entries: ScienceCitationRecheckEntry[];
          };
          rechecks.push(entries.map(({ doi }) => doi));
          if (rechecks.length === 1)
            return route.fulfill({
              status: 503,
              headers: { 'retry-after': '1' },
            });
          await route.fulfill({
            json: {
              organizationId: memberUser.organizationId,
              viewerId: memberUser.user.id,
              workspaceId: memberUser.workspaceId,
              employeeInstanceId: empEnabled.id,
              seriesId: figSeries,
              versionId,
              receiptId,
              items: entries.map((entry) => ({
                ...entry,
                verdict: rechecks.length === 2 ? 'warn_unverified' : 'verified',
              })),
            },
          });
        });
        const badge = page.getByRole('button', {
          name: '引用已核验 1/2，查看明细',
        });
        await badge.click();
        const warningLink = page.getByRole('link', {
          name: '10.48550/arXiv.2601.00123',
        });
        const verifiedLink = page.getByRole('link', {
          name: '10.1038/nmat1000',
        });
        await warningLink.waitFor({ state: 'visible' });
        expect(await warningLink.getAttribute('href')).toBe(
          'https://doi.org/10.48550/arXiv.2601.00123',
        );
        expect(await verifiedLink.count()).toBe(0);
        await page.getByText('已通过（1）', { exact: true }).click();
        await verifiedLink.waitFor();
        await page
          .getByText('暂未核验', { exact: true })
          .filter({ visible: true })
          .waitFor();
        await page
          .getByText('Crossref 请求频率受限', { exact: false })
          .filter({ visible: true })
          .waitFor();
        const recheckSingle = page.getByRole('button', {
          name: '重新核验 10.48550/arXiv.2601.00123',
          exact: true,
        });
        const recheckBulk = page.getByRole('button', { name: '批量重新核验' });
        const outline = (button: Element) => ({
          height: button.getBoundingClientRect().height,
          border: getComputedStyle(button).borderTopWidth,
          color: getComputedStyle(button).borderTopColor,
        });
        const singleOutline = await recheckSingle.evaluate(outline);
        expect(singleOutline.height).toBe(28);
        expect(parseFloat(singleOutline.border)).toBeGreaterThan(0);
        expect(singleOutline).toEqual(await recheckBulk.evaluate(outline));
        await recheckSingle.click();
        await page
          .getByRole('alert')
          .filter({ hasText: '暂时无法重新核验，请重试。' })
          .waitFor();
        expect(await annotationDraft.inputValue()).toBe(
          'DOI 复验期间保留的批注草稿',
        );
        await recheckSingle.click();
        await expect
          .poll(() => rechecks)
          .toEqual([
            ['10.48550/arXiv.2601.00123'],
            ['10.48550/arXiv.2601.00123'],
          ]);
        await recheckBulk.click();
        await page
          .getByRole('button', { name: '引用已核验 2/2，查看明细' })
          .waitFor();
        await page
          .getByText('原交付审计回执（1/2 已核验）', { exact: true })
          .click();
        await page
          .getByText('Crossref 请求频率受限', { exact: false })
          .filter({ visible: true })
          .waitFor();
        expect(rechecks).toEqual([
          ['10.48550/arXiv.2601.00123'],
          ['10.48550/arXiv.2601.00123'],
          ['10.48550/arXiv.2601.00123'],
        ]);
        expect(
          await page.getByRole('textbox', { name: /人工核验/ }).count(),
        ).toBe(0);
        for (const title of ['正式版', '待核区', '阻断历史'])
          expect(await page.getByText(title, { exact: true }).count()).toBe(0);
        await page.keyboard.press('Escape');
        await warningLink.first().waitFor({ state: 'hidden' });
        await annotationDraft.press('Escape');
        await annotationDraft.waitFor({ state: 'hidden' });

        // 4) Switch to Computation bundle (non-converged warning + pw.in collapsible script)
        await page
          .getByRole('button', { name: /Si 晶胞 QE SCF 收敛曲线/ })
          .click();
        await page
          .getByText(/未收敛/)
          .first()
          .waitFor({ state: 'visible' });
        await page.getByRole('button', { name: /展开只读输入脚本/ }).click();
        await page.getByText(/ecutwfc = 60.0/).waitFor({ state: 'visible' });

        expect(
          await page.getByRole('button', { name: /引用已核验/ }).count(),
        ).toBe(0);
        // Capture Screenshot 2: 1440x900 Dark (Computation bundle + non-converged + pw.in)
        await assertNoOverflowAndCapture(page, {
          width: 1440,
          height: 900,
          theme: 'dark',
          fileName: 'pr2b-board-1440-dark.png',
        });

        // 5) Switch to Characterization bundle (Raw/Baseline/Fit + Residual + interactive peaks)
        await page
          .getByRole('button', { name: /Si 多晶 XRD Rietveld 拟合/ })
          .click();
        await page
          .getByText(/Rigaku SmartLab 9kW/)
          .waitFor({ state: 'visible' });
        await page.getByRole('button', { name: /Si\(220\)/ }).click();
        await page.getByRole('button', { name: '标定选中峰位' }).click();
        await page
          .getByRole('textbox', { name: '修订意见内容' })
          .fill('复核 Si(220) 峰位非对称展宽');
        await page.getByRole('button', { name: '保存标注' }).click();
        await page
          .getByText('复核 Si(220) 峰位非对称展宽')
          .waitFor({ state: 'visible' });

        // Capture Screenshot 3: 390x844 Light (Characterization bundle on mobile width, 0 horizontal overflow)
        await assertNoOverflowAndCapture(page, {
          width: 390,
          height: 844,
          theme: 'light',
          fileName: 'pr2b-board-390-light.png',
        });

        await page
          .getByRole('button', { name: /LiFePO4 倍率充放电曲线 · v2/ })
          .click();
        await badge.click();
        await warningLink.waitFor();
        await assertNoOverflowAndCapture(page, {
          width: 390,
          height: 844,
          theme: 'dark',
          fileName: 'pr4-citations-390-dark.png',
        });
        await page.keyboard.press('Escape');

        // 7) Switch to opted-out employee B -> 403 + x-allrice-panel-access-loss immediately clears board (and does NOT loop)!
        await page.getByTestId(`switch-emp-${empOptedOut.id}`).click();
        await page
          .getByText(/未启用材料科研行业包/)
          .waitFor({ state: 'visible' });
        await page.waitForTimeout(300);
        expect(
          await page.getByTestId('access-loss-count').textContent(),
        ).toContain('权限失效清空次数：1');
        // StrictMode mounts once/twice max; strictly proves zero 403 retry storm!
        expect(forbiddenApiCount).toBeLessThanOrEqual(2);

        expect(pageErrors).toEqual([]);
        expect(recheckUnavailableCount).toBe(1);
        expect(unexpectedConsoleErrors).toEqual([]);
        await context.close();
      },
    );
  },
);
