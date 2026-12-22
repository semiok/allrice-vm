import type { z as Zod } from 'zod';

export const DEntryDelegationToolName = 'delegate_to_colleague';
export const DEntryDelegationReturnTextLimit = 12_000;

export const dEntryMemberCancelRecord = 'plugin:allrice/member-task-cancel';
export type DEntryMemberCancelRecord = Readonly<{
  attemptId: string;
  messageId: string;
  turnStart: number | null;
}>;

/** The account Guest supplies the Zod instance from its sealed DSH profile. */
export function createDEntryDelegationToolInput(z: typeof Zod) {
  const omitted = z
    .null()
    .optional()
    .transform(() => undefined);
  return z.discriminatedUnion('operation', [
    z.strictObject({
      operation: z.literal('list'),
      employeeInstanceId: omitted,
      instructions: omitted,
    }),
    z.strictObject({
      operation: z.literal('delegate'),
      employeeInstanceId: z.uuid(),
      instructions: z.string().trim().min(1).max(1000),
    }),
  ]);
}

/** The only managed tools a verified human-origin Team return can execute. */
const teamReturnVocationalRefs = [
  'workspace.export.create',
  'workspace.document.read',
  'workspace.skill.read',
] as const;
const teamReturnVocationalTools: ReadonlySet<string> = new Set(
  teamReturnVocationalRefs,
);

export function isTeamReturnVocationalTool(
  ref: string,
): ref is (typeof teamReturnVocationalRefs)[number] {
  return teamReturnVocationalTools.has(ref);
}

const vocationalToolPrefix = 'mcp__allrice__vocational_';
export function isTeamReturnVocationalToolName(name: string) {
  return (
    name.startsWith(vocationalToolPrefix) &&
    isTeamReturnVocationalTool(
      name.slice(vocationalToolPrefix.length).replaceAll('_', '.'),
    )
  );
}
