import { loginLandingSessionParam } from '@allrice/contracts';

export const loginLandingScript = `(() => {
  const url = new URL(location.href);
  const key = ${JSON.stringify(loginLandingSessionParam)};
  const session = url.searchParams.get(key);
  if (!session) return;
  url.searchParams.delete(key);
  window.history.replaceState({ ...history.state, [key]: session }, '', url);
})();`;
