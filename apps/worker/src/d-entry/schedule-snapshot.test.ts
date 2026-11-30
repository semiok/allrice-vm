import { randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { readNativeScheduleSnapshot } from '../../dsh/allrice-native-schedule-snapshot.mjs';
import { projectNativeScheduleSnapshot } from './schedule-snapshot.js';

it('reads only the expected committed schedule domain and projects its native records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'allrice-schedule-snapshot-'));
  const employee = randomUUID();
  const where = join(
    root,
    '.allrice',
    'employees',
    employee,
    'dsh',
    'storages',
    'schedule.json',
  );
  const signal = new AbortController().signal;
  try {
    expect(await readNativeScheduleSnapshot(root, employee, signal)).toBeNull();
    expect(await readdir(root)).toEqual([]);
    await mkdir(dirname(where), { recursive: true });
    const record = {
      id: 'water',
      title: '喝水提醒',
      prompt: 'drink water',
      kind: 'every',
      everySeconds: 60,
      scheduledAt: '2028-01-01T00:00:00.000Z',
    };
    const snapshot = {
      unit: { name: 'schedule', version: 1 },
      global: null,
      tables: { tasks: { water: { sessionId: 'retained', record } } },
    };
    await writeFile(where, JSON.stringify(snapshot));
    expect(
      projectNativeScheduleSnapshot(
        await readNativeScheduleSnapshot(root, employee, signal),
      ),
    ).toEqual([{ ...record, sessionId: 'retained', status: 'active' }]);
    expect(() =>
      projectNativeScheduleSnapshot({
        ...snapshot,
        unit: { name: 'schedule', version: 2 },
      }),
    ).toThrow();
    expect(() =>
      projectNativeScheduleSnapshot({
        ...snapshot,
        tables: { tasks: { wrongKey: snapshot.tables.tasks.water } },
      }),
    ).toThrow('NATIVE_SCHEDULE_SNAPSHOT_UNAVAILABLE');
    await writeFile(where, 'null');
    await expect(
      readNativeScheduleSnapshot(root, employee, signal),
    ).rejects.toThrow('NATIVE_SCHEDULE_SNAPSHOT_UNAVAILABLE');
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

it('refuses file and directory symlinks, path injection and cancellation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'allrice-schedule-snapshot-'));
  const employee = randomUUID();
  const store = join(
    root,
    '.allrice',
    'employees',
    employee,
    'dsh',
    'storages',
  );
  const signal = new AbortController().signal;
  try {
    const other = join(root, 'other');
    await mkdir(other);
    await writeFile(join(other, 'schedule.json'), '{}');
    await mkdir(dirname(store), { recursive: true });
    await symlink(other, store);
    await expect(
      readNativeScheduleSnapshot(root, employee, signal),
    ).rejects.toThrow('NATIVE_SCHEDULE_SNAPSHOT_UNAVAILABLE');
    await rm(store);
    await mkdir(store);
    await symlink(join(other, 'schedule.json'), join(store, 'schedule.json'));
    await expect(
      readNativeScheduleSnapshot(root, employee, signal),
    ).rejects.toMatchObject({ code: 'ELOOP' });
    await expect(
      readNativeScheduleSnapshot(root, '../outside', signal),
    ).rejects.toThrow('NATIVE_SCHEDULE_SNAPSHOT_UNAVAILABLE');
    const cancelled = Error('manager unmounted');
    await expect(
      readNativeScheduleSnapshot(root, employee, AbortSignal.abort(cancelled)),
    ).rejects.toBe(cancelled);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
