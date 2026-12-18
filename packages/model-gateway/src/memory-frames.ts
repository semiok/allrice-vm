import { createHash } from 'node:crypto';
import type { GatewayModelInput } from './contract.ts';

// The names below are internal. Keep the original wire keys for rolling
// upgrades between the staged Guest and the Host gateway.
export const MODEL_PERSONAL_MEMORY_HEADER = 'x-allrice-brand-media-memory';
export const MODEL_PERSONAL_MEMORY_FIELD = 'brandMediaMemoryDigest';
export const personalMemoryDigest = (document: string) =>
  'sha256:' + createHash('sha256').update(document).digest('hex');
const emptyMemoryDigest = personalMemoryDigest('');

export function projectPersonalMemory(
  messages: GatewayModelInput['messages'],
  sealed: string | undefined,
) {
  if (!messages.some((message) => MODEL_PERSONAL_MEMORY_FIELD in message))
    return messages;
  const withheldCalls = new Set<string>();
  const withheldTools = new Set<string>();
  return messages.flatMap((received): GatewayModelInput['messages'] => {
    const { [MODEL_PERSONAL_MEMORY_FIELD]: digest, ...message } =
      received as typeof received & {
        [MODEL_PERSONAL_MEMORY_FIELD]?: unknown;
      };
    if (message.role === 'assistant') {
      withheldCalls.clear();
      const remove =
        digest !== undefined &&
        digest !== emptyMemoryDigest &&
        digest !== sealed;
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue;
        if (remove) {
          withheldCalls.add(block.id);
          withheldTools.add(block.name);
        } else {
          withheldTools.delete(block.name);
        }
      }
      return remove ? [] : [message];
    }
    if (message.role === 'user') {
      const source = message.source as
        { kind: string; form?: string; summary?: string } | undefined;
      if (
        source?.kind === 'repeat-tool-reminder' &&
        source.form === 'notice' &&
        typeof source.summary === 'string'
      ) {
        const separator = source.summary.lastIndexOf(' × ');
        if (
          separator >= 0 &&
          withheldTools.has(source.summary.slice(0, separator))
        )
          return [];
      }
    }
    return message.role === 'tool' && withheldCalls.has(message.toolCallId)
      ? []
      : [message];
  });
}

export const MODEL_BRAND_MEDIA_MEMORY_FIELD = MODEL_PERSONAL_MEMORY_FIELD;
export const MODEL_BRAND_MEDIA_MEMORY_HEADER = MODEL_PERSONAL_MEMORY_HEADER;
