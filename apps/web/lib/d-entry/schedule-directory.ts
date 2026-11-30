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
const key = Symbol.for('allrice.d-entry.schedule-directory');
const changed = 'allrice:d-entry:schedule-directory';

export function publishScheduleDirectory(value: unknown) {
  const parsed = schema.safeParse(value);
  Object.defineProperty(document, key, {
    configurable: true,
    value: parsed.success ? parsed.data : null,
  });
  document.dispatchEvent(new Event(changed));
}

export function getScheduleDirectory(): ScheduleDirectory | null {
  return Reflect.get(document, key) ?? null;
}

export function subscribeScheduleDirectory(notify: () => void) {
  document.addEventListener(changed, notify);
  return () => document.removeEventListener(changed, notify);
}

const managerKey = Symbol.for('allrice.d-entry.schedule-manager');

export function registerScheduleManager() {
  const manager = new AbortController();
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
