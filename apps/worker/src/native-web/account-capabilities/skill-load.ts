import { createHash } from 'node:crypto';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock, GenerateOptions } from '@deepseek-ai/dsh-llm';
import type { renderSkillContent } from '@deepseek-ai/dsh-skill';
import type {
  ToolDispatchExecution,
  ToolExecutionResult,
} from '@deepseek-ai/dsh-tools';

const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

type PendingLoad = {
  name: string;
  skillDigest: string;
  contentDigest: string;
};

type TurnContext = {
  pending: Map<string, PendingLoad>;
  committed: Map<string, PendingLoad & { messageId: string }>;
};
const newTurnContext = (): TurnContext => ({
  pending: new Map(),
  committed: new Map(),
});

/** Gate repeated native skill reads at dispatch. The journal proves the
 * previous read committed; the actual model request proves it is still visible. */
export function installSkillLoadGuard(
  ctx: Context,
  render: typeof renderSkillContent,
) {
  const turns = new WeakMap<Agent['session'], TurnContext>();
  const requests = new WeakMap<AbortSignal, GenerateOptions>();
  let catalogGeneration = 0;
  ctx.on(
    'skills/change',
    () => {
      catalogGeneration++;
    },
    { global: true },
  );
  ctx.on(
    'session/event',
    (session, event) => {
      const current = turns.get(session);
      if (event.type === 'turn/end') {
        turns.delete(session);
      } else if (
        event.type === 'turn/start' ||
        (current &&
          (event.type === 'compaction/start' ||
            event.type === 'compaction/end' ||
            event.type === 'compaction/prune' ||
            (event.type === 'user/message' &&
              ['user', 'user-question-reply'].includes(
                event.data.source.kind,
              ))))
      ) {
        turns.set(session, newTurnContext());
      } else if (current && event.type === 'tool/result') {
        const { message } = event.data;
        const pending = current.pending.get(message.toolCallId);
        if (!pending) return;
        current.pending.delete(message.toolCallId);
        if (
          !message.isError &&
          digest(message.content) === pending.contentDigest
        )
          current.committed.set(pending.name, {
            ...pending,
            messageId: message.id,
          });
      }
    },
    { global: true },
  );
  return {
    observeContext(request: GenerateOptions, signal?: AbortSignal) {
      if (signal && request.sessionId && !request.purpose)
        requests.set(signal, request);
    },
    /** Called only inside the employee tool guard, with live scoped authority. */
    async execute(
      exec: ToolDispatchExecution,
      invocation: AbortSignal,
      next: () => Promise<ToolExecutionResult>,
    ): Promise<ToolExecutionResult> {
      const { agent, arguments: args, signal } = exec;
      const request = requests.get(invocation);
      if (
        !agent ||
        exec.parent ||
        request?.sessionId !== agent.id ||
        !args ||
        typeof args !== 'object' ||
        !('name' in args) ||
        typeof args.name !== 'string'
      )
        return next();
      const { name } = args;
      let current = turns.get(agent.session);
      if (!current) {
        // A retained session can resume after its turn/start was persisted.
        // Seed from its first fresh native load, never from restored text.
        if (agent.status !== 'running') return next();
        current = newTurnContext();
        turns.set(agent.session, current);
      }
      const skills = ctx.get('skills');
      const workingDirectory = ctx.get('workingDirectory');
      if (!skills || !workingDirectory) return next();
      const generation = catalogGeneration;
      const cwd = await workingDirectory.ensure(agent, signal);
      // Scoped discovery invalidates the registry on every step. Compare
      // the selected skill's live definition and authority revision instead.
      const skill = await skills.get(name, { cwd, signal, scope: agent });
      signal.throwIfAborted();
      if (!skill?.invocation.modelInvocable) {
        current.committed.delete(name);
        return next();
      }
      let skillDigest: string;
      try {
        skillDigest = digest(skill);
      } catch {
        // Native providers may supply opaque metadata. Deduplication needs a
        // comparable definition and must not prevent the native read.
        return next();
      }
      const original = current.committed.get(name);
      const visible =
        original &&
        request.messages.find(
          (message) =>
            message.role === 'tool' && message.id === original.messageId,
        );
      const sameContext = () =>
        turns.get(agent.session) === current &&
        catalogGeneration === generation;
      if (
        sameContext() &&
        original?.skillDigest === skillDigest &&
        visible &&
        digest(visible.content) === original.contentDigest
      ) {
        const message =
          '该技能已在当前上下文中且版本未变，请直接推进任务，勿重复加载。';
        return {
          isError: true,
          error: {
            message,
            info: { name: 'SkillAlreadyLoaded', code: 'SKILL_ALREADY_LOADED' },
          },
          content: [{ type: 'text', text: message }],
        };
      }
      const result = await next();
      if (!result.isError && sameContext()) {
        const expected: ContentBlock[] = [
          { type: 'text', text: render(skill) },
        ];
        const contentDigest = digest(expected);
        if (contentDigest === digest(result.content))
          current.pending.set(exec.callId, {
            name,
            skillDigest,
            contentDigest,
          });
      }
      return result;
    },
  };
}
