/** Tools implemented by the 4.1 account Host's vocational adapter. */
export const vocationalManagedToolNames = [
  'wechat.article.search',
  'wechat.article.read',
  'browser.workspace',
  'browser.run',
  'workspace.document.read',
  'workspace.skill.read',
  'python.execute',
  'workspace.export.create',
  'cloud.process.execute',
  'workspace.reconciliation.export',
  'market.quote',
  'market.history',
  'workspace.project',
] as const;

export const vocationalManagedTools: ReadonlySet<string> = new Set(
  vocationalManagedToolNames,
);

export {
  isTeamReturnVocationalTool,
  isTeamReturnVocationalToolName,
} from './d-entry-delegation-tool.ts';
