// Staged in the isolated Guest by the benchmark loader.
export function installGuestPhases(scope, unwrap, turnIdentity, hash, write) {
  const signals = new WeakMap();
  const sessions = new WeakMap();
  const restores = [];
  const observed = new WeakSet();
  const eventKinds = new Set([
    'turn/start',
    'turn/end',
    'step/start',
    'step/end',
    'system/message',
    'user/message',
    'request/header',
    'assistant/message',
    'tool/call',
    'tool/result',
  ]);
  let sequence = 0;

  function mark(kind, identity, work, eventKind) {
    if (!identity) return work();
    const phaseKey = hash(
      process.pid + ':' + process.hrtime.bigint() + ':' + ++sequence,
    );
    const record = (phase, cursor) =>
      write({
        stage: 'guest.phase',
        kind,
        phase,
        phaseKey,
        ...identity,
        eventKind,
        cursor,
        atGuestMonoMs: Number(process.hrtime.bigint()) / 1e6,
      });
    record('start');
    try {
      const result = work();
      if (result && typeof result.then === 'function')
        void result.then(
          () => record('end'),
          () => record('error'),
        );
      else record('end', eventKind ? result?.seq : undefined);
      return result;
    } catch (error) {
      record('error');
      throw error;
    }
  }

  function observe(target, member, identify, kind, eventKind) {
    const original = target[member];
    if (typeof original !== 'function')
      throw Error('BENCH_GUEST_PHASE_ANCHOR ' + member);
    const descriptor = Object.getOwnPropertyDescriptor(target, member);
    Object.defineProperty(target, member, {
      configurable: true,
      writable: true,
      value(...args) {
        return mark(
          kind,
          identify(args),
          () => Reflect.apply(original, this, args),
          eventKind?.(args),
        );
      },
    });
    const reference = new WeakRef(target);
    restores.push(() => {
      const attached = reference.deref();
      if (!attached) return;
      if (descriptor) Object.defineProperty(attached, member, descriptor);
      else delete attached[member];
    });
  }

  function identify(session, turn, step) {
    return {
      sessionKey: hash(session.id),
      turn,
      step,
      ...turnIdentity(session.id),
    };
  }

  function watchSession(session) {
    if (observed.has(session)) return;
    observed.add(session);
    observe(
      session,
      'append',
      ([event, data]) => {
        if (event === 'turn/start') return identify(session, data.turn, 1);
        if (eventKinds.has(event)) return sessions.get(session);
      },
      'event-append',
      ([event]) => event,
    );
  }

  function bind({ agent, signal, turn, step }) {
    const session = unwrap(agent.session);
    watchSession(session);
    const identity = identify(session, turn, step);
    signals.set(signal, identity);
    sessions.set(session, identity);
    return identity;
  }
  const hooks = { global: true, prepend: true };
  scope.on(
    'agent/created',
    ({ agent }) => {
      watchSession(unwrap(agent.session));
    },
    hooks,
  );
  scope.on(
    'session/event',
    (live, event) => {
      const session = unwrap(live);
      if (event.type === 'turn/start') {
        sessions.set(session, identify(session, event.data.turn, 1));
      } else if (event.type === 'step/end') {
        sessions.set(
          session,
          identify(session, event.data.turn, event.data.step + 1),
        );
      } else if (event.type === 'turn/end') {
        sessions.delete(session);
      }
    },
    hooks,
  );
  observe(
    unwrap(scope.systemPrompt),
    'assemble',
    ([context]) => {
      if (!context?.agent || !context.signal) return;
      const session = unwrap(context.agent.session);
      const current = sessions.get(session);
      if (current)
        return bind({
          agent: context.agent,
          signal: context.signal,
          turn: current.turn,
          step: current.step,
        });
    },
    'preStep-assembly',
  );
  scope.on(
    'agent/pre-step',
    (payload, next) => mark('preStep', bind(payload), next),
    hooks,
  );
  scope.on(
    'agent/request',
    (payload, next) => mark('request-config', bind(payload), next),
    hooks,
  );
  observe(
    unwrap(scope.llm),
    'prepareCall',
    ([, signal]) => signals.get(signal),
    'prepareCall',
  );
  observe(
    unwrap(scope.systemPrompt),
    'refreshContext',
    ([, context]) => signals.get(context?.signal),
    'context-refresh',
  );
  scope.on('dispose', () => {
    for (const restore of restores.reverse()) restore();
  });

  return {
    history(kind, read, owner, session, ...args) {
      const stored = sessions.get(unwrap(session));
      return mark(
        kind,
        stored && { ...stored, ...turnIdentity(session.id) },
        () => read(owner, session, ...args),
      );
    },
  };
}
