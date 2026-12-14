import { PostgresPersonVmStore } from '@allrice/person-vm';
import {
  ModelGatewayError,
  type ModelCallBinding,
} from '@allrice/model-gateway';
import type { ReadProductionModelImage } from './model-images.js';
import type { ReadAuthorizedCall, RunInTurn } from './types.js';

export function assertVisualReferenceAttempt(
  call: ModelCallBinding,
  sealed: ModelCallBinding,
) {
  if (
    call.native.attemptKind !== 'assistant' ||
    !call.native.attemptId ||
    JSON.stringify(call) !== JSON.stringify(sealed)
  )
    throw new ModelGatewayError('AUTHORIZATION_DENIED');
}

export function createTurnImageReader(
  run: RunInTurn,
  readAuthorizedCall: ReadAuthorizedCall,
): ReadProductionModelImage {
  return function readModelImage(call, ref, target, signal) {
    return run(signal, (active) =>
      PostgresPersonVmStore.withProofReadSignal(
        call.vm.personId,
        active,
        async () => {
          const { owner, attempt } = await readAuthorizedCall(call, active);
          const image = await owner.readManagedModelImageFor(
            call.context,
            {
              sessionId: call.native.sessionId,
              kind: attempt.kind,
              id: attempt.managedAttemptId ?? attempt.id,
            },
            ref,
            target,
            active,
          );
          await readAuthorizedCall(call, active);
          active.throwIfAborted();
          return image;
        },
      ),
    );
  };
}
