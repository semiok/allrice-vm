import { accountTeamHistoryReferenceLimit } from '../account-capabilities/team-lease-wire.js';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sameDEntryAccountVm, type RequestContext } from '@allrice/contracts';
import {
  DataAccessError,
  EmployeeInstanceError,
  DEntryA2WriteFrozenError,
  DEntryAccountHostFenceError,
  createDEntryAccountReadBudget,
  getDatabase,
  withDatabaseShortRead,
  withDEntryChildBirthObservation,
  waitForDEntryAccountRead,
  type DEntryAccountReadBudget,
} from '@allrice/database';
import { EgressError } from '@allrice/egress-gateway';
import {
  createLinkedAbortSignal,
  PersonVmError,
  PostgresPersonVmStore,
  type PersonVmManagedJob,
} from '@allrice/person-vm';
import type { z } from 'zod';
import {
  accountAuthorityTemporarilyUnavailable,
  awaitAccountAuthorityRead,
} from '../../d-entry/account-stream-authority.js';
import {
  accountVmShortReadPoolBusy,
  awaitAccountVmShortRead,
} from '../../person-vm/model-authorization/authority-read.js';
import type { ProductionAccountControlService } from '../../person-vm/production-account-model.js';
import { accountControlDiagnostic } from '../startup-diagnostic.js';
import type { AccountHostNative } from './native.js';
import {
  currentOrigin,
  readCurrentAccountGuestDelegationSessions,
} from './sessions.js';
import { denied, unavailable, type Entry } from './state.js';
import { readAccountToolLease } from './team-lease.js';
import {
  accountTurnBindingBlocked,
  probeAccountTurnBinding,
} from './turn-context.js';
import { reverseRequest, type AccountHostReverseCommand } from './wire.js';

const brandMediaReadRejected = '[person-vm] account BrandMedia read rejected';
const brandMediaAiRejected = '[person-vm] account BrandMedia AI rejected';

export type BrandMediaReadStage =
  | 'guest-generation'
  | 'resolve-authority'
  | 'root-origin'
  | 'egress-admission'
  | 'host-pin'
  | 'accepted-prompt'
  | 'business-authority'
  | 'records'
  | 'delivery';

export function logBrandMediaReadFailure(
  stage: BrandMediaReadStage,
  error?: unknown,
) {
  logBrandMediaFailure(brandMediaReadRejected, stage, error);
}

export type BrandMediaAiStage =
  BrandMediaReadStage | 'ticket' | 'accepted-run' | 'settlement';

export function logBrandMediaAiFailure(
  stage: BrandMediaAiStage,
  error?: unknown,
) {
  logBrandMediaFailure(brandMediaAiRejected, stage, error);
}

function logBrandMediaFailure(message: string, stage: string, error?: unknown) {
  const code = error instanceof Error && 'code' in error ? error.code : null;
  console.warn(message, {
    stage,
    ...(error !== undefined && {
      code:
        code === 'authorization_denied' ||
        code === 'source_unavailable' ||
        code === 'source_changed' ||
        code === 'source_reference_invalid' ||
        code === 'version_conflict' ||
        code === '55P03' ||
        code === '57014' ||
        code === 'AUTHORIZATION_DENIED' ||
        code === 'LEASE_LOST' ||
        code === 'LEASE_CONFLICT'
          ? code
          : 'unavailable',
    }),
  });
}

const brandMediaReadSchemaPaths = new Set([
  'command',
  'generation',
  'args',
  'args.id',
  'args.requestId',
  'args.messageId',
  'args.cursor',
  'args.read',
  'args.read.grant',
  'args.read.input',
  'args.read.input.view',
  'args.read.input.articleId',
  'args.read.input.month',
  'args.read.input.timezone',
  'args.read.input.cursor',
  'args.read.input.cursor.createdAt',
  'args.read.input.cursor.id',
]);

export function logBrandMediaAiOutputFailure(error: z.ZodError) {
  logBrandMediaSchemaFailure(brandMediaAiRejected, error, 'args.output');
}

function logBrandMediaSchemaFailure(
  message: string,
  error: z.ZodError,
  output?: string,
) {
  const issue = error.issues[0];
  const path = issue?.path.map(String).join('.') ?? '';
  console.warn(message, {
    stage: 'request-schema',
    zodPath: output ?? (brandMediaReadSchemaPaths.has(path) ? path : '$'),
    issueCode: issue?.code ?? 'unknown',
  });
}

export type AccountHostReverseCall = {
  entry: Entry;
  job: PersonVmManagedJob;
  body: AccountHostReverseCommand;
  origin: Awaited<ReturnType<typeof currentOrigin>>;
  batchSessions?: { allowedIds: string[]; frozenIds: string[] };
  context: RequestContext;
  id: string;
  personId: string;
  organizationId: string;
  receivedAt: number;
  grantBudget?: DEntryAccountReadBudget;
  readWithCurrentHost<T>(
    active: AbortSignal,
    read: (checking: AbortSignal) => Promise<T>,
  ): Promise<T>;
  logGuestReadFailure(
    stage:
      | 'exact-host'
      | 'root-origin'
      | 'egress-admission'
      | 'projection'
      | 'delivery',
    error: unknown,
    active: AbortSignal,
    transaction?: { elapsedMs: number; deadlineMs: number },
  ): void;
  guestReadFailure(error: unknown): unknown;
  verify(active: AbortSignal, delivering?: true): Promise<void>;
};

export type AccountHostCapabilityHandler = (
  request: AccountHostReverseCall,
  response: ServerResponse,
  active: AbortSignal,
) => Promise<void>;

export function createAccountHostReverseService(
  entries: ReadonlyMap<string, Entry>,
  {
    assertExact,
    withDedicatedRead,
  }: Pick<AccountHostNative, 'assertExact'> &
    Partial<Pick<AccountHostNative, 'withDedicatedRead'>>,
  dispatchCapability: AccountHostCapabilityHandler,
  protocol?: {
    path: string;
    timeoutMs: number;
    decode(request: IncomingMessage, body: unknown): AccountHostReverseCommand;
  },
): ProductionAccountControlService {
  return {
    id: 'account-control',
    path: protocol?.path ?? '/v1/account-control',
    method: 'POST',
    ...(protocol && { methodNotAllowed: true, timeoutMs: protocol.timeoutMs }),
    admissionOwner: 'service',
    async resolve(request, binding, signal) {
      const received = performance.now();
      const entry = entries.get(binding.personId);
      const secret = request.headers['x-allrice-account-control'];
      if (
        !entry ||
        entry.unpublished ||
        !sameDEntryAccountVm(binding, entry.host) ||
        typeof secret !== 'string' ||
        !/^[0-9a-f]{64}$/.test(secret) ||
        !timingSafeEqual(Buffer.from(secret), Buffer.from(entry.secret))
      )
        throw denied();
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const raw of request.iterator({ destroyOnReturn: false })) {
        signal.throwIfAborted();
        const chunk = Buffer.from(raw as Uint8Array);
        bytes += chunk.byteLength;
        if (bytes > 256 * 1024) throw denied();
        chunks.push(chunk);
      }
      const raw: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const parsed = protocol
        ? { success: true as const, data: protocol.decode(request, raw) }
        : reverseRequest.safeParse(raw);
      if (!parsed.success) {
        if (raw && typeof raw === 'object' && 'command' in raw) {
          if (raw.command === 'brand-media')
            logBrandMediaSchemaFailure(brandMediaReadRejected, parsed.error);
          else if (raw.command === 'brand-media-ai')
            logBrandMediaSchemaFailure(brandMediaAiRejected, parsed.error);
        }
        throw parsed.error;
      }
      const body = parsed.data;
      const historyBytes =
        body.command === 'delegate' && body.args.history
          ? Buffer.byteLength(JSON.stringify(body.args.history))
          : 0;
      if (
        bytes > 4096 &&
        !protocol &&
        !(
          body.command === 'brand-media-ai' ||
          (body.command === 'brand-media' &&
            'history' in body.args.read.input &&
            bytes <= accountTeamHistoryReferenceLimit) ||
          (historyBytes > 0 &&
            historyBytes <= accountTeamHistoryReferenceLimit &&
            bytes - historyBytes <= 4096) ||
          (body.command === 'authorize-goal' && bytes <= 16384) ||
          (body.command === 'read-sessions' && bytes <= 24576)
        )
      )
        throw denied();
      const job = entry.job;
      const brandRead = body.command === 'brand-media';
      const brandAi = body.command === 'brand-media-ai';
      const turnRead =
        body.command === 'read-turn-prep' ||
        body.command === 'read-turn-dispatch';
      const batchSessionRead = body.command === 'read-sessions';
      const sessionRead =
        turnRead || body.command === 'read-session' || batchSessionRead;
      const watchesToolGrants = body.command === 'watch-tool-grants';
      const pluginGrantRead =
        body.command === 'read-ant-collab-grant' ||
        body.command === 'read-subagent-grant';
      const grantBudget = pluginGrantRead
        ? createDEntryAccountReadBudget(signal, [entry.stop.signal])
        : undefined;
      let transferred = false;
      try {
        const waitsForReadAuthority =
          pluginGrantRead || sessionRead || watchesToolGrants;
        const shortProjection = body.command === 'read-model';
        function logGuestReadFailure(
          stage:
            | 'exact-host'
            | 'root-origin'
            | 'egress-admission'
            | 'projection'
            | 'delivery',
          error: unknown,
          active: AbortSignal,
          transaction?: { elapsedMs: number; deadlineMs: number },
        ) {
          if (!waitsForReadAuthority) return;
          console.warn(
            sessionRead
              ? '[person-vm] account Guest session read failed'
              : '[person-vm] account Guest plugin grant read failed',
            {
              stage,
              command: body.command,
              elapsedMs: Math.round(performance.now() - received),
              ...accountControlDiagnostic(error, active),
              ...(transaction && { transaction }),
            },
          );
        }
        function rejectGuestRead(stage: 'exact-host' | 'root-origin') {
          logGuestReadFailure(
            stage,
            new PersonVmError('AUTHORIZATION_DENIED'),
            signal,
          );
          return new EgressError('DENIED');
        }
        function guestReadFailure(error: unknown) {
          if (turnRead && accountVmShortReadPoolBusy(error))
            return new EgressError('LIMIT_EXCEEDED');
          if (
            (error instanceof PersonVmError &&
              error.code === 'AUTHORIZATION_DENIED') ||
            (error instanceof DataAccessError &&
              !(error instanceof DEntryA2WriteFrozenError) &&
              error.code === 'authorization_denied') ||
            (error instanceof EmployeeInstanceError &&
              error.code === 'instance_archived') ||
            (error instanceof DEntryAccountHostFenceError &&
              !accountAuthorityTemporarilyUnavailable(error))
          )
            return new EgressError('DENIED');
          return error;
        }
        if (body.generation !== entry.host.generation) {
          if (brandRead) logBrandMediaReadFailure('guest-generation');
          if (brandAi) logBrandMediaAiFailure('guest-generation');
          if (waitsForReadAuthority) throw rejectGuestRead('exact-host');
          throw denied();
        }
        if (!job) {
          if (brandRead) logBrandMediaReadFailure('guest-generation');
          if (brandAi) logBrandMediaAiFailure('guest-generation');
          if (waitsForReadAuthority) {
            const failure = unavailable();
            logGuestReadFailure('exact-host', failure, signal);
            throw failure;
          }
          throw denied();
        }
        const finishing =
          body.command === 'finish-a2-write' ||
          body.command === 'finish-ant-collab' ||
          body.command === 'discard-tool-a2-write' ||
          body.command === 'discard-terminal-a2-write' ||
          body.command === 'finish-attachment' ||
          body.command === 'record-goal-mutation';
        const readWithCurrentHost = async <T>(
          active: AbortSignal,
          read: (checking: AbortSignal) => Promise<T>,
          pure?: true,
        ) => {
          using checkingLink = createLinkedAbortSignal([
            active,
            entry.stop.signal,
          ]);
          const checking = checkingLink.signal;
          const authorize = () =>
            awaitAccountAuthorityRead(
              checking,
              async (budgeted, remainingMs) => {
                const result = await read(budgeted);
                // A capability may publish inside read(). Its queued reply
                // can settle after the deadline, like other publications.
                if (pure) remainingMs();
                return result;
              },
              (error) =>
                !accountVmShortReadPoolBusy(error) &&
                accountAuthorityTemporarilyUnavailable(error),
            );
          // Keep the caller's cancellation linked until the SQL read joins.
          return await authorize();
        };
        const assertAttached = async (active: AbortSignal) => {
          active.throwIfAborted();
          signal.throwIfAborted();
          entry.stop.signal.throwIfAborted();
          if (entries.get(entry.host.personId) !== entry || entry.job !== job)
            throw denied();
        };
        const verify = async (active: AbortSignal, delivering?: true) => {
          if (waitsForReadAuthority) {
            using readingLink = grantBudget
              ? createLinkedAbortSignal([active, grantBudget.signal])
              : undefined;
            const reading = readingLink?.signal ?? active;
            const proof = readWithCurrentHost(
              reading,
              (checking) =>
                assertExact(entry, checking, true, job.jobId, {
                  shortRead: true,
                  ...(body.command === 'watch-tool-grants' && {
                    toolLeaseId: body.args.id,
                  }),
                }),
              true,
            );
            return await (
              grantBudget ? waitForDEntryAccountRead(proof, reading) : proof
            ).catch((error: unknown) => {
              logGuestReadFailure('exact-host', error, active);
              throw guestReadFailure(error);
            });
          }
          if (shortProjection && !delivering) {
            using checkingLink = createLinkedAbortSignal([
              active,
              entry.stop.signal,
            ]);
            const checking = checkingLink.signal;
            return await awaitAccountVmShortRead(checking, (budgeted) =>
              assertExact(entry, budgeted, true, undefined, {
                shortRead: true,
              }),
            );
          }
          if (!finishing)
            return shortProjection
              ? assertExact(entry, active, true, undefined, { shortRead: true })
              : assertExact(entry, active, true);
          // Receipt-only access survives business freeze and Host retirement
          // while the original Guest can still reach its authenticated egress.
          active.throwIfAborted();
          if (entries.get(entry.host.personId) !== entry || entry.job !== job)
            throw denied();
        };
        try {
          if (!waitsForReadAuthority && !shortProjection) await verify(signal);
        } catch (error) {
          if (brandRead) logBrandMediaReadFailure('resolve-authority', error);
          if (brandAi) logBrandMediaAiFailure('resolve-authority', error);
          throw error;
        }
        const id =
          'scope' in body.args
            ? body.args.scope.nativeSessionId
            : body.command === 'register-child'
              ? body.args.parent
              : body.command === 'read-sessions'
                ? ''
                : body.args.id;
        const { personId, organizationId } = entry.host;
        let lookupStage: 'exact-host' | 'root-origin' | 'projection' =
          'root-origin';
        let batchSessions: AccountHostReverseCall['batchSessions'];
        const lookup = async () => {
          if (waitsForReadAuthority) {
            const reading = grantBudget?.signal ?? signal;
            const projectWithExactHost = async (checking: AbortSignal) => {
              if (turnRead) {
                return probeAccountTurnBinding(
                  checking,
                  (tx, active) =>
                    currentOrigin(entry, id, active, { transaction: tx }),
                  (active, transaction) =>
                    assertExact(entry, active, true, job.jobId, {
                      transaction,
                    }),
                );
              }
              const project: Parameters<
                typeof withDatabaseShortRead<
                  Awaited<ReturnType<typeof currentOrigin>>
                >
              >[1] = async (transaction, active) => {
                lookupStage = 'exact-host';
                await assertExact(entry, active, true, job.jobId, {
                  transaction,
                });
                if (batchSessionRead) {
                  lookupStage = 'projection';
                  batchSessions =
                    await readCurrentAccountGuestDelegationSessions(
                      entry.host,
                      body.args.ids,
                      active,
                      transaction,
                    );
                  return null;
                }
                lookupStage = 'root-origin';
                return currentOrigin(entry, id, active, { transaction });
              };
              const read = () =>
                PostgresPersonVmStore.usesDedicatedReads() && withDedicatedRead
                  ? withDedicatedRead(checking, (tx) => project(tx, checking))
                  : withDatabaseShortRead(checking, project, getDatabase(), {
                      repeatableRead: true,
                    });
              return watchesToolGrants
                ? readAccountToolLease(entry, id, checking, read)
                : read();
            };
            const found = readWithCurrentHost(
              reading,
              projectWithExactHost,
              true,
            );
            return grantBudget
              ? waitForDEntryAccountRead(found, reading)
              : found;
          }
          if (shortProjection) {
            using checkingLink = createLinkedAbortSignal([
              signal,
              entry.stop.signal,
            ]);
            const checking = checkingLink.signal;
            return await awaitAccountVmShortRead(checking, (budgeted) =>
              withDatabaseShortRead(budgeted, async (transaction, active) => {
                await assertExact(entry, active, true, job.jobId, {
                  transaction,
                });
                return currentOrigin(entry, id, active, { transaction });
              }),
            );
          }
          return currentOrigin(entry, id);
        };
        const lookupResult = finishing
          ? null
          : await lookup().catch((error: unknown) => {
              logGuestReadFailure(lookupStage, error, signal);
              throw waitsForReadAuthority ? guestReadFailure(error) : error;
            });
        const bindingPending = lookupResult === accountTurnBindingBlocked;
        const origin = bindingPending ? null : lookupResult;
        if (!finishing && !batchSessionRead && !origin && !bindingPending) {
          if (brandRead) logBrandMediaReadFailure('root-origin');
          if (brandAi) logBrandMediaAiFailure('root-origin');
          if (waitsForReadAuthority) throw rejectGuestRead('root-origin');
          throw denied();
        }
        const context: RequestContext = {
          requestId: randomUUID(),
          sessionId: randomUUID(),
          actor: { type: 'user', id: personId },
          organizationId,
          workspaceId: origin?.binding.workspaceId ?? null,
          memberships: [],
          authenticatedAt: new Date().toISOString(),
        };
        // For reads, lookup has checked this request's exact VM, Host, job
        // and (where requested) root in one snapshot. Egress consumes that
        // proof; the capability's publication acquires current authority.
        transferred = true;
        return {
          context,
          ...(grantBudget && {
            deadline: grantBudget.signal,
            async close() {
              grantBudget.dispose();
            },
          }),
          assertCurrent:
            waitsForReadAuthority || shortProjection ? assertAttached : verify,
          ...((brandRead || brandAi || waitsForReadAuthority) && {
            onAuthorizationFailure(
              error: unknown,
              active: AbortSignal,
            ): 'DENIED' | void {
              if (brandRead)
                logBrandMediaReadFailure('egress-admission', error);
              if (brandAi) logBrandMediaAiFailure('egress-admission', error);
              logGuestReadFailure('egress-admission', error, active);
              if (
                waitsForReadAuthority &&
                error instanceof PersonVmError &&
                error.code === 'AUTHORIZATION_DENIED'
              )
                return 'DENIED';
            },
          }),
          dispatch(response, active) {
            const dispatch = () => {
              return dispatchCapability(
                {
                  entry,
                  job,
                  body,
                  origin,
                  batchSessions,
                  context,
                  id,
                  personId,
                  organizationId,
                  receivedAt: received,
                  grantBudget,
                  readWithCurrentHost,
                  logGuestReadFailure,
                  guestReadFailure,
                  verify,
                },
                response,
                active,
              );
            };
            return body.command === 'register-child' &&
              origin &&
              entry.runtimeArtifact
              ? withDEntryChildBirthObservation(
                  origin.binding,
                  body.args.id,
                  entry.runtimeArtifact,
                  dispatch,
                )
              : dispatch();
          },
        };
      } finally {
        if (!transferred) grantBudget?.dispose();
      }
    },
  };
}
