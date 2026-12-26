/** Isolated synthetic fixture; never imported by a production entrypoint. */
import { randomUUID } from 'node:crypto';
import {
  readFile,
  readdir,
  mkdtemp,
  realpath,
  rm,
  lstat,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorageAdapter } from '../../storage/src/index.ts';
import postgres from 'postgres';
import type { RequestContext } from '@allrice/contracts';
import {
  closeInjectedDatabaseShortReads,
  withFixtureDiagnosticsDatabaseClosed,
} from './core/client.ts';
import { assertRuntimeFixtureDatabase } from './runtime-fixture-database.ts';
const stores = new WeakMap<ReturnType<typeof postgres>, LocalStorageAdapter>();
export function runtimeFixtureStorage(db: ReturnType<typeof postgres>) {
  const storage = stores.get(db);
  if (!storage) throw Error('Isolated fixture storage required');
  return storage;
}

export interface RuntimeFixtureCleanupProof {
  schema: string;
  schemaRemoved: boolean;
  storageRoot: string | null;
  storageRemoved: boolean;
  databaseClosed: boolean;
  adminClosed: boolean;
  isolatedDatabaseRemoved?: boolean;
  failure?: {
    stage:
      | 'database-close'
      | 'schema-drop'
      | 'schema-absence'
      | 'admin-close'
      | 'storage-removal'
      | 'isolated-database-drop';
    sqlState?: string;
  };
}
export function runtimeFixtureCleanupSqlState(error: unknown) {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? error.code
      : undefined;
  return typeof code === 'string' &&
    ['55P03', '57014', '25P04', '40P01', '53300', '57P01', '08006'].includes(
      code,
    )
    ? code
    : undefined;
}
export class RuntimeFixtureInitializationError extends Error {
  constructor(
    readonly cleanup: RuntimeFixtureCleanupProof,
    cause: unknown,
  ) {
    super('runtime_fixture_initialization_failed', { cause });
  }
}
export class RuntimeFixtureCleanupError extends Error {
  constructor(readonly cleanup: RuntimeFixtureCleanupProof) {
    super('runtime_fixture_cleanup_unconfirmed');
  }
}

export async function createRuntimeFixtureDatabase(
  options: {
    // Fault-injection suites must never borrow a relation from CI's public DB.
    ownSchemaOnly?: true;
    /** PostgreSQL advisory locks are database scoped and cross schema fences. */
    ownDatabase?: true;
    signal?: AbortSignal;
    throughMigration?:
      | '0096_assistant_pricing.sql'
      | '0100_tenant_scoped_resource_quotas.sql'
      | '0101_development_cooperation.sql'
      | '0201_workbench_file_policies.sql'
      | '0210_current_employee_execution_binding.sql'
      | '0217_brand_content_feedback.sql'
      | '0223_agent_preferences.sql'
      | '0228_repository_review_jobs.sql'
      | '0232_employee_memory_operations.sql'
      | '0235_persona_runtime_package_compatibility.sql'
      | '0239_workbench_file_favorites.sql'
      | '0279_d_entry_concurrency_indexes.sql';
  } = {},
) {
  if (options.ownSchemaOnly !== undefined && options.ownSchemaOnly !== true)
    throw Error('Unsupported isolated search path');
  if (
    options.throughMigration !== undefined &&
    ![
      '0096_assistant_pricing.sql',
      '0100_tenant_scoped_resource_quotas.sql',
      '0101_development_cooperation.sql',
      '0201_workbench_file_policies.sql',
      '0210_current_employee_execution_binding.sql',
      '0217_brand_content_feedback.sql',
      '0223_agent_preferences.sql',
      '0228_repository_review_jobs.sql',
      '0232_employee_memory_operations.sql',
      '0235_persona_runtime_package_compatibility.sql',
      '0239_workbench_file_favorites.sql',
      '0279_d_entry_concurrency_indexes.sql',
    ].includes(options.throughMigration)
  )
    throw Error('Unsupported isolated migration checkpoint');
  const value = process.env.ALLRICE_TEST_DATABASE_URL;
  if (!value) throw Error('Dedicated ALLRICE_TEST_DATABASE_URL required');
  const url = new URL(value);
  assertRuntimeFixtureDatabase(url);
  const { signal } = options;
  signal?.throwIfAborted();
  const schema = `p25_${randomUUID().replaceAll('-', '')}`;
  const databaseName = options.ownDatabase
    ? `allrice_a4_${randomUUID().replaceAll('-', '')}`
    : undefined;
  let databaseAdmin: ReturnType<typeof postgres> | undefined;
  let admin: ReturnType<typeof postgres> | undefined;
  let db: ReturnType<typeof postgres> | undefined;
  let storageRoot: string | undefined;
  let storageAttempted = false;
  let databaseClosing: Promise<void> | undefined;
  const closeDatabase = () =>
    db &&
    (databaseClosing ??= Promise.allSettled([
      closeInjectedDatabaseShortReads(db),
      db.end({ timeout: 5 }),
    ]).then((results) => {
      for (const result of results)
        if (result.status === 'rejected') throw result.reason;
    }));
  const cancelDatabase = () => {
    void closeDatabase()?.catch(() => {});
  };
  let disposal: Promise<RuntimeFixtureCleanupProof> | undefined;
  const dispose = () => {
    if (disposal) return disposal;
    async function cleanup(diagnosticsFailure?: unknown) {
      const proof: RuntimeFixtureCleanupProof = {
        schema,
        schemaRemoved: false,
        storageRoot: storageRoot ?? null,
        storageRemoved: !storageAttempted,
        databaseClosed: !db,
        adminClosed: !admin,
      };
      function recordFailure(
        stage: NonNullable<RuntimeFixtureCleanupProof['failure']>['stage'],
        error?: unknown,
      ) {
        const sqlState = runtimeFixtureCleanupSqlState(error);
        proof.failure ??= { stage, ...(sqlState && { sqlState }) };
      }
      signal?.removeEventListener('abort', cancelDatabase);
      try {
        await closeDatabase();
        if (diagnosticsFailure) throw diagnosticsFailure;
        proof.databaseClosed = true;
      } catch (error) {
        recordFailure('database-close', error);
      }
      if (!databaseName && admin && /^p25_[a-f0-9]{32}$/.test(schema)) {
        let stage: 'schema-drop' | 'schema-absence' = 'schema-drop';
        try {
          // The generated UUID is owned by this call, including an ambiguous
          // CREATE acknowledgement. Never target another schema or search_path.
          await admin.unsafe(`drop schema if exists "${schema}" cascade`);
          stage = 'schema-absence';
          const [row] = await admin<
            { absent: boolean }[]
          >`select to_regnamespace(${schema}) is null as absent`;
          proof.schemaRemoved = row?.absent === true;
          if (!proof.schemaRemoved) recordFailure(stage);
        } catch (error) {
          recordFailure(stage, error);
        }
      }
      try {
        await admin?.end({ timeout: 5 });
        proof.adminClosed = true;
      } catch (error) {
        recordFailure('admin-close', error);
      }
      if (databaseName && databaseAdmin) {
        proof.isolatedDatabaseRemoved = false;
        try {
          if (proof.databaseClosed && proof.adminClosed) {
            await databaseAdmin.unsafe(
              `drop database if exists "${databaseName}"`,
            );
            const [row] = await databaseAdmin<
              { absent: boolean }[]
            >`select not exists
              (select 1 from pg_database where datname=${databaseName}) as absent`;
            proof.isolatedDatabaseRemoved = row?.absent === true;
            // Confirmed database removal proves absence of its schema without
            // first taking a cascading relation lock for every fixture object.
            proof.schemaRemoved = proof.isolatedDatabaseRemoved;
            if (!proof.isolatedDatabaseRemoved)
              recordFailure('isolated-database-drop');
          }
        } catch (error) {
          recordFailure('isolated-database-drop', error);
        }
        try {
          await databaseAdmin.end({ timeout: 5 });
        } catch (error) {
          proof.adminClosed = false;
          recordFailure('admin-close', error);
        }
      }
      if (storageRoot && proof.databaseClosed) {
        try {
          await rm(storageRoot, { recursive: true, force: true });
          proof.storageRemoved = await lstat(storageRoot).then(
            () => false,
            (error: unknown) => {
              if (
                error &&
                typeof error === 'object' &&
                'code' in error &&
                error.code === 'ENOENT'
              )
                return true;
              throw error;
            },
          );
          if (!proof.storageRemoved) recordFailure('storage-removal');
        } catch (error) {
          recordFailure('storage-removal', error);
          proof.storageRemoved = false;
        }
      }
      // A failed mkdtemp with no returned path is not proof of filesystem absence.
      if (db && proof.databaseClosed) stores.delete(db);
      return proof;
    }
    if (!databaseName) return (disposal = cleanup());
    const isolatedUrl = new URL(url);
    isolatedUrl.pathname = `/${databaseName}`;
    return (disposal = withFixtureDiagnosticsDatabaseClosed(
      isolatedUrl.toString(),
      cleanup,
    ));
  };
  try {
    if (databaseName) {
      databaseAdmin = postgres(url.toString(), {
        max: 1,
        onnotice: () => {},
        connect_timeout: 5,
        connection: { application_name: schema, statement_timeout: 10_000 },
      });
      await databaseAdmin.unsafe(
        `create database "${databaseName}" template template0`,
      );
      url.pathname = `/${databaseName}`;
    }
    admin = postgres(url.toString(), {
      max: 1,
      onnotice: () => {},
      connect_timeout: 5,
      connection: {
        application_name: schema,
        lock_timeout: 5000,
        statement_timeout: 5000,
      },
    });
    // Extensions belong to the test database, independent of any disposable
    // fixture schema. On a fresh database, the first migration would otherwise
    // install them in the fixture's search path and leave them there on timeout.
    await admin.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(20260907, 1)`;
      await tx`create extension if not exists vector with schema public`;
      await tx`create extension if not exists pg_trgm with schema public`;
      const misplaced = await tx<{ extname: string; schema: string }[]>`
        select e.extname, n.nspname as schema
        from pg_extension e join pg_namespace n on n.oid = e.extnamespace
        where e.extname in ('vector', 'pg_trgm') and n.nspname <> 'public'
        order by e.extname
      `;
      if (misplaced.length)
        throw Error(
          `Test extensions must be in public: ${misplaced.map(({ extname, schema }) => `${extname} in ${schema}`).join(', ')}`,
        );
    });
    await admin.unsafe(`create schema "${schema}"`);
    signal?.throwIfAborted();
    // An incremental checkpoint must not borrow tables introduced by later
    // migrations from a fully migrated public schema (as CI db:setup has).
    const ownSchemaOnly = options.throughMigration || options.ownSchemaOnly;
    const searchPath = ownSchemaOnly ? schema : `${schema},public`;
    url.searchParams.set('options', `-csearch_path=${searchPath}`);
    db = postgres(url.toString(), {
      max: 10,
      onnotice: () => {},
      connect_timeout: 5,
      connection: { application_name: schema },
    });
    signal?.addEventListener('abort', cancelDatabase, { once: true });
    storageAttempted = true;
    storageRoot = await mkdtemp(join(tmpdir(), 'allrice-p25-artifacts-'));
    // macOS tmpdir is /var/..., a symlink to /private/var/...: code under test
    // that requires realpath(path) === path must see the canonical root.
    storageRoot = await realpath(storageRoot);
    stores.set(db, new LocalStorageAdapter(storageRoot));
    const migrations = new URL('../migrations/', import.meta.url);
    await db.begin(async (tx) => {
      // Historical bootstrap SQL uses extension types/operators installed in
      // public. This transaction-local path expires before the checkpoint pool
      // is returned; subsequent migration/runtime readers remain own-only.
      if (ownSchemaOnly)
        await tx`select set_config('search_path', ${`${schema},public`}, true)`;
      const files = (await readdir(migrations))
        .filter((f) => f.endsWith('.sql'))
        .sort();
      if (options.throughMigration && !files.includes(options.throughMigration))
        throw Error('Isolated migration checkpoint missing');
      for (const file of files) {
        if (options.throughMigration && file > options.throughMigration) break;
        await tx.unsafe(await readFile(new URL(file, migrations), 'utf8'));
      }
    });
    signal?.throwIfAborted();
    return {
      db,
      storageRoot,
      ...(options.ownDatabase && { databaseUrl: url.toString() }),
      async close() {
        const proof = await dispose();
        if (
          !proof.schemaRemoved ||
          !proof.storageRemoved ||
          !proof.databaseClosed ||
          !proof.adminClosed ||
          proof.isolatedDatabaseRemoved === false
        )
          throw new RuntimeFixtureCleanupError(proof);
        return proof;
      },
    };
  } catch (error) {
    throw new RuntimeFixtureInitializationError(await dispose(), error);
  }
}

/** Tenant/member/job identity only: no assistant or runtime state is created. */
export async function runFixture(db: ReturnType<typeof postgres>) {
  const organizationId = randomUUID(),
    workspaceId = randomUUID(),
    user = randomUUID(),
    runId = randomUUID(),
    jobId = randomUUID(),
    workerId = randomUUID(),
    leaseToken = randomUUID();
  await db`insert into allrice_users(id,email,display_name,password_hash) values(${user},${`${user}@example.test`},'Run fixture','not-login')`;
  await db`insert into allrice_organizations(id,slug,name) values(${organizationId},${`run-${organizationId}`},'Run fixture')`;
  await db`insert into allrice_workspaces(id,organization_id,slug,name) values(${workspaceId},${organizationId},'test','Run fixture')`;
  await db`insert into allrice_memberships(id,organization_id,workspace_id,user_id,role) values(${randomUUID()},${organizationId},${workspaceId},${user},'admin')`;
  await db`insert into allrice_runs(id,organization_id,workspace_id,owner_id,state,execution_spec,input) values(${runId},${organizationId},${workspaceId},${user},'running','{}','{}')`;
  await db`insert into allrice_jobs(id,organization_id,workspace_id,owner_id,run_id,status,idempotency_key,timeout_at,payload,worker_id,lease_token,claimed_at,heartbeat_at,lease_expires_at)
    values(${jobId},${organizationId},${workspaceId},${user},${runId},'running',${randomUUID()},clock_timestamp()+interval '10 minutes','{"schemaVersion":1,"type":"allrice.employee.run","input":{}}',${workerId},${leaseToken},clock_timestamp(),clock_timestamp(),clock_timestamp()+interval '10 minutes')`;
  const context: RequestContext = {
    actor: { type: 'user', id: user },
    organizationId,
    workspaceId,
    requestId: randomUUID(),
    sessionId: randomUUID(),
    authenticatedAt: new Date().toISOString(),
    memberships: [],
  };
  return {
    task: {
      scope: { organizationId, workspaceId, projectId: null as string | null },
      runId,
      rootRunId: runId,
      parentRunId: null,
      chatSessionId: null as string | null,
      frozenConfiguration: {
        employeeVersionId: null as string | null,
        digest: `sha256:${'a'.repeat(64)}`,
      },
    },
    context,
    worker: { jobId, workerId, leaseToken, generation: 1 },
  };
}

export { runtimeTaskFixture } from './runtime-task.fixture.ts';
