import {
  isNativeWorkflowMetadataSupported,
  type PersonalSceneSkill,
  type RequestContext,
} from '@allrice/contracts';
import type { ContentIdentity } from '../content-maintenance.ts';
import { runtimePolicyDigest } from '../runtime-policy-digest.ts';
import {
  EmployeeContentError,
  type ContentSql,
} from './employee-content-model.ts';
import { getEmployeeInstance } from './employee-instances.ts';
import { canUsePersonalEmployeeScenes } from './employee-instance-policy.ts';
import {
  listCurrentPersonalSceneDefinitions,
  listCurrentPersonalSceneDefinitionsInTransaction,
} from './personal-scene-skills.ts';

export function dEntryWorkflowSkill(scene: PersonalSceneSkill) {
  const { frontmatter } = scene;
  if (
    !frontmatter ||
    !isNativeWorkflowMetadataSupported(frontmatter) ||
    scene.resources.length ||
    scene.nativeDisabled ||
    scene.sources.length !== 1 ||
    scene.sources[0]?.reference.sourceKind !== 'procedure'
  )
    return;
  return {
    name: frontmatter.name,
    description: frontmatter.description,
    whenToUse: frontmatter.whenToUse,
    ...frontmatter.invocation,
    revision: runtimePolicyDigest({
      pin: scene.contentRef,
      bundleChecksum: scene.bundleChecksum,
      frontmatter,
    }),
    content: scene.content,
  };
}

export async function readDEntryWorkflowSkills(
  context: ContentIdentity & Pick<RequestContext, 'requestId'>,
  instanceId: string,
  signal: AbortSignal,
  name?: string,
  tx?: ContentSql,
) {
  signal.throwIfAborted();
  const instance = await getEmployeeInstance(context, instanceId, tx);
  if (!(await canUsePersonalEmployeeScenes(instance, tx))) return [];
  try {
    const candidates = tx
      ? await listCurrentPersonalSceneDefinitionsInTransaction(
          context,
          instanceId,
          tx,
        )
      : await listCurrentPersonalSceneDefinitions(context, instanceId);
    signal.throwIfAborted();
    return candidates.flatMap((scene) => {
      const entry = dEntryWorkflowSkill(scene);
      return entry && (!name || name === entry.name) ? [entry] : [];
    });
  } catch (error) {
    // Contain failures in the optional Workflow namespace after the principal
    // authority check. Ordinary skills keep their independent authority.
    if (error instanceof EmployeeContentError) return [];
    throw error;
  }
}
