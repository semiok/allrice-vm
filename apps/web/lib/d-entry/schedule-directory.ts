import { EmployeeAccentColorSchema } from '@allrice/contracts';
import { z } from 'zod';

const schema = z.object({
  employees: z.array(
    z.object({
      id: z.uuid(),
      workspaceId: z.uuid(),
      name: z.string(),
      accentColor: EmployeeAccentColorSchema.optional(),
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
  z.looseObject({
    id: z.string(),
    target: z.object({ kind: z.literal('session'), sessionId: z.string() }),
    status: z.string(),
  }),
);
type ScheduleSnapshot = {
  directory: ScheduleDirectory;
  catalog?: { manager: boolean; records: z.infer<typeof catalogRecords> };
};
const key = Symbol.for('allrice.d-entry.schedule-directory');
const authorityKey = Symbol.for('allrice.d-entry.schedule-directory-authority');
const presentationKey = Symbol.for('allrice.d-entry.schedule-presentation');
const changed = 'allrice:d-entry:schedule-directory';
type SchedulePresentation = {
  generation: number;
  refreshing: boolean;
};
const initialPresentation: SchedulePresentation = {
  generation: 0,
  refreshing: false,
};

export function getSchedulePresentation(): SchedulePresentation {
  return Reflect.get(document, presentationKey) ?? initialPresentation;
}
const legacySnapshots = new WeakMap<ScheduleDirectory, ScheduleSnapshot>();

function publish(
  target: Document,
  value: ScheduleDirectory | ScheduleSnapshot | null,
  presentation?: SchedulePresentation,
) {
  const previous = Reflect.get(target, presentationKey) ?? initialPresentation;
  if (
    (Reflect.get(target, key) ?? null) === value &&
    (!presentation ||
      (presentation.generation === previous.generation &&
        presentation.refreshing === previous.refreshing))
  )
    return;
  if (presentation) Reflect.set(target, presentationKey, presentation);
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
  let generation = getSchedulePresentation().generation + 1;
  publish(target, null, { generation, refreshing: false });
  const isCurrent = () => Reflect.get(target, authorityKey) === owner;
  return {
    isCurrent,
    clear(refreshing: boolean) {
      if (!isCurrent()) return;
      if (!refreshing) generation++;
      publish(target, null, { generation, refreshing });
    },
    commit(
      directoryValue: unknown,
      recordsValue: unknown,
      manager: boolean,
      employeeDenied: (id: string) => boolean,
    ) {
      if (!isCurrent()) return;
      const directory = schema.safeParse(directoryValue);
      const records = catalogRecords.safeParse(recordsValue);
      if (!directory.success || !records.success) return;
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
          (row) => tasks.get(row.id)?.sessionId !== row.target.sessionId,
        )
      )
        return;
      const visibleEmployees = directory.data.employees.filter(
        ({ id }) => !employeeDenied(id),
      );
      const visibleIds = new Set(visibleEmployees.map(({ id }) => id));
      const visibleTasks = directory.data.tasks.filter(({ employeeId }) =>
        visibleIds.has(employeeId),
      );
      const visibleTaskIds = new Set(visibleTasks.map(({ id }) => id));
      const visibleRecords = records.data.filter(({ id }) =>
        visibleTaskIds.has(id),
      );
      publish(
        target,
        {
          directory: { employees: visibleEmployees, tasks: visibleTasks },
          catalog: { manager, records: visibleRecords },
        },
        { generation, refreshing: false },
      );
      return visibleRecords;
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

type ScheduleManager = {
  id: string;
  controller: AbortController;
  requested: boolean;
};

function scheduleManager(): ScheduleManager | undefined {
  return Reflect.get(document, managerKey);
}

export function registerScheduleManager() {
  scheduleManager()?.controller.abort();
  const manager = {
    id: crypto.randomUUID(),
    controller: new AbortController(),
    requested: false,
  };
  Reflect.set(document, managerKey, manager);
  return () => {
    manager.controller.abort();
    if (scheduleManager() === manager)
      Reflect.deleteProperty(document, managerKey);
  };
}

export function scheduleManagerSignal(): AbortSignal | undefined {
  return scheduleManager()?.controller.signal;
}

export function markScheduleManagerRead(): string | undefined {
  const manager = scheduleManager();
  if (!manager) return;
  manager.requested = true;
  return manager.id;
}

export function scheduleManagerHasRequestedCatalog(): boolean {
  return scheduleManager()?.requested === true;
}
