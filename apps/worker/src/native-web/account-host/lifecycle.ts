import { addAbortListener } from 'node:events';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { accountModelAdapterForGuest } from '../account-model-selection.js';
import { accountModelSyncCapability } from '../account-capabilities/model-wire.js';
import { setTimeout as delay } from 'node:timers/promises';
import {
  isNativeContinuationRequest,
  UuidSchema,
  sameDEntryAccountHost,
  sameDEntryAccountVm,
  type DEntryAccountHostKey,
  type DEntryAccountHostStop,
} from '@allrice/contracts';
import {
  dEntryRuntimeArtifactFromVerifiedGuest,
  getDatabase,
  hasUnsettledDEntryRootEffects,
  readCurrentPersonVmWakeRoster,
  withDatabaseShortReadProjection,
  readDEntryEmployeeSessionOrigin,
} from '@allrice/database';
import { accountRootModelRoutingProof } from '@allrice/model-gateway';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
  PersonVmAccountAttestationFailed,
  PersonVmError,
  PostgresPersonVmStore,
  type PersonVmManagedJob,
} from '@allrice/person-vm';
import { z } from 'zod';
import {
  readReleasedGuestProfile,
  readWorkerEmployeeWebSeal,
} from '../../d-entry/released-profile.js';
import type { ProductionAccountModelOwner } from '../../person-vm/production-account-model.js';
import { awaitAccountVmShortRead } from '../../person-vm/model-authorization/authority-read.js';
import type { StageAAccountControlPort } from '../account-runtime.js';
import type { DEntryAccountHostProcessPort } from '../account-host-supervisor.js';
import { accountControlDiagnostic } from '../startup-diagnostic.js';
import { readAccountRecoveryPrompt } from '../production-account-recovery.js';
import { nativeWebLaunchOnGuest, prepareNativeWebLaunch } from '../launch.js';
import {
  NativeAccountWriteCarrierRetired,
  openNativeWebOwner,
  type NativeWebOwner,
} from '../owner.js';
import {
  accountStageTurnPreparation,
  accountTurnPreparationCapability,
  accountTurnPreparationV2,
  accountTurnPreparationWire,
} from '../account-capabilities/turn-context-wire.js';
import { accountGuestProviderProof } from '../account-terminal-provider.js';
import {
  accountEmployeeToolPromptProof,
  accountScienceProxyProof,
  accountWebSearchProof,
} from '../account-employee-tool-guard.js';
import { waitForPromptFact } from '../prompt-observation.js';
import type { AccountHostInbox } from './inbox.js';
import type { AccountHostNative } from './native.js';
import { currentOrigin } from './sessions.js';
import { pushAccountTurnPreparation } from './turn-context.js';
import {
  noteAccountTeamHistoryRevoked,
  noteAccountTeamReturnVerified,
} from './team-lease.js';
import {
  address,
  denied,
  unavailable,
  type AccountHostInput,
  type AccountHostUploads,
  type Entry,
} from './state.js';

const home = '/var/lib/allrice/host-private/dsh';
const { proof: turnPreparationProof, staged: turnPreparationStaged } =
  accountTurnPreparationWire(z);

class AccountGuestIdentityMismatch extends PersonVmError {
  constructor() {
    super('AUTHORIZATION_DENIED');
  }
}
class AccountGuestProviderRetired extends PersonVmError {
  constructor() {
    super('RUNTIME_NOT_READY');
  }
}

export async function requireAccountGuestProviders(
  evidence: object,
  stopExactJob: () => Promise<unknown>,
  active: AbortSignal,
  requiredToolPrompt?: typeof accountEmployeeToolPromptProof,
  webSearchEnabled?: boolean,
  requiredModelSync?: typeof accountModelSyncCapability,
  rootRoutingMatches = true,
  scienceProxyEnabled?: boolean,
) {
  const webSearch = 'webSearch' in evidence ? evidence.webSearch : undefined;
  const scienceProxy =
    'scienceProxy' in evidence ? evidence.scienceProxy : undefined;
  if (
    'providers' in evidence &&
    evidence.providers === accountGuestProviderProof &&
    rootRoutingMatches &&
    (requiredToolPrompt === undefined ||
      ('toolPrompt' in evidence &&
        evidence.toolPrompt === requiredToolPrompt)) &&
    (webSearchEnabled === undefined ||
      webSearch === (webSearchEnabled ? accountWebSearchProof : undefined)) &&
    (requiredModelSync === undefined ||
      ('modelSync' in evidence && evidence.modelSync === requiredModelSync)) &&
    (scienceProxyEnabled === undefined ||
      scienceProxy ===
        (scienceProxyEnabled ? accountScienceProxyProof : undefined))
  )
    return;
  // A retained Host may precede this Worker. Join only the authenticated
  // managed job, so A3 can replace it without reusing incompatible controls.
  await stopExactJob();
  active.throwIfAborted();
  throw new AccountGuestProviderRetired();
}

export function createAccountHostLifecycle(
  input: AccountHostInput,
  entries: Map<string, Entry>,
  uploads: AccountHostUploads,
  native: AccountHostNative,
  inbox: AccountHostInbox,
) {
  const {
    assertExact,
    assertCarrier,
    call,
    readStoredTeamPreference,
    antActivity,
    readInbox,
    goalRuntime,
  } = native;
  const { guestControl, taskRuntime } = inbox;
  const previousOwners = new Map<
    string,
    {
      host: DEntryAccountHostKey;
      jobId: string;
      recovery: Promise<Extract<
        DEntryAccountHostStop,
        { kind: 'job-joined' }
      > | void>;
    }
  >();

  async function openControl(
    entry: Entry,
    job: PersonVmManagedJob,
    active: AbortSignal,
  ) {
    const host = entry.host;
    const exact = () => native.assertOpening(entry, active);
    const ownerLifetime = createLinkedAbortSignal([
      input.lifetime,
      entry.stop.signal,
    ]);
    let canPushTurnPreparation = false;
    const owner: NativeWebOwner = await openNativeWebOwner({
      account: true,
      retainedAccountJob: true,
      openManagedCarrier(adapterId, carrier, signal) {
        return entry.adapter?.openManagedStreamCarrier?.(
          { adapterId, carrier, jobId: job.jobId, host },
          signal,
        );
      },
      prepareAccountTurn(locator, caller) {
        if (!canPushTurnPreparation) return;
        return pushAccountTurnPreparation({
          entry,
          jobId: job.jobId,
          locator,
          caller,
          ...(owner.managedStreamCarrier && {
            carrier: owner.managedStreamCarrier,
          }),
          async stage(candidate, active, beforeSend) {
            const reply = await call(
              entry,
              accountStageTurnPreparation,
              candidate,
              active,
              owner,
              async (checking) => {
                checking.throwIfAborted();
                entry.stop.signal.throwIfAborted();
                owner.jobExited.throwIfAborted();
                if (
                  entries.get(host.personId) !== entry ||
                  entry.owner !== owner ||
                  entry.job !== job
                )
                  throw denied();
              },
              beforeSend,
            );
            const staged = turnPreparationStaged.parse(reply);
            if (staged.scopeId !== locator.scopeId || !staged.staged)
              throw unavailable();
          },
        });
      },
      scope: {
        binding: host,
        signal: active,
        assertCurrent: exact,
        async launch(_command, _dispatch, own) {
          await exact();
          own?.(job);
          return job;
        },
        readNativeWebGuestAddress: entry.web.readNativeWebGuestAddress,
        readNativeWebAuth: entry.web.readNativeWebAuth,
      },
      launch: entry.launch,
      vm: {
        async assertCurrentBinding(context, binding, current, options) {
          if (
            !sameDEntryAccountVm(binding, host) ||
            context.organizationId !== host.organizationId ||
            context.actor.type !== 'user' ||
            context.actor.id !== host.personId
          )
            throw denied();
          if (!options) return assertExact(entry, current);
          using checkingLink = createLinkedAbortSignal([
            current,
            entry.stop.signal,
          ]);
          const checking = checkingLink.signal;
          return await awaitAccountVmShortRead(checking, () =>
            assertExact(entry, checking, false, undefined, options),
          );
        },
      },
      cleanupTimeoutMs: input.configuration.cleanupTimeoutMs,
      lifetime: ownerLifetime.signal,
    }).catch((error: unknown) => {
      ownerLifetime.dispose();
      if (error instanceof NativeAccountWriteCarrierRetired)
        throw new AccountGuestProviderRetired();
      throw error;
    });
    if (owner.revoked.aborted) ownerLifetime.dispose();
    else addAbortListener(owner.revoked, ownerLifetime.dispose);
    try {
      const evidence = await call(
        entry,
        'prove',
        {},
        active,
        owner,
        (checking) => native.assertOpening(entry, checking),
      );
      if (!evidence || typeof evidence !== 'object' || !('host' in evidence))
        throw unavailable();
      if (!sameDEntryAccountHost(host, evidence.host as DEntryAccountHostKey))
        throw new AccountGuestIdentityMismatch();
      await exact();
      const pickerEnabled = entry.adapter?.accountModelSelection !== undefined;
      const carrierConfirmed =
        owner.legacyModelCarrier === true ||
        owner.managedStreamCarrier !== undefined;
      const rootRoutingMatches =
        carrierConfirmed &&
        entry.adapter !== undefined &&
        owner.rootModelRouting ===
          accountRootModelRoutingProof(entry.adapter, pickerEnabled);
      const modelSyncFence = z
        .object({ modelSync: z.literal(accountModelSyncCapability) })
        .safeParse(evidence).success;
      await requireAccountGuestProviders(
        evidence,
        () => job.cancelAndWait(active),
        active,
        accountEmployeeToolPromptProof,
        input.accountWebSearchEnabled?.() ??
          entry.adapter?.webSearchEnabled ??
          false,
        carrierConfirmed && pickerEnabled
          ? accountModelSyncCapability
          : undefined,
        rootRoutingMatches,
        entry.adapter?.materialsScienceEnabled === true,
      );
      if (pickerEnabled && !modelSyncFence) throw unavailable();
      const goalAvailable = z
        .object({ goalEnabled: z.literal(true) })
        .safeParse(evidence).success;
      if (entry.goalExpected === true && !goalAvailable) throw unavailable();
      const capability = turnPreparationProof.parse(evidence).turnPreparation;
      if (owner.managedStreamCarrier && capability !== accountTurnPreparationV2)
        throw unavailable();
      canPushTurnPreparation =
        capability ===
        (owner.managedStreamCarrier
          ? accountTurnPreparationV2
          : accountTurnPreparationCapability);
      entry.goalAvailable = goalAvailable;
      entry.modelSyncFence = modelSyncFence;
      entry.adapter = accountModelAdapterForGuest(entry.adapter, evidence);
    } catch (error) {
      await owner.releaseUnpublishedAccountCarrier(host);
      throw error;
    }
    if (entry.owner && entry.owner !== owner)
      entry.activityOffset =
        (entry.activityOffset ?? 0) + entry.owner.nativeActivityRevision() + 1;
    entry.owner = owner;
    entry.goals = undefined;
    entry.guest = guestControl(entry, job, owner);
    entry.unpublished = undefined;
    entry.model = {
      key: host,
      guest: owner,
      sessions: entry.guest.sessions,
      readTeamReturnPreference: readStoredTeamPreference(entry, owner),
      excludeTeamHistory(nativeSessionId, epoch, kind, id) {
        if (entry.job === job && entry.owner === owner)
          noteAccountTeamHistoryRevoked(
            entry,
            nativeSessionId,
            epoch,
            kind,
            id,
          );
      },
      verifyTeamReturnHistory(nativeSessionId, epoch, runId) {
        if (entry.job === job && entry.owner === owner)
          noteAccountTeamReturnVerified(entry, nativeSessionId, epoch, runId);
      },
      openAiSolHigh: entry.adapter?.accountModelSelection?.openAiSolHigh,
      ...(entry.goalAvailable &&
        input.configuration.nativeGoalEnabled && {
          async readGoalAttempt(id, fact, signal) {
            if (fact.nativeInstanceId !== job.jobId) throw denied();
            await assertCarrier(entry, owner, signal);
            const receipt = await goalRuntime(entry, owner).readRound(
              id,
              fact,
              signal,
            );
            await assertCarrier(entry, owner, signal);
            return receipt;
          },
        }),
      async readAcceptedMessage(id, messageId, signal) {
        if (!(await currentOrigin(entry, id, signal))) throw denied();
        return readInbox(
          entry,
          id,
          { messageId, source: 'schedule' },
          signal,
          owner,
        );
      },
      async readAcceptedPrompt(prompt, signal) {
        if (!(await currentOrigin(entry, prompt.sessionId, signal)))
          throw denied();
        return readInbox(
          entry,
          prompt.sessionId,
          {
            messageId: prompt.messageId,
            requestId: prompt.requestId,
            scopeId: prompt.scopeId,
            source: 'prompt',
          },
          signal,
          owner,
        );
      },
    };
  }

  function closeAccountTasks(entry: Entry, signal: AbortSignal) {
    const tasks = entry.tasks;
    return (
      tasks &&
      withLinkedAbortSignal([signal], (active) => tasks.close(active), {
        timeoutMs: input.configuration.cleanupTimeoutMs,
      })
    );
  }

  function requestAttachment(entry: Entry, job: PersonVmManagedJob) {
    if (entry.reattaching) return entry.reattaching;
    if (Date.now() < (entry.nextAttachAt ?? 0)) return;
    const oldOwner = entry.owner;
    if (
      oldOwner &&
      (!entry.guest?.revoked?.aborted || oldOwner.jobExited.aborted)
    )
      return;
    const attemptLifetime = createLinkedAbortSignal(
      [input.lifetime, entry.stop.signal],
      { timeoutMs: input.configuration.startupTimeoutMs },
    );
    const active = attemptLifetime.signal;
    let stage = 'verify-host';
    const attempt = Promise.resolve().then(async () => {
      await assertExact(entry, active, true);
      if (oldOwner) {
        stage = 'close-account-tasks';
        await closeAccountTasks(entry, active);
        stage = 'release-old-carrier';
        await oldOwner.releaseLostAccountCarrier(entry.host);
        await assertExact(entry, active, true);
        entry.tasks = undefined;
      }
      stage = 'open-account-carrier';
      await openControl(entry, job, active);
    });
    const settled = attempt
      .catch((error: unknown) => {
        if (
          error instanceof AccountGuestIdentityMismatch ||
          (stage !== 'close-account-tasks' &&
            error instanceof PersonVmError &&
            error.code === 'CLEANUP_INCOMPLETE')
        )
          entry.failure = error;
        entry.nextAttachAt = Date.now() + 1_000;
        console.warn(
          '[person-vm] account Host carrier reattachment unconfirmed',
          { stage, ...accountControlDiagnostic(error, active) },
        );
      })
      .finally(() => {
        attemptLifetime.dispose();
        if (entry.reattaching === settled) entry.reattaching = undefined;
      });
    entry.reattaching = settled;
    return settled;
  }

  const exactExits = new WeakMap<Entry, 'job-joined' | 'vm-stopped'>();

  async function retire(
    entry: Entry,
    reason: 'shutdown' | 'job-joined' | 'vm-stopped',
    signal: AbortSignal,
  ) {
    // Both callers verify the original binding and an exact native exit
    // before handing it to retirement. Normal Worker shutdown is not proof.
    if (reason !== 'shutdown') {
      if (exactExits.get(entry) !== 'vm-stopped') exactExits.set(entry, reason);
      (entry.exactStop ??= new AbortController()).abort();
      const prior = entry.retiring;
      if (prior) {
        try {
          await prior;
          return;
        } catch {
          signal.throwIfAborted();
          if (entry.retiring === prior) entry.retiring = undefined;
        }
      }
    }
    if (!entry.retiring) {
      entry.retiring = (async () => {
        entry.stop.abort(new PersonVmError('LEASE_LOST'));
        await entry.opening;
        await Promise.allSettled([entry.reattaching]);
        const owner = entry.owner;
        const proof = exactExits.get(entry);
        const settled = await Promise.allSettled([
          closeAccountTasks(entry, signal),
          (async () => {
            if (!owner) {
              if (!proof && entry.job) await entry.job.cancelAndWait(signal);
              return;
            }
            if (proof === 'vm-stopped')
              return owner.retireAfterNativeStop(entry.host, signal);
            if (proof === 'job-joined' && entry.job)
              return owner.retireAfterConfirmedJobExit(
                entry.host,
                entry.job.jobId,
                signal,
              );
            if (owner.releasedAccountCarrier() && entry.job) {
              await entry.job.cancelAndWait(signal);
              return owner.retireAfterConfirmedJobExit(
                entry.host,
                entry.job.jobId,
                signal,
              );
            }
            const joined = owner.retireAfterJobExit(entry.host);
            if (joined) return joined;
            try {
              await owner.close();
            } catch (cause) {
              const exitedDuringClose = owner.retireAfterJobExit(entry.host);
              if (!exitedDuringClose) throw cause;
              await exitedDuringClose;
            }
          })(),
        ]);
        const failures = settled.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : [],
        );
        if (failures.length)
          throw new AggregateError(failures, 'D_ENTRY_ACCOUNT_GUEST_UNJOINED');
        if (entries.get(entry.host.personId) === entry)
          entries.delete(entry.host.personId);
        for (const [id, grant] of uploads)
          if (grant.entry === entry) uploads.delete(id);
      })();
    }
    const retiring = entry.retiring;
    try {
      await retiring;
    } catch (error) {
      // Keep custody, but let a subsequent exact job/VM proof retry the join.
      if (entry.retiring === retiring) entry.retiring = undefined;
      throw error;
    }
  }

  const control: StageAAccountControlPort = {
    async command(host, signal, guest) {
      if (!guest) throw unavailable();
      if (entries.has(host.personId)) throw unavailable();
      const { configuration } = input;
      if (
        configuration.cliPath !==
        '/opt/allrice/dsh/' +
          guest.seal.runtimeDigest +
          '/node_modules/@deepseek-ai/dsh/lib/bin.js'
      )
        throw unavailable();
      const web = await input.native.openAccountWebGuest(
        guest.scope,
        guest.attachedMount,
      );
      const roster = await getDatabase().begin((tx) =>
        readCurrentPersonVmWakeRoster(
          tx,
          host,
          signal,
          web.receipt.endpoints.length ? undefined : { allowEmpty: true },
        ),
      );
      const current = roster?.entries[0];
      const port = web.receipt.slots?.[0] ?? web.receipt.endpoints[0];
      if (!roster || !port) throw unavailable();
      if (!current) {
        if (!guest.authorizeEmptyAccount) throw denied();
        await guest.authorizeEmptyAccount(signal);
      }
      const presets = await getDatabase()<
        {
          agentPreset: string;
          employeeRevision: number;
          employeeVersionId: string;
          instructions: string;
        }[]
      >`
        select distinct p.id as "agentPreset",p.employee_revision as "employeeRevision",
          p.employee_version_id as "employeeVersionId",p.instructions
        from allrice_d_entry_employee_presets p
        join allrice_d_entry_employee_sessions s on s.preset_id=p.id
        join allrice_chat_sessions t on t.id=s.thread_id and t.archived_at is null
        where s.vm_id=${host.vmId} and s.person_id=${host.personId}
          and s.organization_id=${host.organizationId} and s.employee_instance_id=any(
            ${roster.entries.map(({ employeeInstanceId }) => employeeInstanceId)}::uuid[])
        order by "agentPreset"`;
      const secret = randomBytes(32).toString('hex');
      const adapter = await input.prepareGuestModelAdapter(host, signal);
      const profile = await readReleasedGuestProfile(
        await readWorkerEmployeeWebSeal(signal, 'account'),
        signal,
      );
      const launch = nativeWebLaunchOnGuest(
        await prepareNativeWebLaunch(
          {
            origin: `http://127.0.0.1:${port.hostPort}/`,
            publicUrl: configuration.publicOrigin,
            guestPort: port.guestPort,
            dshHome: home,
            agentsHome: '/var/lib/allrice/host-private/agents',
            workdir: current
              ? '/work/employees/' + current.employeeInstanceId
              : home,
            cliPath: configuration.cliPath,
            startupTimeoutMs: configuration.startupTimeoutMs,
            terminalEnabled: configuration.terminalEnabled,
            nativeMemoryEnabled: configuration.nativeMemoryEnabled,
            ...(current ? {} : { deferWorkspace: true }),
            account: {
              host,
              profiles: roster.entries,
              presets,
              seal: {
                runtimeDigest: guest.seal.runtimeDigest,
                bwrapSha256: guest.seal.bwrapSha256,
                ...(guest.seal.namespace && { namespace: true as const }),
              },
              secret,
              ...(configuration.nativeGoalEnabled && { goalEnabled: true }),
              ...(configuration.nativeMcpServices && { mcpServices: true }),
            },
          },
          host,
          profile,
          undefined,
          adapter,
        ),
        await web.readNativeWebGuestAddress(signal),
      );
      await web.stage(launch.files);
      await guest.scope.assertCurrent();
      entries.set(host.personId, {
        host,
        runtimeArtifact: dEntryRuntimeArtifactFromVerifiedGuest(
          guest.seal.dshVersion,
          guest.seal.runtimeDigest,
        ),
        web,
        launch,
        adapter,
        secret,
        goalExpected: configuration.nativeGoalEnabled === true,
        stop: new AbortController(),
        ...(configuration.nativeMcpServices && { mcpServices: true as const }),
        profiles: new Map(
          roster.entries.map((profile) => [
            profile.employeeInstanceId,
            profile,
          ]),
        ),
      });
      return { ...launch.command, workdir: home };
    },
    adopt(host, job) {
      const entry = entries.get(host.personId);
      if (
        !entry ||
        !sameDEntryAccountHost(host, entry.host) ||
        !sameDEntryAccountVm(job.binding, host) ||
        entry.job
      )
        throw unavailable();
      entry.job = job;
      return requestAttachment(entry, job);
    },
    async recoverRetained(host, jobId, signal, read) {
      if (entries.has(host.personId)) return;
      const pending = previousOwners.get(host.personId);
      if (pending) {
        if (
          !sameDEntryAccountHost(pending.host, host) ||
          pending.jobId !== jobId
        )
          throw unavailable();
        return waitForPromptFact(pending.recovery, signal);
      }
      using activeLink = createLinkedAbortSignal([signal, input.lifetime], {
        timeoutMs: input.configuration.startupTimeoutMs,
      });
      const active = activeLink.signal;
      const recover = (async () => {
        const { scope, mount, job, seal } = await read(active);
        if (!sameDEntryAccountVm(job.binding, host) || job.jobId !== jobId)
          throw unavailable();
        const web = await input.native.openAccountWebGuest(
          scope,
          mount,
          active,
        );
        const port = web.receipt.slots?.[0] ?? web.receipt.endpoints[0];
        if (!port) throw unavailable();
        const origin = `http://127.0.0.1:${port.hostPort}/`;
        const recovered = z
          .strictObject({
            host: z.strictObject({
              personId: z.uuid(),
              organizationId: z.uuid(),
              vmId: z.uuid(),
              instanceId: z.uuid(),
              leaseEpoch: z.number().int().nonnegative(),
              generation: z.uuid(),
            }),
            egressOrigin: z.string(),
            egressDigest: z.string().regex(/^[0-9a-f]{64}$/),
            secret: z.string().regex(/^[0-9a-f]{64}$/),
            nonce: z.uuid(),
            modelAdapterId: z.string().regex(/^[0-9a-f]{64}$/),
            modelSelection: z.literal(true).optional(),
            vocationalTools: z.literal(true).optional(),
            origin: z.literal(origin),
          })
          .safeParse(await web.readRetainedControl(active));
        if (!recovered.success) throw unavailable();
        if (!sameDEntryAccountHost(host, recovered.data.host))
          throw new AccountGuestIdentityMismatch();
        const access = await input.readEgress(host, active);
        const digest = createHash('sha256')
          .update(access.capability)
          .digest('hex');
        if (
          recovered.data.egressOrigin !== access.origin ||
          !timingSafeEqual(
            Buffer.from(recovered.data.egressDigest),
            Buffer.from(digest),
          )
        )
          throw new PersonVmAccountAttestationFailed();
        const roster = await getDatabase().begin((tx) =>
          readCurrentPersonVmWakeRoster(
            tx,
            host,
            active,
            web.receipt.endpoints.length ? undefined : { allowEmpty: true },
          ),
        );
        // Scoped rules can pin an individual root even when the global picker
        // setting stays the same across a Worker restart.
        const adapter = await input.prepareGuestModelAdapter(host, active);
        if (!roster || entries.has(host.personId)) throw unavailable();
        const entry: Entry = {
          unpublished: true,
          host,
          runtimeArtifact:
            seal &&
            dEntryRuntimeArtifactFromVerifiedGuest(
              seal.dshVersion,
              seal.runtimeDigest,
            ),
          web,
          job,
          adapter,
          secret: recovered.data.secret,
          stop: new AbortController(),
          ...(input.configuration.nativeMcpServices && {
            mcpServices: true as const,
          }),
          profiles: new Map(
            roster.entries.map((profile) => [
              profile.employeeInstanceId,
              profile,
            ]),
          ),
          launch: {
            binding: host,
            auth: {
              dshHome: home,
              nonce: recovered.data.nonce,
              modelAdapterId: recovered.data.modelAdapterId,
              origin,
              timeoutMs: input.configuration.startupTimeoutMs,
            },
            command: {
              executable: 'node',
              args: [input.configuration.cliPath],
              workdir: home,
            },
            files: [],
          },
        };
        active.throwIfAborted();
        entries.set(host.personId, entry);
        const opening = openControl(entry, job, active);
        entry.opening = opening.catch((error: unknown) => {
          if (
            entries.get(host.personId) === entry &&
            !entry.stop.signal.aborted &&
            !(
              error instanceof PersonVmError &&
              error.code === 'CLEANUP_INCOMPLETE'
            )
          )
            entries.delete(host.personId);
          else entry.failure = error;
        });
        try {
          await opening;
        } catch (error) {
          if (!(error instanceof AccountGuestProviderRetired)) throw error;
          active.throwIfAborted();
          return { kind: 'job-joined', host, jobId, receiptId: jobId } as const;
        } finally {
          entry.opening = undefined;
        }
      })();
      const previous = { host, jobId, recovery: recover };
      previousOwners.set(host.personId, previous);
      try {
        return await recover;
      } finally {
        if (previousOwners.get(host.personId) === previous)
          previousOwners.delete(host.personId);
      }
    },
    attached(host, jobId) {
      const entry = entries.get(host.personId);
      if (
        !entry ||
        entry.stop.signal.aborted ||
        !sameDEntryAccountHost(host, entry.host) ||
        entry.job?.jobId !== jobId
      )
        return null;
      if (entry.failure) throw entry.failure;
      const guest = entry.guest;
      return guest &&
        sameDEntryAccountHost(guest.host, host) &&
        guest.jobId === jobId &&
        !guest.revoked?.aborted
        ? guest
        : null;
    },
    async get(host, jobId, signal, options) {
      const entry = entries.get(host.personId);
      if (
        !entry ||
        !sameDEntryAccountHost(host, entry.host) ||
        entry.job?.jobId !== jobId
      )
        return null;
      if (entry.failure) throw entry.failure;
      const guest = entry.guest;
      if (!guest || guest.revoked?.aborted) {
        if (!entry.stop.signal.aborted && !entry.opening)
          void requestAttachment(entry, entry.job);
        return null;
      }
      if (options?.shortRead) {
        using checkingLink = createLinkedAbortSignal([
          signal,
          entry.stop.signal,
          guest.revoked ?? signal,
        ]);
        const checking = checkingLink.signal;
        try {
          await assertExact(entry, checking, true, undefined, options);
          checking.throwIfAborted();
        } catch (error) {
          signal.throwIfAborted();
          entry.stop.signal.throwIfAborted();
          if (guest.revoked?.aborted && error === guest.revoked.reason)
            return null;
          throw error;
        }
      } else await assertExact(entry, signal, true, undefined, options);
      return entry.guest === guest && !guest.revoked?.aborted ? guest : null;
    },
    async readIdleSample(host, signal, frozen, scheduledHandoff) {
      const entry = entries.get(host.personId);
      const owner = entry?.owner;
      if (!entry || !owner || !sameDEntryAccountHost(entry.host, host))
        throw unavailable();
      const current = async (active: AbortSignal) => {
        if (!frozen)
          return assertExact(entry, active, false, undefined, {
            shortRead: true,
          });
        owner.revoked.throwIfAborted();
        const [vm, row] = await Promise.all([
          input.vmStore.read(host.personId),
          input.store.read(host.personId),
        ]);
        if (
          entries.get(host.personId) !== entry ||
          !vm?.instanceId ||
          !vm.nativeCreated ||
          !vm.diskRetained ||
          vm.phase !== 'running' ||
          vm.leaseOwner !== frozen.owner ||
          !sameDEntryAccountVm(host, { ...vm, instanceId: vm.instanceId }) ||
          !row ||
          !sameDEntryAccountHost(row.key, host) ||
          row.jobId !== entry.job?.jobId ||
          (frozen.stopId
            ? row.phase !== 'stopping' || row.stopId !== frozen.stopId
            : row.phase !== 'running')
        )
          throw unavailable();
        active.throwIfAborted();
      };
      const offset = entry.activityOffset ?? 0;
      const revision = offset + owner.nativeActivityRevision();
      const teamBefore = await antActivity(
        entry,
        owner,
        signal,
        undefined,
        current,
      );
      const activity = await owner.readNativeActivity(current, signal);
      const catalog = await owner.readScheduleCatalog(current, signal);
      const teamAfter = await antActivity(
        entry,
        owner,
        signal,
        undefined,
        current,
      );
      signal.throwIfAborted();
      return {
        revision,
        busy: activity.work.size > 0,
        ...(scheduledHandoff && { catalog }),
        quiet:
          activity.complete &&
          !activity.work.size &&
          !teamBefore.busy &&
          !teamAfter.busy &&
          !teamBefore.metadataPending &&
          !teamAfter.metadataPending &&
          teamBefore.revision === teamAfter.revision &&
          (scheduledHandoff ||
            !catalog.some(({ status }) => status === 'active')) &&
          entry.owner === owner &&
          offset + owner.nativeActivityRevision() === revision,
      };
    },
    idleSampleCurrent(host, revision) {
      const entry = entries.get(host.personId);
      return Boolean(
        entry?.owner &&
        sameDEntryAccountHost(host, entry.host) &&
        !entry.owner.revoked.aborted &&
        (entry.activityOffset ?? 0) + entry.owner.nativeActivityRevision() ===
          revision,
      );
    },
    abandonUnlaunched(host) {
      const entry = entries.get(host.personId);
      if (entry && !entry.job && sameDEntryAccountHost(entry.host, host)) {
        entry.stop.abort();
        entries.delete(host.personId);
      }
    },
    async retireAfterJobJoin(host, jobId, signal) {
      const entry = entries.get(host.personId);
      if (
        entry &&
        sameDEntryAccountHost(host, entry.host) &&
        entry.job?.jobId === jobId
      )
        await retire(entry, 'job-joined', signal);
    },
    async retireAfterPhysicalStop(binding, signal) {
      const entry = entries.get(binding.personId);
      if (entry && sameDEntryAccountVm(binding, entry.host))
        await retire(entry, 'vm-stopped', signal);
    },
  };

  const currentModel: ProductionAccountModelOwner['currentModel'] = async (
    binding,
    signal,
    transaction,
  ) => {
    const entry = entries.get(binding.personId);
    if (!entry || !sameDEntryAccountVm(entry.host, binding)) throw denied();
    using activeLink = createLinkedAbortSignal([entry.stop.signal, signal], {
      timeoutMs: 20_000,
    });
    const active = activeLink.signal;
    if (transaction) {
      await assertExact(entry, active, false, undefined, { transaction });
      if (
        !entry.model ||
        !entry.guest ||
        !entry.owner ||
        entry.model.guest !== entry.owner ||
        entry.failure ||
        entry.owner.revoked.aborted
      )
        throw denied();
      // Issuance already started the observer. This read must never create a
      // replacement runtime under a first-write transaction.
      if (!entry.tasks) throw denied();
      entry.tasks.revoked.throwIfAborted();
      return { ...entry.model, taskRuntimeRevoked: entry.tasks.revoked };
    }
    const proof = { shortRead: true as const };
    for (;;) {
      const current = await native.readExact(
        entry,
        active,
        true,
        undefined,
        proof,
      );
      active.throwIfAborted();
      if (
        entries.get(binding.personId) !== entry ||
        entry.failure ||
        entry.owner?.revoked.aborted
      )
        throw denied();
      if (entry.model && current.phase === 'running') {
        // For readers without a joint VM/Host snapshot, retain the check
        // for a physical lease that started during the separate Host read.
        if (
          !input.store.withReadSnapshot ||
          PostgresPersonVmStore.usesDedicatedReads()
        )
          await assertExact(entry, active, false, undefined, proof);
        const { model, guest, owner } = entry;
        if (
          !model ||
          !guest ||
          !owner ||
          model.guest !== owner ||
          entry.failure
        )
          throw denied();
        // A scheduled turn may reach the gateway without ever opening a
        // page. Its accepted task needs a live owner for terminal release.
        const { revoked: taskRuntimeRevoked } = taskRuntime(
          entry,
          guest,
          owner,
        );
        taskRuntimeRevoked.throwIfAborted();
        return { ...model, taskRuntimeRevoked };
      }
      await delay(25, undefined, { signal: active, ref: false });
    }
  };

  const runJournalOwners: ProductionAccountModelOwner['runJournalOwners'] =
    () =>
      [...entries.values()].flatMap((entry) => {
        const owner = entry.owner;
        if (!owner || !entry.guest || owner.revoked.aborted) return [];
        return [...entry.profiles.values()].map((endpoint) => ({
          owner,
          receipt: { binding: entry.host },
          endpoint,
          revoked: owner.revoked,
        }));
      });

  const recoverPromptAcceptance: NonNullable<
    DEntryAccountHostProcessPort['recoverPromptAcceptance']
  > = async (host, prior, signal) => {
    if (
      prior.vmId !== host.vmId ||
      (prior.stage !== 'dispatching' && prior.stage !== 'effect-unknown')
    )
      return null;
    const entry = entries.get(host.personId);
    const owner = entry?.owner;
    const job = entry?.job;
    if (!entry || !owner || !job || !sameDEntryAccountHost(entry.host, host))
      return null;
    const [offer] = await withDatabaseShortReadProjection(
      signal,
      (sql) => sql<
        {
          request_id: string;
          native_attempt_id: string;
          request: unknown;
          native_operation: 'dispatch' | 'resume';
          scope_id: string | null;
        }[]
      >`select request_id,native_attempt_id,input->'request' as request,native_operation,
        coalesce(input->>'nativeDispatchScopeId', case
          when checkpoint->'source'->>'operation'='dispatch'
          then checkpoint->'source'->>'attemptId' end) as scope_id
      from allrice_d_entry_task_queue
      where id=${prior.executionId} and person_id=${host.personId} and organization_id=${host.organizationId}
        and vm_id=${host.vmId} and native_session_id=${prior.nativeSessionId} and source='prompt'
        and state in ('dispatching','uncertain') and claim_generation=${prior.generation}
        and native_generation=${prior.generation} and native_attempt_id is not null
        and no_acceptance_retryable is null
        and ((native_operation='dispatch' and native_message_id is null) or native_operation='resume')`,
    );
    if (!offer) return null;
    const continuation = isNativeContinuationRequest(offer.request);
    const resumed = offer.native_operation === 'resume';
    const scopeId = resumed
      ? UuidSchema.safeParse(offer.scope_id).data
      : offer.native_attempt_id;
    if (
      !scopeId ||
      (resumed
        ? !continuation || !prior.messageId || prior.cursor === null
        : prior.messageId !== null || prior.cursor !== null)
    )
      return null;
    const fact = await readInbox(
      entry,
      prior.nativeSessionId,
      {
        source: 'prompt',
        requestId: offer.request_id,
        scopeId,
        ...(resumed && prior.messageId && { messageId: prior.messageId }),
        ...(continuation && { continuation: true }),
      },
      signal,
      owner,
    );
    if (!fact || (resumed && fact.cursor !== prior.cursor)) return null;
    return input.store.recoverPromptAcceptance(
      host,
      job.jobId,
      prior,
      {
        attemptId: offer.native_attempt_id,
        messageId: fact.messageId,
        cursor: fact.cursor,
        ...(resumed && { resumedScopeId: scopeId }),
      },
      signal,
    );
  };

  const recover: DEntryAccountHostProcessPort['recover'] = async (
    host,
    prior,
    signal,
  ) => {
    const entry = entries.get(host.personId);
    const owner = entry?.owner;
    if (
      !entry ||
      !owner ||
      !sameDEntryAccountHost(entry.host, host) ||
      prior.vmId !== host.vmId ||
      prior.cursor === null ||
      !prior.messageId
    )
      return null;
    const origin = await readDEntryEmployeeSessionOrigin(
      address(entry, prior.nativeSessionId),
    );
    if (!origin || origin.binding.parentNativeSessionId !== null) return null;
    const recoveryInput = await readAccountRecoveryPrompt(
      origin.binding,
      prior,
      signal,
    );
    if (recoveryInput) {
      const proof = z
        .object({ checkpointId: z.hex().length(64) })
        .nullable()
        .parse(
          await call(
            entry,
            'read-resume',
            {
              binding: origin.binding,
              nativeSessionId: prior.nativeSessionId,
              ...recoveryInput,
              messageId: prior.messageId,
              cursor: prior.cursor,
            },
            signal,
            owner,
          ),
        );
      if (proof)
        return {
          executionId: prior.executionId,
          predecessor: prior.generation,
          sessionId: prior.nativeSessionId,
          messageId: prior.messageId,
          cursor: prior.cursor,
          disposition: 'native-resumable',
        };
    }
    const fact = await readInbox(
      entry,
      prior.nativeSessionId,
      {
        messageId: prior.messageId,
        source: 'recovery',
      },
      signal,
      owner,
    );
    if (
      fact?.terminal !== 'succeeded' ||
      fact.cursor !== prior.cursor ||
      fact.observedCursor < prior.cursor
    )
      return null;
    const ensure = (active: AbortSignal) =>
      withLinkedAbortSignal([active, owner.revoked], (checking) =>
        native.assertOpening(entry, checking),
      );
    const teamBefore = await antActivity(
      entry,
      owner,
      signal,
      prior.nativeSessionId,
      ensure,
    );
    if (teamBefore.busy) return null;
    const activity = await owner.readNativeActivity(
      ensure,
      signal,
      prior.nativeSessionId,
    );
    const teamAfter = await antActivity(
      entry,
      owner,
      signal,
      prior.nativeSessionId,
      ensure,
    );
    if (
      !activity.complete ||
      activity.work.size ||
      teamAfter.busy ||
      teamBefore.revision !== teamAfter.revision
    )
      return null;
    // Terminal native state does not reconcile effects recorded elsewhere.
    // A5 must have settled the original Run and every related gateway attempt.
    const pending = await getDatabase().begin((tx) =>
      hasUnsettledDEntryRootEffects(tx, origin.binding),
    );
    if (pending) return null;
    await ensure(signal);
    return {
      executionId: prior.executionId,
      predecessor: prior.generation,
      sessionId: prior.nativeSessionId,
      messageId: prior.messageId,
      cursor: fact.observedCursor,
      disposition: 'finished',
    };
  };

  async function close() {
    await Promise.allSettled(
      [...previousOwners.values()].map(({ recovery }) => recovery),
    );
    using deadline = createLinkedAbortSignal([], {
      timeoutMs: input.configuration.cleanupTimeoutMs,
    });
    const cleanup = deadline.signal;
    const settled = await Promise.allSettled(
      [...entries.values()].map((entry) => retire(entry, 'shutdown', cleanup)),
    );
    const failures = settled.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (failures.length)
      throw new AggregateError(
        failures,
        'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNJOINED',
      );
  }

  return {
    control,
    currentModel,
    runJournalOwners,
    recoverPromptAcceptance: (
      ...args: Parameters<typeof recoverPromptAcceptance>
    ) =>
      PostgresPersonVmStore.withDedicatedReads(() =>
        recoverPromptAcceptance(...args),
      ),
    recover: (...args: Parameters<typeof recover>) =>
      PostgresPersonVmStore.withDedicatedReads(() => recover(...args)),
    close,
  };
}
