import { isNativeForkHeader } from './allrice-native-run-journal.mjs';

const cordisOriginal = Symbol.for('cordis.original');
export const original = (value) => value?.[cordisOriginal] ?? value;

export function isNativeOrdinaryRoot(header) {
  return (
    isNativeForkHeader(header) ||
    (!header.parentSession && !header.isSeeded && header.origin === undefined)
  );
}

/** Mask inherited managed tools before RC.4 takes a declaration snapshot. */
export function restrictNativeRootTools(scope, names) {
  const restrictions = new Map();
  function restrict(agent) {
    if (!isNativeOrdinaryRoot(agent.session.header))
      restrictions.set(agent, agent.ctx.tools.restrict({ deny: names }));
  }
  const stopCreate = scope.on('agent/created', ({ agent }) => restrict(agent), {
    global: true,
  });
  const stopDispose = scope.on(
    'agent/disposed',
    ({ agent }) => {
      restrictions.get(agent)?.();
      restrictions.delete(agent);
    },
    { global: true },
  );
  for (const agent of scope.agents.list()) restrict(agent);
  return () => {
    stopCreate();
    stopDispose();
    for (const release of restrictions.values()) release();
    restrictions.clear();
  };
}
