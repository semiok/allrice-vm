import type { createProductionAccountSearchAuthority } from './account-search-authority.js';
import { DataAccessError } from '@allrice/database';
import { EgressError, type ManagedHostService } from '@allrice/egress-gateway';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
  type LinkedAbortSignal,
  sameVmBinding,
  type PersonVmBinding,
} from '@allrice/person-vm';
import type { NativePromptOccurrence } from '../../native-web/prompt-observation.js';
import type { ProductionNativeModelExecution } from '../production-sources.js';
import {
  createHostSearch,
  logSearchFailure,
  readGuestSearch,
  webSearchPath,
  webSearchRoute,
  webSearchTimeoutMs,
} from '../production-web-search.js';
import type { NativeWebOwner } from '../../native-web/owner.js';
import type {
  NativeModelSelection,
  PromptOwner,
  RunInTurn,
  SelectedPrompt,
} from './types.js';

type TurnHost = Parameters<ProductionNativeModelExecution['attach']>[0];
type TurnInput = Parameters<ProductionNativeModelExecution['attach']>[1];

export function createTurnSearchServices(
  input: Pick<TurnInput, 'scoped'>,
  host: Pick<TurnHost, 'vm' | 'admission'>,
  dependencies: {
    webSearch: TurnInput['webSearch'];
    authorizeAccountSearch:
      ReturnType<typeof createProductionAccountSearchAuthority> | undefined;
    run: RunInTurn;
    selected: ReadonlyMap<string, SelectedPrompt>;
    live: AbortSignal;
    resolveLiveSession(
      scope: NativeModelSelection,
      sessionId: string,
      signal: AbortSignal,
      requireRunning: boolean,
    ): Promise<{
      profile: { owner: NativeWebOwner; revoked: AbortSignal };
      resource: { rootNativeSessionId: string };
    }>;
    findPromptContributors(
      adapterId: string,
      root: string,
      binding: PersonVmBinding,
      prompts: readonly NativePromptOccurrence[],
      signal: AbortSignal,
    ): Promise<{
      first: PromptOwner;
      contributors: PromptOwner[];
    } | null>;
  },
): ManagedHostService[] {
  const {
    webSearch,
    authorizeAccountSearch,
    run,
    selected,
    live,
    resolveLiveSession,
    findPromptContributors,
  } = dependencies;
  if (!webSearch) return [];
  const { provider, bind } = webSearch;
  const dispatchSearch = createHostSearch({
    provider,
    vm: host.vm,
    admission: host.admission,
    requestsPerPersonPerMinute: 10,
  });
  return [
    {
      id: webSearchRoute,
      path: webSearchPath,
      method: 'POST',
      timeoutMs: webSearchTimeoutMs,
      admissionOwner: 'service',
      async resolve(request, binding, signal, assertNoCapability) {
        if (!authorizeAccountSearch && input.scoped?.applies(binding))
          throw new EgressError('DENIED');
        return run(signal, async (active) => {
          const wanted = await withLinkedAbortSignal(
            [active],
            (reading) => readGuestSearch(request, reading),
            { timeoutMs: 5_000 },
          );
          if (!assertNoCapability) throw new EgressError('DENIED');
          assertNoCapability(wanted.query);
          if (authorizeAccountSearch) {
            const started = performance.now();
            const reportInit = (error: unknown, aborted: boolean) => {
              if (provider.codex)
                logSearchFailure(
                  {
                    stage: 'authority_init',
                    error,
                    aborted,
                  },
                  started,
                );
            };
            const transfer = createLinkedAbortSignal([live, signal]);
            const authority = await authorizeAccountSearch(
              binding,
              wanted,
              transfer.signal,
            ).catch((error: unknown) => {
              reportInit(error, active.aborted);
              transfer.dispose();
              throw error;
            });
            const closeProof = async () => {
              try {
                await authority.closeProof();
              } finally {
                transfer.dispose();
              }
            };
            try {
              bind(authority.context, binding, signal, authority.assertCurrent);
              return {
                context: authority.context,
                close: closeProof,
                onAuthorizationFailure: (
                  error: unknown,
                  current: AbortSignal,
                ) =>
                  reportInit(
                    error,
                    current.aborted || authority.signal.aborted,
                  ),
                dispatch: (response, caller) =>
                  dispatchSearch(
                    { ...authority, closeProof },
                    wanted,
                    response,
                    caller,
                  ),
              };
            } catch (error) {
              reportInit(error, active.aborted || authority.signal.aborted);
              await closeProof();
              throw error;
            }
          }
          const checked = new Set<string>();
          for (const { scope: probe, observation } of selected.values()) {
            if (
              probe.adapterId !== wanted.adapterId ||
              probe.revoked.aborted ||
              !observation.inserted() ||
              !sameVmBinding(probe.binding, binding) ||
              checked.has(probe.authorityKey)
            )
              continue;
            checked.add(probe.authorityKey);
            const fact = await resolveLiveSession(
              probe,
              wanted.sessionId,
              active,
              true,
            ).catch((error: unknown) => {
              if (
                probe.revoked.aborted ||
                (error instanceof DataAccessError &&
                  (error.code === 'not_found' ||
                    error.code === 'authorization_denied'))
              )
                return null;
              throw error;
            });
            if (
              !fact ||
              fact.profile.owner.modelAdapterId !== wanted.adapterId ||
              fact.resource.rootNativeSessionId !== probe.root
            )
              continue;
            const { owner } = fact.profile;
            const transfer = createLinkedAbortSignal([live, signal]);
            const watch = await owner
              .observeNativeSearchCallFor(
                probe.context,
                wanted,
                transfer.signal,
              )
              .catch((error: unknown) => {
                transfer.dispose();
                throw error;
              });
            let searchLifetime: LinkedAbortSignal | undefined;
            const closeProof = async () => {
              try {
                await watch.close();
              } finally {
                searchLifetime?.dispose();
                transfer.dispose();
              }
            };
            try {
              const { claims, rootSessionId } = watch.proof;
              if (
                rootSessionId !== probe.root ||
                claims.some(
                  (claim) =>
                    claim.sessionId !== rootSessionId ||
                    claim.parentSessionId !== undefined,
                )
              )
                throw new EgressError('DENIED');
              const proven = await findPromptContributors(
                wanted.adapterId,
                rootSessionId,
                binding,
                claims,
                active,
              );
              if (!proven) throw new EgressError('DENIED');
              const { first, contributors } = proven;
              const context = structuredClone(first.context);
              searchLifetime = createLinkedAbortSignal([
                live,
                watch.signal,
                fact.profile.revoked,
                ...contributors.map((member) => member.revoked),
              ]);
              const revoked = searchLifetime.signal;
              async function assertCurrent(caller: AbortSignal) {
                using checking = createLinkedAbortSignal([caller, revoked]);
                const current = checking.signal;
                current.throwIfAborted();
                await Promise.all(
                  contributors.map(async (member, index) => {
                    await member.assertClaimed(current, claims[index]!);
                    await member.assertCurrent(current);
                  }),
                );
                current.throwIfAborted();
              }
              bind(context, binding, signal, assertCurrent);
              return {
                context,
                close: closeProof,
                dispatch: (response, caller) =>
                  dispatchSearch(
                    {
                      context,
                      binding,
                      signal: revoked,
                      assertCurrent,
                      closeProof,
                    },
                    wanted,
                    response,
                    caller,
                  ),
              };
            } catch (error) {
              await closeProof();
              throw error;
            }
          }
          throw new EgressError('DENIED');
        });
      },
    },
  ];
}
