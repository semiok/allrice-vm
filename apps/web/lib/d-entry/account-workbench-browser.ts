import {
  accountDisabledEvent,
  accountDisabledSocketCode,
} from '@allrice/contracts';
import {
  accountDisabledLoginId,
  retireAccountDisabledLogin,
} from './auth-revocation-boundary';
import {
  brandMediaPluginPublished,
  isDEntryBrowserRead,
} from '@allrice/contracts';
import { parseRemoteStreamServerMessage } from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import {
  BrandMediaWorkspaceBootstrapResultSchema,
  DEntryDelegationStatusesSchema,
  DEntryDelegationTeamSchema,
  dEntryDelegationStatusBatchLimit,
  accountTeamAccessEndpoint,
  accountTeamAccessSchema,
  accountDraftModelCatalogEndpoint,
  accountDraftSkillRevisionPrefix,
  accountDraftSkillRevisionsKey,
  accountDraftSkillRevisionsSchema,
  accountModelSelectionRevisionHeader,
  accountPromptPendingSchema,
  accountPreparationResult,
  accountStartupSelectionSchema,
  accountStartupTarget,
  accountNativeDraftCatalogSchema,
  loginLandingSessionParam,
  type AccountNativeDraftCatalog,
  type AccountStartupSelection,
  DEntryPageUnarySchema,
  DEntryPromptRequestIdSchema,
  DEntryDraftModelSchema,
  type DEntryDraftModel,
  type DEntryDraftSkill,
  DEntrySelectionInputSchema,
  UuidSchema,
  dEntrySavedThreadUnavailable,
  accountAttachmentBinary,
  accountAttachmentUploadPath,
  type BrandMediaWorkspaceBootstrapInput,
  type DEntryAccountWorkbenchRoot,
  type DEntryDelegationStatus,
  type EmployeeInstance,
  type DEntrySelectionInput,
} from '@allrice/contracts';
import {
  isPlatformModelApiProvider,
  PLATFORM_MODEL_DEFAULT_EFFORT,
} from '@allrice/contracts/platform-model-api';
import type {
  AccountNativeDraftView,
  AdoptDraftView,
  EmployeeAccountWorkbenchPort,
} from '../../../../packages/dsh-web-composition/src/employee-account-workbench';
import {
  readDraftModelSelection,
  readDraftCheckpoint,
  readDraftStorageBaseline,
  writeDraftModelSelection,
} from '../../../../packages/dsh-web-composition/src/employee-draft-storage';
import {
  accountBlankIntentPrefix,
  accountIntentStore,
  accountDraftContinuationKey,
  captureAccountDraftStorage,
  claimDraftHandoff,
  clearLoginDraftHandoffs,
  consumeAccountDraftHandoff,
  openAccountIntentDatabase,
  purgeDeferredAccountDraftHandoffs,
  readAccountDraftContinuation,
  readAccountDraftHandoffs,
  readLegacyAccountDraft,
  readLegacyAccountDraftHandoff,
  saveAccountDraftHandoffs,
  type AccountDraftContinuation,
  type AccountDraftHandoffPointer,
  type EmployeeDraftHandoff,
  type EmployeeDraftHandoffScope,
  type EmployeeDraftHandoffSnapshot,
} from './account-draft-handoff';
import { appendAccountBundle } from '../../../../packages/dsh-web-composition/src/employee-account-bundle';
import {
  consumeAccountDraftHistory,
  openedAccountDraftSchema,
  rememberAccountDraftHistory,
} from './entry-client';
import type { Session } from '../../app/chatflow/chatflow-types';
import {
  employeeChoice,
  sessionEmployeeKey,
} from '../../app/chatflow/employee-instances';
import type { AccountDocumentTransport } from './account-workbench-transport';
import {
  createAccountDirectory,
  sameAccountWorkbenchRoot,
} from './account-workbench-directory';
import {
  AccountPreviousDraftPending,
  AccountThreadDataUnavailable,
  findAccountWorkbenchRoot,
  type AccountWorkbenchRoot,
} from './account-workbench';
import {
  accountFramePrefix,
  accountFrameSchema,
  accountBootstrapSchema,
  accountDirectorySchema,
  accountSelectReceiptSchema,
  type AccountBootstrap,
  type AccountDirectory,
} from './account-workbench-wire';
import {
  dEntryNativeRequestEnvelope,
  profileBundleReference,
} from './profile-browser';
import {
  findPublicProfileBundle,
  type publicProfileBundles,
} from './public-profile-bundles';
import {
  downloadProfileResource,
  profileDownloadLimits,
  sealedProfileBundleFetch,
} from './profile-download';
import { z } from 'zod';
import {
  createAccountFirstPromptTracker,
  readAccountPromptReceipt,
} from './account-first-prompt';
import {
  createAccountScheduleDirectory,
  markScheduleManagerRead,
  getScheduleDirectory,
} from './schedule-directory';
import {
  accountPreparingText,
  accountPrepareRequestTimeoutMs,
  createAccountWorkbenchTiming,
  followAccountActionTiming,
  readAccountReply,
  rememberWorkspaceStart,
  waitForAccountPreparation,
  workspaceStartDelay,
  workspaceStartScope,
} from './account-workbench-timing';
import {
  authEpochRetiresDocument,
  broadcastAuthEpoch,
  createAuthAuthoritySourceId,
  finishFallbackLoginDraftCleanup,
  subscribeAuthEpoch,
} from './auth-authority-broadcast';
import {
  accountHistoryPageRequest,
  createAccountSessionHistoryCache,
  holdAccountHistoryResponse,
  inspectAccountHistoryReply,
  type AccountSessionHistoryScope,
} from './account-session-history-cache';

const controls = '/api/v1/d-entry/account/';
const missingThreadReply = z.object({
  error: z.object({ code: z.literal(dEntrySavedThreadUnavailable) }),
});
const blankIntentSchema = z.object({
  id: UuidSchema,
  unavailable: z.literal(true).optional(),
  employeeVersionId: UuidSchema.optional(),
  anchor: z.string().optional(),
  phase: z
    .enum(['empty', 'draft', 'sending', 'accepted', 'retired'])
    .default('empty'),
  requestId: DEntryPromptRequestIdSchema.optional(),
  draftOwners: z.array(UuidSchema).optional(),
  draftOwner: UuidSchema.optional(),
  published: z.literal(true).optional(),
  preclaimed: z.literal(true).optional(),
  viewOwners: z
    .array(z.object({ writer: UuidSchema, lease: UuidSchema }))
    .optional(),
});
const blankIntentListSchema = z.array(blankIntentSchema);
const blankIntentsSchema = z.union([blankIntentListSchema, blankIntentSchema]);
type BlankIntent = z.infer<typeof blankIntentSchema>;
type BlankCreationClaim = { id: string; lease: string; recovered?: true };
type BlankIntentOperation<T> = (
  entries: BlankIntent[],
  replace: (entries: BlankIntent[]) => void,
) => T;

function activeBlankIntent(intent: BlankIntent | undefined) {
  const phase = intent?.phase;
  if (intent && phase && phase !== 'accepted' && phase !== 'retired')
    return { ...intent, phase };
}

/** Serialize creation within an account scope and retain independent anchors. */
export function createAccountBlankIntents(
  continued = false,
  documentSignal = new AbortController().signal,
) {
  let database: Promise<IDBDatabase> | undefined;
  let writer = crypto.randomUUID();
  const viewWriter = crypto.randomUUID();
  try {
    const tabKey = 'allrice:account-new:tab';
    const navigation = performance.getEntriesByType('navigation')[0] as
      PerformanceNavigationTiming | undefined;
    if (
      continued ||
      navigation?.type === 'reload' ||
      navigation?.type === 'back_forward'
    ) {
      const saved = UuidSchema.safeParse(sessionStorage.getItem(tabKey));
      if (saved.success) writer = saved.data;
    }
    sessionStorage.setItem(tabKey, writer);
  } catch {
    // Native draft storage can be restricted independently of the page.
  }
  // Draft ownership survives reload. A live-view lease belongs to one
  // document, even when two windows inherit the same sessionStorage.
  const documentLease = claimDraftHandoff(
    'view:' + viewWriter,
    documentSignal,
  )?.catch(() => undefined);
  const viewLeases = new Set<string>();
  const ownsOtherView = (intent: BlankIntent, retired?: ReadonlySet<string>) =>
    intent.viewOwners?.some(
      (view) => view.writer !== viewWriter && !retired?.has(view.writer),
    );
  function viewOwners(intent: BlankIntent, lease?: string) {
    const live = (intent.viewOwners ?? []).filter(
      (view) => view.writer !== viewWriter || viewLeases.has(view.lease),
    );
    return lease && !live.some((view) => view.lease === lease)
      ? [...live, { writer: viewWriter, lease }]
      : live;
  }
  const storageKey = (scope: string) => accountBlankIntentPrefix + scope;
  function readLegacyIntents(key: string) {
    try {
      const raw = localStorage.getItem(key);
      if (raw !== null) {
        const value = blankIntentsSchema.parse(JSON.parse(raw));
        return { raw, entries: Array.isArray(value) ? value : [value] };
      }
    } catch {
      // The previous store can be unavailable independently of IndexedDB.
    }
  }
  function retainRecent(entries: BlankIntent[]) {
    const anchors = new Set<string | undefined>();
    return entries.filter((intent) => {
      const latest = !anchors.has(intent.anchor);
      anchors.add(intent.anchor);
      // A newer creation can share this anchor while the original prompt
      // settles. Keep its request ID so a late transition cannot revive it.
      return (
        latest || !!activeBlankIntent(intent) || intent.requestId !== undefined
      );
    });
  }

  function unavailablePrompt(entries: BlankIntent[], version: string) {
    return entries.find(
      (intent): intent is BlankIntent & { requestId: string } =>
        intent.phase === 'sending' &&
        !!intent.requestId &&
        (intent.unavailable === true ||
          (!!intent.employeeVersionId &&
            intent.employeeVersionId !== version)) &&
        (intent.draftOwners?.includes(writer) === true ||
          intent.draftOwner === writer ||
          intent.viewOwners?.some((view) => view.writer === viewWriter) ===
            true),
    );
  }

  function needsOrdinaryClaim(
    entries: BlankIntent[],
    version: string,
    mayReuse: (id: string) => boolean,
    isListed: (id: string) => boolean,
    except?: string,
  ) {
    return (
      !!unavailablePrompt(entries, version) ||
      entries.some(
        (intent) =>
          intent.id !== except &&
          intent.employeeVersionId === version &&
          !intent.unavailable &&
          intent.phase !== 'accepted' &&
          (intent.phase !== 'retired' || intent.requestId !== undefined) &&
          !isUnlistedReservation(intent, isListed) &&
          mayReuse(intent.id),
      )
    );
  }

  function isEmptyPreclaim(
    current: BlankIntent | undefined,
  ): current is BlankIntent {
    return (
      current?.preclaimed === true &&
      current.phase === 'empty' &&
      !current.unavailable &&
      !current.published &&
      !current.requestId &&
      !current.draftOwner &&
      !current.draftOwners?.length
    );
  }

  function isUnlistedReservation(
    intent: BlankIntent,
    isListed: (id: string) => boolean,
  ) {
    return isEmptyPreclaim(intent) && !isListed(intent.id);
  }

  function ownsUnusedClaim(
    current: BlankIntent | undefined,
    { lease }: BlankCreationClaim,
  ) {
    return (
      isEmptyPreclaim(current) &&
      current.viewOwners?.length === 1 &&
      current.viewOwners[0]?.writer === viewWriter &&
      current.viewOwners[0]?.lease === lease
    );
  }

  function openDatabase() {
    return (database ??= openAccountIntentDatabase()
      .then((db) => {
        db.onclose = () => {
          database = undefined;
        };
        db.onversionchange = () => {
          db.close();
          database = undefined;
        };
        return db;
      })
      .catch((error: unknown) => {
        database = undefined;
        throw error;
      }));
  }

  async function access<T>(
    key: string,
    signal: AbortSignal,
    operation: BlankIntentOperation<T>,
    mode: 'readonly' | 'readwrite' = 'readwrite',
    options?: IDBTransactionOptions,
  ): Promise<T> {
    signal.throwIfAborted();
    const db = await openDatabase();
    signal.throwIfAborted();
    // The read and the committed write share one transaction across tabs.
    // Web Locks can serialize callbacks while localStorage reads stay stale.
    return new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(accountIntentStore, mode, options);
      const store = transaction.objectStore(accountIntentStore);
      let result: T;
      let error: unknown;
      let migrated: string | undefined;
      const abort = () => {
        try {
          transaction.abort();
        } catch {
          // The transaction may already have settled.
        }
      };
      signal.addEventListener('abort', abort, { once: true });
      transaction.oncomplete = () => {
        signal.removeEventListener('abort', abort);
        if (migrated !== undefined) {
          try {
            if (localStorage.getItem(key) === migrated)
              localStorage.removeItem(key);
          } catch {
            // The committed IndexedDB copy remains authoritative.
          }
        }
        resolve(result);
      };
      transaction.onabort = () => {
        signal.removeEventListener('abort', abort);
        reject(
          error ??
            transaction.error ??
            signal.reason ??
            new DOMException('Storage transaction aborted', 'AbortError'),
        );
      };
      const lookup = store.get(key);
      lookup.onsuccess = () => {
        try {
          signal.throwIfAborted();
          const stored = lookup.result !== undefined;
          const legacy = stored ? undefined : readLegacyIntents(key);
          const entries = stored
            ? blankIntentListSchema.parse(lookup.result)
            : (legacy?.entries ?? []);
          let next = entries;
          result = operation(entries, (value) => {
            next = retainRecent(value);
          });
          if (mode === 'readwrite') {
            if (!next.length) {
              if (stored) store.delete(key);
            } else if (next !== entries || !stored) {
              store.put(next, key);
              migrated = legacy?.raw;
            }
          }
        } catch (cause) {
          error = cause;
          abort();
        }
      };
    });
  }
  async function withReleasedViewOwners<T>(
    key: string,
    signal: AbortSignal,
    canRecover: (intent: BlankIntent) => boolean,
    run: (released: ReadonlySet<string>) => Promise<T>,
  ) {
    const released = new Map<string, () => void>();
    try {
      if (await documentLease) {
        const owners = await access(
          key,
          signal,
          (entries) =>
            new Set(
              entries
                .filter(canRecover)
                .flatMap((intent) =>
                  (intent.viewOwners ?? []).map((owner) => owner.writer),
                ),
            ),
          'readonly',
        );
        await Promise.all(
          [...owners].map(async (owner) => {
            if (owner === viewWriter) return;
            const release = await claimDraftHandoff(
              'view:' + owner,
              signal,
            )?.catch(() => undefined);
            if (release) released.set(owner, release);
          }),
        );
      }
      return await run(new Set(released.keys()));
    } finally {
      for (const release of released.values()) release();
    }
  }

  return {
    async prepareFresh(
      scope: string,
      anchor: string,
      employeeVersionId: string,
      signal: AbortSignal,
      mayReuse: (id: string) => boolean,
      isListed: (id: string) => boolean = () => false,
    ): Promise<BlankCreationClaim | undefined> {
      if (!(await documentLease)) return;
      const lease = crypto.randomUUID();
      const key = storageKey(scope);
      const canRecover = (intent: BlankIntent) =>
        intent.employeeVersionId === employeeVersionId &&
        isUnlistedReservation(intent, isListed);

      const claim = await withReleasedViewOwners(
        key,
        signal,
        canRecover,
        (released) =>
          access<BlankCreationClaim | undefined>(
            key,
            signal,
            (entries, replace) => {
              if (
                needsOrdinaryClaim(
                  entries,
                  employeeVersionId,
                  mayReuse,
                  isListed,
                )
              )
                return;

              // Independent live documents keep their own reservations. A dead
              // document's UUID may already have reached the Host, so reuse it.
              const prior = entries.find(
                (intent) =>
                  canRecover(intent) &&
                  !ownsOtherView(intent, released) &&
                  !intent.viewOwners?.some(
                    ({ writer, lease }) =>
                      writer === viewWriter && viewLeases.has(lease),
                  ),
              );
              const id = prior?.id ?? crypto.randomUUID();
              replace([
                {
                  id,
                  anchor,
                  employeeVersionId,
                  phase: 'empty',
                  preclaimed: true,
                  viewOwners: [{ writer: viewWriter, lease }],
                },
                ...entries.flatMap((intent) => {
                  if (intent === prior) return [];
                  if (!canRecover(intent)) return [intent];
                  const owners = intent.viewOwners?.filter(
                    ({ writer }) => !released.has(writer),
                  );
                  return owners?.length !== intent.viewOwners?.length
                    ? [{ ...intent, viewOwners: owners }]
                    : [intent];
                }),
              ]);
              return { id, lease, ...(prior && { recovered: true }) };
            },
            'readwrite',
            { durability: 'strict' },
          ),
      );
      if (claim) viewLeases.add(lease);
      return claim;
    },
    validatePrepared(
      scope: string,
      claim: BlankCreationClaim,
      employeeVersionId: string,
      signal: AbortSignal,
      mayReuse: (id: string) => boolean,
      isListed: (id: string) => boolean = () => false,
    ) {
      return access(
        storageKey(scope),
        signal,
        (entries) => {
          const current = entries.find(({ id }) => id === claim.id);
          return (
            viewLeases.has(claim.lease) &&
            current?.employeeVersionId === employeeVersionId &&
            !isListed(claim.id) &&
            ownsUnusedClaim(current, claim) &&
            !needsOrdinaryClaim(
              entries,
              employeeVersionId,
              mayReuse,
              isListed,
              claim.id,
            )
          );
        },
        'readonly',
      ).catch(() => false);
    },
    discardPrepared(
      scope: string,
      claim: BlankCreationClaim,
      signal: AbortSignal,
    ) {
      viewLeases.delete(claim.lease);
      return access(storageKey(scope), signal, (entries, replace) => {
        const current = entries.find(({ id }) => id === claim.id);
        if (!claim.recovered && ownsUnusedClaim(current, claim)) {
          replace(entries.filter(({ id }) => id !== claim.id));
        } else if (
          current?.viewOwners?.some(
            ({ writer, lease }) =>
              writer === viewWriter && lease === claim.lease,
          )
        ) {
          replace(
            entries.map((intent) =>
              intent === current
                ? { ...intent, viewOwners: viewOwners(intent) }
                : intent,
            ),
          );
        }
      }).catch(() => {});
    },
    async claim(
      scope: string,
      anchor: string | undefined,
      independent: boolean,
      signal: AbortSignal,
      usable: (
        id: string,
        crossAnchor: boolean,
        restoringOwnedDraft?: boolean,
      ) => boolean | 'unpublished' | 'checking',
      historicalThreadId?: string,
      lease?: string,
      draft?: {
        restoreOnly?: boolean;
        preferred?: string;
        retryCreationId?: string;
        isListed?: (id: string) => boolean;
        employeeVersionId: string;
        legacyId?: string;
        legacyPublished?: boolean;
        retainedViewLease?: string;
        onPublished?: (id: string, restoringOwnedDraft?: boolean) => void;
        onRestoreBlank?: (published: boolean) => void;
        onRestoreBusy?: () => void;
        onCreated?: (id: string) => void;
        onRetryResolved?: (id: string) => void;
        onUnavailablePrompt?: (
          intent: BlankIntent & { requestId: string },
        ) => void;
      },
    ) {
      const key = storageKey(scope);
      const exactRecovery = draft?.preferred ?? draft?.retryCreationId;
      const isListed = draft?.isListed;
      const draftOwners = (intent: BlankIntent) =>
        intent.draftOwners ?? (intent.draftOwner ? [intent.draftOwner] : []);
      const canRecover = (intent: BlankIntent) =>
        intent.id === exactRecovery ||
        Boolean(
          isListed &&
          !draft?.restoreOnly &&
          intent.employeeVersionId === draft?.employeeVersionId &&
          !intent.unavailable &&
          intent.phase !== 'accepted' &&
          (intent.phase !== 'retired' || !!intent.requestId) &&
          draftOwners(intent).every((owner) => owner === writer),
        );
      const claimWithOwners = async (retired: ReadonlySet<string>) => {
        let created: string | undefined;
        return access(key, signal, (entries, replace) => {
          let missingRetry: string | undefined;
          if (draft) {
            if (draft.onUnavailablePrompt) {
              const pending = unavailablePrompt(
                entries,
                draft.employeeVersionId,
              );
              if (pending) {
                draft.onUnavailablePrompt(pending);
                return;
              }
            }
            const retryId =
              !draft.restoreOnly && !draft.preferred
                ? draft.retryCreationId
                : undefined;
            const prior = retryId
              ? entries.find(({ id }) => id === retryId)
              : undefined;
            if (retryId && !prior) {
              const recovery =
                !entries.length &&
                retryId !== historicalThreadId &&
                usable(retryId, false, false);
              if (recovery === 'checking') return recovery;
              if (recovery) missingRetry = retryId;
              else draft.onRetryResolved?.(retryId);
            }
            const restoresOwnDraft = (intent: BlankIntent) =>
              intent.published === true && draftOwners(intent).includes(writer);
            const usableDraft = (intent: BlankIntent) =>
              usable(
                intent.id,
                intent.anchor !== anchor,
                restoresOwnDraft(intent),
              );
            const eligible = (intent: BlankIntent) => {
              const preferred = intent.id === draft.preferred;
              // History can remember the acknowledged UUID before its
              // publication mark commits. Reclaim only that existing UUID
              // after the live-owner check below. The caller must read it
              // back exactly before recording publication.
              const exactUnpublished =
                preferred &&
                !!intent.viewOwners &&
                !intent.requestId &&
                (intent.phase === 'empty' || intent.phase === 'draft');
              const retained = draft.retainedViewLease;
              const ownsRetainedView =
                !retained ||
                (viewLeases.has(retained) &&
                  intent.viewOwners?.some(
                    (view) =>
                      view.writer === viewWriter && view.lease === retained,
                  ));
              const recoverable =
                (!draft.preferred || preferred) &&
                !intent.unavailable &&
                (!draft.restoreOnly || intent.published || exactUnpublished) &&
                (intent.employeeVersionId === draft.employeeVersionId ||
                  (!intent.employeeVersionId &&
                    intent.id === draft.legacyId)) &&
                intent.id !== historicalThreadId &&
                (intent.phase !== 'accepted' ||
                  (draft.restoreOnly && preferred)) &&
                (intent.phase !== 'retired' || !!intent.requestId) &&
                usableDraft(intent) !== false;
              if (!recoverable) return false;
              if (intent.phase === 'accepted') return true;
              if (draftOwners(intent).some((owner) => owner !== writer))
                return false;
              if (ownsRetainedView && !ownsOtherView(intent, retired))
                return true;
              if (draft.restoreOnly && preferred) draft.onRestoreBusy?.();
              return false;
            };
            const canRetry =
              prior &&
              prior.phase !== 'accepted' &&
              prior.phase !== 'retired' &&
              eligible(prior);
            if (prior && !canRetry) draft.onRetryResolved?.(prior.id);
            const candidates =
              prior && !canRetry
                ? entries.filter((entry) => entry !== prior)
                : entries;
            const found = canRetry
              ? prior
              : missingRetry
                ? undefined
                : ((draft.preferred
                    ? undefined
                    : candidates.find(
                        (intent) =>
                          restoresOwnDraft(intent) && eligible(intent),
                      )) ?? candidates.find(eligible));
            if (found) {
              if (usableDraft(found) === 'checking') return 'checking' as const;
              if (lease && found.phase !== 'accepted')
                replace([
                  {
                    ...found,
                    employeeVersionId: draft.employeeVersionId,
                    preclaimed: undefined,
                    viewOwners: viewOwners(
                      {
                        ...found,
                        viewOwners: found.viewOwners?.filter(
                          (view) => !retired.has(view.writer),
                        ),
                      },
                      lease,
                    ),
                  },
                  ...entries.filter((entry) => entry !== found),
                ]);
              if (found.published)
                draft.onPublished?.(found.id, restoresOwnDraft(found));
              if (
                (draft.restoreOnly || found.published) &&
                !found.requestId &&
                (found.phase === 'empty' || found.phase === 'draft')
              )
                draft.onRestoreBlank?.(found.published === true);
              return found.id;
            }
            if (
              draft.legacyId &&
              draft.preferred === draft.legacyId &&
              !entries.some(({ id }) => id === draft.legacyId) &&
              (!draft.restoreOnly || draft.legacyPublished)
            ) {
              const id = draft.legacyId;
              replace([
                {
                  id,
                  anchor,
                  phase: 'empty',
                  employeeVersionId: draft.employeeVersionId,
                  ...(draft.legacyPublished && { published: true }),
                  ...(lease && { viewOwners: [{ writer: viewWriter, lease }] }),
                },
                ...entries,
              ]);
              if (draft.legacyPublished) draft.onPublished?.(id);
              return id;
            }
            if (draft.restoreOnly || draft.preferred) return;
          } else if (!independent) {
            const eligible = (
              intent: BlankIntent | undefined,
              crossAnchor: boolean,
            ) => {
              if (
                intent?.phase !== 'empty' ||
                intent.requestId ||
                intent.draftOwners?.length ||
                intent.draftOwner ||
                intent.id === historicalThreadId
              )
                return false;
              const usableHere = usable(intent.id, crossAnchor);
              // Two tabs may observe the same unacknowledged create UUID.
              // Once published, the owning view must release it first.
              return usableHere === 'unpublished'
                ? !intent.published &&
                    (!intent.preclaimed || !ownsOtherView(intent))
                : usableHere && !ownsOtherView(intent);
            };
            const exact = entries.find(({ id }) => id === anchor);
            const anchored = entries.find(
              (intent) =>
                intent.anchor === anchor && intent.id !== historicalThreadId,
            );
            const found =
              [exact, anchored].find((intent) => eligible(intent, false)) ??
              (lease
                ? entries.find((intent) => eligible(intent, true))
                : undefined);
            if (found) {
              if (lease)
                replace([
                  {
                    ...found,
                    anchor:
                      found === exact || found === anchored
                        ? found.anchor
                        : anchor,
                    viewOwners: viewOwners(found, lease),
                  },
                  ...entries.filter((intent) => intent !== found),
                ]);
              return found.id;
            }
          }
          // A missing ledger row does not prove the original create never
          // arrived. Keep its UUID when rebuilding a lost request.
          const id = missingRetry ?? crypto.randomUUID();
          created = id;
          replace([
            {
              id,
              anchor,
              phase: 'empty',
              ...(draft && { employeeVersionId: draft.employeeVersionId }),
              ...(lease && { viewOwners: [{ writer: viewWriter, lease }] }),
            },
            ...entries,
          ]);
          return id;
        }).then((intent) => {
          if (lease && intent && intent !== 'checking') viewLeases.add(lease);
          if (created) draft?.onCreated?.(created);
          return intent;
        });
      };
      return exactRecovery || isListed
        ? withReleasedViewOwners(key, signal, canRecover, claimWithOwners)
        : claimWithOwners(new Set());
    },
    occupy(
      scope: string,
      id: string,
      lease: string,
      hold: boolean,
      signal: AbortSignal,
      confirmBlank?: () => boolean,
    ) {
      if (hold) viewLeases.add(lease);
      else viewLeases.delete(lease);
      return access(storageKey(scope), signal, (entries, replace) => {
        const current = entries.find((intent) => intent.id === id);
        const viewing = hold && viewLeases.has(lease);
        if (!current) {
          if (viewing && confirmBlank?.())
            replace([
              {
                id,
                anchor: id,
                phase: 'empty',
                published: true,
                viewOwners: [{ writer: viewWriter, lease }],
              },
              ...entries,
            ]);
          return;
        }
        if (current.phase === 'accepted') return;
        const owners = viewOwners(current, viewing ? lease : undefined);
        const dispatched = current.viewOwners?.some(
          (owner) => owner.writer === viewWriter && owner.lease === lease,
        );
        replace(
          entries.map((intent) =>
            intent === current
              ? {
                  ...current,
                  ...(viewing && { published: true }),
                  ...(dispatched && { preclaimed: undefined }),
                  viewOwners: owners,
                }
              : intent,
          ),
        );
      }).catch(() => {});
    },
    confirmPublication(
      scope: string,
      id: string,
      lease: string,
      signal: AbortSignal,
      anchor?: string,
    ) {
      return access(storageKey(scope), signal, (entries, replace) => {
        const current = entries.find((intent) => intent.id === id);
        const owners = current?.viewOwners;
        if (
          !current ||
          (current.phase !== 'empty' && current.phase !== 'draft') ||
          current.requestId ||
          owners?.length !== 1 ||
          owners[0]?.writer !== viewWriter ||
          owners[0]?.lease !== lease
        )
          return false;
        if (!current.published)
          replace(
            entries.map((intent) =>
              intent === current
                ? {
                    ...intent,
                    published: true,
                    preclaimed: undefined,
                    ...(anchor && { anchor }),
                  }
                : intent,
            ),
          );
        return true;
      }).catch(() => false);
    },
    readIntent(
      scope: string,
      id: string,
      signal: AbortSignal,
      includeAttemptedPrompt = false,
    ) {
      return access(storageKey(scope), signal, (entries) => {
        const saved = entries.find((intent) => intent.id === id);
        return (
          activeBlankIntent(saved) ??
          (includeAttemptedPrompt && saved?.requestId ? saved : undefined)
        );
      });
    },
    readUnavailablePrompt(scope: string, version: string, signal: AbortSignal) {
      return access(storageKey(scope), signal, (entries) =>
        unavailablePrompt(entries, version),
      );
    },
    change(
      scope: string,
      id: string,
      next:
        | 'draft'
        | 'clear'
        | 'sending'
        | 'checking'
        | 'accepted'
        | 'retired'
        | 'retire-empty'
        | 'retire-unavailable',
      signal: AbortSignal,
      requestId?: string,
      replacedRequestId?: string,
      requireCommit = false,
    ) {
      const key = storageKey(scope);
      const persisted = access(key, signal, (entries, replace) => {
        const index = entries.findIndex((intent) => intent.id === id);
        const saved = entries[index];
        if (
          !saved &&
          (next === 'sending' || next === 'checking') &&
          requestId &&
          !replacedRequestId
        ) {
          // Only the authenticated first-prompt tracker calls this transition.
          // Protect the exact session if its old creation anchor was reused.
          replace([
            { id, anchor: id, phase: 'sending', requestId },
            ...entries,
          ]);
          return;
        }
        const retry =
          saved?.phase === 'retired' &&
          next === 'sending' &&
          requestId &&
          requestId !== saved.requestId;
        const current = retry ? saved : activeBlankIntent(saved);
        if (next === 'retire-unavailable') {
          if (saved)
            replace(
              entries.map((entry) =>
                entry === saved
                  ? {
                      ...saved,
                      unavailable: true,
                      phase:
                        saved.phase === 'empty' || saved.phase === 'draft'
                          ? 'retired'
                          : saved.phase,
                    }
                  : entry,
              ),
            );
          return;
        }
        if (
          next === 'sending' &&
          (saved?.phase === 'accepted' ||
            (current?.phase === 'sending' &&
              current.requestId &&
              current.requestId !== requestId))
        )
          throw new DOMException(
            'Another first prompt is pending',
            'InvalidStateError',
          );
        if (
          !current ||
          (next === 'retire-empty' &&
            (current.phase !== 'empty' ||
              current.requestId ||
              current.draftOwner ||
              current.draftOwners?.length))
        )
          return;
        if (
          requestId &&
          current.requestId &&
          current.requestId !== (replacedRequestId ?? requestId) &&
          next !== 'sending'
        )
          return;
        if (
          replacedRequestId &&
          (current.phase !== 'sending' ||
            current.requestId !== replacedRequestId)
        )
          return;
        let updated: BlankIntent;
        if (
          next === 'accepted' ||
          next === 'retired' ||
          next === 'retire-empty'
        )
          updated = {
            ...current,
            phase: next === 'accepted' ? 'accepted' : 'retired',
            requestId: requestId ?? current.requestId,
            ...(next === 'accepted' && {
              viewOwners: undefined,
              draftOwners: undefined,
              draftOwner: undefined,
            }),
          };
        else if (next === 'sending' || next === 'checking')
          updated = {
            ...current,
            phase: 'sending',
            requestId: requestId ?? current.requestId,
          };
        else {
          const owners = new Set(
            current.draftOwners ??
              (current.draftOwner ? [current.draftOwner] : []),
          );
          if (next === 'draft' && current.phase !== 'sending')
            owners.add(writer);
          else if (next === 'clear' && current.phase === 'draft')
            owners.delete(writer);
          else return;
          updated = {
            ...current,
            phase: owners.size ? 'draft' : 'empty',
            draftOwners: [...owners],
          };
        }
        replace(entries.map((intent, i) => (i === index ? updated : intent)));
      });
      return next === 'sending' || requireCommit
        ? persisted
        : persisted.catch(() => {});
    },
  };
}

const ACCOUNT_MUX_LIMIT = 64;
const accountMuxSeatStream = 'allrice-account-mux-seats-v1';
const muxSeatControl = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('mux-seats'),
    limit: z.literal(ACCOUNT_MUX_LIMIT),
  }),
  z.object({
    type: z.literal('stream-released'),
    streamId: z.string().min(1).max(256),
  }),
]);

/** One ledger per physical socket. A cancel or terminal frame starts closing;
 * only the Worker can attest that the corresponding seat has been recycled. */
export function createAccountMuxSeats(
  send: (data: string) => void,
  changed: () => void,
) {
  type Stream = { sessionId?: string; phase: 'opening' | 'open' | 'closing' };
  type Pending = { stream: Stream; frames: string[] };
  const streams = new Map<string, Stream>();
  const waiting = new Map<string, Pending>();
  let mode: 'pending' | 'managed' | 'legacy' = 'pending';
  let opening = 0;
  let closing = 0;

  function open(streamId: string, stream: Stream, data: string) {
    streams.set(streamId, stream);
    opening++;
    send(data);
    changed();
  }

  function close(streamId: string, stream: Stream) {
    if (stream.phase === 'closing') return;
    if (stream.phase === 'opening') opening--;
    if (mode === 'legacy') streams.delete(streamId);
    else {
      stream.phase = 'closing';
      closing++;
    }
    changed();
  }

  function drain() {
    while (waiting.size && streams.size < ACCOUNT_MUX_LIMIT) {
      const [id, { stream, frames }] = waiting.entries().next().value!;
      waiting.delete(id);
      open(id, stream, frames[0]!);
      for (const data of frames.slice(1)) send(data);
    }
    changed();
  }

  return {
    admit() {
      if (mode !== 'pending') return;
      mode = 'managed';
      changed();
    },
    open(streamId: string, sessionId: string | undefined, data: string) {
      const stream: Stream = { sessionId, phase: 'opening' };
      if (streams.size >= ACCOUNT_MUX_LIMIT) {
        waiting.set(streamId, { stream, frames: [data] });
        changed();
      } else open(streamId, stream, data);
    },
    forward(streamId: string, type: string, data: string) {
      const pending = waiting.get(streamId);
      if (pending) {
        if (type === 'cancel') {
          waiting.delete(streamId);
          changed();
        } else pending.frames.push(data);
        return;
      }
      if (type === 'cancel') {
        const stream = streams.get(streamId);
        if (stream) close(streamId, stream);
      }
      send(data);
      if (type === 'cancel' && mode === 'legacy' && waiting.size) drain();
    },
    needsReceipt(data: string) {
      return (
        opening > 0 ||
        data.startsWith('{"type":"end"') ||
        data.startsWith('{"type":"error"')
      );
    },
    observe(streamId: string, type: string) {
      const stream = streams.get(streamId);
      if (!stream || stream.phase === 'closing') return;
      // A compatible Worker announces its capability before it accepts an open.
      if (mode === 'pending') {
        mode = 'legacy';
        for (const [id, entry] of streams)
          if (entry.phase === 'closing') streams.delete(id);
        closing = 0;
      }
      if (type !== 'item') close(streamId, stream);
      else if (stream.phase === 'opening') {
        opening--;
        stream.phase = 'open';
        changed();
      }
      if (mode === 'legacy' && waiting.size) drain();
    },
    release(streamId: string) {
      const stream = streams.get(streamId);
      if (mode !== 'managed' || !stream) return;
      if (stream.phase === 'opening') opening--;
      if (stream.phase === 'closing') closing--;
      streams.delete(streamId);
      drain();
    },
    budget(retained: ReadonlySet<string>) {
      const background = [...streams.values()].filter(
        ({ sessionId, phase }) =>
          sessionId && phase === 'open' && retained.has(sessionId),
      ).length;
      const live = streams.size - opening - closing;
      // Opens already occupy seats. Keep one spare when idle. Closing streams
      // cover future demand in the eviction calculation, but drain still
      // waits for the Worker's physical release receipt before sending.
      const reserved = Math.max(closing, waiting.size + Number(opening === 0));
      const available =
        mode === 'managed'
          ? Math.max(
              0,
              ACCOUNT_MUX_LIMIT - (live + opening - background) - reserved,
            )
          : 0;
      return {
        mode,
        live,
        opening,
        closing,
        waiting: waiting.size,
        background,
        available,
      };
    },
    seats(retained: ReadonlySet<string>) {
      return this.budget(retained).available;
    },
  };
}

type DedupedStartupEndpoint =
  'schedule/catalog' | 'models/catalog' | 'settings/describe';

// Short burst window for startup duplicate read-only RPC pairs (settings/describe,
// models/catalog, schedule/catalog) fired back-to-back across sibling mounts.
// Basis: Wave 1 Dev traces show initial mount pairs fire within ~0-600 ms on the
// same unchanged root; 1_500 ms absorbs slow hydration while staying short and
// immediately evicted on any write, root/selection change, reconnect, or error.
const STARTUP_READ_RPC_SHORT_WINDOW_MS = 1_500;
const STARTUP_READ_RPC_MAX_CACHE_ENTRIES = 16;

type SettledStartupRpcResult =
  | {
      readonly kind: 'ok-envelope';
      readonly status: 200;
      readonly contentType: string;
      readonly envelope: Record<string, unknown>;
      readonly leaderRpcId: string;
      readonly canHitCache?: () => boolean;
    }
  | {
      readonly kind: 'passthrough';
      readonly status: number;
      readonly contentType: string | null;
      readonly bodyText: string;
      readonly parsedEnvelope?: Record<string, unknown>;
      readonly leaderRpcId?: string;
    };

function canonicalJson(value: unknown, depth = 0): string | undefined {
  if (depth > 16) return undefined;
  if (value === null || typeof value === 'boolean' || typeof value === 'string')
    return JSON.stringify(value);
  if (typeof value === 'number')
    return Number.isFinite(value) ? JSON.stringify(value) : undefined;
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value) {
      if (item === undefined) {
        items.push('null');
        continue;
      }
      const encoded = canonicalJson(item, depth + 1);
      if (encoded === undefined) return undefined;
      items.push(encoded);
    }
    return '[' + items.join(',') + ']';
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const entry = record[key];
      if (entry === undefined) continue;
      const encoded = canonicalJson(entry, depth + 1);
      if (encoded === undefined) return undefined;
      parts.push(JSON.stringify(key) + ':' + encoded);
    }
    return '{' + parts.join(',') + '}';
  }
  return undefined;
}

function parseStartupRpcEnvelope(
  endpoint: DedupedStartupEndpoint,
  rawBody: string,
) {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawBody);
  } catch {
    return undefined;
  }
  const parsed = dEntryNativeRequestEnvelope.safeParse(decoded);
  if (!parsed.success || parsed.data.method !== endpoint) return undefined;
  return parsed.data;
}

function isOkServerEnvelope(
  value: unknown,
  expectedRpcId: string,
): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as {
    type?: unknown;
    rpcId?: unknown;
    result?: { ok?: unknown };
  };
  return (
    record.type === 'server-response' &&
    record.rpcId === expectedRpcId &&
    record.result?.ok === true
  );
}

const skillListEnvelope = z.looseObject({
  type: z.literal('server-response'),
  rpcId: z.string(),
  result: z.looseObject({
    ok: z.literal(true),
    value: z.looseObject({
      skills: z.array(z.looseObject({ name: z.string() })),
    }),
  }),
});

async function parseDraftSkillCatalog(reply: Response, rpcId: string) {
  if (!reply.ok) return;
  const parsed = skillListEnvelope.safeParse(
    await reply
      .clone()
      .json()
      .catch(() => undefined),
  );
  if (!parsed.success || parsed.data.rpcId !== rpcId) return;
  const { [accountDraftSkillRevisionsKey]: evidence, ...value } =
    parsed.data.result.value;
  const revisions = accountDraftSkillRevisionsSchema.safeParse(evidence).data;
  const versions = new Map(
    revisions?.map(({ name, revision }) => [name, revision]),
  );
  return {
    choices: new Map(
      value.skills.map(({ name }) => [
        name,
        { revision: revisions && (versions.get(name) ?? null) },
      ]),
    ),
    frame: { ...parsed.data, result: { ...parsed.data.result, value } },
    hasEvidence: evidence !== undefined,
  };
}

async function draftSkillVersionMatches(
  expected: string | null | undefined,
  actual: string | null | undefined,
) {
  if (expected === undefined || actual === undefined) return false;
  if (expected === actual) return true;
  if (
    !expected ||
    !actual?.startsWith(accountDraftSkillRevisionPrefix) ||
    expected.startsWith(accountDraftSkillRevisionPrefix)
  )
    return false;
  const encoded = new TextEncoder().encode(expected);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return actual === accountDraftSkillRevisionPrefix + hex;
}

function buildStartupRpcCallerResponse(
  settled: SettledStartupRpcResult,
  callerRpcId: string,
) {
  if (settled.kind === 'ok-envelope') {
    if (settled.canHitCache?.() === false)
      throw new DOMException('Schedule read superseded', 'AbortError');
    return new Response(
      JSON.stringify({ ...settled.envelope, rpcId: callerRpcId }),
      {
        status: 200,
        headers: { 'content-type': settled.contentType },
      },
    );
  }
  const headers = settled.contentType
    ? { 'content-type': settled.contentType }
    : undefined;
  if (
    settled.parsedEnvelope &&
    settled.leaderRpcId !== undefined &&
    settled.parsedEnvelope.type === 'server-response' &&
    settled.parsedEnvelope.rpcId === settled.leaderRpcId
  ) {
    return new Response(
      JSON.stringify({ ...settled.parsedEnvelope, rpcId: callerRpcId }),
      { status: settled.status, headers },
    );
  }
  return new Response(
    [204, 205, 304].includes(settled.status) ? null : settled.bodyText,
    { status: settled.status, headers },
  );
}

function directoryMateriallyChanged(
  previous: ReturnType<
    ReturnType<typeof createAccountDirectory>['getDirectory']
  >,
  next: NonNullable<
    ReturnType<ReturnType<typeof createAccountDirectory>['getDirectory']>
  >,
) {
  if (!previous) return true;
  if (previous.workspace.writable !== next.workspace.writable) return true;
  if (
    previous.workspace.employeeOrderRevision !==
    next.workspace.employeeOrderRevision
  )
    return true;
  if (previous.roots.length !== next.roots.length) return true;
  for (let i = 0; i < previous.roots.length; i++) {
    if (
      !sameAccountWorkbenchRoot(
        previous.roots[i]!.target,
        next.roots[i]!.target,
      )
    )
      return true;
  }
  const prevEmployees = previous.workspace.employees;
  const nextEmployees = next.workspace.employees;
  if (prevEmployees.length !== nextEmployees.length) return true;
  for (let i = 0; i < prevEmployees.length; i++) {
    const a = prevEmployees[i]!;
    const b = nextEmployees[i]!;
    if (
      a.id !== b.id ||
      a.instanceId !== b.instanceId ||
      a.workCount !== b.workCount ||
      a.currentVersion?.id !== b.currentVersion?.id ||
      a.currentVersion?.manifest.appearance?.accentColor !==
        b.currentVersion?.manifest.appearance?.accentColor ||
      a.currentVersion?.manifest.name !== b.currentVersion?.manifest.name
    )
      return true;
  }
  const prevSessions = previous.workspace.sessions;
  const nextSessions = next.workspace.sessions;
  if (prevSessions.length !== nextSessions.length) return true;
  for (let i = 0; i < prevSessions.length; i++) {
    const a = prevSessions[i]!;
    const b = nextSessions[i]!;
    if (
      a.id !== b.id ||
      a.title !== b.title ||
      a.archivedAt !== b.archivedAt ||
      a.employeeAssignmentId !== b.employeeAssignmentId ||
      a.employeeInstanceId !== b.employeeInstanceId ||
      a.employeeVersionId !== b.employeeVersionId
    )
      return true;
  }
  return false;
}

type HistoryFollow = {
  readonly streamId: string;
  readonly authGen: number;
  readonly root: AccountWorkbenchRoot;
  readonly cut: number;
  terminalTurn: number | undefined;
};
type HistoryReads = {
  readonly root: AccountWorkbenchRoot;
  readonly pending: Set<AbortController>;
};

const followSnapshot = z.object({
  type: z.literal('snapshot'),
  header: z.object({ id: z.string() }),
  cursor: z.int().nonnegative(),
  records: z.array(z.unknown()),
});
const followTurn = z.object({
  type: z.literal('event'),
  event: z.object({
    type: z.enum(['turn/start', 'turn/end']),
    data: z.object({ turn: z.int().nonnegative() }),
  }),
});

function readFollowTurn(value: unknown) {
  const result = followTurn.safeParse(value);
  return result.success ? result.data.event : undefined;
}

async function accountTraceRef(value: string | undefined) {
  if (!value || !globalThis.crypto?.subtle) return;
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest, 0, 8), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

function parseAccountHistoryEnvelope(envelope: string) {
  try {
    const result = dEntryNativeRequestEnvelope.safeParse(JSON.parse(envelope));
    if (
      result.success &&
      (result.data.method === 'session/events' ||
        result.data.method === 'session/attachment')
    )
      return result.data;
  } catch {
    // The ordinary RPC parser decides how to report invalid frames.
  }
}

function createNavigationPeer() {
  let admit!: () => void;
  const ready = new Promise<void>((resolve) => {
    admit = resolve;
  });
  return {
    controller: new AbortController(),
    ready,
    admit,
    connectionId: undefined as string | undefined,
    hostGeneration: undefined as string | undefined,
    history: new Map<string, HistoryFollow>(),
    historyReads: new Map<string, HistoryReads>(),
    sequence: 0,
    taskRecoveryRevision: -1,
    recoveringTaskDirectory: false,
  };
}
type ReleasedAssets = {
  root: string;
  bundles: z.infer<typeof publicProfileBundles>;
};

class TemporarySelectionFailure extends Error {}

class DelegationStatusUnavailable extends Error {
  override name = 'DelegationStatusUnavailable';
}

function sameSelection(a: DEntrySelectionInput, b: DEntrySelectionInput) {
  return (
    a.workspaceId === b.workspaceId &&
    a.employeeInstanceId === b.employeeInstanceId &&
    a.threadId === b.threadId
  );
}

function selectionInput({
  workspaceId,
  employeeInstanceId,
  threadId,
}: DEntrySelectionInput): DEntrySelectionInput {
  return { workspaceId, employeeInstanceId, threadId };
}

export function createAccountWorkbenchBrowser(
  bootstrap: AccountBootstrap,
  loginSessionId: string,
  assets: ReleasedAssets,
  sidebarBrowserEnabled = false,
) {
  const historyState = typeof history !== 'undefined' ? history.state : null;
  if (
    historyState &&
    typeof historyState === 'object' &&
    loginLandingSessionParam in historyState
  ) {
    const next = { ...historyState };
    delete next[loginLandingSessionParam];
    history.replaceState(next, '');
  }
  const owner = new AbortController();
  const { signal } = owner;
  const draftStorage = captureAccountDraftStorage();
  const timing = createAccountWorkbenchTiming(signal);
  const directory = createAccountDirectory(bootstrap, signal);
  let { accountId } = bootstrap;
  const { profile } = bootstrap;
  const { organizationId, viewerId, workspaceId } =
    bootstrap.directory.workspace;
  const scheduleView = createAccountScheduleDirectory(workspaceId);
  const headers = {
    'content-type': 'application/json',
    'x-allrice-organization-id': organizationId,
    'x-allrice-workspace-id': workspaceId,
    'x-allrice-expected-viewer-id': viewerId,
    'x-allrice-expected-session-id': loginSessionId,
  };
  let socket: WebSocket | undefined;
  let stopOpeningHistory: ((root: AccountWorkbenchRoot) => boolean) | undefined;
  let publishNativeDraft:
    | ((
        root: AccountWorkbenchRoot,
        draft: AccountNativeDraftCatalog,
        current: AccountNativeDraftView,
      ) => void)
    | undefined;
  let closed: Promise<void> | undefined;
  let muxSeats: ReturnType<typeof createAccountMuxSeats> | undefined;
  const muxListeners = new Set<() => void>();
  let muxNotice = false;
  function notifyMuxBudget() {
    if (muxNotice) return;
    muxNotice = true;
    queueMicrotask(() => {
      muxNotice = false;
      for (const listener of muxListeners) listener();
    });
  }
  let scheduleRead = 0;
  let scheduleWrites = 0;
  let initialRestoration = 'threadId' in bootstrap.initial;
  const restoringOpenedThread =
    initialRestoration &&
    typeof history !== 'undefined' &&
    typeof performance !== 'undefined' &&
    performance
      .getEntriesByType('navigation')
      .some(
        (entry) => (entry as PerformanceNavigationTiming).type === 'reload',
      ) &&
    history.state?.allriceOpenedThread === openedThreadKey(bootstrap.initial);
  let reconnectCheck: AbortController | undefined;
  let needsRenewal = false;
  let renewal: Promise<void> | undefined;
  let recoveringSelection: DEntrySelectionInput | undefined;
  let retargetRenewal: ((selection: DEntrySelectionInput) => void) | undefined;
  let focusCheck: AbortController | undefined;
  const authSourceId = createAuthAuthoritySourceId();
  const businessReads = new AbortController();
  let readDraftHandoff:
    (() => readonly EmployeeDraftHandoffSnapshot[]) | undefined;
  let handoffWrite: Promise<boolean> | undefined;
  let handoffFailure: (() => void) | undefined;
  let retiringDrafts: Promise<boolean> | undefined;
  let retryDraftCleanup: (() => Promise<boolean>) | undefined;
  let handoffAllowed = true;
  let handoffRevision = 0;
  const handoffClaims = new Map<string, () => void>();
  const sameDraftLogin = (stored: AccountDraftHandoffPointer) =>
    stored.loginSessionId === loginSessionId &&
    stored.organizationId === organizationId &&
    stored.personId === viewerId &&
    stored.workspaceId === bootstrap.initial.workspaceId;
  const belongsToDraft = (
    stored: AccountDraftHandoffPointer,
    scope: EmployeeDraftHandoffScope,
  ) =>
    sameDraftLogin(stored) &&
    stored.workspaceId === scope.workspaceId &&
    stored.employeeInstanceId === scope.employeeInstanceId &&
    stored.threadId === scope.threadId &&
    stored.employeeVersionId === scope.employeeVersionId &&
    (!stored.deferred || scope.unpublished) &&
    (stored.unpublished || !scope.unpublished);
  const startupVersion = (employeeInstanceId: string) =>
    bootstrap.directory.workspace.employees.find(
      ({ instanceId }) => instanceId === employeeInstanceId,
    )?.currentVersion.id;
  const pointerMatchesVersion = (
    pointer: AccountDraftHandoffPointer,
    versionOf: typeof startupVersion,
  ) =>
    !!pointer.employeeVersionId &&
    pointer.employeeVersionId === versionOf(pointer.employeeInstanceId);
  const currentDraftPointer = (pointer: AccountDraftHandoffPointer) =>
    sameDraftLogin(pointer) && pointerMatchesVersion(pointer, startupVersion);
  const handoffs = readAccountDraftHandoffs(draftStorage);
  const previousHandoff = handoffs.findLast(
    (saved) =>
      currentDraftPointer(saved) &&
      saved.unpublished &&
      saved.employeeInstanceId === bootstrap.initial.employeeInstanceId &&
      !('threadId' in bootstrap.initial),
  );
  const legacyPointer = readLegacyAccountDraftHandoff(draftStorage);
  const previousLegacy =
    legacyPointer?.loginSessionId === loginSessionId &&
    legacyPointer.workspaceId === bootstrap.initial.workspaceId
      ? legacyPointer
      : undefined;
  const storedHistory = consumeAccountDraftHistory(
    bootstrap.initial,
    loginSessionId,
  );
  const historyHandoff =
    !storedHistory?.employeeVersionId ||
    storedHistory.employeeVersionId ===
      startupVersion(bootstrap.initial.employeeInstanceId)
      ? storedHistory
      : undefined;
  const matchesDraftContinuation = (
    draft: AccountDraftContinuation,
    target: DEntrySelectionInput,
  ) =>
    draft.workspaceId === target.workspaceId &&
    (!target.employeeInstanceId ||
      draft.employeeInstanceId === target.employeeInstanceId) &&
    (!target.threadId || draft.operationId === target.threadId);
  let continuedDraft: AccountDraftContinuation | undefined;
  let staleRenewedDraft = false;
  function clearContinuedDraft() {
    continuedDraft = undefined;
    try {
      draftStorage.removeItem(accountDraftContinuationKey);
    } catch {
      // A stored intent still requires the same login, employee and version.
    }
  }
  const renewedDraft = readAccountDraftContinuation(draftStorage);
  if (renewedDraft) {
    const startup = bootstrap.initial;
    if (
      'mode' in startup &&
      renewedDraft.loginSessionId === loginSessionId &&
      renewedDraft.organizationId === organizationId &&
      renewedDraft.personId === viewerId &&
      matchesDraftContinuation(renewedDraft, startup)
    ) {
      if (
        startupVersion(renewedDraft.employeeInstanceId) ===
        renewedDraft.employeeVersionId
      )
        continuedDraft = renewedDraft;
      else staleRenewedDraft = true;
    }
  }
  const initialContinuation = continuedDraft;
  const blankIntents = createAccountBlankIntents(
    handoffs.some(currentDraftPointer) ||
      Boolean(
        previousLegacy || historyHandoff || continuedDraft || staleRenewedDraft,
      ),
    signal,
  );
  const documentNavigation =
    typeof performance !== 'undefined'
      ? (
          performance.getEntriesByType('navigation')[0] as
            PerformanceNavigationTiming | undefined
        )?.type
      : undefined;
  const restoringDraftHistory =
    'mode' in bootstrap.initial &&
    (continuedDraft
      ? continuedDraft.exact === true
      : staleRenewedDraft ||
        Boolean(historyHandoff || previousHandoff) ||
        documentNavigation === 'back_forward' ||
        (documentNavigation === 'reload' &&
          typeof history !== 'undefined' &&
          Boolean(history.state?.allriceOpenedDraft)));
  function preserveDraftHandoff(snapshots = readDraftHandoff?.()) {
    if (!handoffAllowed || !snapshots?.length) return;
    if (handoffWrite) return handoffWrite;
    const drafts = snapshots
      .filter(({ scope }) => directory.isWorkspace(scope))
      .map(({ scope, ...payload }) => {
        delete payload.pendingPrefill;
        return {
          pointer: {
            id: crypto.randomUUID(),
            loginSessionId,
            organizationId,
            personId: viewerId,
            ...scope,
          },
          payload: {
            ...payload,
            draftStorageBaseline: readDraftStorageBaseline(
              loginSessionId,
              { organizationId, personId: viewerId, ...scope },
              draftStorage,
            ),
          },
        };
      });
    handoffWrite = saveAccountDraftHandoffs(
      drafts,
      () => handoffAllowed,
      draftStorage,
    ).then(
      () => true,
      () =>
        !drafts.some(
          ({ payload }) =>
            payload.files.length ||
            payload.editor?.text ||
            payload.editor?.references.length ||
            (!payload.editor && payload.nativeDraft) ||
            payload.submission ||
            payload.legacySelection,
        ),
    );
    return handoffWrite;
  }
  const firstPrompt = createAccountFirstPromptTracker(
    loginSessionId,
    AbortSignal.any([signal, businessReads.signal]),
    updateBlankIntent,
    () => cancel('sign-in'),
  );
  const selectedDraftModels = new WeakMap<AbortSignal, DEntryDraftModel>();
  const draftSkillCatalogs = new Map<
    string,
    {
      target: DEntryAccountWorkbenchRoot;
      employeeVersionId: string;
      choices: Map<string, { revision?: string | null }>;
      menuNames?: ReadonlySet<string>;
    }
  >();
  function modelScope(root: AccountWorkbenchRoot) {
    const workspace = directory.getDirectory()?.workspace;
    return {
      ...root.target,
      employeeVersionId:
        workspace &&
        employeeChoice(workspace, root.target.employeeInstanceId)
          ?.currentVersion.id,
    };
  }
  function readCurrentDraftModel(root: AccountWorkbenchRoot) {
    const inMemory = selectedDraftModels.get(root.signal);
    const stored = readDraftModelSelection(loginSessionId, modelScope(root));
    return (stored?.revision ?? 0) > (inMemory?.revision ?? 0)
      ? stored
      : inMemory;
  }

  function rememberDraftModel(
    root: AccountWorkbenchRoot,
    model: DEntryDraftModel,
  ) {
    const prior = readCurrentDraftModel(root);
    if (prior && prior.revision >= model.revision) return;
    if (!root.signal.aborted && knownRoot(root.target) === root)
      selectedDraftModels.set(root.signal, model);
    writeDraftModelSelection(loginSessionId, modelScope(root), model);
  }

  function draftSkillCatalog(root: AccountWorkbenchRoot) {
    const catalog = draftSkillCatalogs.get(root.target.nativeSessionId);
    if (
      catalog &&
      sameAccountWorkbenchRoot(catalog.target, root.target) &&
      catalog.employeeVersionId === modelScope(root).employeeVersionId
    )
      return catalog;
  }
  const draftSelections = new WeakMap<
    AbortSignal,
    {
      requestId: string;
      draftModel?: DEntryDraftModel;
      draftSkills?: readonly DEntryDraftSkill[];
    }
  >();
  let navigationPeer = createNavigationPeer();
  const historyCache = createAccountSessionHistoryCache();
  let historyEpoch = 0;
  let historyFollowGen = 0;
  let lastHostGeneration: string | undefined;
  let brandReads: AbortSignal | undefined;
  let currentNavigation = new AbortController();
  let pendingDraftNavigation:
    | {
        navigation: AbortSignal;
        caller: AbortSignal;
        read: () => AccountDraftContinuation | undefined;
      }
    | undefined;
  let directoryRevision = bootstrap.directory.revision;
  let accountDirectoryFloor = directoryRevision;
  let hostRoot = knownRoot(bootstrap.initial);
  const draftViews = new WeakMap<
    AccountWorkbenchRoot,
    {
      scope: string;
      lease: string;
      view: AbortSignal;
      ready(): boolean;
      confirmPublication(): Promise<boolean>;
      adopt: AdoptDraftView;
    }
  >();
  let catalogSelection = accountStartupTarget(bootstrap.initial);
  let pendingAddress:
    | {
        root: AccountWorkbenchRoot;
        replace: boolean;
        expectedHref?: string;
        requiresConfirmation?: true;
      }
    | undefined;
  const openedRoots = new WeakSet<AccountWorkbenchRoot>();
  let openingThread: Promise<void> | undefined;
  let teamReads = new AbortController();
  let delegationView = new AbortController();
  let delegationRoot = hostRoot;
  const teamGrantEpochs = new WeakMap<AccountWorkbenchRoot, string>();
  const delegationListeners = new Set<() => void>();
  const unavailableDelegations = new Set<string>();
  const delegationGrants = new Map<
    string,
    { stop: AbortController; signal: AbortSignal }
  >();
  const delegationArtifacts = new Map<string, Map<string, AbortController>>();
  const awaitingFreshDelegations = new Set<string>();
  const observedDelegationTasks = new Set<string>();
  const pendingTeamRosters = new Map<Promise<void>, ReadonlySet<string>>();
  type DirectoryFlight = {
    directory: ReturnType<typeof directory.getDirectory>;
    stop: AbortController;
    active: AbortSignal;
    readers: number;
    promise: ReturnType<typeof readDirectory>;
  };
  const delegationDirectoryReads = new Map<
    string | undefined,
    DirectoryFlight
  >();
  const delegationUnavailable = new DelegationStatusUnavailable(
    'Delegation unavailable',
  );
  const unavailableDelegation = AbortSignal.abort(delegationUnavailable);
  type DelegationWaiter = (status: DEntryDelegationStatus | Error) => void;
  type DelegationBatch = {
    root: AccountWorkbenchRoot;
    knownReceipt: boolean;
    stop: AbortController;
    signal: AbortSignal;
    waiters: Map<string, Set<DelegationWaiter>>;
    withdrawnArtifacts: Set<string>;
  };
  const queuedDelegations = new Map<boolean, DelegationBatch>();
  const delegationRequests = new Map<string, DelegationBatch>();
  const focusFailures = new Set<(root: AccountWorkbenchRoot) => void>();
  let catalogFocus:
    | {
        selection: DEntrySelectionInput;
        expected: AccountWorkbenchRoot | undefined;
        stop: AbortController;
        acknowledged: Promise<void>;
        failed: boolean;
        waiters: number;
      }
    | undefined;

  type StartupReadRpcFlight = {
    readonly endpoint: DedupedStartupEndpoint;
    readonly generation: number;
    readonly endpointGeneration: number;
    readonly rootRef: AccountWorkbenchRoot | undefined;
    readonly businessSignal: AbortSignal;
    readonly extraSignal: AbortSignal | undefined;
    readonly controller: AbortController;
    readonly flightSignal: AbortSignal;
    readonly waiters: Set<symbol>;
    readonly promise: Promise<SettledStartupRpcResult>;
  };
  type StartupReadRpcCached = {
    readonly endpoint: DedupedStartupEndpoint;
    readonly generation: number;
    readonly endpointGeneration: number;
    readonly rootRef: AccountWorkbenchRoot;
    readonly businessSignal: AbortSignal;
    readonly extraSignal: AbortSignal | undefined;
    readonly expiresAt: number;
    readonly settled: Extract<SettledStartupRpcResult, { kind: 'ok-envelope' }>;
  };
  function clearHistoryCache() {
    historyEpoch++;
    historyCache.clear();
  }
  signal.addEventListener('abort', clearHistoryCache, { once: true });
  businessReads.signal.addEventListener('abort', clearHistoryCache, {
    once: true,
  });
  let startupReadRpcGeneration = 0;
  let inFlightMutatingWrites = 0;
  const startupReadRpcEndpointGeneration: Record<
    DedupedStartupEndpoint,
    number
  > = {
    'schedule/catalog': 0,
    'models/catalog': 0,
    'settings/describe': 0,
  };
  const startupReadRpcInFlight = new Map<string, StartupReadRpcFlight>();
  const startupReadRpcCache = new Map<string, StartupReadRpcCached>();

  function invalidateStartupReadRpcs() {
    startupReadRpcGeneration++;
    startupReadRpcCache.clear();
    startupReadRpcInFlight.clear();
  }

  function clearStartupReadRpcCacheEndpoint(endpoint: DedupedStartupEndpoint) {
    for (const [key, cached] of startupReadRpcCache) {
      if (cached.endpoint === endpoint) startupReadRpcCache.delete(key);
    }
  }

  function invalidateStartupReadRpcEndpoint(endpoint: DedupedStartupEndpoint) {
    startupReadRpcEndpointGeneration[endpoint]++;
    clearStartupReadRpcCacheEndpoint(endpoint);
    for (const [key, flight] of startupReadRpcInFlight) {
      if (flight.endpoint === endpoint) startupReadRpcInFlight.delete(key);
    }
  }

  let scheduleAccess:
    | Parameters<
        NonNullable<EmployeeAccountWorkbenchPort['bindScheduleAccess']>
      >[0]
    | undefined;
  let nativeScheduleGrant: AbortSignal | undefined;
  const scheduleDenied = (employeeInstanceId?: string) =>
    scheduleAccess?.isDenied({ workspaceId, employeeInstanceId }) === true;

  function invalidateScheduleCatalog(refreshing = false) {
    scheduleRead++;
    invalidateStartupReadRpcEndpoint('schedule/catalog');
    scheduleView.clear(refreshing);
  }

  let observedDirectory = directory.getDirectory();
  directory.subscribeDirectory(() => {
    const current = directory.getDirectory();
    const previous = observedDirectory;
    observedDirectory = current;
    if (
      !current ||
      directoryMateriallyChanged(previous, current) ||
      (hostRoot && hostRoot !== knownRoot(hostRoot.target))
    ) {
      invalidateScheduleCatalog();
      invalidateStartupReadRpcs();
    }
  });

  async function runMutatingWrite<T>(task: () => Promise<T>): Promise<T> {
    inFlightMutatingWrites++;
    clearHistoryCache();
    invalidateStartupReadRpcs();
    try {
      return await task();
    } finally {
      inFlightMutatingWrites--;
      invalidateStartupReadRpcs();
    }
  }

  function handleNativeMuxInvalidationFrame(raw: string) {
    if (
      !raw.includes('settings/document-updated') &&
      !raw.includes('schedule/changed') &&
      !raw.includes('modelSelection') &&
      !raw.includes('api-session/status')
    )
      return;
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      return;
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded))
      return;
    const frame = decoded as { type?: unknown; value?: unknown };
    if (frame.type !== 'item') return;
    const value = frame.value;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const item = value as {
      type?: unknown;
      event?: unknown;
      changes?: unknown;
    };
    if (item.type === 'emit') {
      if (item.event === 'settings/document-updated') {
        invalidateStartupReadRpcEndpoint('settings/describe');
      } else if (item.event === 'schedule/changed') {
        invalidateScheduleCatalog(true);
      } else if (item.event === 'api-session/status') {
        invalidateStartupReadRpcEndpoint('models/catalog');
      }
    } else if (
      item.type === 'projection' &&
      Array.isArray(item.changes) &&
      item.changes.some((change) => change?.key === 'modelSelection')
    ) {
      invalidateStartupReadRpcEndpoint('models/catalog');
    }
  }

  function startupReadRpcKey(
    endpoint: DedupedStartupEndpoint,
    canonicalArgs: string,
    root: AccountWorkbenchRoot | undefined,
    extraKey?: string,
  ) {
    const rootIdentity = root
      ? [
          'root',
          root.target.organizationId,
          root.target.personId,
          root.target.workspaceId,
          root.target.vmId,
          root.target.employeeInstanceId,
          root.target.threadId,
          root.target.nativeWorkspaceId,
          root.target.nativeSessionId,
        ]
      : [
          'selection',
          catalogSelection.workspaceId,
          catalogSelection.employeeInstanceId,
          catalogSelection.threadId ?? '',
        ];
    return JSON.stringify([
      organizationId,
      viewerId,
      workspaceId,
      loginSessionId,
      accountId,
      bootstrap.vmId,
      endpoint,
      rootIdentity,
      extraKey ?? '',
      canonicalArgs,
    ]);
  }

  async function parseStartupRpcResponse(
    reply: Response,
    leaderRpcId: string,
    active: AbortSignal,
  ): Promise<SettledStartupRpcResult> {
    active.throwIfAborted();
    const contentType = reply.headers.get('content-type');
    if ([204, 205, 304].includes(reply.status)) {
      return {
        kind: 'passthrough',
        status: reply.status,
        contentType,
        bodyText: '',
      };
    }
    const bodyText = await reply.text();
    active.throwIfAborted();
    if (reply.status === 200) {
      try {
        const decoded: unknown = JSON.parse(bodyText);
        if (isOkServerEnvelope(decoded, leaderRpcId)) {
          return {
            kind: 'ok-envelope',
            status: 200,
            contentType: contentType ?? 'application/json',
            envelope: decoded,
            leaderRpcId,
          };
        }
        if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
          return {
            kind: 'passthrough',
            status: 200,
            contentType,
            bodyText,
            parsedEnvelope: decoded as Record<string, unknown>,
            leaderRpcId,
          };
        }
      } catch {
        // Non-JSON or malformed body is returned untouched and never cached.
      }
    }
    return {
      kind: 'passthrough',
      status: reply.status,
      contentType,
      bodyText,
    };
  }

  async function runDedupedStartupReadRpc(
    endpoint: DedupedStartupEndpoint,
    callerRpcId: string,
    canonicalArgs: string,
    root: AccountWorkbenchRoot | undefined,
    caller: AbortSignal | null | undefined,
    extraKey: string | undefined,
    extraSignal: AbortSignal | undefined,
    execute: (flightSignal: AbortSignal) => Promise<SettledStartupRpcResult>,
    onDispatchMode?: (
      mode: 'upstream' | 'deduped-inflight' | 'deduped-cache' | 'local-error',
    ) => void,
  ): Promise<{
    response: Response;
    outcome: 'upstream' | 'deduped-inflight' | 'deduped-cache';
  }> {
    const active = AbortSignal.any([
      signal,
      ...(caller ? [caller] : []),
      ...(extraSignal ? [extraSignal] : []),
    ]);
    active.throwIfAborted();
    // Never cache or coalesce while Host focus is transitional/unconfirmed
    // (hostRoot === undefined during employee/thread switching).
    if (!root || root.signal.aborted || hostRoot !== root) {
      onDispatchMode?.('upstream');
      const settled = await execute(active);
      active.throwIfAborted();
      if (
        settled.kind === 'passthrough' &&
        [401, 403, 404, 409, 410].includes(settled.status)
      )
        invalidateStartupReadRpcs();
      return {
        response: buildStartupRpcCallerResponse(settled, callerRpcId),
        outcome: 'upstream',
      };
    }
    const confirmedRoot = root;
    const key = startupReadRpcKey(
      endpoint,
      canonicalArgs,
      confirmedRoot,
      extraKey,
    );
    const cached = startupReadRpcCache.get(key);
    if (cached) {
      if (
        inFlightMutatingWrites === 0 &&
        Date.now() < cached.expiresAt &&
        cached.generation === startupReadRpcGeneration &&
        cached.endpointGeneration ===
          startupReadRpcEndpointGeneration[endpoint] &&
        cached.rootRef === confirmedRoot &&
        !cached.rootRef.signal.aborted &&
        !cached.businessSignal.aborted &&
        !businessReads.signal.aborted &&
        cached.extraSignal === extraSignal &&
        !cached.extraSignal?.aborted &&
        (cached.settled.canHitCache?.() ?? true)
      ) {
        onDispatchMode?.('deduped-cache');
        return {
          response: buildStartupRpcCallerResponse(cached.settled, callerRpcId),
          outcome: 'deduped-cache',
        };
      }
      startupReadRpcCache.delete(key);
    }

    let flight = startupReadRpcInFlight.get(key);
    let joined = false;
    if (
      flight &&
      flight.generation === startupReadRpcGeneration &&
      flight.endpointGeneration ===
        startupReadRpcEndpointGeneration[endpoint] &&
      flight.rootRef === confirmedRoot &&
      !flight.rootRef.signal.aborted &&
      !flight.businessSignal.aborted &&
      !businessReads.signal.aborted &&
      !flight.flightSignal.aborted &&
      flight.extraSignal === extraSignal &&
      !flight.extraSignal?.aborted
    ) {
      joined = true;
    } else {
      if (flight) startupReadRpcInFlight.delete(key);
      const generation = startupReadRpcGeneration;
      const endpointGeneration = startupReadRpcEndpointGeneration[endpoint];
      const businessSignal = businessReads.signal;
      const controller = new AbortController();
      const flightSignal = AbortSignal.any([
        signal,
        ...(extraSignal ? [extraSignal] : []),
        controller.signal,
      ]);
      const waiters = new Set<symbol>();
      const created: StartupReadRpcFlight = {
        endpoint,
        generation,
        endpointGeneration,
        rootRef: confirmedRoot,
        businessSignal,
        extraSignal,
        controller,
        flightSignal,
        waiters,
        promise: Promise.resolve().then(async () => {
          try {
            flightSignal.throwIfAborted();
            const settled = await execute(flightSignal);
            if (startupReadRpcInFlight.get(key) === created)
              startupReadRpcInFlight.delete(key);
            const currentGenerationMatch =
              generation === startupReadRpcGeneration &&
              endpointGeneration === startupReadRpcEndpointGeneration[endpoint];
            if (
              settled.kind === 'ok-envelope' &&
              // Platform revocations take effect on the next catalog read.
              endpoint !== 'models/catalog' &&
              inFlightMutatingWrites === 0 &&
              currentGenerationMatch &&
              !flightSignal.aborted &&
              !signal.aborted &&
              !businessSignal.aborted &&
              !businessReads.signal.aborted &&
              !confirmedRoot.signal.aborted &&
              hostRoot === confirmedRoot &&
              (!extraSignal || !extraSignal.aborted)
            ) {
              if (startupReadRpcCache.has(key)) startupReadRpcCache.delete(key);
              startupReadRpcCache.set(key, {
                endpoint,
                generation,
                endpointGeneration,
                rootRef: confirmedRoot,
                businessSignal,
                extraSignal,
                expiresAt: Date.now() + STARTUP_READ_RPC_SHORT_WINDOW_MS,
                settled,
              });
              while (
                startupReadRpcCache.size > STARTUP_READ_RPC_MAX_CACHE_ENTRIES
              ) {
                const oldest = startupReadRpcCache.keys().next().value;
                if (oldest === undefined) break;
                startupReadRpcCache.delete(oldest);
              }
            } else if (
              settled.kind === 'passthrough' &&
              [401, 403, 404, 409, 410].includes(settled.status)
            ) {
              invalidateStartupReadRpcs();
            } else if (currentGenerationMatch) {
              startupReadRpcCache.delete(key);
            }
            return settled;
          } catch (error) {
            if (startupReadRpcInFlight.get(key) === created)
              startupReadRpcInFlight.delete(key);
            if (
              generation === startupReadRpcGeneration &&
              endpointGeneration === startupReadRpcEndpointGeneration[endpoint]
            )
              startupReadRpcCache.delete(key);
            throw error;
          }
        }),
      };
      void created.promise.catch(() => {});
      startupReadRpcInFlight.set(key, created);
      flight = created;
    }

    onDispatchMode?.(joined ? 'deduped-inflight' : 'upstream');
    const waiter = Symbol('startup-rpc-waiter');
    const currentFlight = flight;
    currentFlight.waiters.add(waiter);
    let onAbort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        currentFlight.waiters.delete(waiter);
        if (currentFlight.waiters.size === 0) {
          if (startupReadRpcInFlight.get(key) === currentFlight)
            startupReadRpcInFlight.delete(key);
          currentFlight.controller.abort(active.reason);
        }
        reject(active.reason);
      };
      active.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const settled = await Promise.race([currentFlight.promise, cancelled]);
      active.throwIfAborted();
      return {
        response: buildStartupRpcCallerResponse(settled, callerRpcId),
        outcome: joined ? 'deduped-inflight' : 'upstream',
      };
    } catch (error) {
      if (joined && active.aborted) onDispatchMode?.('local-error');
      throw error;
    } finally {
      active.removeEventListener('abort', onAbort);
      currentFlight.waiters.delete(waiter);
    }
  }

  function isHostSelectionCurrent(root: DEntryAccountWorkbenchRoot) {
    return (
      !recoveringSelection &&
      !!hostRoot &&
      hostRoot === knownRoot(root) &&
      sameAccountWorkbenchRoot(hostRoot.target, root)
    );
  }

  async function readNativeSkillCatalog(
    root: AccountWorkbenchRoot,
    caller: AbortSignal,
  ) {
    if (
      root !== hostRoot ||
      root.signal.aborted ||
      !isHostSelectionCurrent(root.target)
    )
      return;
    const active = AbortSignal.any([caller, root.signal]);
    const rpcId = crypto.randomUUID();
    const endpoint = 'skills/list';
    const reply = await request(
      'rpc',
      {
        endpoint,
        envelope: JSON.stringify({
          type: 'client-request',
          rpcId,
          method: endpoint,
          payload: {
            args: { request: { sessionId: root.target.nativeSessionId } },
          },
        }),
      },
      active,
    );
    const catalog = await parseDraftSkillCatalog(reply, rpcId);
    if (
      !active.aborted &&
      root === hostRoot &&
      isHostSelectionCurrent(root.target)
    )
      return catalog;
  }

  function knownRoot(selection: DEntrySelectionInput) {
    return findAccountWorkbenchRoot(
      directory.principal,
      directory.getDirectory(),
      selection,
    );
  }

  function hostOwns(selection: DEntrySelectionInput) {
    const root = knownRoot(selection);
    return !!root && hostRoot === root;
  }

  function publishDirectory(
    snapshot: AccountDirectory,
    cursor?: string,
    renewed = false,
  ) {
    const previous = directoryRevision;
    if (!cursor && !snapshot.taskStatusFor)
      directoryRevision = renewed
        ? snapshot.revision
        : Math.max(previous, snapshot.revision);
    try {
      const published = directory.publish(snapshot, cursor, renewed);
      if (snapshot.taskStatusFor && snapshot.revision > directoryRevision)
        recoverTaskDirectory(snapshot.revision);
      if (published) {
        publishSelectedAddress();
        publishOpenedThread();
      }
      return published;
    } catch (error) {
      if (directoryRevision === snapshot.revision) directoryRevision = previous;
      throw error;
    }
  }

  function awaitingFirstPrompt(threadId: string | undefined) {
    return Boolean(
      threadId &&
      directory
        .getDirectory()
        ?.workspace.sessions.some(
          (row) => row.id === threadId && row.awaitingFirstPrompt,
        ),
    );
  }

  function draftAddress({
    workspaceId,
    employeeInstanceId,
  }: Pick<DEntrySelectionInput, 'workspaceId' | 'employeeInstanceId'>) {
    const url = new URL(location.href);
    url.search = new URLSearchParams({
      workspaceId,
      employeeInstanceId,
      mode: 'draft',
    }).toString();
    return url;
  }

  function openedThreadKey(target: DEntrySelectionInput) {
    return JSON.stringify([
      loginSessionId,
      target.workspaceId,
      target.employeeInstanceId,
      target.threadId,
    ]);
  }

  function markSessionOpened(root: AccountWorkbenchRoot) {
    if (signal.aborted || knownRoot(root.target) !== root) return;
    openedRoots.add(root);
    if (draftViews.get(root)?.view.aborted) draftViews.delete(root);
    publishOpenedThread(root);
  }

  function publishOpenedThread(root = hostRoot) {
    if (
      signal.aborted ||
      !root ||
      !openedRoots.has(root) ||
      hostRoot !== root ||
      !isHostSelectionCurrent(root.target) ||
      awaitingFirstPrompt(root.target.threadId) ||
      typeof history === 'undefined' ||
      typeof location === 'undefined'
    )
      return;
    const url = new URL(location.href);
    const parsed = accountStartupSelectionSchema.safeParse(
      Object.fromEntries(url.searchParams),
    );
    if (
      url.pathname !== '/' ||
      !parsed.success ||
      url.searchParams.size !== new Set(url.searchParams.keys()).size ||
      !sameSelection(parsed.data, root.target)
    )
      return;
    // Only a reload of this previously opened history entry is automatic.
    // This record describes a navigation origin, never an access grant.
    try {
      const key = openedThreadKey(root.target);
      if (history.state?.allriceOpenedThread === key) return;
      history.replaceState(
        { ...history.state, allriceOpenedThread: key },
        '',
        url,
      );
    } catch {
      // The successful native open does not depend on browser history storage.
    }
  }

  const stopPromptAddress = firstPrompt.subscribe(() => publishOpenedThread());
  signal.addEventListener('abort', stopPromptAddress, { once: true });
  if (typeof window !== 'undefined' && window.addEventListener)
    window.addEventListener(
      'pagehide',
      (event) => {
        // The native document reloads on BFCache restoration. Keep that
        // traversal distinct from the user's reload of the current entry.
        if (!event.persisted || !history.state?.allriceOpenedThread) return;
        try {
          const state = { ...history.state };
          delete state.allriceOpenedThread;
          history.replaceState(state, '');
        } catch {
          // Browsers may disable history writes while freezing a document.
        }
      },
      { capture: true, once: true, signal },
    );

  function publishSelectedAddress() {
    if (signal.aborted || !pendingAddress) return;
    const { root, replace, expectedHref } = pendingAddress;
    if (!sameSelection(root.target, catalogSelection) || hostRoot !== root)
      return;
    if (knownRoot(root.target) !== root) return;
    if (expectedHref !== undefined && location.href !== expectedHref) {
      pendingAddress = undefined;
      return;
    }
    if (awaitingFirstPrompt(root.target.threadId)) {
      const url = draftAddress(root.target);
      const state = {
        ...history.state,
        allriceOpenedDraft: {
          ...selectionInput(root.target),
          employeeVersionId: modelScope(root).employeeVersionId,
        },
      };
      delete state.allriceOpenedThread;
      if (replace || url.href === location.href)
        history.replaceState(state, '', url);
      else history.pushState(state, '', url);
      pendingAddress = { root, replace: true, expectedHref: url.href };
      return;
    }
    pendingAddress = undefined;
    const { workspaceId, employeeInstanceId, threadId } = root.target;
    const selection = { workspaceId, employeeInstanceId, threadId };
    const url = new URL(location.href);
    url.search = new URLSearchParams(selection).toString();
    if (location.href !== url.href) {
      let state = history.state;
      if (state?.allriceOpenedDraft) {
        state = { ...state };
        delete state.allriceOpenedDraft;
      }
      if (replace) history.replaceState(state, '', url);
      else history.pushState(state, '', url);
    }
    publishOpenedThread(root);
  }

  function clearRetiredLoginDrafts() {
    if (!handoffAllowed) return;
    handoffAllowed = false;
    handoffRevision++;
    const clear = async () => {
      await waitForPreparedBlankCleanup();
      return clearLoginDraftHandoffs(loginSessionId, draftStorage);
    };
    retryDraftCleanup = clear;
    retiringDrafts = Promise.resolve(handoffWrite).then(clear, clear);
  }

  function cancel(
    reason?: 'sign-in' | 'denied',
    options: { preservePersistedDrafts?: boolean } = {},
  ) {
    if (signal.aborted) return;
    try {
      if (reason) hideRetiredDocument();
      if (reason === 'denied') {
        const snapshots = readDraftHandoff?.();
        retiringDrafts = preserveDraftHandoff(snapshots);
        if (retiringDrafts)
          retryDraftCleanup = () => {
            handoffWrite = undefined;
            return preserveDraftHandoff(snapshots) ?? Promise.resolve(true);
          };
      } else if (reason === 'sign-in' && !options.preservePersistedDrafts) {
        clearRetiredLoginDrafts();
      }
    } finally {
      focusCheck?.abort();
      reconnectCheck?.abort();
      invalidateScheduleCatalog();
      invalidateStartupReadRpcs();
      owner.abort(reason);
      businessReads.abort();
      socket?.close();
    }
  }

  function replaceNativeDocument(target?: DEntrySelectionInput) {
    if (signal.aborted || handoffFailure || recoveringSelection) return;
    const url = new URL(location.href);
    const root = target ? knownRoot(target) : hostRoot;
    const navigation = currentNavigation.signal;
    const pendingDraft = readPendingDraftNavigation();
    if (pendingDraft) {
      void replaceDraftDocument(pendingDraft, pendingDraft);
      return;
    }
    if (
      root &&
      hostRoot === root &&
      awaitingFirstPrompt(root.target.threadId)
    ) {
      void replaceDraftDocument(
        root.target,
        draftContinuation(
          root.target,
          root.target.threadId,
          modelScope(root).employeeVersionId,
          true,
        ),
      );
      return;
    }
    if (target && root && hostRoot === root) {
      const { workspaceId, employeeInstanceId, threadId } = root.target;
      url.search = new URLSearchParams({
        workspaceId,
        employeeInstanceId,
        threadId,
      }).toString();
    }
    hideRetiredDocument();
    const snapshots = readDraftHandoff?.();
    recoveringSelection = root?.target ?? catalogSelection;
    trackRenewalNavigation(recoveringSelection, () => snapshots);
    void replaceWithDraftHandoff(url.href, undefined, navigation, snapshots);
  }

  // Zero-secret cross-window auth fence (CARBON-REVIEW P0-1):
  // Any login/logout broadcast from a sibling window immediately cancels this
  // document and clears all in-memory QueryClient caches in <50ms, even when
  // document.visibilityState stays 'visible'.
  void finishFallbackLoginDraftCleanup((id) =>
    clearLoginDraftHandoffs(id, draftStorage),
  );
  // A frozen document may still be saving local input when its login ends.
  const authLifetime = new AbortController();
  signal.addEventListener(
    'abort',
    () => {
      if (signal.reason !== 'denied') authLifetime.abort();
    },
    { once: true },
  );
  let accountRevocation: Promise<boolean> | undefined;
  function retireFrozenLogin(
    proven = true,
    reason: 'denied' | 'sign-in' = 'denied',
  ) {
    accountRevocation = retireAccountDisabledLogin(loginSessionId, {
      sourceId: authSourceId,
      onRetire: clearRetiredLoginDrafts,
    });
    cancel(reason);
    if (proven) clearRetiredLoginDrafts();
  }

  if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    window.addEventListener(
      accountDisabledEvent,
      (event) => {
        if ((event as CustomEvent<unknown>).detail === loginSessionId)
          retireFrozenLogin();
      },
      { signal: authLifetime.signal },
    );
  }

  subscribeAuthEpoch({
    sourceId: authSourceId,
    signal: authLifetime.signal,
    onAuthEpochChanged(message) {
      if (!authEpochRetiresDocument(message, loginSessionId)) return;
      if (message.kind === 'account-disabled') return retireFrozenLogin();
      if (signal.aborted) {
        if (message.revokedLoginSessionId === loginSessionId) {
          clearRetiredLoginDrafts();
          authLifetime.abort();
        }
        return;
      }
      cancel('sign-in', {
        preservePersistedDrafts:
          message.revokedLoginSessionId !== loginSessionId,
      });
    },
  });

  // 0ms visibilitychange + window.focus external cookie-swap check (ZERO >3s
  // blind window): catches out-of-band cookie changes without BroadcastChannel.
  function checkSessionOnFocus() {
    if (signal.aborted) return;
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden'
    )
      return;
    // An earlier status request may have used credentials from before this focus.
    focusCheck?.abort();
    const check = new AbortController();
    focusCheck = check;
    void readDirectory(check.signal)
      .catch(() => {
        // Network blips do not discard the active session; 401/403/404/410
        // are already enforced inside readDirectory / acceptAccountReply.
      })
      .finally(() => {
        if (focusCheck === check) focusCheck = undefined;
      });
  }

  if (
    typeof document !== 'undefined' &&
    typeof document.addEventListener === 'function'
  ) {
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.visibilityState === 'visible') checkSessionOnFocus();
      },
      { signal },
    );
  }
  if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    window.addEventListener('focus', checkSessionOnFocus, { signal });
  }

  async function request(
    path:
      | 'select'
      | 'rpc'
      | 'bundle'
      | 'status'
      | 'delegation'
      | 'delegation?metrics=1',
    fields: Record<string, unknown>,
    caller?: AbortSignal | null,
    continuation?: () => AccountDraftContinuation | undefined,
  ) {
    const active = AbortSignal.any([
      signal,
      businessReads.signal,
      ...(caller ? [caller] : []),
    ]);
    active.throwIfAborted();
    const dispatchedAccount = accountId;
    const reply = await fetch(controls + path, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers,
      signal: active,
      body: JSON.stringify({ accountId: dispatchedAccount, ...fields }),
    }).catch((error: unknown) => {
      if (path === 'select' && error instanceof TypeError && !active.aborted)
        throw new TemporarySelectionFailure('Session unavailable', {
          cause: error,
        });
      throw error;
    });
    active.throwIfAborted();
    if (dispatchedAccount !== accountId)
      throw new DOMException('Superseded account carrier', 'AbortError');
    const draftSelection =
      path === 'select' && fields.draft === true
        ? DEntrySelectionInputSchema.safeParse(fields.selection).data
        : undefined;
    const draft =
      draftSelection &&
      reply.status === 409 &&
      reply.headers.get('x-allrice-account-renew') === '1'
        ? continuation?.()
        : undefined;
    return acceptAccountReply(
      reply,
      active,
      !(path === 'rpc' && fields.endpoint === accountDraftModelCatalogEndpoint),
      draftSelection
        ? {
            workspaceId: draftSelection.workspaceId,
            employeeInstanceId: draftSelection.employeeInstanceId,
          }
        : undefined,
      draft,
    );
  }

  function acceptAccountReply(
    reply: Response,
    active: AbortSignal,
    renew = true,
    newSession?: DEntrySelectionInput,
    draft?: AccountDraftContinuation,
  ) {
    active.throwIfAborted();
    // A forbidden operation is distinct from a withdrawn account. The Host
    // sends the withdrawn account receipt on the account socket.
    if (accountDisabledLoginId(reply) === loginSessionId) retireFrozenLogin();
    if (reply.status === 401) cancel('sign-in');
    if (reply.status === 410) cancel('denied');
    if (
      renew &&
      reply.status === 409 &&
      reply.headers.get('x-allrice-account-renew') === '1'
    )
      void renewAccount(newSession, draft);
    active.throwIfAborted();
    return reply;
  }

  async function readDirectory(caller?: AbortSignal, cursor?: string) {
    const before = directory.getDirectory();
    const requestedAccount = accountId;
    const reply = await request('status', { workspaceId, cursor }, caller);
    signal.throwIfAborted();
    caller?.throwIfAborted();
    if (reply.status === 403) {
      return cancel('denied');
    }
    if (reply.status === 404) return renewAccount();
    if (!reply.ok) return;
    const current = accountDirectorySchema.parse(await reply.json());
    signal.throwIfAborted();
    caller?.throwIfAborted();
    if (requestedAccount !== accountId) return false;
    if (current.workspace.viewerId !== viewerId)
      return cancel('sign-in', { preservePersistedDrafts: true });
    if (current.workspace.organizationId !== organizationId)
      return cancel('denied');
    if (cursor && before !== directory.getDirectory()) return false;
    try {
      return publishDirectory(current, cursor);
    } catch {
      return cancel('denied');
    }
  }

  function recoverTaskDirectory(revision: number) {
    const peer = navigationPeer;
    const active = peer.controller.signal;
    if (active.aborted) return;
    peer.taskRecoveryRevision = Math.max(peer.taskRecoveryRevision, revision);
    if (peer.recoveringTaskDirectory) return;
    peer.recoveringTaskDirectory = true;
    let requested = -1;
    void (async () => {
      let tried = 0;
      let attemptedRevision = 0;
      while (!signal.aborted && !active.aborted) {
        await openingThread;
        requested = peer.taskRecoveryRevision;
        if (active.aborted || signal.aborted || directoryRevision >= requested)
          return;
        if (attemptedRevision !== requested) {
          attemptedRevision = requested;
          tried = 0;
        }
        if (tried++ === 2) return;
        await readDirectory(active).catch(() => {});
      }
    })().finally(() => {
      peer.recoveringTaskDirectory = false;
      if (
        !signal.aborted &&
        !active.aborted &&
        peer.taskRecoveryRevision > Math.max(requested, directoryRevision)
      )
        recoverTaskDirectory(peer.taskRecoveryRevision);
    });
  }

  let loadingPage = false;
  async function loadMore() {
    const cursor = directory.getCursor();
    if (!cursor || loadingPage || signal.aborted) return;
    loadingPage = true;
    try {
      await readDirectory(signal, cursor);
    } finally {
      loadingPage = false;
    }
  }

  let retiredShield: HTMLElement | undefined;
  let retiredScene: 'workspace-start' | 'reconnect' | undefined;
  let hideObserver: MutationObserver | undefined;
  function hideRetiredDocument(preparing = false, startedAt = Date.now()) {
    if (typeof document === 'undefined' || !document.body) return;
    const scene = preparing ? 'workspace-start' : 'reconnect';
    if (retiredScene === scene && !handoffFailure) return;
    handoffFailure = undefined;
    const template = document.querySelector?.<HTMLTemplateElement>(
      `template[data-allrice-wait-template="${scene}"]`,
    );
    let status = template?.content.firstElementChild?.cloneNode(true) as
      HTMLElement | undefined;
    if (!status) {
      status = document.createElement('div');
      status.setAttribute('role', 'status');
      status.setAttribute('data-allrice-account-reconnect-status', 'shield');
      status.textContent = preparing ? accountPreparingText[0] : '正在重新连接';
    }
    status.setAttribute('data-entry-loading-scene', scene);
    if (preparing)
      status.style?.setProperty(
        '--ar-workspace-start-delay',
        workspaceStartDelay(startedAt) + 'ms',
      );
    retiredShield?.remove();
    retiredShield = status;
    retiredScene = scene;
    document.body.append(status);
    const hide = () => {
      for (const child of document.body.children) {
        if (!(child instanceof HTMLElement) || child === retiredShield)
          continue;
        if (
          child.style.display !== 'none' ||
          child.style.getPropertyPriority('display') !== 'important'
        )
          child.style.setProperty('display', 'none', 'important');
        if (!child.inert) child.inert = true;
      }
    };
    hide();
    if (hideObserver) return;
    const observer = new MutationObserver(hide);
    hideObserver = observer;
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'inert'],
    });
    if (
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function'
    )
      window.addEventListener('pagehide', () => observer.disconnect(), {
        once: true,
      });
  }

  function replaceWithDraftHandoff(
    href: string,
    draft?: AccountDraftContinuation,
    caller?: AbortSignal,
    snapshots = readDraftHandoff?.(),
  ) {
    if (signal.aborted || caller?.aborted) return;
    const replace = (saved: boolean) => {
      if (signal.aborted || caller?.aborted) return;
      if (saved && draft) {
        try {
          draftStorage.setItem(
            accountDraftContinuationKey,
            JSON.stringify(draft),
          );
        } catch {
          saved = false;
        }
      }
      if (!saved) {
        hideRetiredDocument();
        if (!retiredShield) return;
        const message = document.createElement('p');
        message.setAttribute('role', 'alert');
        message.textContent = '暂时无法转移会话草稿，请重试。';
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.textContent = '重试';
        // The renewal request may finish while this retry is still on screen.
        const navigation = currentNavigation.signal;
        const attempt = () => {
          if (handoffFailure !== attempt || navigation.aborted) return;
          retry.disabled = true;
          handoffWrite = undefined;
          void replaceWithDraftHandoff(href, draft, navigation, snapshots);
        };
        handoffFailure = attempt;
        retry.addEventListener('click', attempt, { once: true, signal });
        const copy = retiredShield.querySelector?.('.allrice-entry-copy p');
        const actions = retiredShield.querySelector?.('.allrice-entry-actions');
        if (copy && actions) {
          copy.replaceWith(message);
          actions.replaceChildren(retry);
        } else retiredShield.replaceChildren(message, retry);
        return;
      }
      // A denial starts an error redirect. Retire normally before replacing.
      if (draft)
        rememberWorkspaceStart(
          workspaceStartScope(loginSessionId, draft),
          draft.workspaceStartedAt ?? Date.now(),
        );
      cancel();
      if (typeof location.replace === 'function') location.replace(href);
    };
    const writing = preserveDraftHandoff(snapshots);
    if (writing) return writing.then(replace);
    replace(true);
  }

  async function navigateAfterPreparation(
    selection: DEntrySelectionInput,
    result: 'ready' | 'failed' | 'changed',
    draft?: AccountDraftContinuation,
    caller?: AbortSignal,
    snapshots?: readonly EmployeeDraftHandoffSnapshot[],
  ) {
    if (signal.aborted) return;
    const query = new URLSearchParams({
      workspaceId: selection.workspaceId,
      employeeInstanceId: selection.employeeInstanceId,
      ...(selection.threadId && { threadId: selection.threadId }),
    });
    if (result === 'failed') query.set('openError', 'failed');
    if ((result !== 'failed' || draft) && !selection.threadId)
      query.set('mode', 'draft');
    if (result === 'changed' && selection.threadId) query.set('prepare', '1');
    await replaceWithDraftHandoff(
      new URL('/?' + query, location.href).href,
      draft,
      caller,
      snapshots,
    );
  }

  function draftContinuation(
    selection: DEntrySelectionInput,
    operationId: string,
    employeeVersionId: string | undefined,
    exact: boolean,
    prompt?: string,
    workspaceStartedAt?: number,
  ): AccountDraftContinuation | undefined {
    if (!employeeVersionId) return;
    return {
      loginSessionId,
      organizationId,
      personId: viewerId,
      workspaceId: selection.workspaceId,
      employeeInstanceId: selection.employeeInstanceId,
      employeeVersionId,
      operationId,
      exact,
      prompt,
      workspaceStartedAt,
    };
  }

  function readPendingDraftNavigation() {
    const intent = pendingDraftNavigation;
    if (
      intent?.navigation !== currentNavigation.signal ||
      intent.navigation.aborted ||
      intent.caller.aborted
    )
      return;
    const draft = intent.read();
    if (!draft) return;
    const session = directory
      .getDirectory()
      ?.workspace.sessions.find((row) => row.id === draft.operationId);
    if (!session || session.awaitingFirstPrompt) return draft;
  }

  function trackRenewalNavigation(
    destination: DEntrySelectionInput,
    readSnapshots: () => readonly EmployeeDraftHandoffSnapshot[] | undefined,
  ) {
    const retarget = (selection: DEntrySelectionInput) => {
      if (
        signal.aborted ||
        retargetRenewal !== retarget ||
        !directory.isWorkspace(selection) ||
        sameSelection(selection, recoveringSelection ?? destination)
      )
        return;
      rememberAccountDraftHistory(location.href, loginSessionId);
      const snapshots = readSnapshots();
      const previous = currentNavigation;
      const next = new AbortController();
      currentNavigation = next;
      recoveringSelection = selection;
      previous.abort();
      void navigateAfterPreparation(
        selection,
        'changed',
        undefined,
        next.signal,
        snapshots,
      );
    };
    retargetRenewal = retarget;
    const changedAddress = () => {
      const query = new URL(location.href).searchParams;
      if (query.size !== new Set(query.keys()).size) return;
      const parsed = accountStartupSelectionSchema.safeParse(
        Object.fromEntries(query),
      );
      if (parsed.success) retarget(parsed.data);
    };
    if (typeof window !== 'undefined')
      window.addEventListener('popstate', changedAddress, { signal });
    return () => {
      if (retargetRenewal === retarget) retargetRenewal = undefined;
      if (typeof window !== 'undefined')
        window.removeEventListener('popstate', changedAddress);
    };
  }

  function replaceDraftDocument(
    { workspaceId, employeeInstanceId }: DEntrySelectionInput,
    draft: AccountDraftContinuation | undefined,
  ) {
    const selection = { workspaceId, employeeInstanceId };
    const navigation = currentNavigation.signal;
    recoveringSelection = selection;
    hideRetiredDocument(!!draft?.workspaceStartedAt, draft?.workspaceStartedAt);
    const snapshots = readDraftHandoff?.();
    const prefill = snapshots?.find(
      ({ scope }) => scope.threadId === draft?.operationId,
    )?.pendingPrefill;
    trackRenewalNavigation(selection, () => snapshots);
    return navigateAfterPreparation(
      selection,
      'changed',
      draft && prefill && !draft.prompt ? { ...draft, ...prefill } : draft,
      navigation,
      snapshots,
    );
  }

  function renewAccount(
    newSession?: DEntrySelectionInput,
    continuation?: AccountDraftContinuation,
  ) {
    if (signal.aborted || handoffFailure) return;
    if (renewal) return renewal;
    if (recoveringSelection) return;
    if (!newSession) continuation ??= readPendingDraftNavigation();
    if (!newSession && continuation)
      newSession = {
        workspaceId: continuation.workspaceId,
        employeeInstanceId: continuation.employeeInstanceId,
      };
    const carrierSelection = catalogSelection;
    const pending =
      !newSession && awaitingFirstPrompt(carrierSelection.threadId)
        ? knownRoot(carrierSelection)
        : undefined;
    const selection = newSession ?? carrierSelection;
    if (pending) {
      // A replacement document reauthorizes from the employee draft, then
      // reconciles the exact first-prompt receipt under the original login.
      renewal = replaceDraftDocument(
        selection,
        draftContinuation(
          pending.target,
          pending.target.threadId,
          modelScope(pending).employeeVersionId,
          true,
        ),
      ).finally(() => {
        renewal = undefined;
      });
      return renewal;
    }
    if (selection.threadId && !knownRoot(selection)) return;
    const { workspaceId, employeeInstanceId, threadId } = selection;
    const startup: AccountStartupSelection = threadId
      ? { workspaceId, employeeInstanceId, threadId }
      : { workspaceId, employeeInstanceId, mode: 'draft' };
    needsRenewal = true;
    invalidateScheduleCatalog();
    const previousAccount = accountId;
    const selectionSignal = currentNavigation.signal;
    const ended = new AbortController();
    const active = AbortSignal.any([signal, selectionSignal, ended.signal]);
    const renewing = AbortSignal.any([active, AbortSignal.timeout(15_000)]);
    const current = () =>
      !active.aborted &&
      previousAccount === accountId &&
      selectionSignal === currentNavigation.signal &&
      sameSelection(carrierSelection, catalogSelection);
    const destination = selection;
    let snapshots: readonly EmployeeDraftHandoffSnapshot[] | undefined;
    function navigateRenewed(result: 'ready' | 'failed') {
      if (!recoveringSelection) fenceDocument(false);
      return navigateAfterPreparation(
        destination,
        result,
        continuation,
        active,
        snapshots,
      );
    }
    function fenceDocument(preparing: boolean) {
      hideRetiredDocument(
        preparing || !!newSession,
        continuation?.workspaceStartedAt,
      );
      if (!recoveringSelection) {
        snapshots = readDraftHandoff?.();
        void preserveDraftHandoff(snapshots);
        recoveringSelection = destination;
      }
      hostRoot = undefined;
      businessReads.abort();
      navigationPeer.controller.abort();
      invalidateScheduleCatalog();
      invalidateStartupReadRpcs();
      socket?.close();
    }
    const stopTracking = trackRenewalNavigation(destination, () => {
      if (!recoveringSelection) fenceDocument(false);
      return snapshots;
    });
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => cancel(), {
        once: true,
        signal: active,
      });
    }
    const attested = Boolean(lastHostGeneration);
    renewal = Promise.resolve()
      .then(async () => {
        if (attested) fenceDocument(false);
        const reply = await fetch(controls + 'renew', {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          headers,
          signal: renewing,
          body: JSON.stringify({
            selection: startup,
            vmId: bootstrap.vmId,
            manifestSha256: profile.manifestSha256,
          }),
        });
        renewing.throwIfAborted();
        if (!current()) return;
        if (reply.status === 410) {
          cancel('denied');
          return;
        }
        acceptAccountReply(reply, renewing);
        if (reply.status === 202) {
          const state = accountPreparationResult.parse(
            await reply.json(),
          ).state;
          if (!current()) return;
          if (state === 'failed') return navigateRenewed('failed');
          if (state !== 'preparing')
            throw Error('Account preparation response mismatch');
          fenceDocument(true);
          const prepared = await waitForAccountPreparation(
            async () => {
              const bounded = AbortSignal.any([
                active,
                AbortSignal.timeout(accountPrepareRequestTimeoutMs),
              ]);
              const response = await fetch(controls + 'prepare', {
                method: 'POST',
                credentials: 'same-origin',
                cache: 'no-store',
                redirect: 'error',
                headers,
                signal: bounded,
                body: JSON.stringify({ selection: startup }),
              }).catch((error: unknown) => {
                active.throwIfAborted();
                if (bounded.aborted || error instanceof TypeError) return;
                throw error;
              });
              active.throwIfAborted();
              if (!response || response.status >= 500) return;
              if (accountDisabledLoginId(response) === loginSessionId)
                retireFrozenLogin();
              if (response.status === 401) cancel('sign-in');
              if ([403, 404, 410].includes(response.status)) cancel('denied');
              active.throwIfAborted();
              if (!response.ok) throw Error('Account preparation unavailable');
              return readAccountReply(
                response,
                accountPreparationResult,
                active,
              );
            },
            active,
            false,
          );
          if (current())
            return navigateRenewed(
              prepared.state === 'ready' ? 'ready' : 'failed',
            );
          return;
        }
        if (reply.status !== 200) {
          // A replacement Host can be healthy with a new manifest. The fresh
          // entry has its own identity check and preparation wait.
          if (attested)
            return navigateRenewed(reply.status >= 500 ? 'ready' : 'failed');
          return;
        }
        const next = accountBootstrapSchema.parse(await reply.json());
        renewing.throwIfAborted();
        if (!current() || !sameSelection(selection, next.initial)) return;
        if (
          next.vmId !== bootstrap.vmId ||
          next.profile.manifestSha256 !== profile.manifestSha256 ||
          attested ||
          continuation ||
          !sameSelection(selection, carrierSelection)
        ) {
          return navigateRenewed('ready');
        }
        const newCarrier = next.accountId !== accountId;
        accountId = next.accountId;
        needsRenewal = false;
        if (newCarrier) {
          accountDirectoryFloor = next.directory.revision;
          navigationPeer.controller.abort();
          socket?.close();
          invalidateScheduleCatalog();
          invalidateStartupReadRpcs();
          invalidateDelegationReads();
          catalogFocus?.stop.abort();
          catalogFocus = undefined;
        }
        try {
          publishDirectory(next.directory, undefined, newCarrier);
          hostRoot = knownRoot(next.initial);
        } catch {
          cancel('denied');
        }
      })
      .catch(() => {
        if (current() && recoveringSelection) return navigateRenewed('failed');
        // Otherwise native transport owns the next reconnect attempt.
      })
      .finally(() => {
        ended.abort();
        if (!recoveringSelection) stopTracking();
        renewal = undefined;
      });
    return renewal;
  }

  async function revalidate(
    replaced = false,
    draft?: AccountDraftContinuation,
  ) {
    if (signal.aborted) return;
    reconnectCheck?.abort();
    const check = new AbortController();
    reconnectCheck = check;
    invalidateScheduleCatalog();
    invalidateStartupReadRpcs();
    try {
      if (replaced) await renewAccount(undefined, draft);
      else await readDirectory(check.signal);
    } catch {
      // The native transport owns reconnection and backoff.
    } finally {
      if (reconnectCheck === check) reconnectCheck = undefined;
    }
  }

  function finishReconnect() {
    reconnectCheck?.abort();
    reconnectCheck = undefined;
    if (catalogFocus) {
      catalogFocus.stop.abort();
      catalogFocus = undefined;
      hostRoot = undefined;
    }
    recheckRetainedAddress();
  }

  function beginSelection(
    selection: DEntrySelectionInput,
    caller: AbortSignal,
  ) {
    if (recoveringSelection)
      throw new DOMException('Account is preparing', 'AbortError');
    const admitted = businessReads.signal;
    const peer = navigationPeer;
    const authority = AbortSignal.any([
      signal,
      admitted,
      peer.controller.signal,
    ]);
    const previous = currentNavigation;
    const current = new AbortController();
    const active = AbortSignal.any([authority, caller, current.signal]);
    active.throwIfAborted();
    // A new target supersedes the previous intent. A reconnect can confirm
    // the same target again with its original history action.
    if (pendingAddress && !sameSelection(pendingAddress.root.target, selection))
      pendingAddress = undefined;
    invalidateStartupReadRpcs();
    currentNavigation = current;
    pendingDraftNavigation = undefined;
    previous.abort(new DOMException('Selection superseded', 'AbortError'));
    return {
      authority,
      active,
      whenAdmitted: () =>
        peer.connectionId
          ? undefined
          : waitForAcknowledgement(peer.ready, active),
      withTicket<T>(
        dispatch: (
          navigation: BrandMediaWorkspaceBootstrapInput['navigation'],
        ) => Promise<T>,
      ) {
        const send = () => {
          active.throwIfAborted();
          if (!peer.connectionId || socket?.readyState !== WebSocket.OPEN)
            throw Error('Account connection unavailable');
          return dispatch({
            connectionId: peer.connectionId,
            sequence: ++peer.sequence,
          });
        };
        return peer.connectionId
          ? send()
          : waitForAcknowledgement(peer.ready, active).then(send);
      },
    };
  }

  function observeSelection(
    selection: DEntrySelectionInput,
    threadId?: string,
  ) {
    const firstGrant = new Map<string, AccountWorkbenchRoot>();
    const seenThreads = new Set<string>();
    const withdrawn = new Set<string>();
    let employeeSeen = false;
    let employeeWithdrawn = false;
    function remember() {
      const workspace = directory.getDirectory()?.workspace;
      const employee =
        workspace && employeeChoice(workspace, selection.employeeInstanceId);
      if (employee) employeeSeen = true;
      else if (employeeSeen) employeeWithdrawn = true;
      const visible = new Set<string>();
      for (const row of workspace && employee ? workspace.sessions : []) {
        if (
          (threadId && row.id !== threadId) ||
          sessionEmployeeKey(row) !== selection.employeeInstanceId ||
          row.ownerId !== viewerId ||
          row.visibility !== 'private'
        )
          continue;
        if (row.archivedAt) {
          withdrawn.add(row.id);
          continue;
        }
        visible.add(row.id);
        seenThreads.add(row.id);
        const root = knownRoot({ ...selection, threadId: row.id });
        const first = firstGrant.get(row.id);
        if (first && first !== root) withdrawn.add(row.id);
        else if (root && !first) firstGrant.set(row.id, root);
      }
      // An archived session disappears even when its native address has not
      // been disclosed yet. A later restore cannot validate the old receipt.
      for (const id of seenThreads) if (!visible.has(id)) withdrawn.add(id);
    }
    remember();
    const stop = directory.subscribeDirectory(remember);
    function accepts(root: DEntryAccountWorkbenchRoot) {
      const prior = firstGrant.get(root.threadId);
      return (
        !employeeWithdrawn &&
        !withdrawn.has(root.threadId) &&
        (!prior || sameAccountWorkbenchRoot(prior.target, root))
      );
    }
    return {
      stop,
      accepts,
      confirms(root: DEntryAccountWorkbenchRoot) {
        const current = knownRoot(root);
        return accepts(root) &&
          current &&
          firstGrant.get(root.threadId) === current &&
          sameAccountWorkbenchRoot(current.target, root)
          ? current
          : undefined;
      },
    };
  }

  function blankScope(selection: DEntrySelectionInput) {
    const workspace = directory.getDirectory()?.workspace;
    if (!workspace || !employeeChoice(workspace, selection.employeeInstanceId))
      return;
    return JSON.stringify([
      loginSessionId.toLowerCase(),
      viewerId,
      organizationId,
      workspaceId,
      selection.employeeInstanceId,
      'draft-first-prompt',
    ]);
  }

  type PreparedBlank = {
    scope: string;
    employeeVersionId: string;
    root: AccountWorkbenchRoot;
    stop: AbortController;
    pending: Promise<BlankCreationClaim | undefined>;
    ready?: BlankCreationClaim;
    checked?: true;
  };
  let preparedBlank: PreparedBlank | undefined;
  const preparedBlankCleanups = new Set<Promise<void>>();
  const retryPreclaimed = new Map<
    string,
    { id: string; employeeInstanceId: string; employeeVersionId: string }
  >();

  function blankIntentRow(id: string) {
    return directory
      .getDirectory()
      ?.workspace.sessions.find((session) => session.id === id);
  }

  function isBlankIntentListed(id: string) {
    return !!blankIntentRow(id);
  }

  function mayReuseBlankIntent(id: string) {
    const row = blankIntentRow(id);
    // Without a current row, ordinary claim must resolve the earlier intent.
    return (
      !row ||
      (row.awaitingFirstPrompt === true &&
        row.visibility === 'private' &&
        row.ownerId === viewerId &&
        !row.archivedAt &&
        !row.teamSession &&
        !row.running &&
        !row.activeRunIds?.length &&
        !row.pendingInteraction)
    );
  }

  function releasePreparedBlank() {
    const preparation = preparedBlank;
    if (!preparation) return;
    preparedBlank = undefined;
    preparation.stop.abort();
    const cleanup = preparation.pending.then((claim) => {
      if (claim)
        return blankIntents.discardPrepared(
          preparation.scope,
          claim,
          AbortSignal.timeout(1_000),
        );
    });
    preparedBlankCleanups.add(cleanup);
    void cleanup.then(() => preparedBlankCleanups.delete(cleanup));
    return cleanup;
  }

  async function waitForPreparedBlankCleanup() {
    while (preparedBlankCleanups.size) await Promise.all(preparedBlankCleanups);
  }

  function onPreparedBlankRootAborted() {
    void releasePreparedBlank();
    queueMicrotask(() => prepareActiveBlank(catalogSelection));
  }

  function trackPreparedBlankRoot(
    preparation: PreparedBlank,
    root: AccountWorkbenchRoot,
  ) {
    preparation.root.signal.removeEventListener(
      'abort',
      onPreparedBlankRootAborted,
    );
    preparation.root = root;
    root.signal.addEventListener('abort', onPreparedBlankRootAborted, {
      once: true,
      signal: preparation.stop.signal,
    });
  }

  function withdrawBlankReservations() {
    const workspace = directory.getDirectory()?.workspace;
    const canCreate = (employee: string, version: string) =>
      !signal.aborted &&
      workspace &&
      workspace.writable !== false &&
      employeeChoice(workspace, employee)?.currentVersion.id === version;
    if (
      preparedBlank &&
      !canCreate(
        preparedBlank.root.target.employeeInstanceId,
        preparedBlank.employeeVersionId,
      )
    )
      void releasePreparedBlank();
    for (const [scope, retry] of retryPreclaimed)
      if (!canCreate(retry.employeeInstanceId, retry.employeeVersionId))
        retryPreclaimed.delete(scope);
  }

  function prepareActiveBlank(
    selection: DEntrySelectionInput,
    afterAcceptance = false,
  ) {
    const workspace = directory.getDirectory()?.workspace;
    const employeeVersionId =
      workspace &&
      employeeChoice(workspace, selection.employeeInstanceId)?.currentVersion
        .id;
    const scope = blankScope(selection);
    const root = knownRoot(selection);
    if (
      preparedBlank &&
      (workspace?.writable === false ||
        preparedBlank.scope !== scope ||
        preparedBlank.employeeVersionId !== employeeVersionId ||
        (preparedBlank.checked &&
          !preparedBlank.ready &&
          (afterAcceptance || preparedBlank.root !== root)))
    )
      void releasePreparedBlank();
    if (
      signal.aborted ||
      !scope ||
      !employeeVersionId ||
      workspace?.writable === false ||
      !selection.threadId ||
      !root ||
      root.signal.aborted ||
      (!afterAcceptance && awaitingFirstPrompt(selection.threadId))
    )
      return;
    if (preparedBlank) {
      if (preparedBlank.root !== root)
        trackPreparedBlankRoot(preparedBlank, root);
      return;
    }
    const stop = new AbortController();
    const preparation: PreparedBlank = {
      scope,
      employeeVersionId,
      root,
      stop,
      pending: blankIntents
        .prepareFresh(
          scope,
          selection.threadId,
          employeeVersionId,
          AbortSignal.any([signal, stop.signal]),
          mayReuseBlankIntent,
          isBlankIntentListed,
        )
        .catch(() => undefined),
    };
    preparedBlank = preparation;
    trackPreparedBlankRoot(preparation, root);
    void preparation.pending.then((claim) => {
      preparation.ready = claim;
      preparation.checked = true;
    });
  }

  function updateBlankIntent(
    root: AccountWorkbenchRoot,
    next: Parameters<typeof blankIntents.change>[2],
    requestId?: string,
    replacedRequestId?: string,
  ) {
    if (next === 'accepted') {
      draftSkillCatalogs.delete(root.target.nativeSessionId);
      const stored = readAccountDraftContinuation(draftStorage);
      if (
        requestId &&
        stored?.loginSessionId === loginSessionId &&
        matchesDraftContinuation(stored, root.target)
      )
        clearContinuedDraft();
      if (requestId)
        void purgeDeferredAccountDraftHandoffs(
          (pointer) =>
            sameDraftLogin(pointer) && sameSelection(pointer, root.target),
          requestId,
          draftStorage,
        ).catch(() => {});
    }
    const scope = blankScope(root.target);
    if (scope && knownRoot(root.target) === root) {
      const changed = blankIntents.change(
        scope,
        root.target.threadId,
        next,
        awaitingFirstPrompt(root.target.threadId) ? signal : root.signal,
        requestId,
        replacedRequestId,
      );
      if (next === 'accepted')
        void changed.then(
          () => {
            if (blankScope(catalogSelection) === scope)
              prepareActiveBlank(catalogSelection, true);
          },
          () => {},
        );
      return changed;
    }
    if (next === 'sending')
      return Promise.reject(
        new DOMException('First prompt scope unavailable', 'InvalidStateError'),
      );
  }

  function retireArchivedCreation(
    employeeInstanceId: string,
    threadId: string,
  ) {
    const scope = blankScope({ workspaceId, employeeInstanceId, threadId });
    if (scope)
      return blankIntents.change(scope, threadId, 'retire-empty', signal);
  }

  const selectThread: EmployeeAccountWorkbenchPort['openThread'] = async (
    selection,
    options,
  ) => {
    if (!directory.isWorkspace(selection)) throw Error('Workspace unavailable');
    const selectTiming = timing.onSelectStart(
      options.create ? 'new' : 'switch',
    );
    if (!options.create) prepareActiveBlank(selection);
    const anchor = catalogSelection.threadId;
    const { active, withTicket, whenAdmitted } = beginSelection(
      selection,
      options.signal,
    );
    const selectionNavigation = currentNavigation.signal;
    const admission = options.create && whenAdmitted();
    if (admission) await admission;
    const scope = options.create ? blankScope(selection) : undefined;
    if (options.create && !scope) throw Error('Session creation unavailable');
    const selectedVersion = () => {
      const workspace = directory.getDirectory()?.workspace;
      return (
        workspace &&
        employeeChoice(workspace, selection.employeeInstanceId)?.currentVersion
          .id
      );
    };
    const employeeVersionId =
      options.create || options.draft ? selectedVersion() : undefined;
    if (options.draft && !employeeVersionId)
      throw Error('Employee version unavailable');
    const renewedDraft =
      options.create &&
      continuedDraft &&
      matchesDraftContinuation(continuedDraft, selection)
        ? continuedDraft
        : undefined;
    const expiredRenewal =
      (staleRenewedDraft && sameSelection(bootstrap.initial, selection)) ||
      (renewedDraft && renewedDraft.employeeVersionId !== employeeVersionId);
    if (expiredRenewal && options.restoreOnly)
      throw new DOMException(
        'No saved empty conversation',
        'InvalidStateError',
      );
    if (expiredRenewal && renewedDraft) continuedDraft = undefined;
    async function resolvePreviousPrompt(
      scope: string,
      previous: BlankIntent & { requestId: string },
    ) {
      const priorSession = previous.unavailable
        ? '上一个会话'
        : '上一版本的会话';
      const identity = {
        threadId: previous.id,
        workspaceId,
        organizationId,
        personId: viewerId,
        loginSessionId,
      };
      const receiptSignal = AbortSignal.any([
        active,
        AbortSignal.timeout(4_000),
      ]);
      const requestId = previous.requestId;
      const apply = async (
        outcome: Awaited<ReturnType<typeof readAccountPromptReceipt>>,
        signal: AbortSignal,
      ) => {
        if (outcome.loginRequired) {
          cancel('sign-in');
          signal.throwIfAborted();
        }
        const phase = outcome.receipt?.nativeAccepted
          ? 'accepted'
          : outcome.receipt?.nativeNotAccepted ||
              outcome.receipt?.dismissedUnconfirmed ||
              outcome.receipt?.state === 'cancelled'
            ? 'retired'
            : undefined;
        if (phase)
          await blankIntents.change(
            scope,
            previous.id,
            phase,
            signal,
            requestId,
            undefined,
            true,
          );
        return phase;
      };
      const outcome = await readAccountPromptReceipt(
        identity,
        requestId,
        receiptSignal,
      );
      const phase = await apply(outcome, active);
      if (outcome.withdrawn)
        throw new AccountPreviousDraftPending(
          priorSession + '访问权限已撤回。',
        );
      if (!phase) {
        const abandon = outcome.receipt?.purgedFailure === true;
        throw new AccountPreviousDraftPending(
          abandon
            ? '旧工作空间的磁盘已清除，无法确认上一条消息是否受理。'
            : previous.unavailable
              ? '上一个会话的首条消息仍在核对。'
              : '上一版本的首条消息仍在核对。',
          outcome.empty || abandon
            ? async (caller) => {
                const checking = AbortSignal.any([
                  signal,
                  caller,
                  AbortSignal.timeout(4_000),
                ]);
                const settled = await readAccountPromptReceipt(
                  identity,
                  requestId,
                  checking,
                  { retireUnrecorded: !abandon },
                );
                if (settled.withdrawn) throw Error('首条消息仍在核对。');
                if (await apply(settled, checking)) return;
                if (!abandon || !settled.receipt?.purgedFailure)
                  throw Error('首条消息仍在核对。');
                // The original failed receipt stays unknown. Retiring its
                // local intent never retries or edits that submission.
                await blankIntents.change(
                  scope,
                  previous.id,
                  'retired',
                  checking,
                  requestId,
                  undefined,
                  true,
                );
              }
            : undefined,
          abandon,
        );
      }
    }
    const legacy =
      options.create &&
      previousLegacy?.employeeInstanceId === selection.employeeInstanceId &&
      readLegacyAccountDraftHandoff(draftStorage)?.id === previousLegacy.id
        ? await readLegacyAccountDraft(previousLegacy.id, active).catch(
            () => undefined,
          )
        : undefined;
    const historyDraft =
      options.restoreOnly && typeof history !== 'undefined'
        ? openedAccountDraftSchema.safeParse(history.state?.allriceOpenedDraft)
        : undefined;
    const restoredThreadId =
      historyDraft?.success &&
      historyDraft.data.workspaceId === selection.workspaceId &&
      historyDraft.data.employeeInstanceId === selection.employeeInstanceId &&
      (!historyDraft.data.employeeVersionId ||
        historyDraft.data.employeeVersionId === employeeVersionId)
        ? historyDraft.data.threadId
        : undefined;
    const savedDraft =
      options.restoreOnly &&
      !catalogSelection.threadId &&
      previousHandoff?.employeeInstanceId === selection.employeeInstanceId &&
      previousHandoff.employeeVersionId === employeeVersionId &&
      readAccountDraftHandoffs(draftStorage).some(
        ({ id }) => id === previousHandoff.id,
      )
        ? previousHandoff.threadId
        : undefined;
    const retry = scope && retryPreclaimed.get(scope);
    const preferred =
      (options.create ? selection.threadId : undefined) ??
      (renewedDraft && !expiredRenewal
        ? renewedDraft.operationId
        : undefined) ??
      restoredThreadId ??
      (options.restoreOnly ? historyHandoff?.threadId : undefined) ??
      savedDraft ??
      legacy?.operationId;
    const retryCreationId =
      !preferred &&
      !options.restoreOnly &&
      retry &&
      retry.employeeVersionId === employeeVersionId
        ? retry.id
        : undefined;
    if (options.restoreOnly && preferred)
      options.onCreationClaimed?.(preferred);
    const retainedRoot =
      options.restoreOnly && preferred && awaitingFirstPrompt(preferred)
        ? knownRoot({ ...selection, threadId: preferred })
        : undefined;
    const currentView = retainedRoot && draftViews.get(retainedRoot);
    // Back and Forward can return to a Composer before the intervening
    // navigation releases it. Keep its existing durable owner in that case.
    const retainedView =
      currentView && !currentView.view.aborted && currentView.scope === scope
        ? currentView
        : undefined;
    const lease = scope && !retainedView ? crypto.randomUUID() : undefined;
    let reusedRoot: AccountWorkbenchRoot | undefined;
    let publishedDraftId: string | undefined;
    const preparation =
      preparedBlank?.scope === scope ? preparedBlank : undefined;
    let prepared: BlankCreationClaim | undefined;
    let newDraftId: string | undefined;
    let restoringOwnedDraft = false;
    let restoredBlank: 'published' | 'unpublished' | undefined;
    let restoreBusy = false;
    const claim = async () => {
      if (!scope) return;
      if (preparation && preparedBlank === preparation) {
        if (
          options.draft &&
          options.onDraftViewLease &&
          !options.restoreOnly &&
          !preferred &&
          !retryCreationId &&
          !historyHandoff &&
          !renewedDraft &&
          !legacy &&
          !preparation.root.signal.aborted &&
          directory.getDirectory()?.workspace.writable !== false &&
          preparation.employeeVersionId === employeeVersionId
        ) {
          const idle = preparation.ready;
          const ready =
            idle ??
            (preparation.checked
              ? undefined
              : await waitForAcknowledgement(preparation.pending, active).catch(
                  () => undefined,
                ));
          if (
            ready &&
            // Recheck the persisted owner and competing intents in one
            // read-only transaction. Only the earlier preparation flushes.
            (await blankIntents.validatePrepared(
              scope,
              ready,
              employeeVersionId,
              active,
              mayReuseBlankIntent,
              isBlankIntentListed,
            )) &&
            preparedBlank === preparation &&
            !preparation.root.signal.aborted &&
            directory.getDirectory()?.workspace.writable !== false &&
            !active.aborted
          ) {
            preparedBlank = undefined;
            prepared = ready;
            preparation.stop.abort();
            selectTiming.mark(
              idle ? 'intentPreclaimed' : 'intentPreclaimPending',
            );
            retryPreclaimed.set(scope, {
              id: ready.id,
              employeeInstanceId: selection.employeeInstanceId,
              employeeVersionId,
            });
            newDraftId = ready.id;
            return ready.id;
          }
        }
        active.throwIfAborted();
        if (preparedBlank === preparation) await releasePreparedBlank();
      }
      for (;;) {
        const blocked: { prompt?: BlankIntent & { requestId: string } } = {};
        const claimed = await blankIntents.claim(
          scope,
          anchor,
          false,
          active,
          (id, crossAnchor, ownDraft) => {
            const row = directory
              .getDirectory()
              ?.workspace.sessions.find((session) => session.id === id);
            if (!row) {
              if (
                options.draft &&
                !options.restoreOnly &&
                !ownDraft &&
                options.blankReuseReady?.() === false
              )
                return 'checking';
              return options.draft || !crossAnchor ? 'unpublished' : false;
            }
            if (
              row.archivedAt ||
              row.ownerId !== viewerId ||
              row.visibility !== 'private' ||
              row.teamSession ||
              sessionEmployeeKey(row) !== selection.employeeInstanceId ||
              (options.draft && row.employeeVersionId !== employeeVersionId)
            )
              return false;
            const root = knownRoot({ ...selection, threadId: id });
            if (options.restoreOnly) return Boolean(root);
            if (
              (row.nativeTask &&
                !row.awaitingFirstPrompt &&
                preferred !== id) ||
              row.running ||
              row.activeRunIds?.length ||
              row.pendingInteraction
            )
              return false;
            if (options.draft) {
              if (ownDraft && row.awaitingFirstPrompt) return !!root;
              if (options.blankReuseReady?.() === false) return 'checking';
              return row.awaitingFirstPrompt
                ? !!root && options.reusableBlank?.(root) === true
                : preferred === id;
            }
            if (!crossAnchor) return true;
            if (!root || !options.reusableBlank?.(root)) return false;
            reusedRoot = root;
            return true;
          },
          options.historicalThreadId,
          lease,
          options.draft && employeeVersionId
            ? {
                restoreOnly: options.restoreOnly,
                preferred,
                retryCreationId,
                employeeVersionId,
                retainedViewLease: retainedView?.lease,
                legacyId: legacy?.operationId,
                ...(!preferred &&
                  !historyHandoff &&
                  !renewedDraft &&
                  !legacy &&
                  options.onDraftViewLease && {
                    onCreated(id) {
                      newDraftId = id;
                    },
                  }),
                legacyPublished: Boolean(
                  legacy?.receivedCreation ||
                  legacy?.requestId ||
                  legacy?.checkingReceipt,
                ),
                onPublished: (id, ownDraft = false) => {
                  publishedDraftId = id;
                  restoringOwnedDraft = ownDraft;
                },
                ...(options.onDraftViewLease && {
                  onRestoreBlank(published) {
                    restoredBlank = published ? 'published' : 'unpublished';
                  },
                }),
                onRestoreBusy() {
                  restoreBusy = true;
                },
                ...(!options.restoreOnly && {
                  onUnavailablePrompt: (
                    prompt: BlankIntent & { requestId: string },
                  ) => {
                    blocked.prompt = prompt;
                  },
                }),
                isListed: isBlankIntentListed,
                onRetryResolved(id) {
                  if (retryPreclaimed.get(scope)?.id === id)
                    retryPreclaimed.delete(scope);
                },
              }
            : undefined,
        );
        if (!blocked.prompt) return claimed;
        await resolvePreviousPrompt(scope, blocked.prompt);
      }
    };
    if (scope) selectTiming.mark('intentClaimStart');
    let intent = scope
      ? await claim().catch((error: unknown) => {
          active.throwIfAborted();
          if (
            options.restoreOnly &&
            preferred &&
            error instanceof DOMException &&
            (error.name === 'AbortError' || error.name === 'InvalidStateError')
          )
            throw new TemporarySelectionFailure('Draft recovery unavailable');
          throw error;
        })
      : undefined;
    if (intent === 'checking') {
      await options.waitForBlankReuse?.(active);
      intent = await claim();
      if (intent === 'checking')
        throw new DOMException(
          'Schedule catalog unavailable',
          'InvalidStateError',
        );
    }
    if (scope) selectTiming.mark('intentClaimEnd');
    const operationLease = prepared?.lease ?? lease;
    const operationId = intent;
    const reusedDraft = !!operationId && publishedDraftId === operationId;
    if (options.create && !operationId) {
      if (restoreBusy)
        throw new TemporarySelectionFailure('Draft view is busy');
      throw new DOMException(
        'No saved empty conversation',
        'InvalidStateError',
      );
    }
    selectTiming.mark('intent');
    let leaseReleased = false;
    let transferBlankLease:
      | ((
          root: AccountWorkbenchRoot,
          published: () => boolean,
          confirmPublication: () => Promise<boolean>,
        ) => AdoptDraftView)
      | undefined;
    if (scope && operationId && operationLease) {
      const lease = operationLease;
      let lifetime = active;
      const release = () => {
        leaseReleased = true;
        lifetime.removeEventListener('abort', release);
        if (typeof window !== 'undefined')
          window.removeEventListener('pagehide', release);
        void blankIntents.occupy(
          scope,
          operationId,
          lease,
          false,
          AbortSignal.timeout(1_000),
        );
      };
      if (active.aborted) release();
      else {
        active.addEventListener('abort', release, { once: true });
        if (typeof window !== 'undefined')
          window.addEventListener('pagehide', release, { once: true });
      }
      if (newDraftId === operationId || restoredBlank) {
        const adopt =
          (
            root: AccountWorkbenchRoot,
            owner: AbortSignal,
            published: () => boolean,
            confirmPublication: () => Promise<boolean>,
          ): AdoptDraftView =>
          (view, ready) => {
            if (
              leaseReleased ||
              lifetime !== owner ||
              owner.aborted ||
              view.aborted ||
              root !== hostRoot ||
              knownRoot(root.target) !== root ||
              blankScope(root.target) !== scope ||
              root.target.threadId !== operationId ||
              !awaitingFirstPrompt(operationId)
            )
              return;
            // Keep the same persisted owner while changing which lifetime
            // releases it. Ending the create must not relinquish this view.
            lifetime.removeEventListener('abort', release);
            lifetime = view;
            lifetime.addEventListener('abort', release, { once: true });
            draftViews.set(root, {
              scope,
              lease,
              view,
              ready: () => published() && ready(),
              confirmPublication,
              adopt: adopt(root, view, published, confirmPublication),
            });
            return () =>
              view.aborted ? Promise.resolve(false) : confirmPublication();
          };
        transferBlankLease = (root, published, confirmPublication) =>
          adopt(root, active, published, confirmPublication);
      }
    }
    if (operationId) {
      active.throwIfAborted();
      options.onCreationClaimed?.(operationId);
      if (reusedDraft && !options.restoreOnly)
        options.onBlankReuseClaimed?.(operationId, restoringOwnedDraft);
    }
    const threadId = selection.threadId ?? operationId;
    const exact =
      options.restoreOnly ||
      reusedDraft ||
      (renewedDraft?.operationId === operationId && renewedDraft?.exact) ||
      (options.create && selection.threadId !== undefined);
    const target = exact ? { ...selection, threadId } : selection;
    const createId = exact ? undefined : operationId;
    const observed = observeSelection(selection, threadId);
    async function retireRejectedBlank(unavailable = false) {
      if ((reusedDraft || unavailable) && scope && operationId)
        await blankIntents.change(
          scope,
          operationId,
          unavailable ? 'retire-unavailable' : 'retire-empty',
          active,
        );
    }
    async function rejectDraft(id: string) {
      active.throwIfAborted();
      if (scope && retryPreclaimed.get(scope)?.id === id)
        retryPreclaimed.delete(scope);
      if (id === operationId) await retireRejectedBlank(true);
    }
    async function recordBlankLease(lifetime: AbortSignal) {
      const lease = operationLease;
      if (!scope || !operationId || !lease) return;
      selectTiming.mark('blankLeaseStart');
      if (restoredBlank === 'unpublished') {
        const published = await blankIntents.confirmPublication(
          scope,
          operationId,
          lease,
          lifetime,
        );
        selectTiming.mark('blankLeaseEnd');
        if (!published)
          throw new TemporarySelectionFailure('Draft publication unavailable');
      } else {
        await blankIntents.occupy(scope, operationId, lease, true, lifetime);
        selectTiming.mark('blankLeaseEnd');
      }
    }
    let committed = false;
    let selectDraftNavigation: typeof pendingDraftNavigation;
    async function readSelection(
      target: DEntrySelectionInput,
      createId?: string,
    ) {
      const reply = await withTicket((navigation) => {
        if (
          operationId &&
          (scope !== blankScope(target) ||
            selectedVersion() !== employeeVersionId ||
            (createId &&
              directory.getDirectory()?.workspace.writable === false))
        )
          throw new DOMException(
            'Session creation scope changed',
            'NotAllowedError',
          );
        if (
          reusedRoot &&
          createId === reusedRoot.target.threadId &&
          (knownRoot(reusedRoot.target) !== reusedRoot ||
            !options.reusableBlank?.(reusedRoot))
        )
          throw new DOMException(
            'Blank session unavailable',
            'NotAllowedError',
          );
        selectTiming.mark('navigation');
        const draftId = options.draft && (createId ?? target.threadId);
        const continuation = draftId
          ? () =>
              draftContinuation(
                target,
                draftId,
                employeeVersionId,
                !createId,
                options.prefill?.(),
                options.workspaceStartedAt,
              )
          : undefined;
        if (continuation) {
          const intent = {
            navigation: selectionNavigation,
            caller: options.signal,
            read: continuation,
          };
          selectDraftNavigation = pendingDraftNavigation = intent;
          options.signal.addEventListener(
            'abort',
            () => {
              if (pendingDraftNavigation === intent)
                pendingDraftNavigation = undefined;
            },
            { once: true },
          );
        }
        return request(
          'select',
          {
            selection: selectionInput(target),
            navigation,
            ...(selectTiming.timingId && { timingId: selectTiming.timingId }),
            ...(createId && { operationId: createId }),
            ...(options.draft && { draft: true }),
          },
          active,
          continuation,
        );
      });
      if (reply.status >= 500)
        throw new TemporarySelectionFailure('Session unavailable');
      const requestedId = target.threadId ?? createId;
      if (reply.status === 404 && options.draft && requestedId) {
        const problem = await reply
          .clone()
          .json()
          .catch(() => undefined);
        active.throwIfAborted();
        if (missingThreadReply.safeParse(problem).success) {
          await rejectDraft(requestedId);
          throw new AccountThreadDataUnavailable(requestedId);
        }
      }
      if (options.draft && [403, 404].includes(reply.status)) {
        if (target.threadId)
          throw new TemporarySelectionFailure('Session unavailable');
        if (requestedId) await rejectDraft(requestedId);
      }
      if (reply.status === 403)
        throw new DOMException('Session unavailable', 'NotAllowedError');
      if (reply.status === 404 && !createId && target.threadId) {
        const problem = await reply.json().catch(() => undefined);
        active.throwIfAborted();
        if (
          missingThreadReply.safeParse(problem).success &&
          directory
            .getDirectory()
            ?.workspace.sessions.some(
              (row) =>
                row.id === target.threadId &&
                !row.archivedAt &&
                row.ownerId === viewerId &&
                row.visibility === 'private' &&
                sessionEmployeeKey(row) === target.employeeInstanceId,
            )
        )
          throw new AccountThreadDataUnavailable(target.threadId);
      }
      if (!reply.ok) throw Error('Session unavailable');
      const body = await reply.json().catch((error: unknown) => {
        if (error instanceof TypeError && !active.aborted)
          throw new TemporarySelectionFailure('Session unavailable', {
            cause: error,
          });
        throw error;
      });
      const receipt = accountSelectReceiptSchema.parse(body);
      active.throwIfAborted();
      const roots = receipt.directory.roots.filter(
        (root) => root.threadId === receipt.threadId,
      );
      const [confirmed] = roots;
      const { workspace } = receipt.directory;
      if (
        ((target.threadId ?? createId) &&
          receipt.threadId !== (target.threadId ?? createId)) ||
        roots.length !== 1 ||
        !confirmed ||
        workspace.organizationId !== organizationId ||
        workspace.viewerId !== viewerId ||
        workspace.workspaceId !== workspaceId ||
        receipt.directory.revision < accountDirectoryFloor ||
        confirmed.organizationId !== organizationId ||
        confirmed.personId !== viewerId ||
        confirmed.vmId !== bootstrap.vmId ||
        !sameSelection(confirmed, { ...target, threadId: receipt.threadId }) ||
        (options.draft &&
          (workspace.employees.find(
            ({ instanceId }) => instanceId === selection.employeeInstanceId,
          )?.currentVersion.id !== employeeVersionId ||
            workspace.sessions.find(({ id }) => id === receipt.threadId)
              ?.employeeVersionId !== employeeVersionId))
      )
        throw Error('Session unavailable');
      if (!observed.accepts(confirmed)) {
        if (options.draft && requestedId) await rejectDraft(requestedId);
        throw Error('Session unavailable');
      }
      selectTiming.mark('receipt');
      return { receipt, confirmed };
    }
    try {
      let { receipt, confirmed } = await readSelection(target, createId).catch(
        (error: unknown) => {
          active.throwIfAborted();
          if (!createId || !(error instanceof TemporarySelectionFailure))
            throw error;
          // The original UUID is also the persisted thread ID. A lost reply
          // must read back this intent, never claim a second blank thread.
          return readSelection(target, createId);
        },
      );
      active.throwIfAborted();
      // Exact-root readback confirms authority but does not recreate the Guest
      // session or repeat the native catalog from its creation receipt.
      const createdNativeDraft = receipt.nativeDraft;
      async function confirmCurrentReceipt() {
        // A newer catalog might omit an intervening withdrawal. Ask the Host
        // to confirm this exact root again without repeating session creation.
        const current = observed.confirms(confirmed);
        if (!current) throw Error('Session unavailable');
        const exact = { ...selection, threadId: receipt.threadId };
        ({ receipt, confirmed } = await readSelection(exact));
        active.throwIfAborted();
        if (
          current !== knownRoot(exact) ||
          !sameAccountWorkbenchRoot(current.target, confirmed)
        )
          throw Error('Session unavailable');
      }
      if (receipt.directory.revision < directoryRevision)
        await confirmCurrentReceipt();
      const freshNative = receipt.nativeDraft ?? createdNativeDraft;
      const freshCatalog =
        transferBlankLease &&
        freshNative &&
        createId &&
        publishNativeDraft &&
        receipt.directory.workspace.sessions.some(
          (row) => row.id === receipt.threadId && row.awaitingFirstPrompt,
        )
          ? options.readNativeDraftCatalog?.(freshNative)
          : undefined;
      // The new UUID already has an exclusive, durable view owner from
      // claim(). Its publication write can overlap the native editor mount.
      // Recovery and other selections still confirm the existing lease here.
      if (
        !freshCatalog &&
        scope &&
        operationId &&
        operationLease &&
        !reusedDraft
      ) {
        await recordBlankLease(active);
        active.throwIfAborted();
        // A projection can arrive while IndexedDB records the new lease.
        if (receipt.directory.revision < directoryRevision)
          await confirmCurrentReceipt();
      }
      if (receipt.directory.revision < directoryRevision)
        throw Error('Session unavailable');
      publishDirectory(receipt.directory);
      selectTiming.mark('directory');
      active.throwIfAborted();
      const current = observed.confirms(confirmed);
      if (!current || receipt.directory.revision < directoryRevision)
        throw Error('Session unavailable');
      if (
        retainedView &&
        (current !== retainedRoot ||
          retainedView.view.aborted ||
          draftViews.get(current) !== retainedView)
      )
        throw new TemporarySelectionFailure('Draft view changed');
      if (
        options.draft &&
        !options.restoreOnly &&
        reusedDraft &&
        !restoringOwnedDraft &&
        awaitingFirstPrompt(current.target.threadId)
      ) {
        if (options.blankReuseReady?.() === false)
          await options.waitForBlankReuse?.(active);
        active.throwIfAborted();
        if (
          current !== knownRoot(current.target) ||
          options.blankReuseReady?.() === false
        )
          throw new TemporarySelectionFailure('Blank session unavailable');
        if (!options.reusableBlank?.(current)) {
          await retireRejectedBlank();
          throw new DOMException(
            'Blank session unavailable',
            'NotAllowedError',
          );
        }
      }
      hostRoot = current;
      let publishing: Promise<boolean> | undefined;
      let published = false;
      const publicationCurrent = () =>
        !leaseReleased &&
        current === hostRoot &&
        knownRoot(current.target) === current &&
        blankScope(current.target) === scope;
      const confirmPublication = () => {
        const lease = operationLease;
        if (!scope || !operationId || !lease || !publicationCurrent())
          return Promise.resolve(false);
        if (published) return Promise.resolve(true);
        if (publishing) return publishing;
        selectTiming.mark('blankLeaseStart');
        publishing = blankIntents
          // Record the acknowledged UUID even if this root is removed
          // before the write completes. Admission still checks the live root.
          .confirmPublication(
            scope,
            operationId,
            lease,
            signal,
            prepared ? anchor : undefined,
          )
          .then((confirmed) => {
            selectTiming.mark('blankLeaseEnd');
            published = confirmed && publicationCurrent();
            publishing = undefined;
            return published;
          });
        return publishing;
      };
      if (freshCatalog) void confirmPublication();
      const nativeDraft = receipt.nativeDraft ?? createdNativeDraft;
      if (
        nativeDraft &&
        createId &&
        awaitingFirstPrompt(current.target.threadId)
      ) {
        const liveCatalog =
          freshCatalog ?? options.readNativeDraftCatalog?.(nativeDraft);
        if (liveCatalog && publishNativeDraft) {
          publishNativeDraft(current, nativeDraft, liveCatalog);
          if (freshCatalog && transferBlankLease) {
            options.onDraftViewLease?.(
              current,
              transferBlankLease(current, () => published, confirmPublication),
              'fresh',
            );
          }
        }
      }
      if (
        (retainedView || restoredBlank) &&
        awaitingFirstPrompt(current.target.threadId)
      ) {
        if (retainedView) {
          void retainedView.confirmPublication();
          options.onDraftViewLease?.(current, retainedView.adopt, 'restored');
        } else if (restoredBlank && transferBlankLease) {
          options.onDraftViewLease?.(
            current,
            transferBlankLease(
              current,
              () => true,
              () => Promise.resolve(true),
            ),
            'restored',
          );
        }
      }
      if (options.draft) staleRenewedDraft = false;
      selectTiming.watchEditable(
        current.signal,
        current.target.nativeSessionId,
      );
      invalidateStartupReadRpcs();
      publishSelectedAddress();
      committed = true;
      if (scope && retryPreclaimed.get(scope)?.id === operationId)
        retryPreclaimed.delete(scope);
      if (operationId && continuedDraft?.operationId === operationId)
        continuedDraft = undefined;
      return receipt.threadId;
    } finally {
      if (
        (!committed || !options.create) &&
        pendingDraftNavigation === selectDraftNavigation
      )
        pendingDraftNavigation = undefined;
      selectTiming.finish(
        committed ? 'committed' : active.aborted ? 'cancelled' : 'failed',
      );
      observed.stop();
    }
  };

  const openBrandMedia: NonNullable<
    EmployeeAccountWorkbenchPort['openBrandMedia']
  > = async (selection, { calendar, signal: caller, focused }) => {
    if (!directory.isWorkspace(selection)) throw Error('Workspace unavailable');
    if (focused) {
      caller.throwIfAborted();
      if (!sameSelection(catalogSelection, selection))
        throw Error('Session unavailable');
      if (
        catalogFocus &&
        !catalogFocus.failed &&
        !catalogFocus.stop.signal.aborted &&
        sameSelection(catalogFocus.selection, selection)
      )
        await waitForCatalogFocus(catalogFocus, caller);
      caller.throwIfAborted();
      if (!sameSelection(catalogSelection, selection))
        throw Error('Session unavailable');
    }
    const { active, authority, withTicket } = beginSelection(selection, caller);
    const observed = observeSelection(selection, selection.threadId);
    try {
      const { employeeInstanceId, threadId } = selection;
      const query = new URLSearchParams({
        workspaceId,
        operation: 'bootstrap',
        ...(threadId && { threadId }),
      });
      const response = await withTicket((navigation) => {
        catalogFocus?.stop.abort();
        catalogFocus = undefined;
        // Once dispatched, an interrupted response no longer proves where the
        // Host is focused. The existing retained-root recovery can reselect it.
        if (!hostOwns(selection)) {
          hostRoot = undefined;
          invalidateStartupReadRpcs();
        }
        active.throwIfAborted();
        return fetch(
          '/api/v1/d-entry/panels/' +
            encodeURIComponent(employeeInstanceId) +
            '/brand-media/workspace?' +
            query,
          {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              ...headers,
              'x-allrice-expected-session-id': loginSessionId,
            },
            signal: active,
            body: JSON.stringify({ accountId, navigation, calendar }),
          },
        );
      });
      const reply = acceptAccountReply(response, active);
      if (!reply.ok) throw Error('BrandMedia unavailable');
      const result = BrandMediaWorkspaceBootstrapResultSchema.parse(
        await reply.json(),
      );
      active.throwIfAborted();
      const { root, identity } = result;
      if (
        root.organizationId !== organizationId ||
        root.personId !== viewerId ||
        root.vmId !== bootstrap.vmId ||
        !sameSelection(root, {
          ...selection,
          threadId: threadId ?? root.threadId,
        }) ||
        identity.organizationId !== root.organizationId ||
        identity.personId !== root.personId ||
        !sameSelection(identity, root) ||
        !observed.accepts(root)
      )
        throw Error('BrandMedia unavailable');

      // H3 publishes focus and the exact root. Only the authenticated
      // directory can supply its lifetime, including when the mux is behind.
      if (!knownRoot(root)) await readDirectory(active);
      active.throwIfAborted();
      const current = observed.confirms(root);
      if (!current) throw Error('BrandMedia unavailable');
      hostRoot = current;
      invalidateStartupReadRpcs();
      const admitted = AbortSignal.any([authority, current.signal]);
      return {
        root: current.target,
        calendar,
        signal: admitted,
        async read(requested, reader) {
          admitted.throwIfAborted();
          reader.throwIfAborted();
          if (
            !isHostSelectionCurrent(root) ||
            requested.month !== calendar.month ||
            requested.timezone !== calendar.timezone
          )
            throw Error('BrandMedia unavailable');
          return result;
        },
      };
    } finally {
      observed.stop();
    }
  };

  let openingTarget: DEntrySelectionInput | undefined;
  function onSelectionStarted(
    caller: AbortSignal,
    selection?: DEntrySelectionInput,
  ) {
    const navigation = AbortSignal.any([signal, caller]);
    if (navigation.aborted) return;
    if (recoveringSelection) {
      if (selection) retargetRenewal?.(selection);
      return;
    }
    timing.stopSelectionObservation();
    if (catalogFocus?.failed) catalogFocus = undefined;
    let finish!: () => void;
    const completion = new Promise<void>((resolve) => {
      finish = () => resolve();
    }).finally(() => {
      navigation.removeEventListener('abort', finish);
      if (openingThread === completion) {
        openingThread = undefined;
        openingTarget = undefined;
        if (teamReads.signal.aborted) teamReads = new AbortController();
        invalidateDelegationReads();
      }
    });
    openingThread = completion;
    openingTarget = selection;
    // Keep the old root fenced until the native selection commits or the
    // navigation is abandoned, including time spent waiting for native lists.
    navigation.addEventListener('abort', finish, { once: true });
    invalidateStartupReadRpcs();
    teamReads.abort(new DOMException('Session unavailable', 'AbortError'));
    invalidateDelegationReads();
  }
  const openThread: EmployeeAccountWorkbenchPort['openThread'] = async (
    selection,
    options,
  ) => {
    options.signal.throwIfAborted();
    if (recoveringSelection) {
      if (!options.restoreOnly) retargetRenewal?.(selection);
      throw new DOMException('Account is preparing', 'AbortError');
    }
    if (!openingThread)
      onSelectionStarted(
        options.signal,
        options.create ? undefined : selection,
      );
    const { threadId } = selection;
    if (!options.create && threadId) {
      await waitForCatalogFocus(
        syncCatalogSelection(selection),
        options.signal,
      );
      signal.throwIfAborted();
      options.signal.throwIfAborted();
      if (!hostOwns(selection)) throw Error('Session unavailable');
      return threadId;
    }
    catalogFocus?.stop.abort();
    catalogFocus = undefined;
    hostRoot = undefined;
    invalidateStartupReadRpcs();
    return selectThread(selection, options);
  };
  function syncCatalogSelection(
    selection = catalogSelection,
    retainViewOnTemporaryFailure = false,
  ) {
    const expected = knownRoot(selection);
    if (
      catalogFocus &&
      !catalogFocus.stop.signal.aborted &&
      sameSelection(catalogFocus.selection, selection) &&
      (catalogFocus.failed || catalogFocus.expected === expected)
    )
      return catalogFocus;
    catalogFocus?.stop.abort();
    hostRoot = undefined;
    invalidateStartupReadRpcs();
    const stop = new AbortController();
    const acknowledged = selectThread(selection, {
      create: false,
      ...(expected &&
        awaitingFirstPrompt(expected.target.threadId) && {
          draft: true as const,
        }),
      signal: stop.signal,
    }).then(
      () => {
        if (catalogFocus?.stop === stop) catalogFocus = undefined;
      },
      (error: unknown) => {
        if (catalogFocus?.stop === stop) {
          hostRoot = undefined;
          if (error instanceof DOMException && error.name === 'AbortError') {
            catalogFocus = undefined;
          } else {
            // The current navigation and its scoped reads share real failures
            // until the user chooses a session again.
            catalogFocus.failed = true;
            if (
              pendingAddress &&
              sameSelection(pendingAddress.root.target, selection)
            )
              pendingAddress = undefined;
            if (
              expected &&
              expected === knownRoot(selection) &&
              !(
                retainViewOnTemporaryFailure &&
                error instanceof TemporarySelectionFailure
              )
            ) {
              if (!(error instanceof TemporarySelectionFailure)) {
                const denied =
                  error instanceof DOMException &&
                  error.name === 'NotAllowedError';
                if (error instanceof AccountThreadDataUnavailable || denied)
                  directory.retire(
                    expected,
                    error instanceof AccountThreadDataUnavailable
                      ? true
                      : undefined,
                  );
                focusFailures.forEach((listener) => listener(expected));
                if (
                  denied &&
                  sameSelection(selection, catalogSelection) &&
                  !directory.getDirectory()?.roots.length
                )
                  replaceNativeDocument();
              }
            }
          }
        }
        throw error;
      },
    );
    catalogFocus = {
      selection,
      expected,
      stop,
      acknowledged,
      failed: false,
      waiters: 0,
    };
    void acknowledged.catch(() => {});
    return catalogFocus;
  }

  function focusSelection(
    selection: DEntrySelectionInput,
    options?: { retainViewOnTemporaryFailure?: true },
  ) {
    if (recoveringSelection) {
      // A completion from the old view can restore focus after its native
      // catalog disappears. History and new opens own retirement navigation.
      return Promise.reject(
        new DOMException('Account is preparing', 'AbortError'),
      );
    }
    const changed = !sameSelection(selection, catalogSelection);
    catalogSelection = selection;
    if (teamReads.signal.aborted) teamReads = new AbortController();
    if (changed) {
      invalidateStartupReadRpcs();
      invalidateDelegationReads();
    }
    if (changed || !preparedBlank) {
      queueMicrotask(() => {
        if (sameSelection(catalogSelection, selection))
          prepareActiveBlank(selection);
      });
    }
    if (!hostOwns(selection) || catalogFocus) {
      const retain = options?.retainViewOnTemporaryFailure;
      const confirmation = waitForCatalogFocus(
        syncCatalogSelection(selection, retain),
      );
      const observed = retain
        ? confirmation.catch((error: unknown) => {
            if (!(error instanceof TemporarySelectionFailure)) throw error;
          })
        : confirmation;
      void observed.catch(() => {});
      return observed;
    }
    publishSelectedAddress();
  }

  function restoreSelectedAddress(
    root: AccountWorkbenchRoot,
    expectedHref: string,
    requiresConfirmation = false,
  ) {
    const earlier = pendingAddress?.root === root ? pendingAddress : undefined;
    if (!earlier && location.href !== expectedHref) return;
    initialRestoration = false;
    pendingAddress = {
      root,
      replace: earlier?.replace ?? true,
      expectedHref: earlier?.expectedHref ?? expectedHref,
      ...((requiresConfirmation || earlier?.requiresConfirmation) && {
        requiresConfirmation: true as const,
      }),
    };
  }

  function recheckRetainedAddress() {
    const address = pendingAddress;
    if (!address?.requiresConfirmation) return;
    const admitted = AbortSignal.any([
      signal,
      businessReads.signal,
      navigationPeer.controller.signal,
    ]);
    void (async () => {
      while (openingThread)
        await waitForAcknowledgement(openingThread, admitted);
      if (
        admitted.aborted ||
        pendingAddress !== address ||
        location.href !== address.expectedHref ||
        knownRoot(catalogSelection) !== address.root
      )
        return;
      await focusSelection(address.root.target);
    })().catch(() => {});
  }

  async function waitForAcknowledgement<T>(
    acknowledged: Promise<T>,
    caller?: AbortSignal | null,
  ) {
    caller?.throwIfAborted();
    if (!caller) return acknowledged;
    let stopWaiting!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      stopWaiting = () => reject(caller.reason);
      caller.addEventListener('abort', stopWaiting, { once: true });
    });
    try {
      return await Promise.race([acknowledged, cancelled]);
    } finally {
      caller.removeEventListener('abort', stopWaiting);
    }
  }

  async function readNativeSettingsRaw(
    fields: { endpoint: string; envelope: string },
    caller?: AbortSignal | null,
  ) {
    const active = caller ? AbortSignal.any([signal, caller]) : signal;
    for (let backoff = 250; ; backoff = Math.min(backoff * 2, 5_000)) {
      try {
        const reply = await request('rpc', fields, active);
        if (reply.status === 200) {
          // A network failure can arrive after the headers. Accept this
          // read only after the whole original envelope can be consumed.
          const body = await reply.text();
          active.throwIfAborted();
          JSON.parse(body);
          return new Response(body, reply);
        }
        if (![502, 503, 504].includes(reply.status)) return reply;
        void reply.body?.cancel().catch(() => {});
      } catch (error) {
        active.throwIfAborted();
        if (!(error instanceof TypeError || error instanceof SyntaxError))
          throw error;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await waitForAcknowledgement(
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, backoff);
          }),
          active,
        );
      } finally {
        clearTimeout(timer);
      }
    }
  }

  async function readNativeSettings(
    fields: { endpoint: string; envelope: string },
    caller?: AbortSignal | null,
    onOutcome?: (
      outcome:
        'upstream' | 'deduped-inflight' | 'deduped-cache' | 'local-error',
    ) => void,
  ) {
    const parsed = parseStartupRpcEnvelope(
      'settings/describe',
      fields.envelope,
    );
    const canonicalArgs = parsed
      ? canonicalJson(parsed.payload.args)
      : undefined;
    if (!parsed || canonicalArgs === undefined) {
      onOutcome?.('upstream');
      return readNativeSettingsRaw(fields, caller);
    }
    const result = await runDedupedStartupReadRpc(
      'settings/describe',
      parsed.rpcId,
      canonicalArgs,
      hostRoot,
      caller,
      undefined,
      undefined,
      async (flightSignal) => {
        const reply = await readNativeSettingsRaw(fields, flightSignal);
        return parseStartupRpcResponse(reply, parsed.rpcId, flightSignal);
      },
      onOutcome,
    );
    return result.response;
  }

  async function waitForCatalogFocus(
    focus: NonNullable<typeof catalogFocus>,
    caller?: AbortSignal | null,
  ) {
    caller?.throwIfAborted();
    focus.waiters++;
    let waiting = true;
    const leave = () => {
      if (!waiting) return;
      waiting = false;
      caller?.removeEventListener('abort', leave);
      focus.waiters--;
      if (
        !focus.waiters &&
        !focus.failed &&
        catalogFocus === focus &&
        caller?.aborted
      )
        focus.stop.abort();
    };
    caller?.addEventListener('abort', leave, { once: true });
    try {
      await waitForAcknowledgement(focus.acknowledged, caller);
    } finally {
      leave();
    }
  }

  function invalidateDelegationReads() {
    const previous = delegationView;
    delegationView = new AbortController();
    delegationRoot = knownRoot(catalogSelection);
    queuedDelegations.clear();
    delegationRequests.clear();
    unavailableDelegations.clear();
    awaitingFreshDelegations.clear();
    delegationGrants.clear();
    for (const artifacts of delegationArtifacts.values())
      for (const grant of artifacts.values())
        grant.abort(delegationUnavailable);
    delegationArtifacts.clear();
    observedDelegationTasks.clear();
    pendingTeamRosters.clear();
    delegationDirectoryReads.clear();
    previous.abort(new DOMException('Session unavailable', 'AbortError'));
    delegationListeners.forEach((notify) => notify());
  }

  async function readDelegationDirectory(caller: AbortSignal, cursor?: string) {
    caller.throwIfAborted();
    const snapshot = directory.getDirectory();
    let flight = delegationDirectoryReads.get(cursor);
    if (!flight || flight.active.aborted || flight.directory !== snapshot) {
      const stop = new AbortController();
      const active = AbortSignal.any([
        stop.signal,
        signal,
        businessReads.signal,
        teamReads.signal,
        delegationView.signal,
      ]);
      active.throwIfAborted();
      const promise = readDirectory(active, cursor).finally(() => {
        if (delegationDirectoryReads.get(cursor)?.stop === stop)
          delegationDirectoryReads.delete(cursor);
      });
      flight = { directory: snapshot, stop, active, readers: 0, promise };
      delegationDirectoryReads.set(cursor, flight);
    }
    flight.readers++;
    try {
      return await waitForAcknowledgement(
        flight.promise,
        AbortSignal.any([caller, flight.active]),
      );
    } finally {
      if (--flight.readers === 0) {
        if (delegationDirectoryReads.get(cursor) === flight)
          delegationDirectoryReads.delete(cursor);
        flight.stop.abort();
      }
    }
  }

  function delegationGrant(id: string) {
    id = id.toLowerCase();
    if (
      signal.aborted ||
      businessReads.signal.aborted ||
      unavailableDelegations.has(id)
    )
      return unavailableDelegation;
    let grant = delegationGrants.get(id);
    if (!grant) {
      const stop = new AbortController();
      grant = {
        stop,
        signal: AbortSignal.any([stop.signal, delegationView.signal]),
      };
      delegationGrants.set(id, grant);
    }
    return grant.signal;
  }

  function withdrawDelegations(
    ids: Iterable<string>,
    batch?: DelegationBatch,
    permanent = true,
  ) {
    let changed = false;
    for (const id of ids) {
      if (
        (batch && delegationRequests.get(id) !== batch) ||
        unavailableDelegations.has(id) ||
        (!permanent && awaitingFreshDelegations.has(id))
      )
        continue;
      if (permanent) {
        unavailableDelegations.add(id);
        awaitingFreshDelegations.delete(id);
      } else awaitingFreshDelegations.add(id);
      delegationGrants.get(id)?.stop.abort(delegationUnavailable);
      delegationGrants.delete(id);
      for (const grant of delegationArtifacts.get(id)?.values() ?? [])
        grant.abort(delegationUnavailable);
      delegationArtifacts.delete(id);
      changed = true;
    }
    if (changed) delegationListeners.forEach((notify) => notify());
  }

  function reconcileDelegationArtifacts(
    taskId: string,
    ids: readonly string[],
    admit: boolean,
  ) {
    const current = delegationArtifacts.get(taskId);
    const next = new Map<string, AbortController>();
    for (const id of ids) {
      const grant = current?.get(id);
      if (grant) next.set(id, grant);
      else if (admit) next.set(id, new AbortController());
    }
    if (
      current?.size === next.size &&
      [...next.keys()].every((id) => current.has(id))
    )
      return;
    if (!current && !next.size) return;
    delegationArtifacts.set(taskId, next);
    for (const [id, grant] of current ?? [])
      if (!next.has(id)) grant.abort(delegationUnavailable);
    delegationListeners.forEach((notify) => notify());
  }

  let delegationWritable = directory.getDirectory()?.workspace.writable;
  directory.subscribeDirectory(() => {
    const writable = directory.getDirectory()?.workspace.writable;
    if (
      delegationRoot !== knownRoot(catalogSelection) ||
      delegationWritable !== writable
    )
      invalidateDelegationReads();
    delegationWritable = writable;
    for (const [id, follow] of navigationPeer.history)
      if (follow.root.signal.aborted) dropHistoryFollow(navigationPeer, id);
    historyCache.removeWhere((scope) => {
      const root = knownRoot(scope);
      return (
        !root ||
        root.target.nativeSessionId !== scope.nativeSessionId ||
        !historyScope(root, navigationPeer, scope.authorizationGeneration)
      );
    });
  });
  businessReads.signal.addEventListener('abort', invalidateDelegationReads, {
    once: true,
  });

  function assertDelegationSelection(
    root: AccountWorkbenchRoot,
    active: AbortSignal,
  ) {
    active.throwIfAborted();
    if (
      knownRoot(catalogSelection) !== root ||
      !isHostSelectionCurrent(root.target)
    )
      throw new DOMException('Session unavailable', 'AbortError');
  }

  async function confirmDelegationRoot(
    root: DEntryAccountWorkbenchRoot,
    active: AbortSignal,
  ) {
    while (openingThread) await waitForAcknowledgement(openingThread, active);
    active.throwIfAborted();
    if (!sameSelection(catalogSelection, root))
      throw new DOMException('Session unavailable', 'AbortError');
    if (catalogFocus || !isHostSelectionCurrent(root))
      await waitForCatalogFocus(syncCatalogSelection(), active);
    active.throwIfAborted();
    if (!isHostSelectionCurrent(root))
      throw new DOMException('Session unavailable', 'AbortError');
  }

  async function flushDelegations(batch: DelegationBatch) {
    if (queuedDelegations.get(batch.knownReceipt) === batch)
      queuedDelegations.delete(batch.knownReceipt);
    const { root, signal: active, waiters } = batch;
    for (const [id, readers] of waiters) {
      if (readers.size) continue;
      waiters.delete(id);
      if (delegationRequests.get(id) === batch) delegationRequests.delete(id);
    }
    const ids = [...waiters.keys()];
    const result = new Map<string, DEntryDelegationStatus>();
    let retryable = new Set<string>();
    let problem: unknown;
    try {
      if (!ids.length) return;
      await confirmDelegationRoot(root.target, active);
      // A later receipt outside a roster's observed set needs authority
      // obtained after that roster. Known receipts can be read alongside it.
      const preceding = [...pendingTeamRosters]
        .filter(([, observed]) => ids.some((id) => !observed.has(id)))
        .map(([settled]) => settled);
      if (preceding.length)
        await waitForAcknowledgement(Promise.all(preceding), active);
      assertDelegationSelection(root, active);
      const read = () =>
        request(
          'delegation',
          {
            workspaceId: root.target.workspaceId,
            threadId: root.target.threadId,
            statusIds: ids,
          },
          active,
        );
      let reply = await read();
      assertDelegationSelection(root, active);
      if (reply.status === 403) {
        // The final write gate can reject a stale batch for one file. Drop that
        // snapshot now and let the next authorized snapshot select survivors.
        withdrawDelegations(ids, batch, false);
        await reply.body?.cancel().catch(() => undefined);
        reply = await read();
      }
      assertDelegationSelection(root, active);
      if (reply.status === 403 || reply.status === 404) {
        withdrawDelegations(ids, batch);
        throw delegationUnavailable;
      }
      if (!reply.ok) throw Error('Delegation unavailable');
      const { statuses, retryableIds } = DEntryDelegationStatusesSchema.parse(
        await reply.json(),
      );
      assertDelegationSelection(root, active);
      retryable = new Set(retryableIds);
      const returned = new Set(statuses.map(({ id }) => id));
      withdrawDelegations(
        ids.filter((id) => !returned.has(id) && !retryable.has(id)),
        batch,
      );
      // The requests can travel together. A denial takes effect immediately,
      // while a positive status waits for any active roster's withdrawals.
      for (const view of statuses)
        reconcileDelegationArtifacts(
          view.id,
          view.delegatedArtifacts?.map(({ id }) => id) ?? [],
          false,
        );
      if (statuses.length && pendingTeamRosters.size)
        await waitForAcknowledgement(
          Promise.all(pendingTeamRosters.keys()),
          active,
        );
      assertDelegationSelection(root, active);
      for (const view of statuses) {
        if (unavailableDelegations.has(view.id)) continue;
        awaitingFreshDelegations.delete(view.id);
        if (view.delegatedArtifacts)
          view.delegatedArtifacts = view.delegatedArtifacts.filter(
            ({ id }) => !batch.withdrawnArtifacts.has(id),
          );
        reconcileDelegationArtifacts(
          view.id,
          view.delegatedArtifacts?.map(({ id }) => id) ?? [],
          true,
        );
        observedDelegationTasks.add(view.id);
        result.set(view.id, view);
      }
    } catch (error) {
      problem = error;
    } finally {
      for (const [id, readers] of waiters) {
        if (delegationRequests.get(id) === batch) delegationRequests.delete(id);
        const answer =
          result.get(id) ??
          (problem instanceof Error
            ? problem
            : retryable.has(id)
              ? Error('Delegation result unavailable')
              : delegationUnavailable);
        for (const notify of readers) notify(answer);
      }
    }
  }

  function readDelegation(requestedId: string, caller: AbortSignal) {
    const id = requestedId.toLowerCase();
    return new Promise<DEntryDelegationStatus>((resolve, reject) => {
      caller.throwIfAborted();
      if (unavailableDelegations.has(id)) throw delegationUnavailable;
      const root = knownRoot(catalogSelection);
      if (!root || signal.aborted || teamReads.signal.aborted)
        throw new DOMException('Session unavailable', 'AbortError');
      let batch = delegationRequests.get(id);
      if (!batch || batch.root !== root || batch.signal.aborted) {
        const knownReceipt = observedDelegationTasks.has(id);
        batch = queuedDelegations.get(knownReceipt);
        if (
          !batch ||
          batch.root !== root ||
          batch.signal.aborted ||
          batch.waiters.size >= dEntryDelegationStatusBatchLimit
        ) {
          const stop = new AbortController();
          const active = AbortSignal.any([
            signal,
            root.signal,
            teamReads.signal,
            businessReads.signal,
            delegationView.signal,
            stop.signal,
          ]);
          const next = {
            root,
            knownReceipt,
            stop,
            signal: active,
            waiters: new Map<string, Set<DelegationWaiter>>(),
            withdrawnArtifacts: new Set<string>(),
          };
          active.throwIfAborted();
          queuedDelegations.set(knownReceipt, next);
          batch = next;
          setTimeout(() => void flushDelegations(next), 12);
        }
        delegationRequests.set(id, batch);
      }
      const pending = batch;
      let readers = pending.waiters.get(id);
      if (!readers) pending.waiters.set(id, (readers = new Set()));
      const attached = readers;
      const detach = () => {
        caller.removeEventListener('abort', abort);
        pending.signal.removeEventListener('abort', abort);
        attached.delete(deliver);
      };
      const abort = () => {
        detach();
        reject(caller.aborted ? caller.reason : pending.signal.reason);
        if ([...pending.waiters.values()].every((readers) => !readers.size))
          pending.stop.abort();
      };
      const deliver: DelegationWaiter = (answer) => {
        detach();
        if (answer instanceof Error) reject(answer);
        else resolve(answer);
      };
      attached.add(deliver);
      caller.addEventListener('abort', abort, { once: true });
      pending.signal.addEventListener('abort', abort, { once: true });
      if (pending.signal.aborted) abort();
    });
  }

  async function readModelCatalog(
    fields: { endpoint: string; envelope: string },
    caller?: AbortSignal | null,
    onOutcome?: (
      outcome:
        'upstream' | 'deduped-inflight' | 'deduped-cache' | 'local-error',
    ) => void,
  ) {
    const active = caller ? AbortSignal.any([signal, caller]) : signal;
    try {
      do {
        while (openingThread)
          await waitForAcknowledgement(openingThread, active);
        active.throwIfAborted();
        if (!knownRoot(catalogSelection))
          return new Response(null, { status: 503 });
        if (catalogFocus || !hostOwns(catalogSelection))
          await waitForCatalogFocus(syncCatalogSelection(), active);
      } while (openingThread);
    } catch {
      active.throwIfAborted();
      return new Response(null, { status: 503 });
    }
    // The Host publishes model policy for this exact navigation. A canceled
    // read cannot deliver the old principal's result after a new selection.
    const navigation = currentNavigation.signal;
    const parsed = parseStartupRpcEnvelope('models/catalog', fields.envelope);
    const canonicalArgs = parsed
      ? canonicalJson(parsed.payload.args)
      : undefined;
    if (!parsed || canonicalArgs === undefined) {
      onOutcome?.('upstream');
      return request('rpc', fields, AbortSignal.any([active, navigation]));
    }
    const focusedRoot = hostRoot;
    const result = await runDedupedStartupReadRpc(
      'models/catalog',
      parsed.rpcId,
      canonicalArgs,
      focusedRoot,
      caller,
      undefined,
      navigation,
      async (flightSignal) => {
        const reply = await request('rpc', fields, flightSignal);
        return parseStartupRpcResponse(reply, parsed.rpcId, flightSignal);
      },
      onOutcome,
    );
    return result.response;
  }

  const teamSessions = new Map<
    string,
    Set<{ threadId: string; signal: AbortSignal }>
  >();
  const historyAddress = z.object({
    payload: z.object({
      args: z.object({
        request: z.union([
          z.object({
            address: z.object({
              kind: z.literal('session'),
              sessionId: z.string(),
            }),
          }),
          z.object({ sessionId: z.string() }),
        ]),
      }),
    }),
  });
  const historySessionId = (request: unknown) => {
    const parsed = historyAddress.safeParse(request);
    if (!parsed.success) return;
    const address = parsed.data.payload.args.request;
    return 'address' in address ? address.address.sessionId : address.sessionId;
  };
  function teamHistoryScope(id: string) {
    for (const scope of teamSessions.get(id) ?? [])
      if (!scope.signal.aborted) return scope;
  }
  function teamHttpScope(endpoint: string, envelope: string) {
    if (
      !teamSessions.size ||
      (endpoint !== 'session/events' &&
        endpoint !== 'session/attachment' &&
        endpoint !== 'session/cancel')
    )
      return;
    try {
      const id = historySessionId(JSON.parse(envelope));
      if (id) return teamHistoryScope(id);
    } catch {
      // A malformed envelope is still rejected by the normal RPC parser.
    }
  }

  function historyScope(
    root: AccountWorkbenchRoot,
    peer: typeof navigationPeer,
    authGen: number,
  ): AccountSessionHistoryScope | undefined {
    const { target } = root;
    const workspace = directory.getDirectory()?.workspace;
    const employeeVersion =
      workspace &&
      employeeChoice(workspace, target.employeeInstanceId)?.currentVersion.id;
    const row = workspace?.sessions.find(({ id }) => id === target.threadId);
    const follow = peer.history.get(target.nativeSessionId);
    if (
      root.signal.aborted ||
      peer.controller.signal.aborted ||
      !peer.hostGeneration ||
      !employeeVersion ||
      !row ||
      row.archivedAt !== null ||
      row.nativeTask?.state !== 'succeeded' ||
      row.nativeTask.terminalTurn === undefined ||
      follow?.authGen !== authGen ||
      follow.root !== root ||
      follow.terminalTurn !== row.nativeTask.terminalTurn
    )
      return;
    return {
      loginIdentity: loginSessionId,
      organizationId: target.organizationId,
      personId: target.personId,
      workspaceId: target.workspaceId,
      employeeInstanceId: target.employeeInstanceId,
      employeeVersion,
      sessionVersion: row.employeeVersionId,
      threadId: target.threadId,
      nativeSessionId: target.nativeSessionId,
      hostGeneration: peer.hostGeneration,
      authorizationGeneration: authGen,
    };
  }

  function cancelHistoryReads(peer: typeof navigationPeer, id: string) {
    const reads = peer.historyReads.get(id);
    peer.historyReads.delete(id);
    for (const read of reads?.pending ?? []) read.abort();
  }

  function dropHistoryFollow(
    peer: typeof navigationPeer,
    id: string,
    streamId?: string,
  ) {
    const follow = peer.history.get(id);
    if (streamId !== undefined && follow && follow.streamId !== streamId)
      return;
    peer.history.delete(id);
    cancelHistoryReads(peer, id);
    historyCache.removeWhere(({ nativeSessionId }) => nativeSessionId === id);
  }

  async function readAccountHistory(
    fields: { endpoint: string; envelope: string },
    caller?: AbortSignal | null,
  ) {
    caller?.throwIfAborted();
    const peer = navigationPeer;
    const native = parseAccountHistoryEnvelope(fields.envelope);
    const id = native && historySessionId(native);
    if (!native || !id) return request('rpc', fields, caller);
    const follow = peer.history.get(id);
    const root =
      follow?.root ??
      (id === hostRoot?.target.nativeSessionId
        ? hostRoot
        : directory
            .getDirectory()
            ?.roots.find(({ target }) => target.nativeSessionId === id));
    if (!root) return request('rpc', fields, caller);
    const parsedPage =
      native?.method === 'session/events'
        ? accountHistoryPageRequest.safeParse(native.payload.args.request)
        : undefined;
    const page = parsedPage?.success ? parsedPage.data : undefined;
    const scope =
      root &&
      follow &&
      page &&
      root === hostRoot &&
      page.throughSeq === follow.cut &&
      page.beforeSeq <= follow.cut + 1 &&
      historyScope(root, peer, follow.authGen);
    const inFlight = new AbortController();
    const active = AbortSignal.any([
      signal,
      businessReads.signal,
      root.signal,
      peer.controller.signal,
      inFlight.signal,
      ...(caller ? [caller] : []),
    ]);
    const epoch = historyEpoch;
    const terminal = follow?.terminalTurn;
    const currentFollow = () =>
      peer === navigationPeer && peer.history.get(id) === follow;
    const admitted = () =>
      follow !== undefined &&
      !active.aborted &&
      !openingThread &&
      !inFlightMutatingWrites &&
      epoch === historyEpoch &&
      currentFollow() &&
      isHostSelectionCurrent(root.target) &&
      follow.terminalTurn === terminal &&
      historyScope(root, peer, follow.authGen) !== undefined;
    const pageKey = page && JSON.stringify(page);
    const saved =
      scope && pageKey && admitted()
        ? historyCache.get(scope, pageKey)
        : undefined;
    const previousReads = peer.historyReads.get(id);
    const reads =
      previousReads?.root === root
        ? previousReads
        : { root, pending: new Set<AbortController>() };
    if (reads !== previousReads) {
      cancelHistoryReads(peer, id);
      peer.historyReads.set(id, reads);
    }
    reads.pending.add(inFlight);
    const release = () => {
      reads.pending.delete(inFlight);
      if (!reads.pending.size && peer.historyReads.get(id) === reads)
        peer.historyReads.delete(id);
    };
    try {
      if (saved) {
        const reply = new Response(
          '{"type":"server-response","rpcId":' +
            JSON.stringify(native.rpcId) +
            ',"result":' +
            saved +
            '}',
          {
            headers: {
              'content-type': 'application/json',
              'cache-control': 'private, no-store',
            },
          },
        );
        return holdAccountHistoryResponse(reply, active, release);
      }
      const reply = await request('rpc', fields, active);
      const proof = await inspectAccountHistoryReply(
        reply,
        native.rpcId,
        active,
        scope && page && admitted() ? { request: page, scope } : undefined,
      );
      active.throwIfAborted();
      if (proof?.kind === 'denied') {
        // Its own authoritative denial still belongs to this caller.
        reads.pending.delete(inFlight);
        if (peer.historyReads.get(id) === reads) dropHistoryFollow(peer, id);
        return reply;
      }
      if (proof?.kind === 'page' && scope && pageKey && admitted())
        historyCache.put(scope, pageKey, proof.result);
      return holdAccountHistoryResponse(reply, active, release);
    } catch (error) {
      release();
      throw error;
    }
  }
  const streamOpen = z
    .object({
      type: z.literal('open'),
      endpoint: z.literal('session/follow'),
      streamId: z.string().min(1).max(256),
      payload: z.object({ args: z.looseObject({}) }),
    })
    .loose();
  const draftWorkspaceUpdate = z.discriminatedUnion('type', [
    z.object({
      type: z.literal('upsert'),
      workspace: accountNativeDraftCatalogSchema.shape.workspace
        .extend({ sessionIds: z.array(z.string()) })
        .loose(),
    }),
    z.object({ type: z.literal('remove'), workspaceId: z.string() }),
    z.object({
      type: z.literal('archived'),
      archivedSessionIds: z.array(z.string()),
    }),
  ]);
  const projectionStream = z.object({
    endpoint: z.enum([
      '$events',
      'workspace/follow',
      'session/control',
      'remoteAccess/follow',
    ]),
  });

  // Shared across the physical socket replacement for an opening follow.
  const followRetries = new Map<string, { until: number; attempts: number }>();
  function takeFollowRetry(address: string) {
    const now = performance.now();
    for (const [key, retry] of followRetries)
      if (retry.until <= now) followRetries.delete(key);
    const retry = followRetries.get(address);
    if (retry) {
      if (retry.attempts >= 2) return false;
      retry.attempts++;
      return true;
    }
    if (followRetries.size >= 64) return false;
    followRetries.set(address, { until: now + 20_000, attempts: 1 });
    return true;
  }

  let readStopBoundary:
    ((sessionId: string) => number | null | undefined) | undefined;
  const confirmedTitles = new WeakMap<
    AccountWorkbenchRoot,
    { title: string; priorTitle?: string; revision: number; agreed: boolean }
  >();
  const sidebarListeners = new Set<() => void>();
  const workbench: EmployeeAccountWorkbenchPort = {
    ...directory,
    selectionDiagnostics: () => ({
      directoryRevision,
      navigationSequence: navigationPeer.sequence,
      hostThreadId: hostRoot?.target.threadId,
    }),
    subscribeDirectory(listener) {
      const stop = directory.subscribeDirectory(listener);
      sidebarListeners.add(listener);
      return () => {
        stop();
        sidebarListeners.delete(listener);
      };
    },
    confirmedSidebarTitle(root, dirTitle, liveTitle) {
      const title = confirmedTitles.get(root);
      if (!title || root.signal.aborted) return;
      if (
        dirTitle !== title.title &&
        dirTitle === liveTitle &&
        (title.agreed ||
          (directoryRevision > title.revision && dirTitle !== title.priorTitle))
      ) {
        confirmedTitles.delete(root);
        return;
      }
      title.agreed ||= title.title === dirTitle;
      return title.title;
    },
    signal,
    initial: bootstrap.initial,
    initialPrefill: initialContinuation?.prompt,
    consumeInitialPrefill(root, prompt, text) {
      if (
        initialContinuation?.prompt !== prompt ||
        initialContinuation.operationId !== root.target.threadId
      )
        return;
      const stored = readAccountDraftContinuation(draftStorage);
      if (
        !stored ||
        JSON.stringify(stored) !== JSON.stringify(initialContinuation)
      )
        return;
      const checkpoint = readDraftCheckpoint(
        loginSessionId,
        modelScope(root),
        draftStorage,
      );
      if (
        (typeof checkpoint === 'string' ? checkpoint : checkpoint?.text) !==
        text
      )
        return;
      try {
        draftStorage.setItem(
          accountDraftContinuationKey,
          JSON.stringify({ ...stored, prompt: undefined }),
        );
      } catch {
        // Keep the operation and its hint recoverable if storage is blocked.
      }
    },
    initialWorkspaceStartedAt:
      (typeof document !== 'undefined' &&
        Number(document.documentElement?.dataset?.allriceWorkspaceStartedAt)) ||
      continuedDraft?.workspaceStartedAt,
    restoringDraftHistory,
    restoringOpenedThread,
    markSessionOpened,
    stopOpeningHistory(root) {
      return (restoringOpenedThread && stopOpeningHistory?.(root)) ?? false;
    },
    loginSessionId,
    sidebarBrowserEnabled,
    firstPrompt,
    captureDraftSelection(root) {
      if (root !== hostRoot || root.signal.aborted) return () => {};
      const draftModel = readCurrentDraftModel(root);
      return (requestId, draftSkills) => {
        if (
          root === hostRoot &&
          !root.signal.aborted &&
          (draftModel || draftSkills?.length)
        )
          draftSelections.set(root.signal, {
            requestId,
            draftModel,
            draftSkills,
          });
      };
    },
    readDraftSkillChoice(root, name) {
      if (root !== hostRoot || root.signal.aborted) return;
      const offered = draftSkillCatalog(root);
      const choice = offered?.choices.get(name);
      if (choice) return choice;
      if (!offered?.menuNames || offered.menuNames.has(name)) return {};
    },
    async readNativeSkillChoice(root, name, active) {
      const { employeeVersionId } = modelScope(root);
      const catalog = await readNativeSkillCatalog(root, active);
      if (!catalog || employeeVersionId !== modelScope(root).employeeVersionId)
        return;
      return catalog.choices.get(name) ?? null;
    },
    async verifyDraftSkillChoices(root, expected, caller) {
      const { nativeSessionId } = root.target;
      const { employeeVersionId } = modelScope(root);
      if (!employeeVersionId) return false;
      const active = AbortSignal.any([caller, root.signal]);
      const current = await readNativeSkillCatalog(root, active);
      if (!current) return false;
      const matches = await Promise.all(
        expected.map(({ name, revision }) =>
          draftSkillVersionMatches(
            revision,
            current.choices.get(name)?.revision,
          ),
        ),
      );
      if (
        active.aborted ||
        !isHostSelectionCurrent(root.target) ||
        employeeVersionId !== modelScope(root).employeeVersionId
      )
        return false;
      const valid = matches.every(Boolean);
      if (!valid) {
        // A subsequent native pick can confirm the refreshed choice. Never
        // migrate a token that is already present in the user's draft.
        const offered = draftSkillCatalog(root);
        const choices = new Map(offered?.choices);
        for (const { name } of expected)
          choices.set(name, current.choices.get(name) ?? {});
        draftSkillCatalogs.set(nativeSessionId, {
          target: root.target,
          employeeVersionId,
          choices,
          menuNames: offered?.menuNames,
        });
      }
      return valid;
    },
    bindDraftHandoff(read) {
      readDraftHandoff = read;
      return () => {
        if (readDraftHandoff === read) readDraftHandoff = undefined;
      };
    },
    hasDraftHandoff(scope) {
      const workspace = directory.getDirectory()?.workspace;
      if (
        !workspace ||
        employeeChoice(workspace, scope.employeeInstanceId)?.currentVersion
          .id !== scope.employeeVersionId
      )
        return false;
      return (
        handoffAllowed &&
        (readAccountDraftHandoffs(draftStorage).some((pointer) =>
          belongsToDraft(pointer, scope),
        ) ||
          (readLegacyAccountDraftHandoff(draftStorage)?.id ===
            previousLegacy?.id &&
            previousLegacy?.employeeInstanceId === scope.employeeInstanceId))
      );
    },
    consumeDraftHandoff(scope, active, consume = true, allow) {
      const root = knownRoot(scope);
      const workspace = directory.getDirectory()?.workspace;
      if (
        !handoffAllowed ||
        active.aborted ||
        !root ||
        root !== hostRoot ||
        root.target.nativeSessionId !== scope.nativeSessionId ||
        !workspace ||
        !scope.employeeVersionId ||
        employeeChoice(workspace, scope.employeeInstanceId)?.currentVersion
          .id !== scope.employeeVersionId
      )
        return;
      const matching = readAccountDraftHandoffs(draftStorage).filter(
        (pointer) => belongsToDraft(pointer, scope),
      );
      const saved =
        matching.findLast((pointer) => !pointer.deferred) ?? matching.at(-1);
      if (saved?.deferred && !allow) return;
      const legacyPointer =
        previousLegacy?.employeeInstanceId === scope.employeeInstanceId &&
        readLegacyAccountDraftHandoff(draftStorage)?.id === previousLegacy.id
          ? previousLegacy
          : undefined;
      const id = saved?.id ?? legacyPointer?.id;
      if (!id) return;
      const revision = handoffRevision;
      const lifetime = AbortSignal.any([active, signal, root.signal]);
      function canRestore(deferred = saved?.deferred) {
        const workspace = directory.getDirectory()?.workspace;
        return (
          !lifetime.aborted &&
          handoffAllowed &&
          !!root &&
          (!deferred ||
            (awaitingFirstPrompt(scope.threadId) &&
              !firstPrompt.wasAccepted(root))) &&
          revision === handoffRevision &&
          root === hostRoot &&
          root === knownRoot(scope) &&
          !!workspace &&
          employeeChoice(workspace, scope.employeeInstanceId)?.currentVersion
            .id === scope.employeeVersionId
        );
      }
      async function readPayload(): Promise<EmployeeDraftHandoff | undefined> {
        if (saved)
          return consumeAccountDraftHandoff(
            saved,
            lifetime,
            consume,
            (payload) =>
              canRestore(payload.deferred) &&
              (!payload.deferred || !!allow) &&
              (!allow || allow(payload)),
            saved.deferred,
            draftStorage,
          );
        if (!legacyPointer) return;
        const legacy = await readLegacyAccountDraft(legacyPointer.id, lifetime);
        if (
          !legacy ||
          !canRestore() ||
          (legacy.operationId
            ? legacy.operationId !== scope.threadId
            : !scope.unpublished) ||
          (legacy.requestId && !legacy.operationId)
        )
          return;
        const consumed = consume
          ? await readLegacyAccountDraft(
              legacyPointer.id,
              lifetime,
              true,
              (payload) =>
                canRestore() &&
                (!allow ||
                  allow({
                    files: payload.files,
                    legacy: { ...payload, handoffId: legacyPointer.id },
                  })),
              draftStorage,
            )
          : legacy;
        if (!consumed) return;
        return {
          files: consumed.files,
          legacy: { ...consumed, handoffId: legacyPointer.id },
        };
      }
      return (async () => {
        let release = handoffClaims.get(id);
        if (!consume && release) return;
        if (!release) {
          const claim = claimDraftHandoff(id, lifetime);
          if (claim) {
            const unlock = await claim;
            if (!unlock) return;
            const clear = () => {
              lifetime.removeEventListener('abort', clear);
              if (handoffClaims.get(id) === clear) handoffClaims.delete(id);
              unlock();
            };
            release = clear;
            if (!lifetime.aborted) {
              handoffClaims.set(id, clear);
              lifetime.addEventListener('abort', clear, { once: true });
            }
          } else if (!consume) return;
        }
        let hold = false;
        try {
          if (!canRestore()) return;
          const payload = await readPayload();
          if (
            !payload ||
            !canRestore(payload.deferred) ||
            (!consume && allow && !allow(payload))
          )
            return;
          if (consume && payload.legacy?.requestId)
            firstPrompt.restoreIntent(root, payload.legacy.requestId);
          hold = !consume;
          const { draftStorageBaseline, ...draft } = payload;
          if (
            !consume &&
            saved &&
            !payload.deferred &&
            draftStorageBaseline !== undefined &&
            draftStorageBaseline ===
              readDraftStorageBaseline(
                loginSessionId,
                { ...root.target, ...scope },
                draftStorage,
              )
          )
            return { ...draft, replacePersistedDraft: true as const };
          return draft;
        } finally {
          if (!hold) release?.();
        }
      })();
    },
    bindNativeScheduleGrant(grant) {
      nativeScheduleGrant = grant;
      grant.addEventListener(
        'abort',
        () => {
          if (nativeScheduleGrant === grant) invalidateScheduleCatalog();
        },
        { once: true, signal },
      );
    },
    bindScheduleAccess(access) {
      scheduleAccess = access;
      const readDenied = () =>
        scheduleDenied()
          ? 'workspace'
          : JSON.stringify(
              [
                ...new Set([
                  ...(directory.getDirectory()?.workspace.employees ?? []).map(
                    ({ instanceId }) => instanceId,
                  ),
                  ...(getScheduleDirectory()?.employees ?? []).map(
                    ({ id }) => id,
                  ),
                ]),
              ]
                .filter((id) => id && scheduleDenied(id))
                .sort(),
            );
      let denied = readDenied();
      const clear = () => {
        const next = readDenied();
        if (next === denied) return;
        denied = next;
        invalidateScheduleCatalog();
      };
      if (denied !== '[]') invalidateScheduleCatalog();
      const off = access.subscribeAccess(clear);
      return () => {
        off();
        if (scheduleAccess === access) {
          invalidateScheduleCatalog();
          scheduleAccess = undefined;
        }
      };
    },
    get accountId() {
      return accountId;
    },
    confirmLogout(expectedSessionId, explicitLogout = false) {
      if (signal.aborted || expectedSessionId !== loginSessionId) return false;
      if (explicitLogout)
        broadcastAuthEpoch('logout', authSourceId, loginSessionId);
      cancel('sign-in');
      return true;
    },
    bindStopBoundary(read) {
      readStopBoundary = read;
      return () => {
        if (readStopBoundary === read) readStopBoundary = undefined;
      };
    },
    async blankCreationIntent(root) {
      const scope = blankScope(root.target);
      if (!scope || knownRoot(root.target) !== root) return;
      const intent = await blankIntents
        .readIntent(scope, root.target.threadId, root.signal, true)
        .catch(() => undefined);
      if (knownRoot(root.target) !== root || blankScope(root.target) !== scope)
        return;
      if (
        (intent?.phase === 'sending' || intent?.phase === 'accepted') &&
        intent.requestId
      )
        firstPrompt.restoreIntent(root, intent.requestId);
      return intent?.phase;
    },
    retainBlankView(root, viewing, confirmBlank) {
      const scope = blankScope(root.target);
      if (!scope || viewing.aborted || knownRoot(root.target) !== root) return;
      const lease = crypto.randomUUID();
      const active = AbortSignal.any([root.signal, viewing]);
      void blankIntents.occupy(
        scope,
        root.target.threadId,
        lease,
        true,
        active,
        confirmBlank,
      );
      const release = () => {
        active.removeEventListener('abort', release);
        if (typeof window !== 'undefined')
          window.removeEventListener('pagehide', release);
        void blankIntents.occupy(
          scope,
          root.target.threadId,
          lease,
          false,
          AbortSignal.timeout(1_000),
        );
      };
      active.addEventListener('abort', release, { once: true });
      if (typeof window !== 'undefined')
        window.addEventListener('pagehide', release, { once: true });
    },
    protectBlankDraft: (root, occupied) =>
      updateBlankIntent(root, occupied ? 'draft' : 'clear'),
    retireBlankCreation: (root) => {
      void updateBlankIntent(root, 'retire-empty');
    },
    retireSessionAuthority: directory.retire,
    replaceNativeDocument,
    sessionMuxBudget: {
      seats: (retained) => muxSeats?.seats(retained) ?? 0,
      budget: (retained) => muxSeats?.budget(retained),
      subscribe(listener) {
        muxListeners.add(listener);
        return () => muxListeners.delete(listener);
      },
    },
    holdDirectoryRoot: directory.holdRoot,
    isDirectoryRootUncovered: directory.isUncovered,
    queryReadAuthority: () => businessReads.signal,
    sessionDisplayAuthority() {
      const { controller, hostGeneration } = navigationPeer;
      if (
        hostGeneration &&
        !controller.signal.aborted &&
        !businessReads.signal.aborted
      )
        return {
          login: loginSessionId,
          hostGeneration,
          signal: controller.signal,
        };
    },
    ...(brandMediaPluginPublished && {
      openBrandMedia,
      brandMediaReadAuthority() {
        // Both replaceable sources abort before handoff. Keep one authority
        // identity across the carrier's hover, grant observation and open.
        if (!brandReads || brandReads.aborted)
          brandReads = AbortSignal.any([
            signal,
            businessReads.signal,
            navigationPeer.controller.signal,
          ]);
        return brandReads;
      },
    }),
    sidebar: {
      createEmployee: {
        workspace: { organizationId, workspaceId, viewerId },
        headers,
        onCreated(instance: EmployeeInstance) {
          if (
            signal.aborted ||
            instance.organizationId !== organizationId ||
            instance.workspaceId !== workspaceId ||
            instance.ownerId !== viewerId
          )
            return;
          invalidateStartupReadRpcs();
          refreshDirectory();
        },
      },
      management: {
        get scopeId() {
          return accountId;
        },
        directoryPages: {
          hasMore: () => Boolean(directory.getCursor()),
          loadMore: () =>
            void loadMore().catch(() => {
              // A transient failure leaves the current page and retry cursor intact.
            }),
        },
        get headers() {
          return { ...headers, 'x-allrice-account-id': accountId };
        },
        lifetime: signal,
        acceptSessionChangeReply: (reply) => acceptAccountReply(reply, signal),
        captureSessionChange(threadId: string) {
          const dispatched = directory.sessionChangeRoot(threadId);
          const revision = directoryRevision;
          const priorTitle = directory
            .getDirectory()
            ?.workspace.sessions.find(({ id }) => id === threadId)?.title;
          return (session: Session, change?: { title: string }) => {
            if (
              signal.aborted ||
              session.id !== threadId ||
              session.ownerId !== viewerId ||
              session.visibility !== 'private'
            )
              return false;
            invalidateStartupReadRpcs();
            void refreshDirectory();
            const current = directory.sessionChangeRoot(threadId);
            if (current && current !== dispatched) return false;
            if (session.archivedAt) {
              void retireArchivedCreation(
                sessionEmployeeKey(session),
                session.id,
              )?.catch(() => {});
              if (dispatched) directory.retire(dispatched);
            } else if (current && change?.title === session.title) {
              confirmedTitles.set(current, {
                title: change.title,
                priorTitle,
                revision,
                agreed: false,
              });
              sidebarListeners.forEach((notify) => notify());
            }
            return true;
          };
        },
        onSessionChanged() {
          if (signal.aborted) return;
          invalidateStartupReadRpcs();
          void refreshDirectory();
        },
        marketReceiptStorage: draftStorage,
        onDirectoryChanged: () => {
          void refreshDirectory();
        },
        onEmployeeChanged: () => {
          invalidateStartupReadRpcs();
          void refreshDirectory();
        },
      },
      openEmployeeSettings() {},
    },
    openThread,
    async archiveUnavailableThread(selection, caller) {
      if (selection.workspaceId !== workspaceId)
        throw Error('Session unavailable');
      const active = AbortSignal.any([signal, caller]);
      const dispatchedAccount = accountId;
      const archivedRoot = knownRoot(selection);
      const query = new URLSearchParams({
        entry: '4.0',
        workspaceId,
        employeeInstanceId: selection.employeeInstanceId,
      });
      const reply = await fetch(
        `/api/v1/sessions/${encodeURIComponent(selection.threadId)}?${query}`,
        {
          method: 'PATCH',
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          headers: { ...headers, 'x-allrice-account-id': dispatchedAccount },
          signal: active,
          body: JSON.stringify({ archived: true, unavailable: true }),
        },
      );
      active.throwIfAborted();
      if (dispatchedAccount !== accountId)
        throw new DOMException('Superseded account carrier', 'AbortError');
      if (!acceptAccountReply(reply, active).ok)
        throw Error('Session unavailable');
      const { session } = (await reply.json()) as {
        session?: { id?: string; archivedAt?: string };
      };
      active.throwIfAborted();
      if (dispatchedAccount !== accountId)
        throw new DOMException('Superseded account carrier', 'AbortError');
      if (session?.id !== selection.threadId || !session.archivedAt)
        throw Error('Session unavailable');
      historyCache.removeWhere(
        ({ threadId }) => threadId === selection.threadId,
      );
      if (archivedRoot) directory.retire(archivedRoot);
      await retireArchivedCreation(
        selection.employeeInstanceId,
        selection.threadId,
      );
      void refreshDirectory();
    },
    retainTeamHistory(root, nativeSessionId, caller) {
      const lead = knownRoot(root);
      if (!lead || !isHostSelectionCurrent(root))
        throw new DOMException('Team unavailable', 'NotAllowedError');
      const scoped = AbortSignal.any([
        signal,
        caller,
        lead.signal,
        teamReads.signal,
        delegationView.signal,
        businessReads.signal,
      ]);
      scoped.throwIfAborted();
      const view = { threadId: root.threadId, signal: scoped };
      const holds = teamSessions.get(nativeSessionId) ?? new Set<typeof view>();
      holds.add(view);
      teamSessions.set(nativeSessionId, holds);
      scoped.addEventListener(
        'abort',
        () => {
          holds.delete(view);
          if (!holds.size) teamSessions.delete(nativeSessionId);
        },
        { once: true },
      );
      return scoped;
    },
    readDelegation: Object.assign(readDelegation, {
      subscribe(listener: () => void) {
        delegationListeners.add(listener);
        return () => delegationListeners.delete(listener);
      },
      getSnapshot: delegationGrant,
      getArtifactsSnapshot(id: string) {
        return delegationArtifacts.get(id.toLowerCase());
      },
      withdrawArtifact(taskId: string, referenceId: string) {
        taskId = taskId.toLowerCase();
        delegationRequests.get(taskId)?.withdrawnArtifacts.add(referenceId);
        const current = delegationArtifacts.get(taskId);
        if (current?.has(referenceId))
          reconcileDelegationArtifacts(
            taskId,
            [...current.keys()].filter((id) => id !== referenceId),
            false,
          );
      },
      holdTarget(target: DEntryDelegationStatus, caller: AbortSignal) {
        const root = knownRoot(target);
        if (root) directory.holdRoot(root, caller);
        return root?.signal;
      },
      isTargetUncovered(target: DEntryDelegationStatus) {
        return directory.isUncoveredSelection(target);
      },
      canCoverTarget(target: DEntrySelectionInput) {
        return directory.isWorkspace(target) && !!directory.getCursor();
      },
      async coverTarget(target: DEntrySelectionInput, caller: AbortSignal) {
        // A cold member may never have appeared in the first page. Only
        // deliberate navigation follows directory cursors to that member.
        let cursor = directory.getCursor() ?? undefined;
        while (
          directory.isWorkspace(target) &&
          !findAccountWorkbenchRoot(
            directory.principal,
            directory.getDirectory(),
            target,
          )
        ) {
          const before = directory.getDirectory();
          const published = await readDelegationDirectory(caller, cursor);
          if (cursor && !published && before === directory.getDirectory())
            await readDelegationDirectory(caller);
          const next = directory.getCursor();
          if (
            !next ||
            (next === cursor &&
              (published || before === directory.getDirectory()))
          )
            return;
          cursor = next;
        }
      },
    }),
    async readDelegationTeam(root, caller) {
      const waiting = AbortSignal.any([signal, caller, businessReads.signal]);
      while (openingThread)
        await waitForAcknowledgement(openingThread, waiting);
      waiting.throwIfAborted();
      const lead = knownRoot(root);
      if (!lead || !sameAccountWorkbenchRoot(lead.target, root))
        throw new DOMException('Team unavailable', 'NotAllowedError');
      const active = AbortSignal.any([
        signal,
        caller,
        lead.signal,
        teamReads.signal,
        businessReads.signal,
        delegationView.signal,
      ]);
      await confirmDelegationRoot(root, active);
      let finish!: () => void;
      const settled = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const observed = new Set([
        ...observedDelegationTasks,
        ...delegationRequests.keys(),
      ]);
      pendingTeamRosters.set(settled, observed);
      const withdrawn = new Set<string>();
      const off = directory.subscribeWithdrawals(
        ({ target }) => withdrawn.add(target.threadId),
        active,
      );
      try {
        const reply = await request(
          'delegation?metrics=1',
          {
            workspaceId: root.workspaceId,
            threadId: root.threadId,
          },
          active,
        );
        assertDelegationSelection(lead, active);
        if (reply.status === 403 || reply.status === 404) {
          invalidateDelegationReads();
          throw new DelegationStatusUnavailable('Team unavailable');
        }
        if (!reply.ok) throw Error('Team unavailable');
        const team = DEntryDelegationTeamSchema.parse(await reply.json());
        const members = [team.lead, ...team.tasks];
        const assertCurrent = () => {
          assertDelegationSelection(lead, active);
          if (
            members.some(
              (member) =>
                member.workspaceId === root.workspaceId &&
                withdrawn.has(member.threadId),
            )
          )
            throw Error('Team membership changed during roster read');
        };
        assertCurrent();
        const tasks = new Set(team.tasks.map(({ id }) => id.toLowerCase()));
        withdrawDelegations([...observed].filter((id) => !tasks.has(id)));
        for (const id of tasks) observedDelegationTasks.add(id);
        // A newly delegated root can reach the team read before the account
        // directory. Read the directory without changing the focused session.
        if (
          members.some(
            (member) =>
              directory.isWorkspace(member) &&
              !directory.isUncoveredSelection(member) &&
              !findAccountWorkbenchRoot(
                directory.principal,
                directory.getDirectory(),
                member,
              ),
          )
        ) {
          await readDelegationDirectory(active).catch(() => {});
          assertCurrent();
        }
        return team;
      } finally {
        off();
        pendingTeamRosters.delete(settled);
        finish();
      }
    },
    onSelectionStarted,
    onSelectionFocused: focusSelection,
    onSelectionRestored(selection, expectedHref) {
      signal.throwIfAborted();
      const root = knownRoot(selection);
      if (!root) return Promise.reject(Error('Session unavailable'));
      // An ordinary user selection may have mounted before its receipt. Keep
      // its original push/replace decision while the plugin is cancelled.
      restoreSelectedAddress(root, expectedHref);
      return focusSelection(root.target);
    },
    onSelectionRetained(selection, expectedHref, previousAuthority) {
      if (signal.aborted || !sameSelection(selection, catalogSelection)) return;
      const root = knownRoot(selection);
      if (!root) return;
      restoreSelectedAddress(
        root,
        expectedHref,
        previousAuthority?.aborted || hostRoot !== root,
      );
      if (previousAuthority?.aborted && pendingAddress?.root === root) {
        hostRoot = undefined;
        invalidateStartupReadRpcs();
      }
      if (
        businessReads.signal.aborted ||
        navigationPeer.controller.signal.aborted
      )
        return;
      if (pendingAddress?.requiresConfirmation) recheckRetainedAddress();
      else publishSelectedAddress();
    },
    subscribeFocusFailure(listener) {
      focusFailures.add(listener);
      return () => focusFailures.delete(listener);
    },
    isHostSelectionCurrent,
    async readTeamAccess(root, caller) {
      const active = AbortSignal.any([caller, teamReads.signal]);
      active.throwIfAborted();
      if (!sameSelection(root, catalogSelection))
        throw Error('Session unavailable');
      while (openingThread) await waitForAcknowledgement(openingThread, active);
      const rootOwner = knownRoot(root);
      if (!rootOwner || !sameAccountWorkbenchRoot(root, rootOwner.target))
        throw new DOMException('Session unavailable', 'NotAllowedError');
      if (catalogFocus || !isHostSelectionCurrent(root))
        await waitForCatalogFocus(syncCatalogSelection(), active);
      active.throwIfAborted();
      if (
        openingThread ||
        !isHostSelectionCurrent(root) ||
        knownRoot(catalogSelection) !== rootOwner
      )
        throw Error('Session unavailable');
      const owned = AbortSignal.any([active, rootOwner.signal]);
      const observedDelegations = delegationView;
      const rpcId = crypto.randomUUID();
      const reply = await request(
        'rpc',
        {
          endpoint: accountTeamAccessEndpoint,
          envelope: JSON.stringify({
            type: 'client-request',
            method: accountTeamAccessEndpoint,
            rpcId,
            payload: { args: { sessionId: root.nativeSessionId } },
          }),
        },
        owned,
      );
      if (reply.status === 403 || reply.status === 404) {
        if (
          observedDelegations === delegationView &&
          knownRoot(catalogSelection) === rootOwner &&
          teamGrantEpochs.delete(rootOwner)
        )
          invalidateDelegationReads();
        throw new DOMException('Team unavailable', 'NotAllowedError');
      }
      if (!reply.ok) throw Error('Team unavailable');
      const wire = await reply.json();
      owned.throwIfAborted();
      if (wire.rpcId !== rpcId || wire.result?.ok !== true)
        throw Error('Team unavailable');
      const access = accountTeamAccessSchema.parse(wire.result.value);
      if (
        observedDelegations === delegationView &&
        knownRoot(catalogSelection) === rootOwner
      ) {
        const previous = teamGrantEpochs.get(rootOwner);
        if (access.epoch) teamGrantEpochs.set(rootOwner, access.epoch);
        else teamGrantEpochs.delete(rootOwner);
        if (previous && previous !== access.epoch) invalidateDelegationReads();
      }
      return access;
    },
    onSelectionCommitted(selection, replace, options) {
      signal.throwIfAborted();
      const root = knownRoot(selection);
      if (!root) return Promise.reject(Error('Session unavailable'));
      const { workspaceId, employeeInstanceId, threadId } = root.target;
      const target = { workspaceId, employeeInstanceId, threadId };
      if (readPendingDraftNavigation()?.operationId === threadId)
        pendingDraftNavigation = undefined;
      initialRestoration = false;
      // A replacement mux must confirm an interrupted selection before it
      // publishes the address. Keep that intent bound to this root and URL.
      pendingAddress = {
        root,
        replace,
        expectedHref: location.href,
        requiresConfirmation: true,
      };
      return focusSelection(target, options);
    },
  };

  function refreshDirectory(caller?: AbortSignal) {
    // The normal mux projection or its reconnect restores current data.
    const peer = navigationPeer.controller.signal;
    const active = caller ? AbortSignal.any([peer, caller]) : peer;
    const refreshed = readDirectory(active);
    return caller ? refreshed : refreshed.catch(() => undefined);
  }

  async function readScheduleCatalog(
    envelope: string,
    caller?: AbortSignal | null,
    onOutcome?: (
      outcome:
        'upstream' | 'deduped-inflight' | 'deduped-cache' | 'local-error',
    ) => void,
  ) {
    const grant = nativeScheduleGrant;
    if (grant?.aborted) {
      onOutcome?.('local-error');
      return new Response(null, { status: 403 });
    }
    const message = dEntryNativeRequestEnvelope.parse(JSON.parse(envelope));
    const manager = markScheduleManagerRead();
    const effectiveArgs = manager
      ? { ...message.payload.args, includeUnopened: true }
      : message.payload.args;
    const effectiveEnvelope = manager
      ? JSON.stringify({
          ...message,
          payload: { args: effectiveArgs },
        })
      : envelope;
    const executeUpstream = async (
      active: AbortSignal,
    ): Promise<SettledStartupRpcResult> => {
      active.throwIfAborted();
      businessReads.signal.throwIfAborted();
      if (grant !== nativeScheduleGrant)
        throw new DOMException('Schedule grant changed', 'AbortError');
      if (scheduleWrites)
        throw new DOMException('Schedule write pending', 'AbortError');
      const revision = ++scheduleRead;
      const current = () =>
        revision === scheduleRead &&
        grant === nativeScheduleGrant &&
        !businessReads.signal.aborted &&
        scheduleView.isCurrent();
      const assertCurrent = () => {
        active.throwIfAborted();
        businessReads.signal.throwIfAborted();
        if (!current())
          throw new DOMException('Schedule read superseded', 'AbortError');
      };
      try {
        assertCurrent();
        if (scheduleDenied()) {
          invalidateScheduleCatalog();
          return {
            kind: 'passthrough',
            status: 403,
            contentType: null,
            bodyText: '',
          };
        }
        const response = await request(
          'rpc',
          {
            endpoint: 'schedule/catalog',
            envelope: effectiveEnvelope,
          },
          active,
        );
        assertCurrent();
        if (!response.ok) {
          invalidateScheduleCatalog();
          const bodyText = await response.text().catch(() => '');
          active.throwIfAborted();
          return {
            kind: 'passthrough',
            status: response.status,
            contentType: response.headers.get('content-type'),
            bodyText,
          };
        }
        const result = await response.json();
        assertCurrent();
        const { scheduleDirectory, ...native } = result;
        if (
          response.status === 200 &&
          isOkServerEnvelope(native, message.rpcId)
        ) {
          // A different RPC key can never replay a catalog against these links.
          clearStartupReadRpcCacheEndpoint('schedule/catalog');
          const records = scheduleView.commit(
            scheduleDirectory,
            result.result.value,
            !!manager,
            scheduleDenied,
          );
          if (!records) throw Error('Schedule catalog and directory mismatch');
          return {
            kind: 'ok-envelope',
            status: 200,
            contentType: 'application/json',
            envelope: { ...native, result: { ok: true, value: records } },
            leaderRpcId: message.rpcId,
            canHitCache: current,
          };
        }
        invalidateScheduleCatalog();
        return {
          kind: 'passthrough',
          status: response.status,
          contentType: 'application/json',
          bodyText: JSON.stringify(native),
          parsedEnvelope:
            native && typeof native === 'object' && !Array.isArray(native)
              ? (native as Record<string, unknown>)
              : undefined,
          leaderRpcId: message.rpcId,
        };
      } catch (error) {
        if (!active.aborted && current()) invalidateScheduleCatalog();
        throw error;
      }
    };
    const canonicalArgs =
      message.method === 'schedule/catalog'
        ? canonicalJson(effectiveArgs)
        : undefined;
    if (canonicalArgs === undefined) {
      const active = AbortSignal.any([
        signal,
        ...(caller ? [caller] : []),
        ...(grant ? [grant] : []),
      ]);
      onOutcome?.('upstream');
      const settled = await executeUpstream(active);
      return buildStartupRpcCallerResponse(settled, message.rpcId);
    }
    const result = await runDedupedStartupReadRpc(
      'schedule/catalog',
      message.rpcId,
      canonicalArgs,
      hostRoot,
      caller,
      manager,
      grant,
      executeUpstream,
      onOutcome,
    );
    return result.response;
  }

  function nameRestoredSession(envelope: string) {
    if (!initialRestoration) return envelope;
    const candidate = dEntryNativeRequestEnvelope.safeParse(
      JSON.parse(envelope),
    );
    if (!candidate.success || candidate.data.method !== 'session/create')
      return envelope;
    const { args } = candidate.data.payload;
    const restored = args.request;
    if (
      !restored ||
      typeof restored !== 'object' ||
      Array.isArray(restored) ||
      'cwd' in restored ||
      'sessionId' in restored
    )
      return envelope;
    const root = findAccountWorkbenchRoot(
      directory.principal,
      directory.getDirectory(),
      bootstrap.initial,
    );
    if (!root) return envelope;
    // rc.2 can ask for a new default blank when browser storage is absent.
    // An admitted account document already has a root, so restore that ID.
    return JSON.stringify({
      ...candidate.data,
      payload: {
        args: {
          ...args,
          request: {
            ...restored,
            workspaceId: root.target.nativeWorkspaceId,
            sessionId: root.target.nativeSessionId,
          },
        },
      },
    });
  }

  const profileTransport: AccountDocumentTransport = {
    transport: {
      fetch(input, init) {
        // RC.4's published journal still asks for page. Route its exact
        // same-address, same-cut request through the current read endpoint.
        const nativePage = input === 'api/session/page';
        const endpoint =
          typeof input === 'string' && input.startsWith('api/')
            ? DEntryPageUnarySchema.safeParse(
                nativePage ? 'session/events' : input.slice(4),
              )
            : undefined;
        if (
          !endpoint?.success ||
          init.method !== 'POST' ||
          typeof init.body !== 'string'
        )
          return Promise.resolve(new Response(null, { status: 403 }));
        const isMutatingRpc = !isDEntryBrowserRead(endpoint.data);
        const finishRpcTiming = timing.onRpcStart(endpoint.data);
        const trackRpc = (
          task: Promise<Response>,
          getOutcome?: () =>
            'upstream' | 'deduped-inflight' | 'deduped-cache' | 'local-error',
        ) =>
          task.then(
            (response) => {
              const mode = getOutcome?.() ?? 'upstream';
              if (response.ok) {
                finishRpcTiming(mode === 'local-error' ? 'upstream' : mode);
              } else {
                finishRpcTiming(
                  mode === 'local-error'
                    ? 'local-error'
                    : mode === 'deduped-inflight'
                      ? 'deduped-error'
                      : 'upstream-error',
                );
              }
              return response;
            },
            (error: unknown) => {
              const mode = getOutcome?.() ?? 'upstream';
              finishRpcTiming(
                mode === 'local-error' ||
                  (mode === 'deduped-inflight' && Boolean(init.signal?.aborted))
                  ? 'local-error'
                  : mode === 'deduped-inflight'
                    ? 'deduped-error'
                    : 'upstream-error',
              );
              throw error;
            },
          );
        if (endpoint.data === 'schedule/catalog') {
          let outcome:
            'upstream' | 'deduped-inflight' | 'deduped-cache' | 'local-error' =
            'local-error';
          return trackRpc(
            readScheduleCatalog(init.body, init.signal, (next) => {
              outcome = next;
            }),
            () => outcome,
          );
        }
        if (endpoint.data === 'session/prompt') {
          const submittedEnvelope = init.body;
          return (async () => {
            const root = knownRoot(catalogSelection);
            const promptAuthority = root && firstPrompt.readAuthority(root);
            const rejected = () => {
              finishRpcTiming('local-error');
              return new Response(null, { status: 409 });
            };
            if (
              !root ||
              root !== hostRoot ||
              !promptAuthority ||
              promptAuthority.aborted
            ) {
              return rejected();
            }
            try {
              const envelope = dEntryNativeRequestEnvelope.parse(
                JSON.parse(submittedEnvelope),
              );
              const prompt = z
                .object({
                  sessionId: z.string(),
                  requestId: z.string().optional(),
                })
                .parse(envelope.payload.args.request);
              if (prompt.sessionId !== root.target.nativeSessionId) {
                return rejected();
              }
              const pendingOpen = openingThread;
              if (pendingOpen) {
                if (
                  !openingTarget?.threadId ||
                  !sameSelection(openingTarget, root.target)
                )
                  return rejected();
                const navigation = currentNavigation.signal;
                const waiting = AbortSignal.any([
                  signal,
                  promptAuthority,
                  root.signal,
                  navigation,
                  ...(init.signal ? [init.signal] : []),
                  AbortSignal.timeout(5_000),
                ]);
                try {
                  await waitForAcknowledgement(pendingOpen, waiting);
                } catch {
                  return rejected();
                }
                // Only finish opening this already-attested root. A newer
                // navigation must never inherit the pending send action.
                if (
                  waiting.aborted ||
                  openingThread ||
                  navigation !== currentNavigation.signal ||
                  root !== hostRoot ||
                  root !== knownRoot(catalogSelection)
                )
                  return rejected();
              }
              const freshDraft = draftViews.get(root);
              const navigation = currentNavigation.signal;
              const freshReady = () =>
                !freshDraft ||
                (!navigation.aborted &&
                  navigation === currentNavigation.signal &&
                  root === hostRoot &&
                  root === knownRoot(catalogSelection) &&
                  (firstPrompt.wasAccepted(root) || freshDraft.ready()));
              if (!freshReady()) return rejected();
              const tracked = firstPrompt.read(root);
              const { requestId } = prompt;
              const selection = draftSelections.get(root.signal);
              const draft =
                selection?.requestId === requestId ? selection : undefined;
              if (draft) draftSelections.delete(root.signal);
              if (
                tracked &&
                !firstPrompt.wasAccepted(root) &&
                ['sending', 'checking'].includes(tracked.phase) &&
                tracked.requestId !== requestId
              ) {
                finishRpcTiming('local-error');
                return Promise.resolve(new Response(null, { status: 409 }));
              }
              const promptTiming =
                requestId && tracked?.requestId === requestId
                  ? timing.onFirstPrompt(root.signal)
                  : undefined;
              const submittedAccount = accountId;
              const historyFollow = navigationPeer.history.get(
                prompt.sessionId,
              );
              if (historyFollow) historyFollow.terminalTurn = undefined;
              const active = AbortSignal.any([
                signal,
                root.signal,
                promptAuthority,
                ...(init.signal ? [init.signal] : []),
              ]);
              const requestRpc = (
                envelope: string,
                caller: AbortSignal,
                promptReceipt?: { taskId?: string },
              ) =>
                request(
                  'rpc',
                  {
                    endpoint: 'session/prompt',
                    envelope,
                    ...(promptTiming?.id && { timingId: promptTiming.id }),
                    ...(promptReceipt && { promptReceipt }),
                    ...(!promptReceipt &&
                      draft?.draftModel && { draftModel: draft.draftModel }),
                    ...(!promptReceipt &&
                      draft?.draftSkills?.length && {
                        draftSkills: draft.draftSkills,
                      }),
                  },
                  caller,
                );
              async function requestPromptReceipt() {
                if (!prompt.requestId)
                  return runMutatingWrite(() =>
                    freshReady()
                      ? requestRpc(submittedEnvelope, active)
                      : Promise.resolve(rejected()),
                  );
                const originalRequestId = prompt.requestId;
                const mountedPromptRoot =
                  tracked?.requestId === originalRequestId ? root : undefined;
                let taskId: string | undefined;
                async function waitForMountedPrompt(
                  root: AccountWorkbenchRoot,
                ) {
                  // Keep the native submission open for this request while the
                  // tracker reconciles its durable receipt or native adoption.
                  type Receipt = NonNullable<
                    ReturnType<typeof firstPrompt.draftReceipt>
                  >;
                  let received!: (receipt: Receipt) => void;
                  const decision = new Promise<Receipt>((resolve) => {
                    received = resolve;
                  });
                  const observe = () => {
                    const receipt = firstPrompt.draftReceipt(
                      root,
                      originalRequestId,
                    );
                    if (receipt) received(receipt);
                  };
                  const stop = firstPrompt.subscribe(observe);
                  try {
                    observe();
                    const receipt = await waitForAcknowledgement(
                      decision,
                      active,
                    );
                    active.throwIfAborted();
                    if (receipt === 'accepted') promptTiming?.mark('admission');
                    return Response.json({
                      type: 'server-response',
                      rpcId: envelope.rpcId,
                      result:
                        receipt === 'accepted'
                          ? { ok: true, value: { accepted: true } }
                          : {
                              ok: false,
                              error: {
                                code:
                                  receipt === 'cancelled'
                                    ? 'gateway/cancelled'
                                    : 'gateway/unavailable',
                                message:
                                  receipt === 'cancelled'
                                    ? 'ENTRY_TASK_CANCELLED'
                                    : 'ENTRY_PROMPT_NOT_ACCEPTED',
                                details: {},
                              },
                            },
                    });
                  } finally {
                    stop();
                  }
                }
                async function finishPrompt(reply: Response) {
                  if (!reply.ok || (!promptTiming && !mountedPromptRoot))
                    return reply;
                  const body = await reply
                    .clone()
                    .json()
                    .catch(() => undefined);
                  active.throwIfAborted();
                  if (
                    body?.type !== 'server-response' ||
                    body.rpcId !== envelope.rpcId
                  )
                    return reply;
                  if (
                    body.result?.ok === true &&
                    body.result.value?.accepted === true
                  )
                    promptTiming?.mark('admission');
                  const error =
                    body.result?.ok === false ? body.result.error : undefined;
                  if (
                    !mountedPromptRoot ||
                    error?.code !== 'gateway/unavailable' ||
                    error.details?.state !== 'uncertain'
                  )
                    return reply;
                  const locator = accountPromptPendingSchema.safeParse({
                    taskId: error.details.taskId,
                    requestId: error.details.requestId,
                  });
                  if (
                    !locator.success ||
                    !locator.data.taskId ||
                    locator.data.requestId !== originalRequestId ||
                    (taskId !== undefined && taskId !== locator.data.taskId)
                  )
                    return reply;
                  void reply.body?.cancel().catch(() => {});
                  return waitForMountedPrompt(mountedPromptRoot);
                }
                function readPending(reply: Response) {
                  return reply.json().then((value: unknown) => {
                    const pending = accountPromptPendingSchema.parse(value);
                    if (
                      pending.requestId !== originalRequestId ||
                      (taskId !== undefined && pending.taskId !== taskId)
                    )
                      throw Error('Prompt receipt mismatch');
                    taskId ??= pending.taskId;
                    promptTiming?.mark('pending');
                  });
                }
                const transient = (reply: Response) =>
                  [502, 503, 504, 524].includes(reply.status);
                try {
                  const reply = await runMutatingWrite(() => {
                    if (!freshReady()) {
                      finishRpcTiming('local-error');
                      return Promise.resolve(
                        Response.json({
                          type: 'server-response',
                          rpcId: envelope.rpcId,
                          result: {
                            ok: false,
                            error: {
                              code: 'gateway/unavailable',
                              message: 'ENTRY_PROMPT_NOT_ACCEPTED',
                              details: {},
                            },
                          },
                        }),
                      );
                    }
                    promptTiming?.mark('submit');
                    return requestRpc(submittedEnvelope, active);
                  });
                  if (reply.status === 202) await readPending(reply);
                  else if (!transient(reply)) return finishPrompt(reply);
                  else void reply.body?.cancel().catch(() => {});
                } catch {
                  active.throwIfAborted();
                  // The write may have committed even if its HTTP response was lost.
                }
                const receiptEnvelope = JSON.stringify({
                  ...envelope,
                  payload: { args: { request: prompt } },
                });
                const discovery = AbortSignal.timeout(18_000);
                // Discovery is bounded until a durable ticket or the mounted
                // first-prompt tracker can own the original request.
                const receiptWait = AbortSignal.any([active, discovery]);
                // A validated 202 already names the durable ticket. The first
                // read can enter the Worker's receipt wait immediately.
                let backoff = taskId === undefined;
                for (;;) {
                  const checking = taskId ? active : receiptWait;
                  let timer: ReturnType<typeof setTimeout> | undefined;
                  try {
                    if (backoff)
                      await waitForAcknowledgement(
                        new Promise<void>((resolve) => {
                          timer = setTimeout(resolve, 1_000);
                        }),
                        checking,
                      );
                    backoff = true;
                    if (submittedAccount !== accountId)
                      throw new DOMException(
                        'Superseded account carrier',
                        'AbortError',
                      );
                    promptTiming?.mark('lookup');
                    const lookupStarted = performance.now();
                    const reply = await requestRpc(receiptEnvelope, checking, {
                      taskId,
                    });
                    if (reply.status === 202) {
                      await readPending(reply);
                      if (performance.now() - lookupStarted >= 1_000)
                        backoff = false;
                    } else if (!transient(reply)) return finishPrompt(reply);
                    else void reply.body?.cancel().catch(() => {});
                  } catch (error) {
                    active.throwIfAborted();
                    if (checking.aborted && discovery.aborted) {
                      if (mountedPromptRoot)
                        return waitForMountedPrompt(mountedPromptRoot);
                      return Response.json({
                        type: 'server-response',
                        rpcId: envelope.rpcId,
                        result: {
                          ok: false,
                          error: {
                            code: 'gateway/unavailable',
                            message:
                              '暂时无法确认本次提交，请稍后在原会话的任务队列核对运行状态。',
                            details: { requestId: originalRequestId },
                          },
                        },
                      });
                    }
                    if (!(error instanceof TypeError)) throw error;
                  } finally {
                    clearTimeout(timer);
                  }
                }
              }
              return trackRpc(
                requestId && tracked?.requestId === requestId
                  ? firstPrompt.dispatch(
                      root,
                      requestId,
                      envelope.rpcId,
                      requestPromptReceipt,
                    )
                  : requestPromptReceipt(),
              );
            } catch {
              finishRpcTiming('local-error');
              return Promise.resolve(new Response(null, { status: 403 }));
            }
          })();
        }
        if (endpoint.data === 'commands/execute' && hostRoot) {
          const freshDraft = draftViews.get(hostRoot);
          if (
            freshDraft &&
            !firstPrompt.wasAccepted(hostRoot) &&
            !freshDraft.ready()
          ) {
            finishRpcTiming('local-error');
            return Promise.resolve(new Response(null, { status: 409 }));
          }
        }
        let envelope = init.body;
        if (nativePage) {
          try {
            const parsed = dEntryNativeRequestEnvelope.parse(
              JSON.parse(envelope),
            );
            if (parsed.method !== 'session/page')
              throw Error('Native history endpoint mismatch');
            envelope = JSON.stringify({ ...parsed, method: 'session/events' });
          } catch {
            finishRpcTiming('local-error');
            return Promise.resolve(new Response(null, { status: 403 }));
          }
        }
        if (endpoint.data === 'session/cancel') {
          try {
            const parsed = dEntryNativeRequestEnvelope.safeParse(
              JSON.parse(envelope),
            );
            if (parsed.success && parsed.data.method === endpoint.data) {
              const args = parsed.data.payload.args;
              const request = z
                .object({ sessionId: z.string() })
                .safeParse(args.request);
              const allriceTurnStart = request.success
                ? readStopBoundary?.(request.data.sessionId)
                : undefined;
              if (
                request.success &&
                request.data.sessionId !== hostRoot?.target.nativeSessionId &&
                (!teamHistoryScope(request.data.sessionId) ||
                  allriceTurnStart === undefined)
              ) {
                finishRpcTiming('local-error');
                return Promise.resolve(new Response(null, { status: 403 }));
              }
              if (allriceTurnStart !== undefined)
                envelope = JSON.stringify({
                  ...parsed.data,
                  payload: { args: { ...args, allriceTurnStart } },
                });
            }
          } catch {
            finishRpcTiming('local-error');
            return Promise.resolve(new Response(null, { status: 403 }));
          }
        }
        const fields = {
          endpoint: endpoint.data,
          envelope:
            endpoint.data === 'session/create'
              ? nameRestoredSession(envelope)
              : envelope,
        };
        if (endpoint.data === 'models/catalog') {
          let outcome:
            'upstream' | 'deduped-inflight' | 'deduped-cache' | 'local-error' =
            'local-error';
          return trackRpc(
            readModelCatalog(fields, init.signal, (next) => {
              outcome = next;
            }),
            () => outcome,
          );
        }
        if (endpoint.data === 'settings/describe') {
          let outcome:
            'upstream' | 'deduped-inflight' | 'deduped-cache' | 'local-error' =
            'local-error';
          return trackRpc(
            readNativeSettings(fields, init.signal, (next) => {
              outcome = next;
            }),
            () => outcome,
          );
        }
        const team = teamHttpScope(fields.endpoint, fields.envelope);
        if (
          !team &&
          (fields.endpoint === 'session/events' ||
            fields.endpoint === 'session/attachment')
        )
          return trackRpc(readAccountHistory(fields, init.signal));
        const dispatch = (caller = init.signal) =>
          request(
            'rpc',
            team ? { ...fields, teamThreadId: team.threadId } : fields,
            team
              ? AbortSignal.any([team.signal, ...(caller ? [caller] : [])])
              : caller,
          );
        if (fields.endpoint === 'skills/list') {
          return trackRpc(
            (async () => {
              let frame: unknown;
              try {
                frame = JSON.parse(fields.envelope);
              } catch {
                return dispatch();
              }
              const sent = dEntryNativeRequestEnvelope.safeParse(frame);
              if (sent.data?.method !== 'skills/list') return dispatch();
              const target = z
                .object({ sessionId: z.string() })
                .safeParse(sent.data.payload.args.request);
              const root = hostRoot;
              const offeredTo =
                root &&
                root.target.nativeSessionId === target.data?.sessionId &&
                !root.signal.aborted &&
                isHostSelectionCurrent(root.target) &&
                awaitingFirstPrompt(root.target.threadId) &&
                !firstPrompt.wasAccepted(root)
                  ? {
                      employeeVersionId: modelScope(root).employeeVersionId,
                      epoch: handoffRevision,
                    }
                  : undefined;
              const reply = await dispatch();
              const catalog = await parseDraftSkillCatalog(
                reply,
                sent.data.rpcId,
              );
              if (!catalog) return reply;
              if (
                root &&
                offeredTo?.employeeVersionId &&
                !signal.aborted &&
                !init.signal?.aborted &&
                offeredTo.epoch === handoffRevision &&
                offeredTo.employeeVersionId ===
                  modelScope(root).employeeVersionId &&
                !firstPrompt.wasAccepted(root)
              ) {
                // The native Session can cache this reply after a switch.
                // Retain its evidence under the original authorized scope.
                draftSkillCatalogs.set(root.target.nativeSessionId, {
                  target: root.target,
                  employeeVersionId: offeredTo.employeeVersionId,
                  choices: catalog.choices,
                  menuNames: new Set(catalog.choices.keys()),
                });
              }
              if (!catalog.hasEvidence) return reply;
              const responseHeaders = new Headers(reply.headers);
              responseHeaders.delete('content-length');
              responseHeaders.delete('content-encoding');
              return Response.json(catalog.frame, {
                status: reply.status,
                headers: responseHeaders,
              });
            })(),
          );
        }
        if (fields.endpoint === 'session/selectModel') {
          const root = hostRoot;
          const employeeVersionId = root && modelScope(root).employeeVersionId;
          const offeredTo =
            root &&
            employeeVersionId &&
            awaitingFirstPrompt(root.target.threadId)
              ? {
                  employeeVersionId,
                  epoch: handoffRevision,
                }
              : undefined;
          let envelope: unknown;
          try {
            envelope = JSON.parse(fields.envelope);
          } catch {
            return trackRpc(
              Promise.resolve(new Response(null, { status: 403 })),
            );
          }
          const sent = dEntryNativeRequestEnvelope.safeParse(envelope).data;
          const target = z
            .object({ sessionId: z.string() })
            .safeParse(sent?.payload.args.request);
          return trackRpc(
            runMutatingWrite(dispatch).then(async (reply) => {
              const revision = Number(
                reply.headers.get(accountModelSelectionRevisionHeader),
              );
              if (
                reply.ok &&
                revision > 0 &&
                root &&
                sent?.method === 'session/selectModel' &&
                target.data?.sessionId === root.target.nativeSessionId
              ) {
                const frame = await reply
                  .clone()
                  .json()
                  .catch(() => undefined);
                const selected = frame?.result?.value?.selected;
                const model = DEntryDraftModelSchema.safeParse({
                  ...selected,
                  ...(typeof selected?.provider === 'string' &&
                    isPlatformModelApiProvider(selected.provider) &&
                    selected.reasoningEffort === undefined && {
                      reasoningEffort: PLATFORM_MODEL_DEFAULT_EFFORT,
                    }),
                  revision,
                });
                if (
                  model.success &&
                  frame?.type === 'server-response' &&
                  frame.rpcId === sent.rpcId &&
                  frame.result?.ok === true &&
                  employeeVersionId === modelScope(root).employeeVersionId
                ) {
                  // A hidden draft can leave the directory when the user switches
                  // views. Keep its valid receipt in the same login and tab.
                  // It can only be read for a confirmed Host selection.
                  if (
                    (knownRoot(root.target) === root && !root.signal.aborted) ||
                    (offeredTo &&
                      !signal.aborted &&
                      !businessReads.signal.aborted &&
                      offeredTo.epoch === handoffRevision)
                  )
                    rememberDraftModel(root, model.data);
                }
              }
              return reply;
            }),
          );
        }
        if (
          fields.endpoint === 'schedule/edit' ||
          fields.endpoint === 'schedule/history'
        ) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(fields.envelope);
          } catch {
            return trackRpc(
              Promise.resolve(new Response(null, { status: 403 })),
            );
          }
          const envelope = dEntryNativeRequestEnvelope.safeParse(parsed);
          const args = envelope.data?.payload.args;
          const target = z
            .object({ id: z.string().min(1) })
            .safeParse(args?.request);
          const schedule = getScheduleDirectory();
          const task = target.success
            ? schedule?.tasks.find(({ id }) => id === target.data.id)
            : undefined;
          const employee =
            task &&
            schedule?.employees.find(({ id }) => id === task.employeeId);
          const denied = () =>
            !employee ||
            scheduleAccess?.isDenied({
              workspaceId: employee.workspaceId,
              employeeInstanceId: employee.id,
            }) === true;
          const grant = nativeScheduleGrant;
          const ownsCatalog = () =>
            grant === nativeScheduleGrant && !grant?.aborted;
          if (grant?.aborted || denied())
            return trackRpc(
              Promise.resolve(new Response(null, { status: 403 })),
            );
          const write = fields.endpoint === 'schedule/edit';
          if (write) {
            scheduleWrites++;
            scheduleRead++;
            invalidateStartupReadRpcEndpoint('schedule/catalog');
          }
          const operation = write
            ? runMutatingWrite(dispatch)
            : dispatch(
                grant && init.signal
                  ? AbortSignal.any([grant, init.signal])
                  : (grant ?? init.signal),
              );
          return trackRpc(
            operation
              .then(async (reply) => {
                if (denied() || (!write && !ownsCatalog()))
                  return new Response(null, { status: 403 });
                if (!reply.ok && ownsCatalog()) invalidateScheduleCatalog();
                else if (reply.ok && write && ownsCatalog()) {
                  const result = z
                    .object({ result: z.object({ ok: z.boolean() }) })
                    .parse(await reply.clone().json());
                  if (denied() || init.signal?.aborted)
                    return new Response(null, { status: 403 });
                  if (result.result.ok && ownsCatalog())
                    invalidateScheduleCatalog(true);
                }
                return reply;
              })
              .catch((error: unknown) => {
                if (!init.signal?.aborted && ownsCatalog())
                  invalidateScheduleCatalog();
                throw error;
              })
              .finally(() => {
                if (write) scheduleWrites--;
              }),
          );
        }
        return trackRpc(
          isMutatingRpc ? runMutatingWrite(dispatch) : dispatch(),
        );
      },
      createWebSocket(input) {
        signal.throwIfAborted();
        const expected = new URL('api/remote.mux', document.baseURI);
        expected.protocol = expected.protocol === 'https:' ? 'wss:' : 'ws:';
        if (
          new URL(input).href !== expected.href ||
          (socket && socket.readyState !== WebSocket.CLOSED)
        )
          throw Error('Account connection unavailable');
        if (needsRenewal) {
          void renewAccount();
          throw Error('Account carrier is renewing');
        }
        const connectingAccount = accountId;
        const url = new URL('/api/v1/d-entry/account-mux', location.origin);
        url.protocol = expected.protocol;
        url.search = new URLSearchParams({
          accountId: connectingAccount,
          organizationId,
          workspaceId,
          // The legacy key requests the ordinary navigation peer ticket.
          brandMedia: '1',
          // The deployed gateway uses this wire option to attest Host generation.
          displaySnapshots: '1',
        }).toString();
        type RecoverableStream = {
          address: string;
          sessionId?: string;
          open: string;
          journal?: true;
          measure?: ReturnType<typeof followAccountActionTiming>;
          started?: number;
          firstFrameMs?: number;
          refs?: Promise<(string | undefined)[]>;
          root?: AccountWorkbenchRoot;
          threadId?: string;
          leadThreadId?: string;
          teamSignal?: AbortSignal;
          opened: boolean;
          reopen?: true;
        };
        const recoverableStreams = new Map<string, RecoverableStream>();
        let managedSeats = false;
        const socketTraceId = crypto.randomUUID();
        function traceFollow(
          streamId: string,
          stream: RecoverableStream,
          phase: 'first-frame' | 'closed' | 'retry',
          cause?: string,
          closeCode?: number,
        ) {
          if (!stream.sessionId || stream.started === undefined) return;
          const ticket = peer.connectionId ?? socketTraceId;
          const elapsedMs = Math.round(performance.now() - stream.started);
          const firstFrameMs = stream.firstFrameMs;
          stream.refs ??= Promise.all([
            accountTraceRef(ticket),
            accountTraceRef(JSON.stringify([ticket, streamId])),
            accountTraceRef(stream.sessionId),
            accountTraceRef(stream.threadId),
            accountTraceRef(stream.leadThreadId),
          ]);
          void stream.refs
            .then(([connectionRef, streamRef, sessionRef, rootRef, leadRef]) =>
              console.debug('[d-entry] account history follow', {
                phase,
                connectionRef,
                streamRef,
                sessionRef,
                rootRef,
                leadRef,
                firstFrameMs,
                elapsedMs,
                cause,
                closeCode,
              }),
            )
            .catch(() => {});
        }
        const frameHeader = z.object({
          type: z.string(),
          streamId: z.string().min(1).max(256),
        });
        const seats = createAccountMuxSeats(
          (data) => WebSocket.prototype.send.call(connecting, data),
          notifyMuxBudget,
        );
        class AccountSocket extends WebSocket {
          override send(data: Parameters<WebSocket['send']>[0]) {
            if (typeof data !== 'string') return super.send(data);
            let decoded: unknown;
            try {
              decoded = JSON.parse(data);
            } catch {
              return super.send(data);
            }
            const header = frameHeader.safeParse(decoded);
            if (!header.success) return super.send(data);
            const { type, streamId } = header.data;
            if (type !== 'open') {
              if (type === 'cancel') {
                const follow = recoverableStreams.get(streamId);
                if (follow) {
                  traceFollow(streamId, follow, 'closed', 'client-cancel');
                  if (follow.sessionId)
                    dropHistoryFollow(peer, follow.sessionId, streamId);
                }
                recoverableStreams.delete(streamId);
              }
              return seats.forward(streamId, type, data);
            }
            let sessionId: string | undefined;
            const frame = streamOpen.safeParse(decoded);
            if (frame.success) {
              sessionId = historySessionId(frame.data);
              const { request } = frame.data.payload.args;
              const team = sessionId && teamHistoryScope(sessionId);
              const root = directory
                .getDirectory()
                ?.roots.find(
                  (current) => current.target.nativeSessionId === sessionId,
                );
              if (team)
                data = JSON.stringify({
                  ...frame.data,
                  payload: {
                    ...frame.data.payload,
                    teamThreadId: team.threadId,
                  },
                });
              if (
                request &&
                typeof request === 'object' &&
                'address' in request &&
                request.address
              )
                recoverableStreams.set(streamId, {
                  address: JSON.stringify(request.address),
                  sessionId,
                  started: performance.now(),
                  threadId: root?.target.threadId,
                  root,
                  leadThreadId: team ? team.threadId : undefined,
                  teamSignal: team ? team.signal : undefined,
                  open: data,
                  journal: true,
                  measure:
                    sessionId && peer.connectionId
                      ? followAccountActionTiming(
                          sessionId,
                          peer.connectionId,
                          streamId,
                        )
                      : undefined,
                  opened: false,
                });
            } else {
              const projection = projectionStream.safeParse(decoded);
              if (projection.success)
                recoverableStreams.set(streamId, {
                  address: projection.data.endpoint,
                  open: data,
                  opened: false,
                });
            }
            return seats.open(streamId, sessionId, data);
          }
        }
        timing.onWsCreate();
        const connecting = new AccountSocket(url);
        connecting.addEventListener('open', () => timing.onWsOpen(), {
          once: true,
        });
        const replacement = socket !== undefined;
        if (replacement) {
          navigationPeer.controller.abort();
          clearHistoryCache();
          invalidateScheduleCatalog();
          navigationPeer = createNavigationPeer();
        }
        const peer = navigationPeer;
        socket = connecting;
        let publishedDraft:
          | {
              root: AccountWorkbenchRoot;
              workspace: AccountNativeDraftCatalog['workspace'];
              streams: string[];
            }
          | undefined;
        publishNativeDraft = (root, draft, current) => {
          if (
            signal.aborted ||
            socket !== connecting ||
            connecting.readyState !== WebSocket.OPEN ||
            peer.controller.signal.aborted
          )
            return;
          const { workspace, hasSession } = current;
          const { sessionId } = draft.session;
          // Keep any other members already delivered by the native stream.
          // A newer native projection always wins over the creation receipt.
          const member = workspace?.sessionIds.includes(sessionId);
          if (
            workspace &&
            !member &&
            Date.parse(workspace.updatedAt) >
              Date.parse(draft.workspace.updatedAt)
          )
            return;
          function feed(
            address: '$events' | 'workspace/follow',
            value: object,
          ) {
            for (const [streamId, stream] of recoverableStreams) {
              if (stream.address !== address || !stream.opened) continue;
              connecting.dispatchEvent(
                new MessageEvent('message', {
                  data: JSON.stringify({ type: 'item', streamId, value }),
                }),
              );
            }
          }
          const workspaceStreams = [...recoverableStreams].flatMap(
            ([id, stream]) =>
              stream.address === 'workspace/follow' && stream.opened
                ? [JSON.stringify(id)]
                : [],
          );
          if (!member)
            feed('workspace/follow', {
              type: 'upsert',
              workspace: {
                ...draft.workspace,
                sessionIds: [sessionId, ...(workspace?.sessionIds ?? [])],
              },
            });
          if (!hasSession)
            feed('$events', {
              type: 'emit',
              event: 'api-session/added',
              args: [draft.session],
            });
          publishedDraft = {
            root,
            workspace: draft.workspace,
            streams: workspaceStreams,
          };
        };
        stopOpeningHistory = (root) => {
          if (
            signal.aborted ||
            socket !== connecting ||
            connecting.readyState !== WebSocket.OPEN ||
            peer.controller.signal.aborted ||
            root !== hostRoot ||
            !isHostSelectionCurrent(root.target) ||
            !sameSelection(root.target, bootstrap.initial)
          )
            return false;
          for (const [streamId, follow] of recoverableStreams) {
            if (
              follow.root !== root ||
              !follow.journal ||
              follow.teamSignal ||
              follow.opened
            )
              continue;
            connecting.send(JSON.stringify({ type: 'cancel', streamId }));
            // Terminate the rc.2 consumer as well as the Worker stream. A
            // late frame on this ID cannot settle the next native retain.
            connecting.dispatchEvent(
              new MessageEvent('message', {
                data: JSON.stringify({
                  type: 'error',
                  streamId,
                  error: {
                    code: 'gateway/unavailable',
                    message: 'Session history opening timed out',
                    details: {},
                  },
                }),
              }),
            );
            return true;
          }
          return false;
        };
        muxSeats = seats;
        notifyMuxBudget();
        connecting.addEventListener('message', (event) => {
          if (typeof event.data !== 'string') return;
          if (!event.data.startsWith(accountFramePrefix)) {
            if (
              signal.aborted ||
              socket !== connecting ||
              peer.controller.signal.aborted
            )
              return;
            const header = event.data.slice(0, 128);
            if (publishedDraft) {
              const publishedRoot = publishedDraft.root;
              if (
                !hostRoot ||
                hostRoot.signal.aborted ||
                publishedRoot.signal.aborted ||
                (hostRoot !== publishedRoot &&
                  !sameAccountWorkbenchRoot(
                    publishedRoot.target,
                    hostRoot.target,
                  ))
              )
                publishedDraft = undefined;
              else publishedDraft.root = hostRoot;
            }
            const reconcileWorkspace = publishedDraft?.streams.some((stream) =>
              header.includes(stream),
            );
            if (
              reconcileWorkspace &&
              publishedDraft &&
              !isHostSelectionCurrent(publishedDraft.root.target)
            )
              publishedDraft = undefined;
            if (
              reconcileWorkspace ||
              header.includes(accountMuxSeatStream) ||
              seats.needsReceipt(event.data) ||
              (peer.history.size > 0 &&
                (event.data.includes('"turn/start"') ||
                  event.data.includes('"turn/end"')))
            ) {
              let frame;
              try {
                frame = parseRemoteStreamServerMessage(event.data);
                // DSH skips a valid item on an unallocated stream. An older
                // browser can keep its native connection open during rollout.
                if (frame.streamId === accountMuxSeatStream) {
                  event.stopImmediatePropagation();
                  if (frame.type !== 'item') return;
                  const control = muxSeatControl.safeParse(frame.value);
                  if (control.success) {
                    if (control.data.type === 'mux-seats') {
                      managedSeats = true;
                      seats.admit();
                    } else {
                      const { streamId } = control.data;
                      seats.release(streamId);
                      const retry = recoverableStreams.get(streamId);
                      if (retry?.reopen && retry.teamSignal?.aborted) {
                        traceFollow(
                          streamId,
                          retry,
                          'closed',
                          'authority-ended',
                        );
                        recoverableStreams.delete(streamId);
                        connecting.dispatchEvent(
                          new MessageEvent('message', {
                            data: JSON.stringify({ type: 'end', streamId }),
                          }),
                        );
                      } else if (
                        retry?.reopen &&
                        connecting.readyState === WebSocket.OPEN
                      ) {
                        delete retry.reopen;
                        seats.open(streamId, retry.sessionId, retry.open);
                      }
                    }
                  }
                  return;
                }
                if (
                  publishedDraft &&
                  frame.type === 'item' &&
                  recoverableStreams.get(frame.streamId)?.address ===
                    'workspace/follow'
                ) {
                  const update = draftWorkspaceUpdate.safeParse(
                    frame.value,
                  ).data;
                  const { root, workspace } = publishedDraft;
                  const { nativeSessionId } = root.target;
                  if (
                    (update?.type === 'archived' &&
                      update.archivedSessionIds.includes(nativeSessionId)) ||
                    (update?.type === 'remove' &&
                      update.workspaceId === workspace.workspaceId)
                  )
                    publishedDraft = undefined;
                  if (
                    update?.type === 'upsert' &&
                    update.workspace.workspaceId === workspace.workspaceId
                  ) {
                    const stamp = Date.parse(update.workspace.updatedAt);
                    const publishedAt = Date.parse(workspace.updatedAt);
                    if (stamp > publishedAt) publishedDraft = undefined;
                    // The Guest timestamp predates the Worker projection. A
                    // frame queued before select can carry this same workspace
                    // snapshot with its new root filtered out.
                    if (
                      stamp === publishedAt &&
                      !update.workspace.sessionIds.includes(nativeSessionId)
                    ) {
                      event.stopImmediatePropagation();
                      connecting.dispatchEvent(
                        new MessageEvent('message', {
                          data: JSON.stringify({
                            ...frame,
                            value: {
                              ...update,
                              workspace: {
                                ...update.workspace,
                                sessionIds: [
                                  nativeSessionId,
                                  ...update.workspace.sessionIds,
                                ],
                              },
                            },
                          }),
                        }),
                      );
                      return;
                    }
                  }
                }
                seats.observe(frame.streamId, frame.type);
              } catch {
                // DSH still owns carrier protocol failures.
              }
              const follow = frame && recoverableStreams.get(frame.streamId);
              if (follow && frame) {
                if (frame.type === 'item') {
                  if (!follow.opened) {
                    follow.measure?.('followFirstFrame');
                    if (follow.started !== undefined) {
                      follow.firstFrameMs = Math.round(
                        performance.now() - follow.started,
                      );
                      traceFollow(frame.streamId, follow, 'first-frame');
                    }
                    if (
                      follow.sessionId &&
                      follow.root &&
                      !follow.root.signal.aborted &&
                      !follow.leadThreadId
                    ) {
                      const opened = followSnapshot.safeParse(frame.value);
                      if (
                        opened.success &&
                        opened.data.header.id === follow.sessionId
                      ) {
                        let terminalTurn: number | undefined;
                        for (
                          let i = opened.data.records.length - 1;
                          i >= 0;
                          i--
                        ) {
                          const boundary = readFollowTurn(
                            opened.data.records[i],
                          );
                          if (!boundary) continue;
                          if (boundary.type === 'turn/end')
                            terminalTurn = boundary.data.turn;
                          break;
                        }
                        dropHistoryFollow(peer, follow.sessionId);
                        peer.history.set(follow.sessionId, {
                          streamId: frame.streamId,
                          authGen: ++historyFollowGen,
                          root: follow.root,
                          cut: opened.data.cursor,
                          terminalTurn,
                        });
                      }
                    }
                  } else if (follow.sessionId) {
                    const proof = peer.history.get(follow.sessionId);
                    if (proof?.streamId === frame.streamId) {
                      const boundary = readFollowTurn(frame.value);
                      if (boundary) {
                        proof.terminalTurn =
                          boundary.type === 'turn/end'
                            ? boundary.data.turn
                            : undefined;
                        historyCache.removeWhere(
                          ({ nativeSessionId }) =>
                            nativeSessionId === follow.sessionId,
                        );
                      }
                    }
                  }
                  follow.opened = true;
                } else {
                  if (follow.sessionId)
                    dropHistoryFollow(peer, follow.sessionId, frame.streamId);
                  if (
                    frame.type === 'error' &&
                    frame.error.code === 'gateway/unavailable' &&
                    frame.error.message === 'ENTRY_ACTION_UNAVAILABLE' &&
                    'stage' in frame.error.details &&
                    (frame.error.details.stage ===
                      'publication-read-unavailable' ||
                      (follow.journal &&
                        [
                          'follow-claim-timeout',
                          'follow-pin-expired',
                          'follow-host-busy',
                        ].includes(String(frame.error.details.stage)))) &&
                    !follow.teamSignal?.aborted &&
                    takeFollowRetry(follow.address)
                  ) {
                    event.stopImmediatePropagation();
                    follow.measure?.('followRetry');
                    traceFollow(
                      frame.streamId,
                      follow,
                      'retry',
                      String(frame.error.details.stage),
                    );
                    // A live journal repairs its cursor. Shared projections
                    // must keep their DSH consumer, including after baseline.
                    if (follow.journal && follow.opened) {
                      recoverableStreams.delete(frame.streamId);
                      connecting.dispatchEvent(
                        new MessageEvent('message', {
                          data: JSON.stringify({
                            type: 'end',
                            streamId: frame.streamId,
                          }),
                        }),
                      );
                    } else if (managedSeats) {
                      follow.reopen = true;
                    } else {
                      recoverableStreams.delete(frame.streamId);
                      connecting.close(4000, 'follow reconnect');
                    }
                    return;
                  }
                  traceFollow(
                    frame.streamId,
                    follow,
                    'closed',
                    frame.type === 'end' ? 'remote-end' : frame.error.code,
                  );
                  recoverableStreams.delete(frame.streamId);
                }
              }
            }
            handleNativeMuxInvalidationFrame(event.data);
            return;
          }
          event.stopImmediatePropagation();
          if (
            signal.aborted ||
            socket !== connecting ||
            peer.controller.signal.aborted
          )
            return;
          try {
            const frame = accountFrameSchema.parse(
              JSON.parse(event.data.slice(accountFramePrefix.length)),
            );
            // Hosts can signal authority withdrawal without the reason.
            if (frame.type === 'revoked') return retireFrozenLogin(false);
            const ticket = frame.brandMediaConnectionId;
            if (!ticket || (peer.connectionId && peer.connectionId !== ticket))
              throw Error('Account connection unavailable');
            if (
              peer.connectionId &&
              frame.hostGeneration !== peer.hostGeneration
            )
              throw Error('Account Host generation changed');
            if (
              lastHostGeneration &&
              frame.hostGeneration !== lastHostGeneration
            ) {
              replaceNativeDocument();
              return;
            }
            lastHostGeneration ??= frame.hostGeneration;
            peer.hostGeneration = frame.hostGeneration;
            // The directory can trail a newer HTTP projection. Its validated
            // scope still attests to the ticket for this exact physical mux.
            publishDirectory(frame.directory);
            if (
              signal.aborted ||
              peer.controller.signal.aborted ||
              socket !== connecting
            )
              return;
            if (!peer.connectionId) {
              peer.connectionId = ticket;
              peer.admit();
              timing.onWsAdmit();
              if (replacement) finishReconnect();
            }
          } catch {
            cancel('denied');
          }
        });
        closed = new Promise<void>((resolve) => {
          connecting.addEventListener(
            'close',
            (event) => {
              const cause =
                event.code === 4401
                  ? 'sign-in-required'
                  : event.code === 4403
                    ? 'authority-ended'
                    : event.code === 1012
                      ? 'host-restart'
                      : signal.aborted
                        ? 'document-closed'
                        : 'socket-closed';
              for (const [streamId, follow] of recoverableStreams)
                traceFollow(streamId, follow, 'closed', cause, event.code);
              recoverableStreams.clear();
              peer.history.clear();
              if (socket === connecting) {
                // Capture the active gesture before aborting its transport.
                const draft =
                  event.code === 1012
                    ? readPendingDraftNavigation()
                    : undefined;
                stopOpeningHistory = undefined;
                publishNativeDraft = undefined;
                muxSeats = undefined;
                clearHistoryCache();
                notifyMuxBudget();
                peer.controller.abort();
                if (connectingAccount === accountId) {
                  if (event.code === accountDisabledSocketCode)
                    retireFrozenLogin(event.reason === loginSessionId);
                  else if (event.code === 4401)
                    retireFrozenLogin(false, 'sign-in');
                  else if (event.code === 4403) retireFrozenLogin(false);
                  else void revalidate(event.code === 1012, draft);
                }
              }
              resolve();
            },
            { once: true },
          );
        });
        return connecting;
      },
      async loadBundle(reference) {
        signal.throwIfAborted();
        const entry = profileBundleReference(profile.graph, reference);
        if (!entry) throw Error('Native bundle was not published');
        const sealed = findPublicProfileBundle(assets, entry);
        const bundleTiming = timing.onBundleStart(Boolean(sealed));
        const bytes = sealed
          ? await downloadProfileResource(
              sealed.url,
              signal,
              sealedProfileBundleFetch,
              profileDownloadLimits,
              (body) => new Response(body).arrayBuffer(),
            ).then((bytes) =>
              sealed.assemble ? sealed.assemble(bytes) : bytes,
            )
          : await request('bundle', { reference, revision: entry.rev }).then(
              (reply) => {
                if (!reply.ok) throw Error('Native bundle unavailable');
                return reply.arrayBuffer();
              },
            );
        bundleTiming.onDownloadEnd();
        signal.throwIfAborted();
        const script = document.createElement('script');
        script.textContent = new TextDecoder('utf-8', { fatal: true }).decode(
          bytes,
        );
        let failed = false;
        const check = (event: ErrorEvent) => {
          if (event.isTrusted && document.currentScript === script)
            failed = true;
        };
        window.addEventListener('error', check);
        try {
          appendAccountBundle(script, signal, viewerId);
          if (failed) throw Error('Native bundle execution failed');
        } finally {
          bundleTiming.onExecEnd();
          script.remove();
          window.removeEventListener('error', check);
        }
      },
    },
    uploadAttachment(path, init) {
      const [target, query, ...extra] = path.split('?');
      if (
        target !== accountAttachmentUploadPath ||
        !query ||
        extra.length ||
        init.method !== 'POST' ||
        !(init.body instanceof Blob)
      )
        return Promise.resolve(new Response(null, { status: 403 }));
      const params = new URLSearchParams(query);
      params.append('accountId', accountId);
      const active = init.signal
        ? AbortSignal.any([signal, init.signal])
        : signal;
      return runMutatingWrite(() =>
        fetch(controls + 'attachment?' + params.toString(), {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          headers: { ...headers, 'content-type': accountAttachmentBinary },
          body: init.body,
          signal: active,
        }).then((reply) => acceptAccountReply(reply, active)),
      );
    },
    bootstrap(active) {
      active.throwIfAborted();
      timing.onBootstrap();
      return Promise.resolve(profile.injections);
    },
    cancel,
    async close() {
      cancel();
      await Promise.all([closed, waitForPreparedBlankCleanup()]);
    },
  };

  function retire() {
    authLifetime.abort();
    cancel();
    if (accountRevocation) return;
    void fetch(controls + 'retire', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      keepalive: true,
      headers,
      body: JSON.stringify({ accountId, workspaceId }),
    }).catch(() => {
      // The worker also expires disconnected documents without an explicit receipt.
    });
  }
  directory.subscribeDirectory(withdrawBlankReservations);
  signal.addEventListener('abort', withdrawBlankReservations, { once: true });
  prepareActiveBlank(catalogSelection);
  return {
    workbench,
    profileTransport,
    retire,
    accountRevocation: () => accountRevocation,
    async draftCleanup() {
      await waitForPreparedBlankCleanup();
      for (;;) {
        const pending = retiringDrafts;
        const settled = await pending;
        if (pending !== retiringDrafts) continue;
        if (settled !== false) return true;
        const retried = (await retryDraftCleanup?.()) ?? true;
        if (pending === retiringDrafts) return retried;
      }
    },
  };
}
