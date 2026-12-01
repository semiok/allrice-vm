const serviceUrl = 'postgres://allrice:allrice@127.0.0.1:54329/allrice';

export function workerDatabaseUrl(env) {
  if (env.ALLRICE_CI_WORKER_DATABASES !== '1') return undefined;
  if (
    env.GITHUB_ACTIONS !== 'true' ||
    !/^[1-4]$/.test(env.VITEST_POOL_ID ?? '')
  )
    throw Error(
      'CI worker databases require the disposable PostgreSQL service',
    );
  const assigned = serviceUrl + '_ci_' + env.VITEST_POOL_ID;
  if (![serviceUrl, assigned].includes(env.ALLRICE_TEST_DATABASE_URL))
    throw Error('CI worker database URL does not match its pool');
  return assigned;
}
