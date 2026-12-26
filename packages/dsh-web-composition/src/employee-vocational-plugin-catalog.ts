import { brandMediaModule, brandMediaRelease } from '@allrice/contracts';
import { subagentPlugin } from '@allrice/contracts/employee-application-plugin';
import { teamTaskPlugin } from '@allrice/contracts/team-task-plugin';

export const brandMediaDirectoryEntry = {
  id: brandMediaRelease.moduleId,
  title: brandMediaModule.displayName,
  description: '集中管理品牌内容的选题、稿件和发布排期。',
  kind: 'panel',
} as const;

export const teamTaskDirectoryEntry = {
  id: teamTaskPlugin.id,
  title: teamTaskPlugin.name,
  description: teamTaskPlugin.description,
  kind: 'built-in',
} as const;

export const subagentDirectoryEntry = {
  id: subagentPlugin.id,
  title: subagentPlugin.name,
  description: subagentPlugin.description,
  kind: 'conversation',
} as const;

export const vocationalApplicationPluginCatalog = [
  brandMediaDirectoryEntry,
  teamTaskDirectoryEntry,
  subagentDirectoryEntry,
] as const;
