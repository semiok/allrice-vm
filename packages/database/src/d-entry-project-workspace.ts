import {
  ProjectWorkspaceCommandSchema,
  projectSourceLimits,
  projectWorkflowBudget,
  type ProjectSnapshot,
  type ProjectVersionRef,
  type RuntimeContentRef,
  type StoragePort,
} from '@allrice/contracts';
import { readArtifactBytes } from './artifact-review.ts';
import type { TransactionSql } from 'postgres';
import type { DEntryToolOperationClaim } from './d-entry-tool-operation-claim.ts';
import { cloudStableId } from './cloud-execution.ts';
import { getDatabase } from './core/client.ts';
import { lockWorkspaceStorageQuota } from './core/storage-quota.ts';
import {
  withDEntryDataAction,
  type DEntryDataAction,
} from './d-entry-data-action.ts';
import {
  publishDEntryNativeData,
  stageDEntryNativeData,
  type RenderedDEntryData,
} from './d-entry-data-publication.ts';
import {
  readDEntryOperationInputFile,
  readDEntryRunInputFile,
} from './d-entry-operation-files.ts';
import {
  projectExecutionReport,
  projectSourceArchive,
  projectSourceDiff,
} from './project-delivery.ts';
import { createRuntimeOperationLedger } from './runtime-ledger/ledger.ts';
import { ensureRuntimeOperationRoot } from './runtime-ledger/root-service.ts';
import {
  applyProjectProposal,
  makeProjectSnapshot,
  parseProjectSnapshotBytes,
  projectFail as fail,
  projectFileText,
  projectSourceFile,
} from './project-source.ts';

export async function readDEntryProjectSourceFact(
  tx: TransactionSql,
  session: DEntryToolOperationClaim['session'],
  source: RuntimeContentRef,
) {
  const { organizationId, workspaceId, personId, threadId } = session;
  const versions = await tx<
    {
      project_id: string;
      object_id: string;
      version_id: string;
      series_id: string;
      version: number;
    }[]
  >`
    select event.metadata->>'projectId' as project_id,v.id as version_id,v.object_id,v.series_id,v.version
    from allrice_audit_events event
    join allrice_deliverable_versions v on v.id=event.resource_id
      and v.organization_id=event.organization_id and v.workspace_id=event.workspace_id and v.owner_id=event.actor_id
    where event.organization_id=${organizationId} and event.workspace_id=${workspaceId}
      and event.actor_id=${personId} and event.action='project.a5.saved' and event.metadata->>'checksum'=${source.checksum}
      and event.resource_type='deliverable_version' and event.reason='exact_native_project_source'
      and v.session_id=${threadId}
      and (${source.kind === 'storage_object'} and v.object_id=${source.id}
        or ${source.kind !== 'storage_object'} and v.id=${source.id})
    limit 2 for share of event,v`;
  const [version] = versions;
  if (!version || versions.length !== 1) fail('source_unavailable');
  if (
    source.kind === 'deliverable_version' &&
    (source.objectId !== version.object_id ||
      source.seriesId !== version.series_id ||
      source.version !== version.version)
  )
    fail('source_changed');
  const object = await readDEntryOperationInputFile(tx, session, {
    objectId: version.object_id,
    checksum: source.checksum,
  });
  return {
    object,
    projectId: version.project_id,
    versionId: version.version_id,
  };
}

export async function readDEntryRecordedProjectSource(
  tx: TransactionSql,
  session: DEntryToolOperationClaim['session'],
  source: RuntimeContentRef,
  storage: StoragePort,
) {
  const fact = await readDEntryProjectSourceFact(tx, session, source);
  const document = parseProjectSnapshotBytes(
    await readArtifactBytes(
      storage,
      fact.object,
      projectSourceLimits.snapshotBytes,
    ),
  );
  if (document.projectId !== fact.projectId) fail('project_mismatch');
  return { ...fact, document };
}

/** Pure source work uses the exact native caller and scope. Saved versions
 * never rely on a fabricated Job, or on a model-supplied filesystem path. */
export async function executeDEntryProjectWorkspace(
  authority: DEntryDataAction,
  storage: StoragePort,
  db = getDatabase(),
) {
  const args = ProjectWorkspaceCommandSchema.parse(authority.arguments);
  const { organizationId, workspaceId, personId } = authority.claim.session;
  const { runId } = authority;
  const tool = 'workspace.project';
  const readRecordedSource = (tx: TransactionSql, source: RuntimeContentRef) =>
    readDEntryRecordedProjectSource(
      tx,
      authority.claim.session,
      source,
      storage,
    );
  async function assertProjectOpen(
    tx: TransactionSql,
    project: ProjectVersionRef,
  ) {
    const [head] =
      await tx`select project_id from allrice_project_workspace_heads
        where project_id=${project.projectId} and root_run_id=${runId}
          and organization_id=${organizationId} and workspace_id=${workspaceId} and owner_id=${personId} for share`;
    if (!head) fail('project_not_open');
  }
  async function readProject(tx: TransactionSql, project: ProjectVersionRef) {
    await assertProjectOpen(tx, project);
    const current = await readRecordedSource(tx, project.snapshot);
    if (current.document.projectId !== project.projectId)
      fail('project_mismatch');
    return current;
  }
  if (args.action === 'deliver') {
    const project = args.project;
    const parentId = args.parentObjectId;
    const assertOutputParent = async (
      tx: TransactionSql,
      projectId: string,
    ) => {
      if (!parentId) return;
      const [parent] =
        await tx`select event.resource_id from allrice_audit_events event
        join allrice_deliverable_versions v on v.id=event.resource_id
          and v.organization_id=event.organization_id and v.workspace_id=event.workspace_id
          and v.owner_id=event.actor_id
        where v.session_id=${authority.claim.session.threadId} and v.object_id=${parentId}
          and event.organization_id=${organizationId} and event.workspace_id=${workspaceId}
          and event.actor_id=${personId} and event.action='project.a5.delivered'
          and event.metadata->>'projectId'=${projectId} for share of event`;
      if (!parent) fail('output_parent_unavailable');
    };
    type Part = {
      part: 'source' | 'report' | 'diff';
      content: RenderedDEntryData;
    };
    const { outputs, sourceDigest, report } = await db.begin((tx) =>
      withDEntryDataAction(tx, authority, tool, async () => {
        const { document } = await readProject(tx, project);
        const baseline = args.baseline
          ? (await readProject(tx, args.baseline)).document
          : null;
        if (baseline && baseline.projectId !== document.projectId)
          fail('project_mismatch');
        await assertOutputParent(tx, document.projectId);
        const changeSummary = `项目版本 ${project.snapshot.id}；源码 ${document.sourceDigest}`;
        const raw = await projectExecutionReport(
          {
            organizationId,
            workspaceId,
            runId,
            policySnapshot: { subjectId: personId },
          },
          project,
          tx,
        );
        const report = {
          ...raw,
          executions: raw.executions.filter(
            ({ sourceDigest }) => sourceDigest === document.sourceDigest,
          ),
        };
        const outputs: Part[] = [
          {
            part: 'source',
            content: {
              bytes: projectSourceArchive(document),
              fileName: 'project-source.zip',
              format: 'zip',
              mediaType: 'application/zip',
              changeSummary,
              ...(parentId ? { parentObjectId: parentId } : {}),
            },
          },
          {
            part: 'report',
            content: {
              bytes: Buffer.from(JSON.stringify(report, null, 2)),
              fileName: 'project-test-report.json',
              format: 'json',
              mediaType: 'application/json',
              changeSummary,
            },
          },
        ];
        const diff = baseline && projectSourceDiff(baseline, document);
        if (diff)
          outputs.push({
            part: 'diff',
            content: {
              bytes: Buffer.from(diff),
              fileName: 'project-changes.diff',
              format: 'text',
              mediaType: 'text/plain',
              changeSummary,
            },
          });
        return { outputs, sourceDigest: document.sourceDigest, report };
      }),
    );
    await stageDEntryNativeData(authority, tool, storage, outputs, db);
    return db.begin(async (tx) => {
      await lockWorkspaceStorageQuota(tx, organizationId, workspaceId);
      return withDEntryDataAction(tx, authority, tool, async () => {
        await readProject(tx, project);
        if (args.baseline) await readProject(tx, args.baseline);
        await assertOutputParent(tx, project.projectId);
        const files = [];
        for (const { part, content } of outputs) {
          const artifact = await publishDEntryNativeData(
            tx,
            authority,
            tool,
            storage,
            async () => content,
            part === 'source'
              ? async (version) => {
                  await tx`insert into allrice_audit_events(organization_id,workspace_id,actor_id,action,
                resource_type,resource_id,decision,reason,request_id,metadata)
                values(${organizationId},${workspaceId},${personId},'project.a5.delivered',
                'deliverable_version',${version.id},'recorded','exact_native_project_source',${authority.requestId},
                ${tx.json({
                  projectId: project.projectId,
                  sourceVersionId: project.snapshot.id,
                  checksum: version.checksum,
                  runId,
                  witnessId: authority.claim.witnessId,
                })})`;
                }
              : undefined,
            part,
            true,
          );
          files.push(artifact);
        }
        return {
          project,
          sourceDigest,
          artifacts: files.map(({ id, object, version }) => ({
            artifactId: id,
            versionId: id,
            objectId: object.id,
            fileName: version.fileName,
            checksum: object.checksum,
            downloadUrl: `/api/v1/files/${object.id}/download?workspaceId=${workspaceId}&name=${encodeURIComponent(version.fileName)}`,
          })),
          executed: false,
          saved: true,
          report,
        };
      });
    });
  }
  if (
    args.action === 'list' ||
    args.action === 'read' ||
    args.action === 'search'
  ) {
    const project = args.project;
    const authorize = () =>
      db.begin((tx) =>
        withDEntryDataAction(
          tx,
          authority,
          tool,
          async () => {
            await assertProjectOpen(tx, project);
            const fact = await readDEntryProjectSourceFact(
              tx,
              authority.claim.session,
              project.snapshot,
            );
            if (fact.projectId !== project.projectId) fail('project_mismatch');
            return fact;
          },
          'read',
        ),
      );
    const fact = await authorize();
    const document = parseProjectSnapshotBytes(
      await readArtifactBytes(
        storage,
        fact.object,
        projectSourceLimits.snapshotBytes,
      ),
    );
    const current = await authorize();
    if (
      current.object.id !== fact.object.id ||
      current.object.key !== fact.object.key ||
      current.versionId !== fact.versionId
    )
      fail('source_changed');
    if (document.projectId !== project.projectId) fail('project_mismatch');
    if (args.action === 'list')
      return {
        project: args.project,
        sourceDigest: document.sourceDigest,
        files: document.files.map(({ path, sha256, sizeBytes }) => ({
          path,
          sha256,
          sizeBytes,
        })),
      };
    if (args.action === 'read') {
      const file = document.files.find(({ path }) => path === args.path);
      if (!file) fail('file_not_found');
      const text = projectFileText(file);
      return {
        project: args.project,
        path: file.path,
        checksum: file.sha256,
        text: text.slice(args.offset, args.offset + args.limit),
        nextOffset:
          args.offset + args.limit < text.length
            ? args.offset + args.limit
            : null,
      };
    }
    const matches: { path: string; line: number; text: string }[] = [];
    let count = 0;
    for (const file of document.files) {
      let text: string;
      try {
        text = projectFileText(file);
      } catch {
        continue;
      }
      for (const [index, line] of text.split('\n').entries()) {
        if (!line.includes(args.query)) continue;
        if (count >= args.offset && matches.length < args.limit)
          matches.push({
            path: file.path,
            line: index + 1,
            text: line.slice(0, 500),
          });
        count++;
      }
    }
    return {
      project: args.project,
      matches,
      nextOffset:
        args.offset + matches.length < count
          ? args.offset + matches.length
          : null,
    };
  }
  return db.begin(async (tx) => {
    let prepared: ProjectSnapshot | undefined;
    const artifact = await publishDEntryNativeData(
      tx,
      authority,
      tool,
      storage,
      async () => {
        await withDEntryDataAction(tx, authority, tool, (task) =>
          ensureRuntimeOperationRoot(
            createRuntimeOperationLedger({
              database: db,
              admission: async () => fail('forbidden'),
            }),
            task,
            authority.claim.expiresAt,
            db,
            tx,
          ),
        );
        let parentObjectId: string | undefined;
        if (args.action === 'apply') {
          const prior = await readProject(tx, args.expectedHead);
          const [head] = await tx<
            { head_artifact_id: string; head_checksum: string }[]
          >`
          select head_artifact_id,head_checksum from allrice_project_workspace_heads
          where root_run_id=${runId} and project_id=${prior.document.projectId}
            and organization_id=${organizationId} and workspace_id=${workspaceId}
            and owner_id=${personId} for update`;
          if (
            head?.head_artifact_id !== prior.versionId ||
            head.head_checksum !== args.expectedHead.snapshot.checksum
          )
            fail('head_conflict');
          const [edits] = await tx<{ n: number }[]>`
          select coalesce(sum(revision),0)::int as n from allrice_project_workspace_heads
          where root_run_id=${runId} and organization_id=${organizationId} and workspace_id=${workspaceId} and owner_id=${personId}`;
          if (!edits || edits.n >= projectWorkflowBudget.edits)
            fail('workflow_budget_exhausted');
          prepared = applyProjectProposal(
            prior.document,
            args.proposal,
            args.expectedHead.snapshot,
          );
          parentObjectId = prior.object.id;
        } else if (args.source) {
          const { document } = await readRecordedSource(tx, args.source);
          prepared = makeProjectSnapshot(document.projectId, document.files, {
            source: args.source,
            ...(document.inputs ? { inputs: document.inputs } : {}),
          });
        } else {
          const files: ProjectSnapshot['files'] = [];
          const inputs: RuntimeContentRef[] = [];
          for (const file of args.files ?? []) {
            if ('text' in file) {
              if (file.text.includes('\0')) fail('binary_file');
              files.push(
                projectSourceFile(file.path, Buffer.from(file.text, 'utf8')),
              );
            } else {
              const object = await readDEntryRunInputFile(
                tx,
                runId,
                authority.claim,
                file,
              );
              const bytes = await readArtifactBytes(
                storage,
                object,
                projectSourceLimits.fileBytes,
              );
              files.push(projectSourceFile(file.path, bytes));
              inputs.push({
                kind: 'storage_object',
                id: object.id,
                checksum: file.checksum,
              });
            }
          }
          prepared = makeProjectSnapshot(
            cloudStableId(`a5-project:${runId}:${authority.claim.callKey}`),
            files,
            inputs.length ? { inputs } : {},
          );
        }
        return {
          bytes: Buffer.from(JSON.stringify(prepared)),
          fileName: `project-${prepared.projectId}.json`,
          format: 'json',
          mediaType: 'application/json',
          changeSummary:
            args.action === 'apply'
              ? '保存项目源码修改'
              : '保存项目源码与锁文件',
          ...(parentObjectId ? { parentObjectId } : {}),
        };
      },
      async (version) => {
        if (!prepared) fail('publication_unavailable');
        const { projectId } = prepared;
        if (args.action === 'apply') {
          await tx`update allrice_project_workspace_heads set head_artifact_id=${version.id},
          head_checksum=${version.checksum},revision=revision+1,updated_at=clock_timestamp()
          where root_run_id=${runId} and project_id=${projectId}
            and organization_id=${organizationId} and workspace_id=${workspaceId} and owner_id=${personId}`;
        } else {
          const [created] = await tx`insert into allrice_project_workspace_heads
          (organization_id,workspace_id,owner_id,root_run_id,project_id,head_artifact_id,head_checksum)
          values(${organizationId},${workspaceId},${personId},${runId},${projectId},${version.id},${version.checksum})
          on conflict(root_run_id,project_id) do nothing returning project_id`;
          if (!created) fail('already_open');
        }
        await tx`insert into allrice_audit_events(organization_id,workspace_id,actor_id,action,
        resource_type,resource_id,decision,reason,request_id,metadata)
        values(${organizationId},${workspaceId},${personId},'project.a5.saved','deliverable_version',
          ${version.id},'recorded','exact_native_project_source',${authority.requestId},
          ${tx.json({ projectId, checksum: version.checksum, runId, witnessId: authority.claim.witnessId })})`;
      },
    );
    const document =
      prepared ??
      (
        await readRecordedSource(tx, {
          kind: 'artifact',
          id: artifact.id,
          checksum: artifact.object.checksum!,
        })
      ).document;
    return {
      project: {
        projectId: document.projectId,
        snapshot: {
          kind: 'artifact',
          id: artifact.id,
          checksum: artifact.object.checksum!,
        },
      } satisfies ProjectVersionRef,
      sourceDigest: document.sourceDigest,
      version: artifact.version.version,
      fileCount: document.files.length,
      saved: true,
      executed: false,
    };
  });
}
