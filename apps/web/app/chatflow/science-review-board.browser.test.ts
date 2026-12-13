import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  MATERIALS_SCIENCE_PACK_ID,
  MATERIALS_SCIENCE_PACK_VERSION,
  makeObjectKey,
} from '@allrice/contracts';
import type {
  Browser,
  Page,
} from '../../../worker/node_modules/playwright-core/index.js';
import * as client from '../../../../packages/database/src/core/client.ts';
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
import { createScienceReviewBoardHandlers } from '../../lib/d-entry/science-review-board-http';

const ports = vi.hoisted(() => ({ context: vi.fn(), storage: vi.fn() }));
vi.mock('../../lib/storage/runtime', () => ({
  getStorageAdapter: ports.storage,
}));
vi.mock('../../lib/identity/session', () => ({
  getRequestContext: ports.context,
}));

const integration =
  process.env.ALLRICE_RUN_DB_INTEGRATION === '1' &&
  process.env.ALLRICE_RUN_BROWSER_INTEGRATION === '1'
    ? describe.sequential
    : describe.skip;

function sha256Digest(text: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

function grayscalePng(side: number) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 8;
  const chunk = (type: string, data: Buffer) => {
    const bytes = Buffer.alloc(12 + data.length);
    bytes.writeUInt32BE(data.length);
    bytes.write(type, 4, 'ascii');
    data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((side + 1) * side))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

integration(
  '4.2.5 PR-2B Science Review Board full-stack Chromium + PostgreSQL E2E',
  () => {
    let fixture: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>;
    let browser: Browser;
    let server: Server;
    let origin: string;
    let dshCss = '';
    const failures: string[] = [];

    let platformAdmin: Awaited<ReturnType<typeof createPrincipal>>;
    let memberUser: Awaited<ReturnType<typeof createPrincipal>>;
    let empEnabled: { id: string; name: string };
    let empOptedOut: { id: string; name: string };
    let threadId = '';
    const previewFailureThreadId = randomUUID();
    const candidatePath = '/work/NaCl_XRD.png';
    const candidateId = randomUUID();
    let rasterObjectId: string;
    let rasterVersionId: string;
    const rasterSeriesId = randomUUID();
    let structuredRasterObjectId: string;
    const candidateBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvWQAAAAASUVORK5CYII=',
      'base64',
    );
    const candidatePrefix = `dsh-delivery:${sha256Digest(JSON.stringify(['science-pane', candidatePath])).slice(7)}:`;
    const candidateRequestId =
      candidatePrefix +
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
      mediaType?: 'image/png';
      createdAt: string;
      receipt?: {
        verdict: 'pass' | 'warn' | 'blocked' | 'not_applicable';
        summary: Record<string, unknown>;
      };
    }) {
      const db = fixture.db;
      const versionId = randomUUID();
      const objectId = randomUUID();
      const checksum = sha256Digest(`${versionId}:${input.fileName}`);

      await db`
        insert into allrice_storage_objects
          (id, organization_id, workspace_id, owner_id, category, object_key, media_type,
           size_bytes, checksum, visibility, immutable, state, created_at)
        values
          (${objectId}, ${memberUser.organizationId}, ${memberUser.workspaceId},
           ${memberUser.user.id}, 'exports', ${`sci-e2e/${objectId}`}, ${input.mediaType ?? 'application/json'},
           1024, ${checksum}, 'private', true, 'ready', ${input.createdAt})`;

      await db`
        insert into allrice_deliverable_versions
          (id, organization_id, workspace_id, owner_id, object_id, series_id, version,
           parent_version_id, session_id, file_name, format, change_summary, created_at)
        values
          (${versionId}, ${memberUser.organizationId}, ${memberUser.workspaceId},
           ${memberUser.user.id}, ${objectId}, ${input.seriesId}, ${input.version},
           ${input.parentVersionId ?? null}, ${threadId}, ${input.fileName}, 'json',
           ${input.changeSummary ?? null}, ${input.createdAt})`;

      const provenance = {
        scienceBundle: {
          manifestType: input.manifestType,
          title: input.title,
          preview: input.preview,
        },
      };
      await db`
        insert into allrice_workbench_artifacts
          (version_id, organization_id, workspace_id, owner_id, run_id, kind,
           provenance, request_id, request_digest, created_at)
        values
          (${versionId}, ${memberUser.organizationId}, ${memberUser.workspaceId},
           ${memberUser.user.id}, ${input.runId}, 'file', ${db.json(provenance as never)},
           ${`req-${versionId}`}, ${sha256Digest(`req-${versionId}`)}, ${input.createdAt})`;

      if (input.receipt) {
        const receiptId = randomUUID();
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
      return { versionId, objectId, checksum };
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
            entries: [],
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
      const runId = randomUUID();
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

      // 1) Research Figure Bundle (v1 & v2 with identical axes so overlay compare is unlocked!)
      const figSeries = randomUUID();
      const figV1 = await seedVersion({
        seriesId: figSeries,
        version: 1,
        runId,
        fileName: 'lifepo4_rate_v1.json',
        title: 'LiFePO4 倍率充放电曲线',
        manifestType: 'research-figure-bundle',
        mediaType: 'image/png',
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
                detail: '预印本尚未入正式索引，需人工核验',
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
        createdAt: '2026-12-11T07:00:00.000Z',
      });
      rasterObjectId = raster.objectId;
      rasterVersionId = raster.versionId;
      await seedPngCandidate({
        threadId,
        runId,
        receiptId: candidateId,
        path: candidatePath,
        requestId: candidateRequestId,
        bytes: candidateBytes,
        createdAt: '2026-12-11T07:05:00.000Z',
      });
      // 4) Pending Warn Draft Receipt (unlinked warn -> human override -> shows override status with zero blank screen)
      await fixture.db`
        insert into allrice_science_delivery_receipts
          (id, organization_id, workspace_id, owner_id, thread_id, run_id, request_id,
           pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
           output_tree_digest, deliverable_version_id, draft_object_id, citation_verdict,
           citation_summary, env_lock, created_at)
        values
          (${randomUUID()}, ${memberUser.organizationId}, ${memberUser.workspaceId},
           ${memberUser.user.id}, ${threadId}, ${runId}, 'rcpt-warn-draft',
           ${MATERIALS_SCIENCE_PACK_ID}, ${MATERIALS_SCIENCE_PACK_VERSION},
           'research-figure-bundle', ${sha256Digest('warn-draft')},
           ${sha256Digest('warn-in')}, ${sha256Digest('warn-out')},
           null, null, 'warn',
           ${fixture.db.json({
             title: '待人工核验的预印本候选图',
             totalCitations: 1,
             verifiedCount: 0,
             warnCount: 1,
             blockedCount: 0,
             warningIds: ['warn:doi:10.48550/arxiv.2602.00456'],
             entries: [
               {
                 id: 'ref-1',
                 doi: '10.48550/arxiv.2602.00456',
                 title: 'Solid-state electrolyte impedance preprint',
                 status: 'warn_unverified',
                 sources: { crossref: 'timeout' },
                 reasons: ['crossref_timeout'],
               },
             ],
           } as never)},
           ${fixture.db.json({} as never)},
           '2026-12-11T09:08:00.000Z')`;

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

      await fixture.db`
        insert into allrice_science_delivery_receipts
          (id, organization_id, workspace_id, owner_id, thread_id, run_id, request_id,
           pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
           output_tree_digest, citation_verdict, citation_summary, created_at)
        select gen_random_uuid(), ${memberUser.organizationId}, ${memberUser.workspaceId},
          ${memberUser.user.id}, ${threadId}, ${runId}, 'history-' || n,
          ${MATERIALS_SCIENCE_PACK_ID}, ${MATERIALS_SCIENCE_PACK_VERSION}, 'research-figure-bundle',
          ${sha256Digest('blocked')}, ${sha256Digest('in')}, ${sha256Digest('out')}, 'blocked',
          jsonb_build_object('title', '历史阻断 ' || n),
          '2026-12-11T09:00:00Z'::timestamptz - n * interval '1 second'
        from generate_series(1, 20) as n`;
      const require = createRequire(import.meta.url);
      const { build } = createRequire(require.resolve('tsx'))('esbuild');
      const built = await build({
        absWorkingDir: process.cwd(),
        entryPoints: ['apps/web/test/science-review-board-e2e-page.tsx'],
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

      server = createServer(async (req, res) => {
        try {
          const url = new URL(req.url!, origin);
          const path = url.pathname;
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
            } else if (
              parts[3] === 'd-entry' &&
              parts[4] === 'employees' &&
              parts[5] &&
              parts[6] === 'science' &&
              parts[7] === 'receipts' &&
              parts[8] &&
              parts[9] === 'override' &&
              request.method === 'POST'
            ) {
              // Harness bridge for PR-2A's override endpoint (enforcing warn-only verdict guard against real PG).
              const body = (await request.json()) as {
                candidateDigest: string;
                warningIds: string[];
                reason: string;
              };
              const [rcpt] = await fixture.db<{ citation_verdict: string }[]>`
                select citation_verdict
                from allrice_science_delivery_receipts
                where id = ${parts[8]}
                  and organization_id = ${memberUser.organizationId}
                  and workspace_id = ${memberUser.workspaceId}`;
              if (!rcpt || rcpt.citation_verdict !== 'warn') {
                result = Response.json(
                  { message: 'Only warn receipts may be overridden' },
                  { status: 403 },
                );
              } else {
                await fixture.db`
                  insert into allrice_science_gate_overrides
                    (id, receipt_id, organization_id, workspace_id, actor_id,
                     candidate_digest, warning_ids, reason)
                  values
                    (${randomUUID()}, ${parts[8]}, ${memberUser.organizationId},
                     ${memberUser.workspaceId}, ${memberUser.user.id},
                     ${body.candidateDigest}, ${fixture.db.json(body.warningIds)},
                     ${body.reason})`;
                result = Response.json({ ok: true });
              }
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
            threadId:
              path === '/preview-failure' ? previewFailureThreadId : threadId,
            employees: [empEnabled, empOptedOut],
            candidatePath,
            formalDelivery: {
              objectId: rasterObjectId,
              scienceBundle: {
                seriesId: rasterSeriesId,
                versionId: rasterVersionId,
              },
            },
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
      server?.closeAllConnections();
      if (server) await new Promise<void>((done) => server.close(() => done()));
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      if (fixture) await fixture.close();
      expect(failures).toEqual([]);
    }, 30_000);

    it('annotates a raster-only delivery and restores the last selection while revalidating', async () => {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 900 },
      });
      let release!: () => void;
      const heldList = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holdList = false;
      let rasterRevoked = false;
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
        for (const objectId of [rasterObjectId, structuredRasterObjectId]) {
          await page.route(
            `**/deliverables/${objectId}/download?*`,
            (route) => {
              expect(
                route.request().headers()['x-allrice-expected-viewer-id'],
              ).toBe(memberUser.user.id);
              if (rasterRevoked) return route.fulfill({ status: 403 });
              return route.fulfill({
                contentType: 'image/png',
                path: 'apps/web/lib/runtime/fixtures/met166-cjk-chart.png',
              });
            },
          );
        }
        const otherRasterId = randomUUID();
        const otherVersionId = randomUUID();
        await page.route(
          `**/deliverables/${otherRasterId}/download?*`,
          (route) =>
            route.fulfill({ contentType: 'image/png', body: grayscalePng(3) }),
        );
        await page.route(
          `**/science/bundles/${rasterSeriesId}?*`,
          async (route) => {
            if (!comparison) return route.continue();
            const response = await route.fetch();
            const payload = await response.json();
            const original = payload.versions[0];
            const newer = {
              ...original,
              version: 2,
              versionId: otherVersionId,
              parentVersionId: rasterVersionId,
              title: '独立第二版',
              annotations: [],
              preview: {
                ...original.preview,
                rasterObjectId: otherRasterId,
                ...(comparison === 'mixed' && {
                  figure: {
                    curves: [
                      { id: 'curve', label: '曲线', points: [{ x: 1, y: 2 }] },
                    ],
                  },
                }),
              },
            };
            return route.fulfill({
              response,
              json: { ...payload, versions: [original, newer] },
            });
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
        await page
          .getByRole('img', { name: /LiFePO4.*高分辨率静态渲染图/ })
          .waitFor();
        await page.getByRole('button', { name: '切回交互图谱' }).click();
        await page.getByRole('img', { name: /LiFePO4.*科学图谱/ }).waitFor();
        await page
          .getByRole('button', { name: /同名旧版 NaCl_XRD.png · v1/ })
          .click();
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
        await page.getByRole('textbox', { name: '修订意见内容' }).fill(comment);
        await page.getByRole('button', { name: '保存标注' }).click();
        await page.getByText(comment, { exact: true }).waitFor();
        await page
          .getByRole('button', { name: '填入对话草稿（零误发）' })
          .click();
        await expect
          .poll(() => page.getByTestId('native-composer-input').inputValue())
          .toContain(comment);
        expect(
          await page.getByTestId('composer-submit-count').textContent(),
        ).toContain('自动发送次数：0');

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
          .toBeGreaterThan(3);
        await expect
          .poll(() =>
            newerImage.evaluate((img: HTMLImageElement) => img.naturalWidth),
          )
          .toBe(3);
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
          await page.getByRole('button', { name: /同名旧版 NaCl_XRD/ }).count(),
        ).toBe(0);
      } finally {
        release();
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

    it('distinguishes pending, opted out and failed pack reads when reopening the DSH pane after cache expiry', async () => {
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
          if (++reads % 2 === 1) {
            if (reads === 1) await pending;
            await route.fulfill({ json: packs });
          } else {
            await route.fulfill({ status: reads === 6 ? 403 : 503 });
          }
        });
        await page.goto(`${origin}/?pack-slot`);
        const disabled = page.getByText('当前员工未启用材料科研能力包');
        await page
          .getByRole('status')
          .getByText('正在加载科研评审板…')
          .waitFor();
        expect(await disabled.count()).toBe(0);
        release();
        await disabled.waitFor();
        expect(reads).toBe(1);

        const toggle = page.getByRole('button', { name: '切换侧栏' });
        await toggle.click();
        await disabled.waitFor({ state: 'hidden' });
        await page.clock.setFixedTime(new Date(now + 30_000));
        await toggle.click();
        const failure = page
          .getByRole('alert')
          .getByText('暂时无法读取材料科研能力包状态');
        await failure.waitFor();
        expect(await disabled.count()).toBe(0);
        expect(reads).toBe(2);
        await page.getByRole('button', { name: '重试加载' }).click();
        await disabled.waitFor();
        expect(reads).toBe(3);
        await toggle.click();
        await page.clock.setFixedTime(new Date(now + 60_000));
        await toggle.click();
        await failure.waitFor();
        expect(reads).toBe(4);
        await toggle.click();
        await failure.waitFor({ state: 'hidden' });
        await toggle.click();
        await disabled.waitFor();
        expect(reads).toBe(5);
        await toggle.click();
        await page.clock.setFixedTime(new Date(now + 90_000));
        await toggle.click();
        await page
          .getByRole('alert')
          .getByText(/确认你仍有权访问/)
          .waitFor();
        expect(
          await page.getByRole('button', { name: '重试加载' }).count(),
        ).toBe(0);
        await toggle.click();
        await failure.waitFor({ state: 'hidden' });
        await toggle.click();
        await failure.waitFor();
        expect(reads).toBe(6);
      } finally {
        release();
        await page.close();
      }
    });

    it('opens the exact warned occurrence after pack cache expiry and revokes the preview when closing the board', async () => {
      const packs = await listMeIndustryPacks(
        memberUser.context,
        memberUser.workspaceId,
        {},
        fixture.db,
      );
      const page = await browser.newPage();
      let reads = 0;
      let optedOut = false;
      let exactReads = 0;
      page.on('request', (request) => {
        if (new URL(request.url()).searchParams.has('requestId')) exactReads++;
      });
      try {
        await page.context().addCookies([
          {
            name: 'fixture_session',
            value: memberUser.session.token,
            url: origin,
          },
        ]);
        const now = Date.now();
        await page.clock.setFixedTime(new Date(now));
        await page.route('**/api/v1/me/industry-packs?*', async (route) => {
          reads++;
          await route.fulfill({
            json: optedOut
              ? {
                  ...packs,
                  packs: packs.packs.map((pack) => ({
                    ...pack,
                    employees: pack.employees.map((employee) => ({
                      ...employee,
                      enabled: false,
                      optedOut: true,
                    })),
                  })),
                }
              : packs,
          });
        });
        await page.addInitScript(() => {
          const revoke = URL.revokeObjectURL.bind(URL);
          const revoked: string[] = [];
          Object.assign(window, { revoked });
          URL.revokeObjectURL = (url: string) => {
            revoked.push(url);
            revoke(url);
          };
        });
        const initialPack = page.waitForResponse((response) =>
          response.url().includes('/api/v1/me/industry-packs?'),
        );
        await page.goto(`${origin}/?pack-actions`);
        const toggle = page.getByRole('button', { name: '切换交付卡片' });
        await initialPack;
        await toggle.waitFor();
        expect(reads).toBe(1);
        await page.clock.setFixedTime(new Date(now + 30_000));
        await toggle.click();
        const exact = page.waitForRequest(
          (request) =>
            new URL(request.url()).searchParams.get('requestId') ===
            candidateRequestId,
        );
        await page.getByRole('button', { name: '查看详情' }).click();
        await exact;
        const link = page.getByRole('button', { name: '去科研评审板核验' });
        await link.waitFor();
        expect(reads).toBe(2);
        const preview = page.waitForResponse((response) =>
          response.url().includes(`/${candidateId}/preview?`),
        );
        await link.click();
        const response = await preview;
        expect(response.ok()).toBe(true);
        const image = page.getByRole('img', { name: 'NaCl_XRD.png' });
        await image.waitFor();
        const blobUrl = await image.getAttribute('src');
        expect(blobUrl).toMatch(/^blob:/);
        // Read the exact object URL that the browser preview consumes. The
        // locked Chromium's DevTools response probe can lose a consumed body.
        expect(
          await image.evaluate(async (element) => {
            const blob = await fetch((element as HTMLImageElement).src);
            return Array.from(new Uint8Array(await blob.arrayBuffer()));
          }),
        ).toEqual([...candidateBytes]);
        expect(
          await page.getByText('待核验候选预览 · 未正式交付').isVisible(),
        ).toBe(true);
        expect(
          await page.getByRole('heading', { name: /同名旧版/ }).count(),
        ).toBe(0);
        expect(
          await page
            .getByRole('button', { name: /同名旧版 NaCl_XRD.png · v1/ })
            .count(),
        ).toBe(1);
        await assertNoOverflowAndCapture(page, {
          width: 1440,
          height: 900,
          theme: 'light',
          fileName: 'prb-preview-1440-light.png',
        });
        await assertNoOverflowAndCapture(page, {
          width: 1440,
          height: 900,
          theme: 'dark',
          fileName: 'prb-preview-1440-dark.png',
        });
        await assertNoOverflowAndCapture(page, {
          width: 390,
          height: 844,
          theme: 'light',
          fileName: 'prb-preview-390-light.png',
        });
        await assertNoOverflowAndCapture(page, {
          width: 390,
          height: 844,
          theme: 'dark',
          fileName: 'prb-preview-390-dark.png',
        });
        expect(
          await page
            .getByRole('button', { name: /已阻断：历史阻断 20/ })
            .count(),
        ).toBe(0);
        await page.getByText('阻断历史', { exact: true }).click();
        await page.getByRole('button', { name: '更多阻断记录' }).click();
        await page
          .getByRole('button', { name: /已阻断：历史阻断 20/ })
          .waitFor();
        expect(await image.isVisible()).toBe(true);
        await page.clock.setFixedTime(new Date(now + 60_000));
        await toggle.click();
        expect(reads).toBe(2);
        await expect
          .poll(() =>
            page.evaluate(
              () => (window as Window & { revoked?: string[] }).revoked,
            ),
          )
          .toContain(blobUrl);
        const earlierExactReads = exactReads;
        optedOut = true;
        await page.clock.setFixedTime(new Date(now + 90_000));
        await toggle.click();
        await page.getByRole('button', { name: '查看详情' }).click();
        await page.getByText('文件尚未归档到交付成果。').waitFor();
        expect(await link.count()).toBe(0);
        expect(exactReads).toBe(earlierExactReads);
        expect(reads).toBe(3);
      } finally {
        await page.close();
      }
    });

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
          await page.route(
            `**/deliverables/${rasterObjectId}/download?*`,
            (route) =>
              route.fulfill({
                contentType: 'image/png',
                path: 'apps/web/lib/runtime/fixtures/met166-cjk-chart.png',
              }),
          );
          await page.goto(`${origin}/?formal-actions`);
          const guide = page.getByRole('button', {
            name: /科研评审板.*查看科研产物/,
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
          await page
            .getByRole('button', { name: /同名旧版 NaCl_XRD.png · v1/ })
            .waitFor();

          await page.getByRole('button', { name: '切换交付卡片' }).click();
          await page
            .getByRole('button', { name: '查看详情', exact: true })
            .click();
          const exactRead = page.waitForResponse(
            `**/science/bundles/${rasterSeriesId}?*`,
          );
          await page.getByRole('button', { name: '科研评审板中查看' }).click();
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
          await page
            .getByRole('button', { name: '查看详情', exact: true })
            .click();
          await page.getByRole('button', { name: '科研评审板中查看' }).click();
          await image.waitFor();
          await page
            .getByRole('button', { name: '模拟交付侧栏确认撤权' })
            .click();
          await image.waitFor({ state: 'detached' });
          expect(
            await page
              .getByRole('button', { name: /同名旧版 NaCl_XRD.png · v1/ })
              .count(),
          ).toBe(0);
        } finally {
          await page.close();
        }
      },
    );

    it(
      'keeps the review board usable when the first candidate exceeds the preview pixel limit',
      { timeout: 20_000 },
      async () => {
        const db = fixture.db;
        const runId = randomUUID();
        await db`
        insert into allrice_chat_sessions
          (id, organization_id, workspace_id, owner_id, title, visibility,
           employee_assignment_id, employee_version_id, employee_instance_id, execution_generation)
        select ${previewFailureThreadId}, organization_id, workspace_id, owner_id, '预览限制回归', visibility,
               employee_assignment_id, employee_version_id, employee_instance_id, execution_generation
        from allrice_chat_sessions where id = ${threadId}`;
        await db`
        insert into allrice_runs (id, organization_id, workspace_id, owner_id, state)
        values (${runId}, ${memberUser.organizationId}, ${memberUser.workspaceId},
                ${memberUser.user.id}, 'succeeded')`;
        const oversizedId = randomUUID();
        const smallId = randomUUID();
        const largePng = grayscalePng(4096);
        for (const { receiptId, path, bytes, createdAt } of [
          {
            receiptId: oversizedId,
            path: '/work/large.png',
            bytes: largePng,
            createdAt: '2026-12-11T07:06:00.000Z',
          },
          {
            receiptId: smallId,
            path: '/work/small.png',
            bytes: candidateBytes,
            createdAt: '2026-12-11T07:05:00.000Z',
          },
        ]) {
          await seedPngCandidate({
            threadId: previewFailureThreadId,
            runId,
            receiptId,
            path,
            requestId: `dsh-delivery:${sha256Digest(path).slice(7)}:${sha256Digest(receiptId).slice(7)}`,
            bytes,
            createdAt,
          });
        }
        await db`
        insert into allrice_science_delivery_receipts
          (id, organization_id, workspace_id, owner_id, thread_id, run_id, request_id,
           pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
           output_tree_digest, citation_verdict, citation_summary)
        select gen_random_uuid(), organization_id, workspace_id, owner_id, ${previewFailureThreadId}, ${runId}, 'blocked-preview-test',
               pack_id, pack_version, manifest_type, candidate_digest, input_tree_digest,
               output_tree_digest, citation_verdict, jsonb_build_object('title', '独立阻断历史')
        from allrice_science_delivery_receipts
        where thread_id = ${threadId} and request_id = 'rcpt-blocked-draft'`;

        const page = await browser.newPage();
        const readObject = vi.spyOn(runtimeFixtureStorage(db), 'get');
        let deniedReads = 0;
        page.on('request', (request) => {
          if (request.url().includes(`/${oversizedId}/preview?`)) deniedReads++;
        });
        try {
          await page.context().addCookies([
            {
              name: 'fixture_session',
              value: memberUser.session.token,
              url: origin,
            },
          ]);
          const packs = await listMeIndustryPacks(
            memberUser.context,
            memberUser.workspaceId,
            {},
            fixture.db,
          );
          await page.route('**/api/v1/me/industry-packs?*', (route) =>
            route.fulfill({ json: packs }),
          );
          const preview = page.waitForResponse(
            (res) => res.url().includes(`/${oversizedId}/preview?`),
            { timeout: 5_000 },
          );
          await page.goto(`${origin}/preview-failure`);
          const response = await preview;
          expect(response.status()).toBe(404);
          const deniedBytes = await page.request.get(response.url(), {
            headers: await response.request().allHeaders(),
          });
          expect(deniedBytes.status()).toBe(404);
          expect((await deniedBytes.body()).byteLength).toBe(0);
          expect(readObject).toHaveBeenCalledWith(
            expect.objectContaining({ checksum: sha256Digest(largePng) }),
          );
          const message = page.getByText('此候选文件当前无法预览。');
          await message.waitFor({ timeout: 5_000 });
          const readsBeforeRefresh = deniedReads;

          const [reloaded] = await Promise.all([
            page.waitForResponse(
              (res) => res.url().includes('/science/bundles?'),
              { timeout: 5_000 },
            ),
            page
              .getByRole('button', { name: '刷新科研评审板' })
              .click({ timeout: 5_000 }),
          ]);
          expect(reloaded.ok()).toBe(true);
          await message.waitFor({ timeout: 5_000 });
          const [validPreview] = await Promise.all([
            page.waitForResponse(
              (res) => res.url().includes(`/${smallId}/preview?`),
              { timeout: 5_000 },
            ),
            page
              .getByRole('button', { name: /待核验：\s*small\.png/ })
              .click({ timeout: 5_000 }),
          ]);
          expect(validPreview.status()).toBe(200);
          await page
            .getByRole('img', { name: 'small.png' })
            .waitFor({ timeout: 5_000 });
          await page
            .getByText('阻断历史', { exact: true })
            .click({ timeout: 5_000 });
          await page
            .getByRole('button', { name: /已阻断：\s*独立阻断历史/ })
            .waitFor({ timeout: 5_000 });
          expect(deniedReads).toBe(readsBeforeRefresh);
        } finally {
          readObject.mockRestore();
          await page.close();
        }
      },
    );

    it(
      'verifies 3 bundle views, drag/keyboard annotations, v1/v2 compare, L1 warn/not_applicable/blocked popovers, Option A draft (0 auto-send), 403 cache clearing, and 4 viewports',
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
        let forbiddenApiCount = 0;
        const apiTrace: string[] = [];
        page.on('pageerror', (err) => pageErrors.push(err.message));
        page.on('console', (msg) => {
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

        // Legacy clients can receive an empty ID array alongside item-level warning IDs.
        let suppliedEmptyIds = false;
        let stripWarningIds = true;
        await page.route('**/science/bundles/*', async (route) => {
          const response = await route.fetch();
          const body = await response.json();
          for (const version of body.versions ?? []) {
            if (
              stripWarningIds &&
              version.receipt?.citationVerdict === 'warn'
            ) {
              version.receipt.citationSummary.warningIds = [];
              suppliedEmptyIds = true;
            }
          }
          await route.fulfill({ response, json: body });
        });
        await page.goto(origin, { waitUntil: 'networkidle' });

        // 1) Initial load: Figure bundle v2 (latest) visible with L1 warn badge.
        await page.getByRole('heading', { name: '科研评审板' }).waitFor({
          state: 'visible',
        });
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
        expect(composerValue).toContain('保留 v2 原文件，使用新文件名');
        expect(composerValue).toContain(
          'manifest.json 一起用一次 present 交付',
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

        // 3) Test L1 Warn Popover + Human Override + Esc close
        await page.getByRole('button', { name: 'v2', exact: true }).click();
        const l1Btn = page.getByRole('button', {
          name: '查看 L1 引用核验明细',
        });
        await l1Btn.click();
        await page
          .getByText('L1 文献引用核验回执')
          .waitFor({ state: 'visible' });
        await page
          .getByText('10.48550/arXiv.2601.00123')
          .waitFor({ state: 'visible' });
        expect(suppliedEmptyIds).toBe(true);
        await page
          .getByText('此回执缺少待核验条目标识，请刷新后核对。')
          .waitFor();
        expect(
          await page.getByRole('button', { name: '确认已核验并放行' }).count(),
        ).toBe(0);
        stripWarningIds = false;
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: '刷新科研评审板' }).click();
        await page
          .getByRole('heading', { name: /LiFePO4 倍率充放电曲线 · v2/ })
          .waitFor();
        await l1Btn.click();
        await page
          .getByRole('textbox', { name: '人工核验放行依据' })
          .fill('已人工比对 arXiv 原文与实验参数，确认数据来源可靠');
        expect(suppliedEmptyIds).toBe(true);
        const approval = page.waitForRequest(
          (req) => req.url().endsWith('/override') && req.method() === 'POST',
        );
        await page.getByRole('button', { name: '确认已核验并放行' }).click();
        expect((await approval).postDataJSON().warningIds).toEqual([
          'warn-preprint-1',
        ]);
        await page
          .getByText('已记录 L1 人工核验放行')
          .waitFor({ state: 'visible' });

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
          await page
            .getByRole('button', { name: '查看 L1 引用核验明细' })
            .textContent(),
        ).toBe('L1 · 0 条引用');
        await page
          .getByRole('button', { name: '查看 L1 引用核验明细' })
          .click();
        await page
          .getByText('L1 文献引用核验回执')
          .waitFor({ state: 'visible' });
        expect(await page.getByText(/检测到撤稿或疑似捏造引用/).count()).toBe(
          0,
        );
        await page.keyboard.press('Escape');
        await page
          .getByText('L1 文献引用核验回执')
          .waitFor({ state: 'hidden' });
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

        // 6) Switch to Pending Warn Draft Receipt -> override with 6-char reason (aligns min(5)) -> stays visible & displays recorded override (P1-2)
        await page
          .getByRole('button', { name: /待核验：待人工核验的预印本候选图/ })
          .click();
        await page
          .getByText(/候选产物存在待人工核验的文献引用/)
          .waitFor({ state: 'visible' });
        await page
          .getByRole('button', { name: '查看 L1 引用核验明细' })
          .click();
        await page
          .getByRole('textbox', { name: '人工核验放行依据' })
          .fill('已核对原文无误');
        const overrideRequest = page.waitForRequest(
          (request) =>
            request.method() === 'POST' && request.url().endsWith('/override'),
        );
        await page.getByRole('button', { name: '确认已核验并放行' }).click();
        expect((await overrideRequest).postDataJSON()).toMatchObject({
          warningIds: ['warn:doi:10.48550/arxiv.2602.00456'],
        });
        await page
          .getByText('已记录 L1 人工核验放行')
          .waitFor({ state: 'visible' });
        await page
          .getByText(/候选产物已记录人工核验放行/)
          .waitFor({ state: 'visible' });
        await page
          .getByRole('button', { name: '查看 L1 引用核验明细' })
          .click();
        await page
          .getByText('已记录人工核验放行', { exact: true })
          .waitFor({ state: 'visible' });
        expect(
          await page.getByRole('button', { name: '确认已核验并放行' }).count(),
        ).toBe(0);
        await page.keyboard.press('Escape');

        // 7) Switch to Blocked Draft Receipt -> open L1 Popover -> verify ZERO override button!
        await page.getByText('阻断历史', { exact: true }).click();
        await page
          .getByRole('button', { name: /已阻断：含撤稿文献的候选报告/ })
          .click();
        await page
          .getByText(/候选产物已被 L1 引用闸门强制阻断/)
          .waitFor({ state: 'visible' });
        expect(
          await page
            .getByRole('button', { name: '查看 L1 引用核验明细' })
            .textContent(),
        ).toContain('L1 已阻断 · 1 异常');
        await page
          .getByRole('button', { name: '查看 L1 引用核验明细' })
          .click();
        await page
          .getByText('10.1038/s41586-023-05742-0')
          .waitFor({ state: 'visible' });
        expect(
          await page.getByRole('button', { name: '确认已核验并放行' }).count(),
        ).toBe(0);

        // Capture Screenshot 4: 390x844 Dark (Blocked L1 Popover open on mobile width, 0 horizontal overflow)
        await assertNoOverflowAndCapture(page, {
          width: 390,
          height: 844,
          theme: 'dark',
          fileName: 'pr2b-board-390-dark.png',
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
        expect(unexpectedConsoleErrors).toEqual([]);
        await context.close();
      },
    );
  },
);
