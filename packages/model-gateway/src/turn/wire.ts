import type { StreamChunk } from '@deepseek-ai/dsh-llm';
import { ModelGatewayError } from '../contract.ts';
import type { GatewayModelInput } from '../contract.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';

// Allow long DSH contexts and tool histories on the JSON wire. Images travel
// as attachment references and resolve separately on the Host.
export const maxModelInputBytes = 8 * 1024 * 1024;

const inputKeys = [
  'messages',
  'system',
  'tools',
  'toolHistory',
  'temperature',
  'maxTokens',
  'stop',
  'reasoningEffort',
  'purpose',
];

export function decodeGatewayInput(value: unknown): GatewayModelInput {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ModelGatewayError('INVALID_INPUT');
  const input = value as Record<string, unknown>;
  if (
    Object.keys(input).some((key) => !inputKeys.includes(key)) ||
    !Array.isArray(input.messages)
  )
    throw new ModelGatewayError('INVALID_INPUT');
  for (const message of input.messages) {
    if (
      !message ||
      typeof message !== 'object' ||
      !['system', 'user', 'assistant', 'tool', 'developer'].includes(
        message.role,
      ) ||
      !Array.isArray(message.content)
    )
      throw new ModelGatewayError('INVALID_INPUT');
  }
  if (input.system !== undefined && typeof input.system !== 'string')
    throw new ModelGatewayError('INVALID_INPUT');
  if (
    input.tools !== undefined &&
    (!Array.isArray(input.tools) ||
      input.tools.some(
        (tool) =>
          !tool ||
          typeof tool.name !== 'string' ||
          typeof tool.description !== 'string' ||
          !tool.parameters ||
          typeof tool.parameters !== 'object' ||
          Array.isArray(tool.parameters),
      ))
  )
    throw new ModelGatewayError('INVALID_INPUT');
  if (
    input.temperature !== undefined &&
    (typeof input.temperature !== 'number' ||
      !Number.isFinite(input.temperature))
  )
    throw new ModelGatewayError('INVALID_INPUT');
  if (
    input.maxTokens !== undefined &&
    (typeof input.maxTokens !== 'number' ||
      !Number.isSafeInteger(input.maxTokens) ||
      input.maxTokens <= 0)
  )
    throw new ModelGatewayError('INVALID_INPUT');
  if (
    input.stop !== undefined &&
    (!Array.isArray(input.stop) ||
      input.stop.some((s) => typeof s !== 'string'))
  )
    throw new ModelGatewayError('INVALID_INPUT');
  if (
    input.reasoningEffort !== undefined &&
    typeof input.reasoningEffort !== 'string'
  )
    throw new ModelGatewayError('INVALID_INPUT');
  if (
    input.purpose !== undefined &&
    !['compaction', 'session-title'].includes(String(input.purpose))
  )
    throw new ModelGatewayError('INVALID_INPUT');
  // Message/tool semantics remain DSH's public contract. These checks enforce
  // the wire boundary, never infer intent, identity or permissions from content.
  return input as unknown as GatewayModelInput;
}

export async function readInput(
  request: IncomingMessage,
  signal: AbortSignal,
): Promise<GatewayModelInput> {
  const length = request.headers['content-length'];
  if (length && Number(length) > maxModelInputBytes)
    throw new ModelGatewayError('INPUT_TOO_LARGE');
  const chunks: Buffer[] = [];
  let bytes = 0;
  const onAbort = () => request.destroy();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    signal.throwIfAborted();
    // Keep the socket writable on an early exit so the peer receives the 413.
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      signal.throwIfAborted();
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxModelInputBytes)
        throw new ModelGatewayError('INPUT_TOO_LARGE');
      chunks.push(buffer);
    }
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  try {
    return decodeGatewayInput(
      JSON.parse(Buffer.concat(chunks).toString('utf8')),
    );
  } catch (cause) {
    throw new ModelGatewayError('INVALID_INPUT', { cause });
  }
}

export async function send(
  response: ServerResponse,
  chunk: StreamChunk,
  signal: AbortSignal,
  assertObserved?: () => void,
  settledUsage?: Extract<StreamChunk, { type: 'usage' }>,
): Promise<void> {
  // Keep usage and terminal frames in the same guarded write.
  const frame =
    (settledUsage ? encodeModelFrame(settledUsage) : '') +
    encodeModelFrame(chunk);
  return sendModelFrames(response, frame, signal, assertObserved);
}

export function encodeModelFrame(chunk: StreamChunk) {
  return JSON.stringify(chunk) + '\n';
}

export async function sendModelFrames(
  response: ServerResponse,
  frame: string,
  signal: AbortSignal,
  assertObserved?: () => void,
) {
  signal.throwIfAborted();
  if (response.destroyed) throw new ModelGatewayError('ADMISSION_CLOSED');
  assertObserved?.();
  if (response.write(frame)) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      response.off('drain', onDrain);
      response.off('close', onClose);
      signal.removeEventListener('abort', onClose);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new ModelGatewayError('ADMISSION_CLOSED'));
    };
    response.once('drain', onDrain);
    response.once('close', onClose);
    signal.addEventListener('abort', onClose, { once: true });
    if (signal.aborted) onClose();
  });
}

export function hasModelPayload(chunk: StreamChunk) {
  switch (chunk.type) {
    case 'block-start':
    case 'usage':
    case 'finish':
      return false;
    case 'text-delta':
    case 'reasoning-delta':
      return chunk.text.trim().length > 0;
    case 'tool-call-delta':
      return Boolean(
        chunk.id.trim() || chunk.name?.trim() || chunk.argumentsDelta.trim(),
      );
    case 'block-end': {
      const { block } = chunk;
      if (block.type === 'text' || block.type === 'reasoning')
        return block.text.trim().length > 0;
      if (block.type === 'tool-call')
        return Boolean(
          block.id.trim() || block.name.trim() || block.arguments.trim(),
        );
      return true;
    }
    default:
      return true;
  }
}
