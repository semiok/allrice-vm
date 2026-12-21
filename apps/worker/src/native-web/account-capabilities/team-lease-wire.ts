import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import type { z as Zod } from 'zod';
import type { AccountHistoryClaims } from './team-history.js';

export const accountToolLeaseContent = 'application/x-ndjson';
export const accountToolLeaseClock = 'x-allrice-tool-lease-clock';
export const accountToolLeaseMs = 3_000;
export const accountToolLeaseInitialMs = 5_000;
export const accountToolGrantReadTimeoutMs = 2_250;
export const accountToolLeaseRefreshMs = 1_500;
export const accountToolLeaseFrameLimit = 64 * 1024;
export const accountTeamReturnNoticeLimit = 64;
export const accountToolLeaseHeartbeatMs = 6_000;
export const accountTeamHistoryReferenceLimit = 64 * 1024;
export const accountTeamHistoryExclusionLimit = 128;
export const accountSubagentGrantRevoked =
  'D_ENTRY_ACCOUNT_SUBAGENT_GRANT_REVOKED';

export type TeamReturnNotice = { requestId: string; messageId: string };

export type AccountTeamToolHistory = Pick<
  AccountHistoryClaims,
  'teamSubjects' | 'teamReturns' | 'subagentEpoch'
> & { returnFileProofIds?: string[]; derivedFileMentions?: string[] };

export function accountTeamToolHistorySchema(z: typeof Zod) {
  return z.strictObject({
    teamSubjects: z.array(z.uuid()).min(1).optional(),
    teamReturns: z
      .array(
        z.strictObject({
          runId: z.uuid(),
          preferenceRevision: z.int().nonnegative().optional(),
          memberIds: z.array(z.uuid()),
        }),
      )
      .min(1)
      .optional(),
    returnFileProofIds: z.array(z.uuid()).min(1).optional(),
    derivedFileMentions: z
      .array(z.string().min(1).max(2_048))
      .min(1)
      .max(256)
      .optional(),
    subagentEpoch: z.uuid().optional(),
  }) satisfies Zod.ZodType<AccountTeamToolHistory>;
}

export type AccountToolGrantKind = 'team' | 'subagent';
export type AccountTeamHistoryExclusion = {
  subjects: string[];
  returns: string[];
  allSubjects?: true;
  verifiedSubjects?: string[];
  allReturns?: true;
  verifiedReturns?: string[];
};
export type AccountToolLeaseBinding = Pick<
  DEntryEmployeeSessionBinding,
  'nativeSessionId' | 'parentNativeSessionId' | 'cwd' | 'preset'
>;

export type AccountToolLeaseFrame =
  | { type: 'heartbeat' }
  | {
      type: 'snapshot';
      generation: string;
      binding: AccountToolLeaseBinding;
      expiresAt: number;
      team?: string | null;
      teamAvailable?: boolean;
      subagent?: string | null;
      returnSubagent?: string | null;
      teamHistory?: AccountTeamHistoryExclusion;
      delegationActive: boolean;
      returnNotices?: TeamReturnNotice[];
    };

export function accountToolLeaseRootSchema(z: typeof Zod) {
  return z.strictObject({
    nativeSessionId: z.string().min(1).max(256),
    parentNativeSessionId: z.null(),
    cwd: z.string().min(1),
    preset: z.strictObject({
      employeeRevision: z.int().positive(),
      employeeVersionId: z.uuid(),
      agentPreset: z.string().min(1).max(256),
    }),
  });
}

export function accountToolLeaseFrameSchema(z: typeof Zod) {
  return z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('heartbeat') }),
    z.strictObject({
      type: z.literal('snapshot'),
      generation: z.uuid(),
      binding: accountToolLeaseRootSchema(z),
      expiresAt: z.number().nonnegative(),
      team: z.uuid().nullable().optional(),
      teamAvailable: z.boolean().optional(),
      subagent: z.uuid().nullable().optional(),
      returnSubagent: z.uuid().nullable().optional(),
      teamHistory: z
        .strictObject({
          subjects: z.array(z.uuid()).max(accountTeamHistoryExclusionLimit),
          returns: z.array(z.uuid()).max(accountTeamHistoryExclusionLimit),
          allSubjects: z.literal(true).optional(),
          verifiedSubjects: z
            .array(z.uuid())
            .max(accountTeamHistoryExclusionLimit)
            .optional(),
          allReturns: z.literal(true).optional(),
          verifiedReturns: z
            .array(z.uuid())
            .max(accountTeamHistoryExclusionLimit)
            .optional(),
        })
        .optional(),
      delegationActive: z.boolean(),
      returnNotices: z
        .array(
          z.strictObject({
            requestId: z.string().regex(/^[a-f0-9]{64}$/),
            messageId: z.string().min(1).max(256),
          }),
        )
        .max(accountTeamReturnNoticeLimit)
        .optional(),
    }),
  ]) satisfies Zod.ZodType<AccountToolLeaseFrame>;
}
