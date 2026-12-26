import { PlatformModelRouteSchema } from '@allrice/contracts/platform-model-api';
import {
  mcpModelHistoryLimit,
  mcpModelHistoryPinSchema,
} from '@allrice/contracts/d-entry-model-disclosure-wire';
import { type AccountModelAdmissionStage } from '../production-account-model.js';
import { accountControlDiagnostic } from '../../native-web/startup-diagnostic.js';
import type { IncomingMessage } from 'node:http';
import { z } from 'zod';
import {
  BrandMediaHistoryReadSchema,
  isEmployeeMaterialHistoryProof,
} from '@allrice/contracts';
import { DataAccessError, IdentityError } from '@allrice/database';
import { EgressError } from '@allrice/egress-gateway';
import { ModelGatewayError } from '@allrice/model-gateway';
import { vocationalToolUnavailable } from '../production-vocational-tools.js';
import { accountTeamHistoryReferenceLimit } from '../../native-web/account-capabilities/team-lease-wire.js';

const wireSelection = z
  .object({
    sessionId: z.string().min(1).max(256),
    provider: PlatformModelRouteSchema.shape.provider,
    model: PlatformModelRouteSchema.shape.model,
    adapterId: z.string().regex(/^[a-f0-9]{64}$/),
    recipient: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    teamGrantEpoch: z.uuid().optional(),
    teamDelegationOffered: z.literal(true).optional(),
    teamHistorySubjects: z.array(z.uuid()).min(1).optional(),
    teamHistoryReturns: z
      .array(
        z.strictObject({
          runId: z.uuid(),
          preferenceRevision: z.int().nonnegative().optional(),
          memberIds: z.array(z.uuid()),
        }),
      )
      .min(1)
      .optional(),
    subagentGrantEpoch: z.uuid().optional(),
    mcpTools: z
      .array(mcpModelHistoryPinSchema(z))
      .min(1)
      .max(mcpModelHistoryLimit)
      .optional(),
    mcpHistory: z
      .array(mcpModelHistoryPinSchema(z))
      .min(1)
      .max(mcpModelHistoryLimit)
      .optional(),
    brandMediaGrant: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/u)
      .optional(),
    brandMediaHistory: BrandMediaHistoryReadSchema.shape.history.optional(),
    returnFileProofIds: z.array(z.uuid()).min(1).max(512).optional(),
    skillHistoryFence: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}(?::pack)?$/u)
      .optional(),
  })
  .strict()
  .refine(
    ({
      teamGrantEpoch,
      teamDelegationOffered,
      teamHistorySubjects,
      teamHistoryReturns,
    }) =>
      Boolean(
        teamGrantEpoch ||
        (!teamDelegationOffered && !teamHistorySubjects && !teamHistoryReturns),
      ),
  )
  .refine(({ brandMediaGrant, brandMediaHistory }) =>
    Boolean(
      brandMediaGrant ||
      !brandMediaHistory ||
      brandMediaHistory.every(isEmployeeMaterialHistoryProof),
    ),
  );

export async function readSelection(
  request: IncomingMessage,
  signal: AbortSignal,
) {
  const limit = accountTeamHistoryReferenceLimit;
  const length = request.headers['content-length'];
  if (
    request.headers['content-type'] !== 'application/json' ||
    request.headers['transfer-encoding'] ||
    typeof length !== 'string' ||
    !/^[1-9][0-9]{0,4}$/.test(length) ||
    Number(length) > limit
  )
    throw new EgressError('DENIED');

  const chunks: Buffer[] = [];
  let size = 0;
  const abort = () => request.destroy();
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    for await (const chunk of request) {
      signal.throwIfAborted();
      size += Buffer.byteLength(chunk);
      if (size > limit) throw new EgressError('DENIED');
      chunks.push(Buffer.from(chunk));
    }
    signal.throwIfAborted();
    if (size !== Number(length)) throw new EgressError('DENIED');
    try {
      const selection = wireSelection.parse(
        JSON.parse(Buffer.concat(chunks).toString('utf8')),
      );
      if (
        size > 1024 &&
        !selection.teamHistorySubjects &&
        !selection.teamHistoryReturns &&
        !selection.brandMediaHistory &&
        !selection.mcpHistory &&
        !selection.mcpTools
      )
        throw new EgressError('DENIED');
      return selection;
    } catch {
      throw new EgressError('DENIED');
    }
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export type ModelReferenceStage =
  | AccountModelAdmissionStage
  | 'selection'
  | 'attribution'
  | 'model_route'
  | 'egress_authorization'
  | 'gateway_admission'
  | 'vocational_admission'
  | 'execution_evidence'
  | 'reserve_call'
  | 'issue_reference';

export function logModelReferenceFailure(
  stage: ModelReferenceStage,
  error: unknown,
  signal: AbortSignal,
) {
  const diagnostic = accountControlDiagnostic(error, signal);
  let reasonCode =
    diagnostic.errorCode ??
    diagnostic.cancellation?.errorCode ??
    (signal.aborted
      ? 'ABORTED'
      : diagnostic.errorType === 'Error'
        ? 'UNKNOWN'
        : diagnostic.errorType);
  if (
    error instanceof ModelGatewayError ||
    error instanceof EgressError ||
    error instanceof DataAccessError ||
    error instanceof IdentityError
  )
    reasonCode = error.code;
  else if (
    stage === 'vocational_admission' &&
    error instanceof Error &&
    error.message === vocationalToolUnavailable
  )
    reasonCode = vocationalToolUnavailable;
  // Never log the model request, error message, SQL, or native proofs.
  console.warn('[person-vm] native model reference refused', {
    stage,
    reasonCode,
  });
}

export const reject = (): never => {
  throw new ModelGatewayError('AUTHORIZATION_DENIED');
};
