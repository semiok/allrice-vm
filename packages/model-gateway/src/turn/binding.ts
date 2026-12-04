import { ModelGatewayError } from '../contract.ts';
import type { ModelCallBinding } from '../contract.ts';
import type { PersonVmBinding } from '@allrice/person-vm';

export function assertBinding(b: ModelCallBinding): void {
  const strings = [
    b.vm.vmId,
    b.vm.personId,
    b.vm.organizationId,
    b.vm.instanceId,
    b.execution.runId,
    b.execution.executionId,
    b.employeeInstanceId,
    b.employeeRelease,
    b.allriceThreadRef,
    b.native.instanceId,
    b.native.profile,
    b.native.sessionId,
    b.native.rootSessionId,
    b.native.callId,
    b.executionGeneration,
    b.gatewayRelease,
    b.provider,
    b.model,
  ];
  if (
    strings.some((s) => typeof s !== 'string' || !s.trim()) ||
    !Number.isSafeInteger(b.vm.leaseEpoch) ||
    b.vm.leaseEpoch <= 0 ||
    b.context.actor.type !== 'user' ||
    b.context.actor.id !== b.vm.personId ||
    b.context.organizationId !== b.vm.organizationId ||
    (b.native.sessionId === b.native.rootSessionId) !==
      (b.native.parentSessionId === null) ||
    (b.native.accountSubagent &&
      b.native.parentSessionId !== b.native.rootSessionId) ||
    (b.native.parentSessionId !== null &&
      (!b.native.parentSessionId.trim() ||
        b.native.parentSessionId === b.native.sessionId))
  )
    throw new ModelGatewayError('BINDING_INVALID');
}

export const vmKey = (vm: PersonVmBinding) =>
  JSON.stringify([
    vm.vmId,
    vm.personId,
    vm.organizationId,
    vm.instanceId,
    vm.leaseEpoch,
  ]);
