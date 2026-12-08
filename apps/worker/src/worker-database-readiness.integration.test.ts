import { queueSummary } from '@allrice/database';
import { createPostgresShortReadPool } from '@allrice/person-vm';
import { expect, it, vi } from 'vitest';
import * as database from '../../../packages/database/src/core/client.ts';
import { createRuntimeFixtureDatabase } from '../../../packages/database/src/runtime.fixture.ts';
import { createWorkerDatabaseReadiness } from './worker-database-readiness.js';

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'bounds a PostgreSQL readiness read behind a real table lock and recovers once released',
  async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    const pool = createPostgresShortReadPool(db.options, {
      max: 4,
      retain: true,
    });
    const read: NonNullable<
      ReturnType<typeof database.getDatabase>['shortRead']
    > = (signal, use, options) => pool.read(signal, use, undefined, options);
    const source = Object.assign(db, {
      shortRead: Object.assign(read, { project: pool.project }),
    });
    const current = vi.spyOn(database, 'getDatabase').mockReturnValue(source);
    const wake = vi.fn();
    const probe = vi.fn(async (signal: AbortSignal) => {
      await queueSummary(signal);
    });
    const readiness = createWorkerDatabaseReadiness(probe, wake);
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held!: () => void;
    const locked = new Promise<void>((resolve) => {
      held = resolve;
    });
    let blocking: Promise<unknown> | undefined;
    try {
      await readiness.refresh();
      expect(readiness.ready).toBe(true);
      blocking = db.begin(async (tx) => {
        await tx`lock table allrice_jobs in access exclusive mode`;
        held();
        await released;
      });
      await Promise.race([blocking, locked]);
      const first = readiness.refresh(true);
      expect(readiness.refresh(true)).toBe(first);
      await first;
      expect(readiness.lastError).toMatch(
        /WORKER_READINESS_DEADLINE|canceling statement due to lock timeout/,
      );
      expect(readiness.ready).toBe(false);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(wake).not.toHaveBeenCalled();
      release();
      await blocking;
      await readiness.refresh(true);
      expect(readiness.ready).toBe(true);
      expect(wake).toHaveBeenCalledOnce();
    } finally {
      release();
      await Promise.allSettled([blocking, readiness.close()]);
      current.mockRestore();
      await pool.close();
      await fixture.close();
    }
  },
  30_000,
);
