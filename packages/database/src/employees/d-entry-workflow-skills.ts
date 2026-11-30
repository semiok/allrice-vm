import type {
  EmployeePublishedSceneSkill,
  PersonalSceneSkill,
  RequestContext,
} from '@allrice/contracts';
import { DataAccessError } from '../data.ts';
import { runtimePolicyDigest } from '../runtime-policy-digest.ts';
import { EmployeeContentError } from './employee-content-model.ts';
import { getEmployeeInstance } from './employee-instances.ts';
import { canUsePersonalEmployeeScenes } from './employee-instance-policy.ts';
import {
  getEmployeeSceneSkill,
  listEmployeeSceneSkills,
} from './employee-scene-skills.ts';
import { listCurrentPersonalSceneDefinitions } from './personal-scene-skills.ts';

/** The 4.0 principal provider carries instruction bodies, not mounted files.
 * Packages with resources retain their authoring views and cannot run here. */
export function dEntryWorkflowSkill(
  scene: PersonalSceneSkill | EmployeePublishedSceneSkill,
) {
  const frontmatter =
    'sceneId' in scene ? scene.frontmatter : scene.skillPackage.frontmatter;
  if (
    !frontmatter ||
    scene.resources.length ||
    ('sceneId' in scene && scene.nativeDisabled)
  )
    return;
  return {
    name: frontmatter.name,
    description: frontmatter.description,
    whenToUse: frontmatter.whenToUse,
    userInvocable: frontmatter.invocation.userInvocable,
    modelInvocable: frontmatter.invocation.modelInvocable,
    revision: runtimePolicyDigest({
      pin: 'sceneId' in scene ? scene.contentRef : scene.pin,
      bundleChecksum: scene.bundleChecksum,
      frontmatter,
    }),
    content: scene.content,
  };
}

export async function readDEntryWorkflowSkills(
  context: RequestContext,
  instanceId: string,
  signal: AbortSignal,
  name?: string,
) {
  const instance = await getEmployeeInstance(context, instanceId);
  const personal = await canUsePersonalEmployeeScenes(instance);
  const candidates: (PersonalSceneSkill | EmployeePublishedSceneSkill)[] = [];
  const ignoreWithdrawn = async <T>(read: () => Promise<T>) => {
    try {
      signal.throwIfAborted();
      return await read();
    } catch (error) {
      if (!(error instanceof DataAccessError && error.code === 'not_found'))
        throw error;
    }
  };
  if (personal) {
    try {
      candidates.push(
        ...(await listCurrentPersonalSceneDefinitions(context, instanceId)),
      );
    } catch (error) {
      // A conflicting Workflow layer supplies no executable packages. Keep
      // unrelated, independently validated native skills available.
      if (!(
        error instanceof EmployeeContentError &&
        error.code === 'version_conflict'
      ))
        throw error;
    }
  } else {
    const current = await listEmployeeSceneSkills(context, instanceId);
    for (const { pin, resources } of current.skills) {
      if (resources.length) continue;
      const detail = await ignoreWithdrawn(() =>
        getEmployeeSceneSkill(context, instanceId, pin),
      );
      if (detail) candidates.push(detail);
    }
  }
  signal.throwIfAborted();
  return candidates.flatMap((scene) => {
    const entry = dEntryWorkflowSkill(scene);
    return entry && (!name || name === entry.name) ? [entry] : [];
  });
}
