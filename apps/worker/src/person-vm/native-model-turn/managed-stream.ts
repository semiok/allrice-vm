import {
  recordThreadDiagnostic,
  threadDiagnosticScope,
} from '@allrice/database/thread-diagnostics';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { accountPickerReceipt } from '../../native-web/account-capabilities/model-wire.js';
import { z } from 'zod';
import { EgressError, type ManagedHostService } from '@allrice/egress-gateway';
import {
  MODEL_GATEWAY_CONTRACT_VERSION,
  ModelGatewayError,
  type ModelCallBinding,
  type ModelGatewayPort,
} from '@allrice/model-gateway';
import {
  sameVmBinding,
  type PersonVmAdmissionHost,
  type PersonVmBinding,
} from '@allrice/person-vm';
import {
  managedCarrierOffer,
  type ManagedCarrierOffer,
  type OpenManagedCarrier,
} from '../../native-web/account-capabilities/managed-carrier-wire.js';

const managedSelectionHeader = 'x-allrice-managed-model-selection';
const selectionLimit = 1536;
const referenceHeader = 'x-allrice-model-call-reference';
const recipientHeader = 'x-allrice-model-call-recipient';
const selectionSchema = z.strictObject({
  offer: z.string().length(43),
  locator: z.strictObject({
    sessionId: z.string().min(1).max(256),
    scopeId: z.uuid(),
    requestId: z.string().min(1).max(256),
    messageId: z.string().min(1).max(256),
    turn: z.int().positive(),
    sequence: z.int().nonnegative(),
  }),
  sessionId: z.string().min(1).max(256),
  provider: z.enum(['openai-codex', 'openai', 'deepseek']),
  model: z.string().min(1).max(128),
  modelChoice: accountPickerReceipt(z)
    .extend({ reasoningEffort: z.string().min(1).max(32) })
    .nullable(),
  adapterId: z.string().regex(/^[a-f0-9]{64}$/),
  recipient: z.string().length(43),
  subagentGrantEpoch: z.uuid().optional(),
  skillHistoryFence: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}(?::pack)?$/u)
    .optional(),
});

export type ManagedStreamSelection = z.infer<typeof selectionSchema>;
type GatewayPreparation = Parameters<
  PersonVmAdmissionHost['withGatewayPreparation']
>[1];
export type PreparedManagedStream = Readonly<{
  call: ModelCallBinding;
  lifetime: AbortSignal;
  prepare(signal: AbortSignal): Promise<void>;
  wake?: GatewayPreparation['wake'];
  close(): void;
}>;

/** This proof runs before reservation and activation. A failed read can
 * settle the queued permit without claiming an outcome for a durable write. */
export async function proveManagedAttempt(read: () => Promise<void>) {
  try {
    await read();
  } catch (error) {
    if (
      error instanceof ModelGatewayError &&
      error.code === 'AUTHORIZATION_DENIED'
    )
      throw error;
    throw new ModelGatewayError('ADMISSION_CLOSED', { cause: error });
  }
}

function exactBytes(value: string) {
  if (value.length !== 43) return;
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length === 32 && bytes.toString('base64url') === value)
    return bytes;
}

export function sameManagedRecipient(left: string, right: string) {
  const a = exactBytes(left);
  const b = exactBytes(right);
  return !!a && !!b && timingSafeEqual(a, b);
}

const denied = () => new EgressError('DENIED');

/** One registry belongs to one attached Worker. The sealed Guest receives
 * only a locator and proves its actual native invocation independently. */
export function createManagedStream(lifetime: AbortSignal) {
  const worker = randomUUID();
  const schema = managedCarrierOffer(z);
  type Carrier = {
    proof: ManagedCarrierOffer;
    retired: AbortSignal;
    close(): void;
  };
  const pending = new Map<string, Carrier>();
  const carriers = new Map<string, Carrier>();
  const openCarrier: OpenManagedCarrier = (target, authority) => {
    lifetime.throwIfAborted();
    authority.throwIfAborted();
    const vm = target.host.vmId;
    pending.get(vm)?.close();
    const proof = schema.parse({
      ...target,
      version: 2,
      worker,
      offer: randomBytes(32).toString('base64url'),
    });
    const stopped = new AbortController();
    const retired = AbortSignal.any([lifetime, authority, stopped.signal]);
    const owned = {
      proof,
      retired,
      close() {
        stopped.abort();
      },
    };
    pending.set(vm, owned);
    retired.addEventListener(
      'abort',
      () => {
        if (pending.get(vm) === owned) pending.delete(vm);
        if (carriers.get(vm) === owned) carriers.delete(vm);
      },
      { once: true },
    );
    return {
      proof,
      confirm(ack) {
        if (retired.aborted || pending.get(vm) !== owned) return false;
        if (ack !== true && !isDeepStrictEqual(ack, proof)) {
          owned.close();
          return false;
        }
        pending.delete(vm);
        carriers.get(vm)?.close();
        if (ack === true) owned.close();
        else carriers.set(vm, owned);
        return true;
      },
      close: owned.close,
    };
  };
  const handles = new Map<
    string,
    {
      request: IncomingMessage;
      signal: AbortSignal;
      stream: PreparedManagedStream;
      expires: number;
    }
  >();
  return {
    openCarrier,
    async resolve(
      request: IncomingMessage,
      binding: PersonVmBinding,
      signal: AbortSignal,
      authorize: (
        selection: ManagedStreamSelection,
      ) => Promise<PreparedManagedStream>,
    ) {
      lifetime.throwIfAborted();
      signal.throwIfAborted();
      const header = request.headers[managedSelectionHeader];
      if (
        request.method !== 'POST' ||
        request.url !== '/v1/stream' ||
        request.headers['x-allrice-model-contract'] !==
          String(MODEL_GATEWAY_CONTRACT_VERSION) ||
        request.headers[referenceHeader] !== undefined ||
        request.headers[recipientHeader] !== undefined ||
        typeof header !== 'string' ||
        header.length > Math.ceil((selectionLimit * 4) / 3)
      )
        throw denied();
      const bytes = Buffer.from(header, 'base64url');
      if (
        bytes.toString('base64url') !== header ||
        bytes.length > selectionLimit
      )
        throw denied();
      let selection: ManagedStreamSelection;
      try {
        selection = selectionSchema.parse(JSON.parse(bytes.toString('utf8')));
      } catch {
        throw denied();
      }
      const carrier = carriers.get(binding.vmId);
      if (
        !carrier ||
        carrier.retired.aborted ||
        !sameVmBinding(carrier.proof.host, binding) ||
        selection.adapterId !== carrier.proof.adapterId ||
        !sameManagedRecipient(selection.offer, carrier.proof.offer) ||
        !exactBytes(selection.recipient) ||
        selection.locator.sessionId !== selection.sessionId
      )
        throw denied();
      const stream = await authorize(selection);
      try {
        lifetime.throwIfAborted();
        signal.throwIfAborted();
        stream.lifetime.throwIfAborted();
        carrier.retired.throwIfAborted();
        if (!sameVmBinding(stream.call.vm, binding)) throw denied();
        const handle = randomBytes(32).toString('base64url');
        const expires = performance.now() + 30_000;
        const forget = () => {
          handles.delete(handle);
          signal.removeEventListener('abort', forget);
          stream.lifetime.removeEventListener('abort', forget);
          lifetime.removeEventListener('abort', forget);
          carrier.retired.removeEventListener('abort', forget);
        };
        handles.set(handle, { request, signal, stream, expires });
        signal.addEventListener('abort', forget, { once: true });
        stream.lifetime.addEventListener('abort', forget, { once: true });
        lifetime.addEventListener('abort', forget, { once: true });
        carrier.retired.addEventListener('abort', forget, { once: true });
        return {
          call: stream.call,
          consume(actual: IncomingMessage, service: AbortSignal) {
            const owned = handles.get(handle);
            if (!owned || owned.request !== actual || owned.signal !== service)
              throw denied();
            forget();
            lifetime.throwIfAborted();
            service.throwIfAborted();
            owned.stream.lifetime.throwIfAborted();
            carrier.retired.throwIfAborted();
            if (performance.now() >= owned.expires) throw denied();
            return { prepare: owned.stream.prepare, wake: owned.stream.wake };
          },
          close() {
            forget();
            stream.close();
          },
        };
      } catch (error) {
        stream.close();
        throw error;
      }
    },
  };
}

export type ResolveManagedStream = (
  request: IncomingMessage,
  binding: PersonVmBinding,
  signal: AbortSignal,
) => ReturnType<ReturnType<typeof createManagedStream>['resolve']>;

export function createModelStreamService(input: {
  model: ModelGatewayPort;
  admission: PersonVmAdmissionHost;
  resolveLegacy(
    request: IncomingMessage,
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<ModelCallBinding>;
  resolveManaged?: ResolveManagedStream;
  redeemManaged?(call: ModelCallBinding, signal: AbortSignal): Promise<void>;
  checkRoute(call: ModelCallBinding): boolean;
  bind?(call: ModelCallBinding, signal: AbortSignal): void;
}) {
  return {
    id: 'model',
    path: '/v1/stream',
    method: 'POST',
    admissionOwner: 'service',
    async resolve(request, binding, signal) {
      signal.throwIfAborted();
      const began = performance.now();
      const diagnose = (error: unknown, call?: ModelCallBinding) => {
        if (signal.aborted) return;
        recordThreadDiagnostic({
          key: call?.native.callId ?? randomUUID(),
          scope: call
            ? threadDiagnosticScope(
                call.context,
                call.allriceThreadRef,
                binding.vmId,
              )
            : binding,
          source: 'model',
          status: 'failed',
          code:
            error instanceof EgressError
              ? 'AUTHORIZATION_DENIED'
              : error instanceof ModelGatewayError
                ? error.code
                : 'MODEL_GATEWAY_FAILED',
          stage: 'managed-preparation',
          durationMs: performance.now() - began,
        });
      };
      const resolve =
        request.headers[managedSelectionHeader] !== undefined
          ? input.resolveManaged
          : undefined;
      let managed: Awaited<ReturnType<ResolveManagedStream>> | undefined;
      try {
        if (request.headers[managedSelectionHeader] !== undefined && !resolve)
          throw denied();
        managed = await resolve?.(request, binding, signal);
        const call = structuredClone(
          managed?.call ??
            (await input.resolveLegacy(request, binding, signal)),
        );
        signal.throwIfAborted();
        if (
          !sameVmBinding(call.vm, binding) ||
          !input.checkRoute(call) ||
          call.context.actor.type !== 'user' ||
          call.context.actor.id !== binding.personId ||
          call.context.organizationId !== binding.organizationId
        )
          throw denied();
        Object.freeze(call.context.actor);
        for (const membership of call.context.memberships)
          Object.freeze(membership);
        Object.freeze(call.context.memberships);
        Object.freeze(call.context);
        Object.freeze(call.vm);
        Object.freeze(call.execution);
        Object.freeze(call.native);
        input.bind?.(Object.freeze(call), signal);
        const owned = managed;
        return {
          context: call.context,
          ...(owned && {
            async close() {
              owned.close();
            },
          }),
          async dispatch(response, active) {
            if (!owned)
              return input.model.handle(request, response, call, active);
            let preparation: ReturnType<typeof owned.consume>;
            try {
              if (active !== signal || !input.redeemManaged)
                throw new ModelGatewayError('AUTHORIZATION_DENIED');
              preparation = owned.consume(request, active);
              await input.redeemManaged(call, active);
            } catch (error) {
              diagnose(error, call);
              throw error;
            }
            return input.admission.withGatewayPreparation(
              call.context,
              { binding, request: signal, ...preparation },
              () => input.model.handle(request, response, call, active),
            );
          },
        };
      } catch (error) {
        managed?.close();
        diagnose(error);
        throw error;
      }
    },
  } satisfies ManagedHostService;
}
