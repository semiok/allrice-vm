import {
  EmployeeContentManifestSchema,
  PersonalSceneActivationRequestSchema,
  UuidSchema,
  type RequestContext,
} from '@allrice/contracts';
import { notifyDEntryWorkflowChange } from './personal-scene-change.ts';
import { withDedicatedCallerTransaction } from '../business-runtime/caller-transaction.ts';
import { getDatabase } from '../core/client.ts';
import { dEntryWorkflowSkill } from './d-entry-workflow-skills.ts';
import { DataAccessError } from '../data.ts';
import { runtimePolicyDigest } from '../runtime-policy-digest.ts';
import { mutateEmployeeContentInTransaction } from './employee-content.ts';
import { resolvePersonalEmployeeContentTarget } from './employee-content-target.ts';
import {
  EmployeeContentError,
  type ContentSql,
} from './employee-content-model.ts';
import { canUsePersonalEmployeeScenes } from './employee-instance-policy.ts';
import { getEmployeeInstance } from './employee-instances.ts';
import {
  parsePersonalSceneContentRef,
  readPersonalSceneSkillInTransaction,
} from './personal-scene-skills.ts';
import { assertPersonalSceneNamespace } from './personal-scene-names.ts';

/** Suspend a 4.0 Workflow without deleting packages or changing authored bytes. */
export async function setPersonalSceneActivation(
  context: RequestContext,
  instanceId: string,
  sceneId: string,
  raw: unknown,
  requireCurrent: (context: RequestContext, tx: ContentSql) => Promise<void>,
  db = getDatabase(),
  beforeCommit?: (tx: ContentSql) => Promise<void>,
) {
  const input = PersonalSceneActivationRequestSchema.parse(raw);
  UuidSchema.parse(instanceId);
  const pin = parsePersonalSceneContentRef(input.expectedContentRef);
  if (pin.sceneId !== sceneId || input.workspaceId !== context.workspaceId)
    throw new EmployeeContentError('version_conflict');
  return withDedicatedCallerTransaction(db, async (tx) => {
    const authorize = async () => {
      await requireCurrent(context, tx);
      const instance = await getEmployeeInstance(context, instanceId, tx);
      if (!(await canUsePersonalEmployeeScenes(instance, tx)))
        throw new DataAccessError('not_found');
    };
    await authorize();
    const target = await resolvePersonalEmployeeContentTarget(
      context,
      instanceId,
      tx,
    );
    if (pin.setId !== target.setId)
      throw new EmployeeContentError('version_conflict');
    const mutation = {
      setId: target.setId,
      target: target.target,
      ownership: target.ownership,
      workspaceId: input.workspaceId,
      requestId: input.requestId,
      expectedRevision: input.expectedRevision,
      operation: 'save_draft' as const,
      changeSummary: input.enabled ? '本人启用工作场景' : '本人停用工作场景',
      manifest: {
        schemaVersion: 1 as const,
        common: [],
        scenes: [],
        declaredConflicts: [],
      },
      textEdits: [],
    };
    const receipt = await mutateEmployeeContentInTransaction(
      context,
      mutation,
      tx,
      {
        authorize,
        inputDigest: runtimePolicyDigest({
          operation: 'personal_scene_activation',
          input,
        }),
        publishOnSave: true,
        workflowActivation: { sceneId, enabled: input.enabled },
        // This writer changes only the native activation bit. Re-enable checks
        // the selected source and its namespace. Pause never introduces bytes.
        validateCandidate: async ({ revision }) => {
          if (input.enabled) {
            const { skill } = await readPersonalSceneSkillInTransaction(
              context,
              instanceId,
              { contentRef: input.expectedContentRef },
              tx,
              true,
            );
            const eligible = { ...skill };
            delete eligible.nativeDisabled;
            if (!dEntryWorkflowSkill(eligible))
              throw new EmployeeContentError('validation_failed');
            await assertPersonalSceneNamespace(
              tx,
              context,
              await getEmployeeInstance(context, instanceId, tx),
              [{ sceneId, name: skill.nativeName }],
              { includeOfficial: true },
            );
          }
          return {
            resolved: [],
            validation: {
              valid: true,
              issues: [],
              dependencyDigest: runtimePolicyDigest(revision.manifest),
              semanticConsistency: 'not_proven' as const,
            },
          };
        },
        buildInput: async (row) => {
          if (!row || row.active_revision_id !== pin.revisionId)
            throw new EmployeeContentError('version_conflict');
          const [active] = await tx<{ manifest: unknown }[]>`
          select manifest from allrice_employee_content_revisions
          where set_id=${row.id} and id=${pin.revisionId}`;
          if (!active) throw new EmployeeContentError('source_changed');
          const manifest = EmployeeContentManifestSchema.parse(active.manifest);
          const scene = manifest.scenes.find((item) => item.id === sceneId);
          if (
            !scene?.references.some(
              (ref) =>
                ref.sourceKind === 'procedure' &&
                ref.revisionId === pin.sourceRevisionId,
            )
          )
            throw new EmployeeContentError('version_conflict');
          const { nativeDisabled, ...definition } = scene;
          if (Boolean(nativeDisabled) === !input.enabled)
            throw new EmployeeContentError('version_conflict');
          const updated = input.enabled
            ? definition
            : { ...definition, nativeDisabled: true as const };
          return {
            ...mutation,
            manifest: {
              ...manifest,
              scenes: manifest.scenes.map((item) =>
                item.id === sceneId ? updated : item,
              ),
            },
          };
        },
      },
    );
    if (!receipt.active) throw new EmployeeContentError('source_changed');
    await notifyDEntryWorkflowChange(tx, context, instanceId);
    if (beforeCommit) await beforeCommit(tx);
    return {
      instanceId,
      sceneId,
      requestId: input.requestId,
      enabled: input.enabled,
      revision: receipt.revision,
    };
  });
}
