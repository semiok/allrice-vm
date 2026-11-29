import type { PersonVmBinding } from '@allrice/person-vm';

const listeners = new Map<string, Set<(employeeId: string) => void>>();
const key = (binding: PersonVmBinding) =>
  JSON.stringify([
    binding.organizationId,
    binding.personId,
    binding.vmId,
    binding.instanceId,
    binding.leaseEpoch,
  ]);

/** Only invalidation is shared. Each attached page rechecks its own authority
 * and reads a fresh catalog from the exact current owners. */
export function subscribeScheduleChanges(
  binding: PersonVmBinding,
  notify: (employeeId: string) => void,
) {
  const id = key(binding);
  const registered = listeners.get(id) ?? new Set();
  listeners.set(id, registered);
  registered.add(notify);
  return () => {
    registered.delete(notify);
    if (!registered.size && listeners.get(id) === registered)
      listeners.delete(id);
  };
}

export function notifyScheduleChange(
  binding: PersonVmBinding,
  employeeId: string,
) {
  listeners.get(key(binding))?.forEach((notify) => notify(employeeId));
}
