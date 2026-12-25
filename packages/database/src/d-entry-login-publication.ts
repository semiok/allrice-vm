import { AsyncLocalStorage } from 'node:async_hooks';

type Login = { personId: string; loginSessionId: string };
const key = Symbol.for('allrice.d-entry.login-http-publication');
const host = globalThis as typeof globalThis & {
  [key]?: AsyncLocalStorage<{ login?: Login }>;
};
const publication = (host[key] ??= new AsyncLocalStorage());

export function withDEntryLoginHttpPublication<T>(
  handle: (current: () => Login | undefined) => T,
) {
  const state: { login?: Login } = {};
  return publication.run(state, () => handle(() => state.login));
}

export function bindDEntryLoginHttpPublication(login: Login) {
  const state = publication.getStore();
  if (!state) return false;
  state.login = login;
  return true;
}
