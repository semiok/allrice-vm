import type { Agent } from '@deepseek-ai/dsh-agent';
import type {
  PreparedVocationalTools,
  VocationalRegistration,
} from './registry.js';

const vocationalAssemblyReadMs = 1_200;

export async function refreshVocationalPolicy(
  policy: VocationalRegistration,
  agent: Agent,
  caller: AbortSignal,
  prepared?: PreparedVocationalTools,
) {
  // Negotiated projection uses a short reader. Standalone assembly keeps
  // the caller's original deadline.
  const reading =
    prepared === 'projection'
      ? AbortSignal.any([caller, AbortSignal.timeout(vocationalAssemblyReadMs)])
      : caller;
  await policy.refresh(agent, reading, prepared).catch(() => {
    caller.throwIfAborted();
    return false;
  });
}

export function isVocationalTool(name: string) {
  return name.startsWith('mcp__allrice__vocational_');
}
