import { z } from 'zod';

const schema = z.object({
  employees: z.array(
    z.object({
      id: z.uuid(),
      workspaceId: z.uuid(),
      name: z.string(),
      available: z.boolean(),
      snapshotTooLarge: z.boolean().optional(),
    }),
  ),
  tasks: z.array(
    z.object({
      id: z.string(),
      sessionId: z.string(),
      employeeId: z.uuid(),
      threadId: z.uuid().optional(),
      sessionTitle: z.string().optional(),
    }),
  ),
});

type ScheduleDirectory = z.infer<typeof schema>;
const catalogRecords = z.array(
  z.looseObject({ id: z.string(), sessionId: z.string(), status: z.string() }),
);
type ScheduleSnapshot = {
  directory: ScheduleDirectory;
  catalog?: { manager: boolean; records: z.infer<typeof catalogRecords> };
};
const key = Symbol.for('allrice.d-entry.schedule-directory');
const authorityKey = Symbol.for('allrice.d-entry.schedule-directory-authority');
const changed = 'allrice:d-entry:schedule-directory';
const legacySnapshots = new WeakMap<ScheduleDirectory, ScheduleSnapshot>();

function publish(
  target: Document,
  value: ScheduleDirectory | ScheduleSnapshot | null,
) {
  if ((Reflect.get(target, key) ?? null) === value) return;
  Object.defineProperty(target, key, {
    configurable: true,
    value,
  });
  target.dispatchEvent(new Event(changed));
}

export function publishScheduleDirectory(value: unknown) {
  if (Reflect.has(document, authorityKey)) return;
  const parsed = schema.safeParse(value);
  publish(document, parsed.success ? parsed.data : null);
}

/** One document-local publication owner per account carrier. Catalog records
 * and employee/task links come from the same authorized server response. */
export function createAccountScheduleDirectory(workspaceId: string) {
  const target = document;
  const owner = Symbol();
  Reflect.set(target, authorityKey, owner);
  publish(target, null);
  const isCurrent = () => Reflect.get(target, authorityKey) === owner;
  return {
    isCurrent,
    clear() {
      if (isCurrent()) publish(target, null);
    },
    commit(directoryValue: unknown, recordsValue: unknown, manager: boolean) {
      if (!isCurrent()) return false;
      const directory = schema.safeParse(directoryValue);
      const records = catalogRecords.safeParse(recordsValue);
      if (!directory.success || !records.success) return false;
      const employees = new Map(
        directory.data.employees.map((row) => [row.id, row]),
      );
      const tasks = new Map(directory.data.tasks.map((row) => [row.id, row]));
      const ids = new Set(records.data.map(({ id }) => id));
      if (
        directory.data.employees.some(
          (row) => row.workspaceId !== workspaceId,
        ) ||
        directory.data.tasks.some((row) => !employees.has(row.employeeId)) ||
        ids.size !== records.data.length ||
        tasks.size !== directory.data.tasks.length ||
        tasks.size !== ids.size ||
        records.data.some(
          (row) => tasks.get(row.id)?.sessionId !== row.sessionId,
        )
      )
        return false;
      publish(target, {
        directory: directory.data,
        catalog: { manager, records: records.data },
      });
      return true;
    },
  };
}

export function getScheduleSnapshot(): ScheduleSnapshot | null {
  const value = Reflect.get(document, key) as
    ScheduleDirectory | ScheduleSnapshot | null | undefined;
  if (!value) return null;
  if (hasAccountScheduleDirectory()) return 'catalog' in value ? value : null;
  if (!('employees' in value)) return null;
  // Profile documents publish the directory on its own. Preserve its existing
  // handoff while giving external-store readers a stable snapshot identity.
  let snapshot = legacySnapshots.get(value);
  if (!snapshot) {
    snapshot = { directory: value };
    legacySnapshots.set(value, snapshot);
  }
  return snapshot;
}

export function hasAccountScheduleDirectory(): boolean {
  return Reflect.has(document, authorityKey);
}

export function getScheduleDirectory(): ScheduleDirectory | null {
  return getScheduleSnapshot()?.directory ?? null;
}

export function subscribeScheduleDirectory(notify: () => void) {
  document.addEventListener(changed, notify);
  return () => document.removeEventListener(changed, notify);
}

const managerKey = Symbol.for('allrice.d-entry.schedule-manager');

export function registerScheduleManager() {
  const manager = new AbortController();
  (Reflect.get(document, managerKey) as AbortController | undefined)?.abort();
  Reflect.set(document, managerKey, manager);
  return () => {
    manager.abort();
    if (Reflect.get(document, managerKey) === manager)
      Reflect.deleteProperty(document, managerKey);
  };
}

export function scheduleManagerSignal(): AbortSignal | undefined {
  return (Reflect.get(document, managerKey) as AbortController | undefined)
    ?.signal;
}
