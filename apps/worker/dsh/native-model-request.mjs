import { isNativeScheduleChangeNotice } from './native-inbox-facts.mjs';
import { Buffer } from 'node:buffer';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { URL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  createNativeRunTerminalAttestations,
  readPersistedRunTerminal,
} from './allrice-native-run-journal.mjs';

import { observeNativeDeliveries } from './allrice-native-delivery-capture.mjs';
import {
  NativeScheduleSnapshotTooLarge,
  readNativeScheduleSnapshot,
} from './allrice-native-schedule-snapshot.mjs';

import { installDeferredAutomationCompaction } from './native-compaction.mjs';
import {
  observeDelegatedInputs,
  observePromptOrigins,
  readSkillInputAdmission,
} from './native-input-origin.mjs';
import { isNativeOrdinaryRoot, original } from './native-object-identity.mjs';
import { observeNativePrompts } from './native-prompt-observer.mjs';
import { observeScienceProxyCalls } from './native-science-proxy.mjs';
import { hasDirectNativeParent } from './allrice-agent-tree.mjs';
import {
  installNativeMemoryTools,
  isVocationalTool,
  readVocationalToolVersions,
  withVocationalToolPublication,
} from './native-tool-proof.mjs';

export function nativeModelDenial(session, selection, response) {
  const reason = response.headers.get('x-allrice-model-denial');
  if (
    response.status === 403 &&
    session.header.origin === 'subagent' &&
    selection.subagentGrantEpoch &&
    reason === 'D_ENTRY_ACCOUNT_SUBAGENT_MODEL_DENIED'
  )
    return reason;
  return 'Native managed model call was denied';
}

async function readManagedImage(scope, request, value, owned) {
  const { ref, target } = value;
  const limit = 20 * 1024 * 1024;
  if (typeof ref?.attachmentId !== 'string' || ref.attachmentId.length > 256)
    return null;
  const within = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max;
  if (
    target !== null &&
    (!within(target?.width, 8192) ||
      !within(target?.height, 8192) ||
      !within(target?.maxBytes, limit))
  )
    return null;
  const active = globalThis.AbortSignal.any([request.signal, owned.signal]);
  active.throwIfAborted();
  // The native controller proves the attachment actually belongs to this
  // Session's durable content before the native store derives a variant.
  const { attachment, data } = await scope.sessionController.attachment({
    sessionId: value.sessionId,
    attachmentId: ref.attachmentId,
  });
  active.throwIfAborted();
  if (
    !within(attachment.bytes, limit) ||
    !['attachmentId', 'bytes', 'mediaType', 'width', 'height'].every(
      (key) => attachment[key] === ref[key],
    )
  )
    return null;
  if (!target) return { ref: attachment, data };
  const image = await scope.attachments.readImageRequest(
    attachment,
    target,
    active,
  );
  active.throwIfAborted();
  if (!within(image.bytes, limit)) return null;
  return { ...image, data: Buffer.from(image.data).toString('base64') };
}

function managedModelRoute(
  select,
  rules,
  fallback,
  session,
  isManagedSubagent,
) {
  return select(
    rules,
    {
      sessionId: session.id,
      parentSessionId:
        session.header.origin === 'subagent'
          ? (session.header.parentSession ?? null)
          : null,
      ...(session.header.origin === 'subagent' &&
        isManagedSubagent?.(session.id) && { accountSubagent: true }),
      attemptKind: 'assistant',
    },
    fallback,
  );
}

function accountModelOwner(select, rules, session, isManagedSubagent) {
  const child = session.header.origin === 'subagent';
  if (child && !isManagedSubagent?.(session.id)) return undefined;
  const pin = managedModelRoute(
    select,
    rules,
    { provider: '', model: '' },
    session,
    isManagedSubagent,
  );
  if (pin.provider) return undefined;
  return child ? session.header.parentSession : session.id;
}

export function managedModelRequest(
  select,
  rules,
  fallback,
  lifetime,
  readAccountModel,
  isManagedSubagent,
  withTurnDispatch,
) {
  async function configure(agent, signal, config, prepared) {
    const active =
      signal === lifetime
        ? signal
        : globalThis.AbortSignal.any([signal, lifetime]);
    active.throwIfAborted();
    const owner = accountModelOwner(
      select,
      rules,
      agent.session,
      isManagedSubagent,
    );
    const selected =
      prepared === undefined
        ? owner && (await readAccountModel?.(owner, active))
        : prepared;
    active.throwIfAborted();
    const nativeSelected = selected && normalizeNativeEffort(selected);
    const route =
      nativeSelected ??
      managedModelRoute(
        select,
        rules,
        fallback,
        agent.session,
        isManagedSubagent,
      );
    // Controls chosen for an unrelated model are not portable.
    return config.provider === route.provider && config.model === route.model
      ? nativeSelected
        ? { ...config, ...nativeSelected }
        : config
      : route;
  }
  return async ({ agent, signal, turn, step }, next) => {
    const finish = (config, prepared) =>
      configure(agent, signal, config, prepared);
    return withTurnDispatch && isNativeOrdinaryRoot(agent.session.header)
      ? withTurnDispatch(
          agent,
          signal,
          next,
          finish,
          lifetime,
          Boolean(
            readAccountModel &&
            accountModelOwner(select, rules, agent.session, isManagedSubagent),
          ),
          { turn, step },
        )
      : finish(await next());
  };
}

// The managed adapter relays the Host terminal. Strip its transport evidence
// before DSH journals the failure, and accept it only after the stream joins.
export function managedModelRetryEvidence(attest) {
  return async function* (request, next) {
    let settle;
    for await (const frame of next()) {
      settle = undefined;
      if (frame.type === 'finish' && 'allriceNotDispatched' in frame) {
        const { allriceNotDispatched, ...terminal } = frame;
        if (allriceNotDispatched === true && terminal.reason.kind === 'error')
          settle = attest(request, terminal.reason.failure);
        yield terminal;
      } else yield frame;
    }
    settle?.();
  };
}

export function managedModelPrompt(
  select,
  rules,
  fallback,
  lifetime,
  readAccountModel,
  isManagedSubagent,
  withTurnPrep,
) {
  async function assemble(context, next, prepared) {
    const prompt = await next();
    const active = context.signal
      ? globalThis.AbortSignal.any([context.signal, lifetime])
      : lifetime;
    active.throwIfAborted();
    if (!context.agent) return prompt;
    const owner = accountModelOwner(
      select,
      rules,
      context.agent.session,
      isManagedSubagent,
    );
    const selected =
      prepared === undefined
        ? owner && (await readAccountModel?.(owner, active))
        : prepared;
    active.throwIfAborted();
    const route =
      selected ??
      managedModelRoute(
        select,
        rules,
        fallback,
        context.agent.session,
        isManagedSubagent,
      );
    return {
      ...prompt,
      variables: {
        ...prompt.variables,
        provider: route.provider,
        model: route.model,
      },
    };
  }
  return (_assembly, context, next) =>
    withTurnPrep &&
    context.agent &&
    isNativeOrdinaryRoot(context.agent.session.header)
      ? withTurnPrep(
          context,
          (prepared) => assemble(context, next, prepared),
          lifetime,
          Boolean(
            readAccountModel &&
            accountModelOwner(
              select,
              rules,
              context.agent.session,
              isManagedSubagent,
            ),
          ),
        )
      : assemble(context, next);
}

function normalizeNativeEffort({ reasoningEffort, ...selected }) {
  return {
    ...selected,
    reasoningEffort: reasoningEffort === 'none' ? undefined : reasoningEffort,
  };
}

export function mountNativeModel({
  ctx,
  modelAdapter,
  registerManagedGatewayAdapter,
  managed,
  workdir,
  signal,
  current,
  setRegistration,
}) {
  if (typeof registerManagedGatewayAdapter !== 'function')
    throw Error('Native managed model module is unavailable');
  if (!current()) return;
  const {
    id,
    origin,
    capability,
    provider,
    model,
    modelInfo,
    historicalModels,
    scoped,
  } = modelAdapter;
  if (!/^[a-f0-9]{64}$/.test(id))
    throw Error('Native managed model binding is invalid');
  return ctx.inject(
    [
      'llm',
      'connection',
      'sessionController',
      'attachments',
      'agents',
      'sessions',
      'sessionQuery',
      'fs',
      'workingDirectory',
      'tools',
      ...(modelAdapter.webSearchEnabled ? ['web'] : []),
    ],
    async (scope) => {
      if (!current()) return;
      const modelCalls = new Map();
      const scheduleWrites = new Map();
      let writeCarrier;
      let streamOffer;
      // This listener runs in the same native owner as the call slot.
      // A Worker-side stream notification cannot attest a live attempt.
      const assistantOpenings = new WeakMap();
      const compactionOpenings = new WeakMap();
      scope.on(
        'session/event',
        (session, event) => {
          const native = original(session);
          if (event.type === 'compaction/start')
            compactionOpenings.set(native, {
              id: event.data.compactionId,
              turn: event.data.turn,
              cursor: event.seq,
            });
          else if (
            event.type === 'compaction/end' ||
            event.type === 'session/end-seed'
          )
            compactionOpenings.delete(native);
        },
        { global: true },
      );
      scope.on(
        'agent/assistant-stream',
        ({ agent, frame }) => {
          const session = original(agent.session);
          const previous = assistantOpenings.get(session);
          const revision =
            frame.type === 'start' && frame.revision === 1
              ? 0
              : (previous?.revision ?? 0);
          const live =
            frame.revision === revision + 1 &&
            (frame.type === 'start' ||
              (frame.type === 'chunk' &&
                previous?.active?.id === frame.attemptId &&
                previous.active.next === frame.index));
          assistantOpenings.set(session, {
            revision: frame.revision,
            active:
              live &&
              (frame.type === 'start'
                ? {
                    id: frame.attemptId,
                    turn: frame.turn,
                    step: frame.step,
                    cursor: session.seq - 1,
                    next: 0,
                  }
                : { ...previous.active, next: previous.active.next + 1 }),
          });
        },
        { global: true },
      );
      scope.on(
        'agent/disposed',
        ({ agent }) => {
          const session = original(agent.session);
          assistantOpenings.delete(session);
          compactionOpenings.delete(session);
        },
        { global: true },
      );
      const account = ctx.get('allriceAccountGuestReady');
      if (modelAdapter.managedStream && account?.recordManagedTurnFailure)
        scope.on(
          'llm/stream',
          managedModelRetryEvidence((request, failure) => {
            if (request.purpose || !request.sessionId || !request.signal)
              return;
            const owned = modelCalls.get(
              JSON.stringify([request.sessionId, 'assistant']),
            );
            const managed = owned?.managed;
            if (!managed || managed.invocation !== request.signal) return;
            return () => {
              if (current() && !owned.signal.aborted)
                account.recordManagedTurnFailure(
                  managed.agent,
                  managed.invocation,
                  managed.opening,
                  failure,
                );
            };
          }),
          { global: true, prepend: true },
        );
      const delivery = observeNativeDeliveries(scope, {
        root: account?.deliveryRoot ?? workdir,
        lifetime: signal,
        current,
        unwrap: original,
      });
      const select = managed?.selectScopedModel;
      if (scoped && typeof select !== 'function')
        throw Error('Native managed model policy is unavailable');
      const fallbackModel = { provider, model };
      const pinDefault = modelInfo.reasoning?.defaultEffort !== undefined;
      const subagentEpoch = account?.subagentChildEpoch;
      const ownerFor = (agent) =>
        scoped &&
        accountModelOwner(select, scoped.rules, agent.session, subagentEpoch);
      function selectStepModel(agent) {
        if (!current() || signal.aborted) return;
        const native = agent.model.current();
        const owner = ownerFor(agent);
        if (owner && managed.readAccountModel) {
          // The Account inbox writer already joins the root's model selection.
          if (owner === agent.id) return;
          const parent = original(scope.agents.get(owner));
          if (!hasDirectNativeParent(scope, original(agent), parent)) return;
          const inherited = parent.model.current();
          if (inherited && !isDeepStrictEqual(native, inherited))
            agent.model.select(inherited);
          return;
        }
        const route = scoped
          ? managedModelRoute(
              select,
              scoped.rules,
              fallbackModel,
              agent.session,
              subagentEpoch,
            )
          : fallbackModel;
        if (native?.provider !== route.provider || native.model !== route.model)
          agent.model.select(route);
      }
      if (scoped || pinDefault) {
        scope.on(
          'agent/created',
          ({ agent }) => {
            if (agent.session.header.parentSession === undefined)
              selectStepModel(agent);
          },
          { global: true },
        );
        // RC.4 claims the input synchronously before capturing its model and tools.
        scope.on('agent/inbox/claimed', ({ agent }) => selectStepModel(agent), {
          global: true,
        });
      }
      async function prepareObservedModel(value, request) {
        if (
          value.action !== 'observe-prompt' ||
          value.parentSessionId !== undefined ||
          typeof value.sessionId !== 'string' ||
          typeof value.scopeId !== 'string' ||
          value.scopeId.length !== 36 ||
          typeof value.id !== 'string' ||
          value.id.length !== 36 ||
          typeof value.requestId !== 'string' ||
          value.requestId.length > 256 ||
          value.steerTargetMessageId !== undefined ||
          account?.withTurnPrep ||
          !managed?.readAccountModel
        )
          return;
        const agent = original(scope.agents.get(value.sessionId));
        if (
          !agent ||
          !isNativeOrdinaryRoot(agent.session.header) ||
          ownerFor(agent) !== agent.id
        )
          return;
        const active = globalThis.AbortSignal.any([signal, request.signal]);
        const authorized = await managed.readAccountModel(agent.id, active);
        const selection = authorized && normalizeNativeEffort(authorized);
        if (selection?.reasoningEffort === undefined)
          delete selection?.reasoningEffort;
        active.throwIfAborted();
        // The legacy carrier has no pushed selection. Bind the authorized read to
        // the observer's exact accepted message and the same live Agent.
        return (claimed) => {
          if (
            selection &&
            !active.aborted &&
            current() &&
            original(claimed) === agent &&
            original(scope.agents.get(agent.id)) === agent &&
            !isDeepStrictEqual(claimed.model.current(), selection)
          )
            claimed.model.select(selection);
        };
      }
      const promptFacts = observeNativePrompts(
        scope,
        signal,
        current,
        account?.recordSkillResource,
        account?.recordAccountToolDenial,
      );
      if (modelAdapter.vocationalTools?.length) {
        if (!account?.setVocationalTools)
          throw Error('Native vocational account registration is unavailable');
        const disposeVocational = await account.setVocationalTools(
          modelAdapter.vocationalTools,
          withVocationalToolPublication,
        );
        scope.on('dispose', disposeVocational);
      }
      if (modelAdapter.memoryTools !== undefined) {
        const definitions = installNativeMemoryTools(
          scope,
          modelAdapter.memoryTools,
        );
        account?.admitMemoryTools(definitions);
      }
      const delegations = observeDelegatedInputs(scope, promptFacts.claimed);
      const removeAntProof = ctx
        .get('allriceAccountGuestReady')
        ?.setAntProof?.(
          delegations.antOrigin,
          delegations.antBusy,
          delegations.antChildren,
          delegations.drainAntChildren,
          delegations.brandMediaOrigin,
          delegations.toolTurn,
        );
      if (removeAntProof) scope.effect(() => removeAntProof);
      const openScienceProxy =
        modelAdapter.materialsScienceEnabled === true
          ? observeScienceProxyCalls(
              scope,
              id,
              signal,
              delegations.searchOrigin,
              {
                origin,
                capability,
                enabled: true,
              },
            )
          : undefined;
      if (openScienceProxy?.definition) {
        account?.admitScienceProxyTool?.(openScienceProxy.definition);
      }
      if (openScienceProxy)
        scope.on('dispose', () => openScienceProxy.dispose());
      let openSearch;
      if (modelAdapter.webSearchEnabled) {
        const disposeSearch = await managed.applyManagedSearch(scope, {
          cliPath: modelAdapter.cliPath,
          origin,
          capability,
          adapterId: id,
          enabled: true,
        });
        scope.on('dispose', disposeSearch);
        openSearch = managed.observeManagedSearchCalls(
          scope,
          id,
          signal,
          delegations.searchOrigin,
          (agent, input) =>
            ctx
              .get('allriceAccountGuestReady')
              ?.brandMediaSearchGrant?.(agent, input),
        );
      }
      const limitSearch = openSearch && managed.limitManagedSearchRequest;
      const withSearchLimits = (proof) =>
        limitSearch
          ? {
              ...proof,
              completeRequest(request, grants) {
                return limitSearch(
                  proof.completeRequest?.(request, grants) ?? request,
                );
              },
            }
          : proof;
      const terminalAttestations = createNativeRunTerminalAttestations(
        (session) => scope.sessions.flush(session),
      );
      const currentSession = (sessionId) =>
        original(scope.sessions.get(sessionId));
      if (account) {
        const stopDeferredCompaction = installDeferredAutomationCompaction(
          scope,
          delegations,
          compactionOpenings,
          signal,
          promptFacts.canCompactBeforeStep,
        );
        scope.effect(() => stopDeferredCompaction);
      }
      scope.on(
        'session/created',
        (session) => terminalAttestations.attach(original(session)),
        { global: true },
      );
      scope.on(
        'session/disposed',
        (session) => terminalAttestations.detach(original(session)),
        { global: true },
      );
      scope.on(
        'session/event',
        (subject, event) => {
          if (
            !current() ||
            (event.type !== 'turn/start' && event.type !== 'turn/end')
          )
            return;
          const session = original(subject);
          if (currentSession(session.id) === session)
            terminalAttestations.observe(session, event);
        },
        { global: true },
      );
      let readingSchedules = Promise.resolve();
      function readStoredScheduleCatalog(employeeId, active) {
        const read = readingSchedules.then(async () => {
          active.throwIfAborted();
          if (!current()) throw Error('NATIVE_SCHEDULE_SNAPSHOT_UNAVAILABLE');
          try {
            return {
              kind: 'snapshot',
              document: await readNativeScheduleSnapshot(
                workdir,
                employeeId,
                active,
              ),
            };
          } catch (error) {
            if (error instanceof NativeScheduleSnapshotTooLarge)
              return { kind: 'oversized' };
            throw error;
          }
        });
        readingSchedules = read.then(
          () => undefined,
          () => undefined,
        );
        return read;
      }
      const retiredWriteCarriers = new Set();
      scope.connection.fetch.register({
        // Native exact Fetch routes are delivered only to the authenticated
        // owner Peer. This path is consumed by the managed Host transport.
        path: '/api/allrice-managed-model/current',
        methods: ['POST'],
        requestBody: 'buffered',
        async fetch(request) {
          if (!current()) return new globalThis.Response(null, { status: 404 });
          const opening = writeCarrier;
          const value = await request.json();
          if (
            value?.adapterId === id &&
            value.action === 'open-write-carrier' &&
            typeof value.carrier === 'string' &&
            /^[0-9a-f-]{36}$/.test(value.carrier)
          ) {
            if (request.signal.aborted)
              return new globalThis.Response(null, { status: 404 });
            if (
              (opening !== writeCarrier && value.carrier !== writeCarrier) ||
              retiredWriteCarriers.has(value.carrier)
            )
              return globalThis.Response.json(false);
            if (
              writeCarrier !== value.carrier &&
              (scheduleWrites.size ||
                [...modelCalls.values()].some(({ firstWrite }) => firstWrite))
            )
              return globalThis.Response.json(false);
            let accepted;
            if (value.managed !== undefined) {
              if (
                value.managed?.adapterId !== id ||
                value.managed?.carrier !== value.carrier ||
                !modelAdapter.managedStream ||
                !account?.acceptManagedCarrier ||
                (writeCarrier === value.carrier &&
                  streamOffer !== value.managed.offer)
              )
                return globalThis.Response.json(false);
              try {
                accepted = account.acceptManagedCarrier(value.managed);
              } catch {
                return globalThis.Response.json(false);
              }
              if (!accepted) return globalThis.Response.json(false);
            } else {
              if (writeCarrier === value.carrier && streamOffer)
                return globalThis.Response.json(false);
              account?.acceptManagedCarrier?.(undefined);
            }
            if (writeCarrier && writeCarrier !== value.carrier)
              retiredWriteCarriers.add(writeCarrier);
            streamOffer = accepted?.offer;
            writeCarrier = value.carrier;
            return globalThis.Response.json(accepted ?? true);
          }
          if (
            value?.adapterId === id &&
            (value.action === 'begin-schedule-write' ||
              value.action === 'finish-schedule-write') &&
            writeCarrier &&
            typeof value.sessionId === 'string' &&
            value.sessionId.length > 0 &&
            value.sessionId.length <= 256 &&
            typeof value.scheduleId === 'string' &&
            value.scheduleId.length > 0 &&
            value.scheduleId.length <= 256 &&
            typeof value.pin === 'string' &&
            /^[0-9a-f-]{36}$/.test(value.pin)
          ) {
            if (value.carrier !== writeCarrier)
              return globalThis.Response.json(
                value.action === 'finish-schedule-write',
              );
            const key = JSON.stringify([value.sessionId, value.scheduleId]);
            const prior = scheduleWrites.get(key);
            if (value.action === 'begin-schedule-write') {
              if (request.signal.aborted || (prior && prior !== value.pin))
                return globalThis.Response.json(false);
              scheduleWrites.set(key, value.pin);
            } else if (prior === value.pin) scheduleWrites.delete(key);
            return globalThis.Response.json(true);
          }
          if (
            value?.adapterId === id &&
            [
              'delivery-pending',
              'delivery-read',
              'delivery-live',
              'delivery-ack',
              'delivery-reject',
            ].includes(value.action)
          )
            return delivery(value);
          if (
            value?.adapterId === id &&
            value.action === 'schedule-snapshot' &&
            typeof value.employeeId === 'string' &&
            value.employeeId.length === 36 &&
            Object.keys(value).length === 3
          ) {
            // Only the authenticated Worker owner can call this fixed
            // read. No caller-selected path or native mutation.
            const active = globalThis.AbortSignal.any([request.signal, signal]);
            const snapshot = await readStoredScheduleCatalog(
              value.employeeId,
              active,
            );
            active.throwIfAborted();
            if (!current())
              return new globalThis.Response(null, { status: 404 });
            return globalThis.Response.json(snapshot, {
              headers: { 'cache-control': 'no-store' },
            });
          }
          if (
            value?.adapterId === id &&
            value.action === 'read-root-wake' &&
            typeof value.sessionId === 'string' &&
            value.sessionId.length > 0 &&
            value.sessionId.length <= 256 &&
            Object.keys(value).length === 3
          )
            return globalThis.Response.json(
              delegations.rootWake(value.sessionId),
              { headers: { 'cache-control': 'no-store' } },
            );
          if (
            value?.adapterId === id &&
            value.action === 'observe-search-call' &&
            openSearch
          )
            return openSearch(value, request);
          if (
            value?.adapterId === id &&
            value.action === 'observe-science-proxy-call' &&
            openScienceProxy
          )
            return openScienceProxy.observe(value, request);
          if (
            value?.adapterId === id &&
            (value.action === 'observe-prompt' ||
              value.action === 'prompt-outcome' ||
              value.action === 'memory-call-result')
          )
            return promptFacts(
              value,
              request,
              await prepareObservedModel(value, request),
            );
          if (
            value?.adapterId !== id ||
            typeof value?.sessionId !== 'string' ||
            !['assistant', 'compaction', 'session-title'].includes(
              value.purpose,
            )
          )
            return new globalThis.Response(null, { status: 404 });
          if (value.action === 'read-retired-goal-terminal') {
            if (
              !ctx.get('allriceAccountGuestReady') ||
              !value.goal ||
              value.purpose === 'session-title'
            )
              return new globalThis.Response(null, { status: 404 });
            const persistence = scope.get('sessionPersistence');
            const end = await readPersistedRunTerminal(
              persistence,
              value,
              globalThis.AbortSignal.any([request.signal, signal]),
              value.goal.nativeTurnStartSequence,
            );
            return end &&
              end.reason !== 'interrupted' &&
              current() &&
              original(scope.get('sessionPersistence')) ===
                original(persistence)
              ? globalThis.Response.json(end, {
                  headers: { 'cache-control': 'no-store' },
                })
              : new globalThis.Response(null, { status: 404 });
          }
          if (value.action === 'read-run-terminal') {
            const persistence = scope.get('sessionPersistence');
            const terminal = await terminalAttestations.read(
              () => currentSession(value.sessionId),
              persistence,
              value,
              globalThis.AbortSignal.any([request.signal, signal]),
            );
            return terminal &&
              current() &&
              terminalAttestations.hasCurrent(
                value,
                currentSession(value.sessionId),
              ) &&
              original(scope.get('sessionPersistence')) ===
                original(persistence)
              ? globalThis.Response.json(terminal, {
                  headers: { 'cache-control': 'no-store' },
                })
              : new globalThis.Response(null, { status: 404 });
          }
          const modelCallKey = JSON.stringify([value.sessionId, value.purpose]);
          const found = modelCalls.get(modelCallKey);
          if (
            (value.action === 'begin-first-write' ||
              value.action === 'finish-first-write') &&
            (!writeCarrier ||
              typeof value.pin !== 'string' ||
              !/^[0-9a-f-]{36}$/.test(value.pin))
          )
            return new globalThis.Response(null, { status: 404 });
          if (value.action === 'finish-first-write') {
            if (value.carrier !== writeCarrier)
              return globalThis.Response.json(true);
            if (
              found &&
              found.id === value.managedAttemptId &&
              found.recipient === value.recipient
            ) {
              // A timed-out acquisition may arrive after its cleanup.
              found.finishedPins.add(value.pin);
              if (found.firstWrite?.id === value.pin) {
                const pin = found.firstWrite;
                found.firstWrite = undefined;
                if (found.retiring) modelCalls.delete(modelCallKey);
                pin.releasePreference?.();
                pin.done.resolve();
              }
            }
            return globalThis.Response.json(true);
          }
          if (!found || found.signal.aborted)
            return new globalThis.Response(null, { status: 404 });
          const headers = { 'cache-control': 'no-store' };
          if (value.action === 'begin-first-write') {
            const session = original(found.session);
            const opening =
              value.purpose === 'compaction'
                ? compactionOpenings.get(session)
                : assistantOpenings.get(session)?.active;
            if (
              request.signal.aborted ||
              value.carrier !== writeCarrier ||
              value.purpose === 'session-title' ||
              !opening ||
              opening.id !== value.nativeAttemptId ||
              opening.turn !== value.turn ||
              opening.cursor !== value.cursor ||
              currentSession(value.sessionId) !== session ||
              value.managedAttemptId !== found.id ||
              value.recipient !== found.recipient ||
              found.retiring ||
              found.firstWrite ||
              found.finishedPins.has(value.pin)
            )
              return new globalThis.Response(null, { status: 404 });
            // Native cancellation retires this slot only after this
            // exact writer has joined its socket receipt.
            let releasePreference;
            if (value.teamPreference !== undefined) {
              const { rootSessionId, grantEpoch, revision, legacy } =
                value.teamPreference ?? {};
              if (
                typeof rootSessionId !== 'string' ||
                typeof grantEpoch !== 'string' ||
                typeof revision !== 'number' ||
                !Number.isSafeInteger(revision) ||
                typeof legacy !== 'boolean'
              )
                return new globalThis.Response(null, { status: 404 });
              releasePreference = account?.pinTeamWritePreference?.(
                rootSessionId,
                grantEpoch,
                revision,
                legacy,
              );
              if (releasePreference === null)
                return globalThis.Response.json('busy', { headers });
              if (!releasePreference)
                return new globalThis.Response(null, { status: 404 });
            }
            found.firstWrite = {
              id: value.pin,
              done: Promise.withResolvers(),
              releasePreference,
            };
            return globalThis.Response.json(true, { headers });
          }
          if (value.action === undefined) {
            const origin = await observePromptOrigins(
              scope,
              found.session,
              value.cursor,
              value.turn,
              value.purpose,
              delegations,
              globalThis.AbortSignal.any([found.signal, request.signal]),
              promptFacts.canCompactBeforeStep,
            );
            if (
              !origin ||
              !current() ||
              found.signal.aborted ||
              modelCalls.get(modelCallKey) !== found ||
              currentSession(value.sessionId) !== original(found.session)
            )
              return new globalThis.Response(null, { status: 404 });
            const inherited = new Set(
              origin.inherited.map((prompt) => JSON.stringify(prompt)),
            );
            const attested =
              origin.request &&
              promptFacts.attest(
                found.session,
                value.nativeAttemptId,
                value.cursor,
                value.turn,
                origin,
              );
            const vocationalClaim = promptFacts.vocationalClaimFor(
              found.session,
              attested,
            );
            return globalThis.Response.json(
              {
                id: found.id,
                recipient: found.recipient,
                ...(value.firstWriteFence === true && {
                  firstWriteFence: true,
                }),
                rootSessionId: origin.rootSessionId,
                sourceTurn: origin.turn,
                prompts: origin.prompts,
                ...(origin.continuedTurns && {
                  continuedTurns: origin.continuedTurns,
                }),
                ...(origin.scheduled && { scheduled: origin.scheduled }),
                ...(origin.goal && { goal: origin.goal }),
                ...(origin.subagentGrantEpoch && {
                  subagentGrantEpoch: origin.subagentGrantEpoch,
                }),
                delegated: origin.delegated,
                ...(origin.priorAssistantSequence !== undefined && {
                  priorAssistantSequence: origin.priorAssistantSequence,
                }),
                ...(origin.teamRelay &&
                  origin.rootSessionId === found.session.id && {
                    teamRootRelay: true,
                  }),
                ...(origin.rootSessionId !== found.session.id &&
                  (origin.teamRelay ||
                    delegations.isTeamChild(found.session.id)) && {
                    teamChild: true,
                  }),
                observation: origin.request && {
                  request: origin.request.request,
                  originalHuman: null,
                  ...attested,
                  firstMemoryAttempt:
                    origin.request.firstMemoryAttempt === true,
                  ...(origin.request.vocationalFiles && {
                    vocationalFiles: true,
                  }),
                  // An adopted Steer can reopen the original Run's memory
                  // index. Its attachment still rules out a memory write.
                  memoryToolVersions:
                    origin.request.vocationalFiles &&
                    attested.human?.kind !== 'adopted-steering'
                      ? null
                      : promptFacts.memoryToolVersions(
                          found.session,
                          value.nativeAttemptId,
                          origin.request.toolSchemas,
                        ),
                  ...(modelAdapter.vocationalTools?.length &&
                    vocationalClaim && {
                      vocationalToolVersions:
                        vocationalClaim === 'team-return'
                          ? promptFacts.returnVocationalTools(
                              found.session,
                              value.nativeAttemptId,
                            )
                          : readVocationalToolVersions(
                              scope,
                              found.session,
                              origin.request.toolSchemas,
                            ),
                    }),
                },
                inheritedPromptIndexes: origin.prompts.flatMap(
                  (prompt, index) =>
                    inherited.has(JSON.stringify(prompt)) ? [index] : [],
                ),
              },
              { headers },
            );
          }
          if (
            value.action === 'read-adopted-vocational-files' &&
            value.purpose === 'assistant'
          ) {
            if (
              value.recipient !== found.recipient ||
              !['all', 'document', 'csv'].includes(value.fileScope) ||
              !ctx.get('allriceAccountGuestReady')
            )
              return new globalThis.Response(null, { status: 404 });
            const active = globalThis.AbortSignal.any([
              found.signal,
              request.signal,
              signal,
            ]);
            const origin = await observePromptOrigins(
              scope,
              found.session,
              value.cursor,
              value.turn,
              value.purpose,
              delegations,
              active,
            );
            const human = origin?.request?.human;
            const refs = origin?.request?.vocationalFiles;
            if (
              !refs ||
              !human ||
              !current() ||
              ctx
                .get('allriceAccountGuestReady')
                ?.allowsVocationalClaim?.(found.session.id) === false ||
              promptFacts.attest(
                found.session,
                value.nativeAttemptId,
                value.cursor,
                value.turn,
                origin,
              ).proofState !== 'adopted' ||
              !isDeepStrictEqual(human.occurrence, value.occurrence)
            )
              return new globalThis.Response(null, { status: 404 });
            const files = [];
            const seen = new Set();
            const maximumBytes = 20 * 1024 * 1024;
            let remaining = maximumBytes;
            for (const ref of refs) {
              const suffix = ref.name.toLowerCase().split('.').at(-1);
              if (
                (value.fileScope === 'csv' && suffix !== 'csv') ||
                (value.fileScope === 'document' &&
                  ![
                    'csv',
                    'tsv',
                    'json',
                    'txt',
                    'md',
                    'yaml',
                    'yml',
                    'pdf',
                    'docx',
                    'xlsx',
                    'pptx',
                  ].includes(suffix)) ||
                ref.name.length > 124 ||
                ref.bytes > remaining ||
                seen.has(ref.attachmentId) ||
                files.length === 16
              )
                continue;
              seen.add(ref.attachmentId);
              remaining -= ref.bytes;
              let bytes = 0;
              const chunks = [];
              for await (const chunk of scope.attachments.readFileStream(
                ref,
                active,
              )) {
                active.throwIfAborted();
                bytes += chunk.byteLength;
                if (bytes > ref.bytes)
                  return new globalThis.Response(null, { status: 404 });
                chunks.push(chunk);
              }
              const data = Buffer.concat(chunks);
              if (
                data.byteLength !== ref.bytes ||
                'sha256:' + createHash('sha256').update(data).digest('hex') !==
                  ref.attachmentId
              )
                return new globalThis.Response(null, { status: 404 });
              files.push({
                name: ref.name,
                checksum: ref.attachmentId,
                data: data.toString('base64'),
              });
            }
            active.throwIfAborted();
            return current()
              ? globalThis.Response.json(files, { headers })
              : new globalThis.Response(null, { status: 404 });
          }
          if (
            value.action !== 'read-image' ||
            (value.purpose !== 'assistant' && value.attemptId !== found.id)
          )
            return new globalThis.Response(null, { status: 404 });
          const image = await readManagedImage(scope, request, value, found);
          return image
            ? globalThis.Response.json(image, { headers })
            : new globalThis.Response(null, { status: 404 });
        },
      });
      async function resolveCallReference(
        selection,
        active,
        purpose,
        invocation,
        reasoningEffort,
      ) {
        const key = JSON.stringify([
          selection.sessionId,
          purpose ?? 'assistant',
        ]);
        if (modelCalls.has(key))
          throw Error('Concurrent native model ownership is ambiguous');
        const session = scope.sessions.get(selection.sessionId);
        if (!session) throw Error('Native model session is unavailable');
        const owned = {
          id: randomUUID(),
          recipient: randomBytes(32).toString('base64url'),
          session,
          signal: active,
          finishedPins: new Set(),
        };
        modelCalls.set(key, owned);
        const release = () => {
          active.removeEventListener('abort', release);
          owned.retiring = true;
          if (owned.firstWrite) return owned.firstWrite.done.promise;
          if (modelCalls.get(key) === owned) modelCalls.delete(key);
        };
        active.addEventListener('abort', release, { once: true });
        try {
          active.throwIfAborted();
          const carrier = writeCarrier;
          const offer = streamOffer;
          const agent = !purpose && scope.agents.get(selection.sessionId);
          const opening =
            agent && assistantOpenings.get(original(session))?.active;
          const recordMaterialDisclosure = ({
            materialHistory,
            liveLoginIds,
          }) => {
            if (opening !== assistantOpenings.get(original(session))?.active)
              return;
            account?.recordModelDisclosure?.(
              selection.sessionId,
              { materialHistory },
              'assistant',
              opening || undefined,
              materialHistory.length ? liveLoginIds : undefined,
            );
          };
          if (
            modelAdapter.managedStream &&
            !purpose &&
            !selection.teamGrantEpoch &&
            !selection.teamHistorySubjects &&
            !selection.teamHistoryReturns &&
            !selection.mcpHistory &&
            !selection.mcpTools &&
            !selection.returnFileProofIds &&
            !selection.brandMediaGrant &&
            !selection.brandMediaHistory
          ) {
            // Every native opening consumes its own dispatch. The adopted
            // human receipt stays fixed through later steps of that turn.
            const managed =
              agent &&
              account?.takeManagedTurnReceipt?.(agent, invocation, opening, {
                provider: selection.provider,
                model: selection.model,
                reasoningEffort,
              });
            if (managed) {
              const { locator, modelChoice } = managed;
              if (!carrier || !offer)
                throw Error('Native managed stream carrier is unavailable');
              const request = Buffer.from(
                JSON.stringify({
                  ...selection,
                  adapterId: id,
                  recipient: owned.recipient,
                  offer,
                  locator,
                  modelChoice,
                }),
              );
              if (request.byteLength > 1536)
                throw Error('Native managed stream selection exceeds limit');
              owned.managed = { agent, invocation, opening };
              account?.recordModelDisclosure?.(
                selection.sessionId,
                selection,
                'assistant',
                opening,
              );
              return {
                managedSelection: request.toString('base64url'),
                recordMaterialDisclosure,
                release,
              };
            }
          }
          if (agent) account?.assertManagedRetryRoute?.(agent);
          const endpoint = new URL(
            purpose ? '/v1/reference/' + purpose : '/v1/reference',
            origin,
          );
          const response = await globalThis.fetch(endpoint, {
            method: 'POST',
            redirect: 'error',
            signal: active,
            headers: {
              authorization: 'Bearer ' + capability,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              ...selection,
              adapterId: id,
              recipient: owned.recipient,
            }),
          });
          if (!response.ok) {
            await response.body?.cancel();
            throw Error(nativeModelDenial(session, selection, response));
          }
          const { reference } = await response.json();
          const mcpModelExecution = response.headers.get(
            'x-allrice-mcp-model-execution',
          );
          if (selection.mcpTools && opening && mcpModelExecution)
            account?.recordMcpModelAttempt?.(
              selection.sessionId,
              mcpModelExecution,
              opening,
            );
          active.throwIfAborted();
          const liveLogins = response.headers.get(
            'x-allrice-live-disclosure-logins',
          );
          const admittedReturn = response.headers.get(
            'x-allrice-team-return-disclosure',
          );
          let disclosure = selection;
          if (admittedReturn !== null) {
            const { teamEpoch, ...report } = JSON.parse(admittedReturn);
            disclosure = {
              ...selection,
              teamGrantEpoch: teamEpoch,
              teamHistoryReturns: [
                ...(selection.teamHistoryReturns ?? []),
                report,
              ],
            };
          }
          account?.recordModelDisclosure?.(
            selection.sessionId,
            disclosure,
            purpose ?? 'assistant',
            opening || undefined,
            liveLogins === null ? undefined : JSON.parse(liveLogins),
          );
          return {
            reference,
            recipient: owned.recipient,
            recordMaterialDisclosure,
            release,
          };
        } catch (error) {
          await release();
          throw error;
        }
      }
      const groups = new Map([[provider, [{ model, modelInfo }]]]);
      for (const definition of scoped?.models ?? []) {
        const models = groups.get(definition.provider) ?? [];
        if (models.some(({ model }) => model === definition.model))
          throw Error('Duplicate native managed model');
        models.push(definition);
        groups.set(definition.provider, models);
      }
      const history = new Map();
      for (const info of historicalModels ?? []) {
        const models = history.get(info.provider) ?? [];
        models.push(info);
        history.set(info.provider, models);
        // An adapter with no selectable models can resolve persisted
        // metadata. Its stream boundary still rejects every request.
        if (!groups.has(info.provider)) groups.set(info.provider, []);
      }
      const platform = new Map();
      for (const info of scoped?.platformModels ?? []) {
        const models = platform.get(info.provider) ?? [];
        models.push(info);
        platform.set(info.provider, models);
        // Public descriptors are resolved on demand. The Host publishes
        // the intersection for this account and owns every dispatch.
        if (!groups.has(info.provider)) groups.set(info.provider, []);
      }
      const disposers = [];
      const registeredModel = {
        dispose: () => {
          for (const dispose of disposers.reverse()) dispose();
        },
        llm: original(scope.llm),
        id,
      };
      setRegistration(registeredModel);
      for (const [provider, models] of groups) {
        const retained = history.get(provider);
        const platformModels = platform.get(provider);
        const metadata =
          models[0]?.modelInfo ?? retained?.[0] ?? platformModels?.[0];
        if (!metadata) throw Error('Native managed model metadata missing');
        disposers.push(
          registerManagedGatewayAdapter(scope.llm, {
            origin,
            capability,
            route: {
              provider,
              model: models[0]?.model ?? metadata.id,
              modelInfo: metadata,
              ...(scoped || !models.length ? { models } : {}),
              ...(retained && { historicalModels: retained }),
              ...(platformModels && {
                platformModels,
                platformModelDuringSync: account?.platformModelDuringSync,
              }),
              lifetime: signal,
              resolveCallReference,
              prepareSkillHistory: (outgoing, active) => {
                // A management notice carries display text. The Host proves
                // the actual reminder independently before provider dispatch.
                const messages = outgoing.messages.filter(
                  (message) => !isNativeScheduleChangeNotice(message),
                );
                const request =
                  messages.length === outgoing.messages.length
                    ? outgoing
                    : { ...outgoing, messages };
                return account?.prepareSkillHistory
                  ? account.prepareSkillHistory(request, active, () =>
                      readSkillInputAdmission(
                        scope,
                        currentSession(request.sessionId),
                        request,
                        delegations,
                        active,
                        promptFacts.canCompactBeforeStep,
                      ),
                    )
                  : Promise.resolve({ request });
              },
              observeSkillLoadContext: account?.observeSkillLoadContext,
              ...(modelAdapter.managedStream && account?.takeManagedTurnReceipt
                ? { managedStream: true }
                : {}),
              prepareAccountModelHistory:
                account?.prepareAccountModelHistory &&
                ((request) =>
                  account.prepareAccountModelHistory(
                    request,
                    !request.purpose && request.sessionId
                      ? delegations.automationInput(request.sessionId)
                      : undefined,
                    request.signal
                      ? globalThis.AbortSignal.any([request.signal, signal])
                      : signal,
                    !request.purpose && request.sessionId
                      ? delegations.personalMemoryInput(request.sessionId)
                      : undefined,
                  )),
              prepareTeamModelRequest: account?.prepareTeamModelRequest
                ? async (request) => {
                    const active = request.signal
                      ? globalThis.AbortSignal.any([request.signal, signal])
                      : signal;
                    const session = currentSession(request.sessionId);
                    const turn = session && delegations.turn(session);
                    const cursor = session ? session.seq - 1 : -1;
                    const readVocational =
                      !request.purpose &&
                      !!session &&
                      turn != null &&
                      request.tools?.some(({ name }) => isVocationalTool(name));
                    const readSubagent =
                      account.subagentChildEpoch &&
                      !!session &&
                      turn != null &&
                      request.purpose !== 'session-title';
                    const adopted =
                      (readVocational || readSubagent) &&
                      (await observePromptOrigins(
                        scope,
                        session,
                        cursor,
                        turn,
                        request.purpose ?? 'assistant',
                        delegations,
                        active,
                        promptFacts.canCompactBeforeStep,
                      ));
                    const compactionInput =
                      request.purpose === 'compaction' &&
                      adopted &&
                      !adopted.delegated &&
                      !adopted.teamRelay &&
                      !adopted.goal &&
                      !adopted.scheduled?.length &&
                      adopted.prompts.length === 1 &&
                      adopted.rootSessionId === session.id
                        ? adopted.prompts[0]
                        : undefined;
                    const vocationalClaim =
                      !!readVocational &&
                      promptFacts.vocationalClaim(session, adopted);
                    const projected =
                      (await account.prepareVocationalModelRequest?.(
                        request,
                        vocationalClaim,
                        active,
                      )) ?? request;
                    const team = withSearchLimits(
                      (await account.prepareTeamModelRequest(
                        projected,
                        async (sessionId, proofSignal) => {
                          if (delegations.isTeamChild(sessionId)) return true;
                          const session = scope.sessions.get(sessionId);
                          const turn = session
                            ? delegations.turn(session)
                            : null;
                          if (!session || turn === null) return false;
                          const origin = await observePromptOrigins(
                            scope,
                            session,
                            session.seq - 1,
                            turn,
                            'compaction',
                            delegations,
                            proofSignal,
                            promptFacts.canCompactBeforeStep,
                          );
                          return origin?.teamRelay === true;
                        },
                        readSubagent
                          ? {
                              epoch:
                                adopted?.subagentGrantEpoch ??
                                account.subagentChildEpoch(session.id),
                              tools:
                                !!adopted &&
                                !adopted.scheduled?.length &&
                                !adopted.goal &&
                                !adopted.teamRelay &&
                                (!adopted.delegated ||
                                  !!adopted.subagentGrantEpoch),
                            }
                          : undefined,
                        {
                          personalMemoryInput:
                            !request.purpose && request.sessionId
                              ? delegations.personalMemoryInput(
                                  request.sessionId,
                                )
                              : undefined,
                          automationInputId:
                            !request.purpose && request.sessionId
                              ? delegations.automationInput(request.sessionId)
                              : undefined,
                          ...(compactionInput &&
                            compactionInput.sessionId === session.id &&
                            compactionInput.parentSessionId === undefined &&
                            delegations.turn(session) === turn && {
                              compactionInput: { ...compactionInput, cursor },
                            }),
                          signal: active,
                        },
                      )) ?? { request: projected },
                    );
                    if (vocationalClaim !== 'team-return') return team;
                    if (!team.finalize) {
                      promptFacts.recordVocationalDispatch(
                        session,
                        team.request.tools,
                      );
                      return team;
                    }
                    return {
                      ...team,
                      finalize(outgoing) {
                        const final = team.finalize(outgoing);
                        promptFacts.recordVocationalDispatch(
                          session,
                          (final?.request ?? outgoing).tools,
                        );
                        return final;
                      },
                    };
                  }
                : limitSearch
                  ? async (request) => withSearchLimits({ request })
                  : undefined,
            },
          }),
        );
        const actual = await scope.llm.listModels(provider);
        if (
          actual.length !== models.length ||
          !models.every(({ model }) => actual.some(({ id }) => id === model))
        )
          throw Error('Native managed model was not registered');
      }
      if (scoped) {
        const outer = { global: true, prepend: true };
        disposers.push(
          scope.on(
            'system-prompt/assemble',
            managedModelPrompt(
              select,
              scoped.rules,
              { provider, model },
              signal,
              managed?.readAccountModel,
              account?.subagentChildEpoch,
              account?.withTurnPrep,
            ),
            outer,
          ),
          scope.on(
            'agent/request',
            managedModelRequest(
              select,
              scoped.rules,
              { provider, model },
              signal,
              managed?.readAccountModel,
              account?.subagentChildEpoch,
              account?.withTurnDispatch,
            ),
            outer,
          ),
        );
      }
      if (!scoped && (pinDefault || account?.withTurnPrep)) {
        // A retained session can propose its previous route. Use the
        // current Host route for new requests, preserving explicit effort
        // choices on that route and leaving the journal intact.
        const outer = { global: true, prepend: true };
        disposers.push(
          scope.on(
            'system-prompt/assemble',
            (_assembly, context, next) => {
              const assemble = async () => {
                const prompt = await next();
                signal.throwIfAborted();
                return pinDefault
                  ? {
                      ...prompt,
                      variables: { ...prompt.variables, provider, model },
                    }
                  : prompt;
              };
              return account?.withTurnPrep &&
                context.agent &&
                isNativeOrdinaryRoot(context.agent.session.header)
                ? account.withTurnPrep(context, assemble, signal)
                : assemble();
            },
            outer,
          ),
          scope.on(
            'agent/request',
            async (request, next) => {
              const configure = (config) => {
                request.signal.throwIfAborted();
                signal.throwIfAborted();
                if (
                  !pinDefault ||
                  (config.provider === provider && config.model === model)
                )
                  return config;
                return {
                  ...config,
                  provider,
                  model,
                  reasoningEffort: undefined,
                };
              };
              return account?.withTurnDispatch &&
                isNativeOrdinaryRoot(request.agent.session.header)
                ? account.withTurnDispatch(
                    request.agent,
                    request.signal,
                    next,
                    configure,
                    signal,
                    undefined,
                    { turn: request.turn, step: request.step },
                  )
                : configure(await next());
            },
            outer,
          ),
        );
      }
      // Compute this from the route actually installed above, on the
      // same native owner that publishes the authenticated adapter ID.
      registeredModel.rootModelRouting =
        managed?.accountRootModelRoutingProof?.(
          modelAdapter,
          Boolean(scoped && managed.readAccountModel),
        );
    },
  );
}
