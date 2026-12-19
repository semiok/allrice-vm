import { z } from 'zod';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-terminal-controller/remote';
import { DataAccessError } from '@allrice/database';
import {
  D_ENTRY_PAGE_UPLINK_BYTES,
  type DEntryPageInput,
} from '@allrice/d-entry-principal/types';

const methods = TYPERT_REMOTE.methods;
type TerminalEndpoint = keyof typeof methods;
const denied = () => new DataAccessError('authorization_denied');

export function isAccountTerminalEndpoint(
  endpoint: string,
): endpoint is TerminalEndpoint {
  return Object.hasOwn(methods, endpoint);
}

export function accountTerminalRequest(
  endpoint: TerminalEndpoint,
  envelope: unknown,
  stream: boolean,
) {
  const specification = methods[endpoint];
  if (
    (specification.mode === 'stream') !== stream ||
    !envelope ||
    typeof envelope !== 'object' ||
    Reflect.ownKeys(envelope).length !== 1 ||
    !('args' in envelope)
  )
    throw denied();
  const args = specification
    .input({ strict: true })
    .create()
    .parse(envelope.args);
  const sessionId = 'agentId' in args ? args.agentId : args.sessionId;
  if (!sessionId || sessionId.length > 256) throw denied();
  const terminalId =
    endpoint === 'terminal/create'
      ? z
          .object({ request: z.object({ id: z.string().min(1).max(128) }) })
          .parse(args).request.id
      : endpoint === 'terminal/close' ||
          endpoint === 'terminal/attach' ||
          endpoint === 'terminal/retain' ||
          endpoint === 'terminal/rename'
        ? z.object({ id: z.string().min(1).max(128) }).parse(args).id
        : undefined;
  return { args, sessionId, terminalId };
}

const input = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('write'),
    sequence: z.int().positive(),
    data: z.string().refine((data) => Buffer.byteLength(data) <= 64 * 1024),
    typed: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('resize'),
    sequence: z.int().positive(),
    cols: z.int().min(2).max(500),
    rows: z.int().min(1).max(200),
  }),
]);

export function accountTerminalInput(value: unknown) {
  const decoded = input.parse(value);
  const codec = methods['terminal/attach'].uplink?.codec;
  if (codec?.mode !== 'strict') throw denied();
  codec.create().parse(decoded);
  return decoded;
}

/** Own the exact terminal's input without blocking cancel on the main mux. */
export function accountTerminalUplink(stop: AbortController) {
  let pending = Promise.resolve();
  let bytes = 0;
  return {
    enqueue(
      frame: DEntryPageInput,
      write: (frame: DEntryPageInput) => Promise<void>,
    ) {
      stop.signal.throwIfAborted();
      const size = Buffer.byteLength(JSON.stringify(frame));
      if (bytes + size > D_ENTRY_PAGE_UPLINK_BYTES) throw denied();
      bytes += size;
      pending = pending
        .then(() => {
          stop.signal.throwIfAborted();
          return write(frame);
        })
        .catch((error: unknown) => stop.abort(error))
        .finally(() => {
          bytes -= size;
        });
    },
    join: () => pending,
  };
}
