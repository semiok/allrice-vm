import { expect, it } from 'vitest';
import { workerDatabaseUrl } from './ci-test-database.mjs';

const url = 'postgres://allrice:allrice@127.0.0.1:54329/allrice';
const env = {
  ALLRICE_CI_WORKER_DATABASES: '1',
  GITHUB_ACTIONS: 'true',
  ALLRICE_TEST_DATABASE_URL: url,
};

it('assigns separate template clones and preserves the same pool on setup rerun', () => {
  expect(workerDatabaseUrl({})).toBeUndefined();
  expect(workerDatabaseUrl({ ...env, VITEST_POOL_ID: '1' })).toBe(
    url + '_ci_1',
  );
  expect(workerDatabaseUrl({ ...env, VITEST_POOL_ID: '2' })).toBe(
    url + '_ci_2',
  );
  expect(
    workerDatabaseUrl({
      ...env,
      VITEST_POOL_ID: '2',
      ALLRICE_TEST_DATABASE_URL: url + '_ci_2',
    }),
  ).toBe(url + '_ci_2');
});

it('rejects wrong services, pool IDs and previously assigned foreign clones', () => {
  for (const overrides of [
    { GITHUB_ACTIONS: 'false' },
    { VITEST_POOL_ID: '5' },
    { ALLRICE_TEST_DATABASE_URL: url + '_ci_2' },
    { ALLRICE_TEST_DATABASE_URL: url.replace('54329', '5432') },
  ])
    expect(() =>
      workerDatabaseUrl({ ...env, VITEST_POOL_ID: '1', ...overrides }),
    ).toThrow();
});
