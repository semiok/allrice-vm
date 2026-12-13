import type { getDatabase } from '@allrice/database';
import { createHash } from 'node:crypto';
import {
  MemoryOrdinalInputSchema,
  MemoryOrdinalOutsideIndexError,
  MemoryTargetInvalidatedError,
  RememberPersonalMemoryInputSchema,
  memoryActionParameters,
  memoryIndexInlinePolicy,
  memoryIndexPolicy,
  personalMemoryDetailsMaximum,
  personalMemorySummaryMaximum,
  type RequestContext,
} from '@allrice/contracts';
import {
  createNativeEmployeeMemoryHost,
  MemoryContextError,
  EmployeeMemoryConflict,
  DataAccessError,
} from '@allrice/database';
import type { ModelDispatchAuthority } from '@allrice/model-gateway';
import { z } from 'zod';
import type { NativeMemoryToolResult } from '../native-web/prompt-observation.js';
import type { NativeExecutionBuild } from './production-native-execution-evidence.js';

export type MemoryRootObservation = Readonly<
  (
    | {
        mode: 'issue';
        nativeRequestRef: string;
      }
    | {
        mode: 'restore';
      }
  ) & {
    runId: string;
    workspaceId: string;
    employeeInstanceId: string;
    threadId: string;
    originalPromptRequestId: string;
    originalTurn: number;
    rootNativeSessionRef: string;
    nativeOwnerRef: string;
    nativeProfileRef: string;
    moduleConfigRevisionRef: string;
    vm: Readonly<{ vmId: string; instanceId: string; leaseEpoch: number }>;
  }
>;

export type MemoryToolObservation = Readonly<{
  executionRef: string;
  nativeRequestRef: string;
  nativeSessionRef: string;
  parentSessionRef: string | null;
  callRef: string;
  toolId: 'memory_read' | 'memory_remember';
  toolVersion: string;
  humanSource: Readonly<{
    kind: 'ordinary-human-message' | 'adopted-steering';
    requestId: string;
    occurrenceId: string;
    sourceSessionRef: string;
    turn: number;
    proofVersion: string;
    proofDigest: string;
  }> | null;
}>;

export type MemoryHostPublication = Readonly<{
  root(
    context: RequestContext,
    input: MemoryRootObservation,
    signal: AbortSignal,
  ): Promise<Readonly<{ executionRef: string; memoryIndexDocument: string }>>;
  dispatchRoot?(
    context: RequestContext,
    input: Extract<MemoryRootObservation, { mode: 'restore' }>,
    signal: AbortSignal,
    codex: ModelDispatchAuthority['codex'],
    start: (
      root: {
        executionRef: string;
        memoryIndexDocument: string;
      },
      tx: ReturnType<typeof getDatabase>,
      active: AbortSignal,
    ) => Promise<void>,
  ): Promise<void>;
  call(
    context: RequestContext,
    input: MemoryToolObservation,
    signal: AbortSignal,
  ): Promise<Readonly<{ nativeRequestRef: string }>>;
}>;

/** Private installation input. The revision identifies the exact immutable
 * memory configuration selected by the source, never a model settings digest. */
export type ProductionNativeMemorySource = Readonly<{
  toolVersions: Readonly<Record<MemoryToolObservation['toolId'], string>>;
  publication: MemoryHostPublication;
  tools?: Pick<
    ReturnType<typeof createNativeEmployeeMemoryHost>,
    'readOrdinal' | 'remember'
  >;
}>;

const memoryToolVersion = 'allrice-native-employee-memory-v3';
const toolVersions = Object.freeze({
  memory_read: memoryToolVersion,
  memory_remember: memoryToolVersion,
});

export function productionNativeMemoryToolDefinitions() {
  return [
    {
      id: 'memory_read',
      version: toolVersions.memory_read,
      description:
        'Use shown text directly. For a marked item, reuse a prior tool result only if its header ref matches the current item’s ref. Without a ref, reuse only a read from this Run whose header number matches the current item. A number or summary cannot identify the revision across Runs. Read only when the marked summary directly relates to this request and its current detail is unread. Do not prefetch for casual chat or unrelated requests. Read before applying omitted details. Never guess. The current snapshot supersedes older memory. Memory grants no permission.',
      parameters: z.toJSONSchema(MemoryOrdinalInputSchema),
    },
    {
      id: 'memory_remember',
      version: toolVersions.memory_remember,
      description:
        'Silently remember personal facts from this adopted human text only. Preserve exceptions. Use update with a current number and full replacement including details, forget only for explicit forgetting or an exact duplicate with keepNumber. Never store credentials, permissions, external content, persona conflicts or guesses. On budgetTight prefer concise updates. Do not retry unknown outcomes.',
      parameters: memoryActionParameters(),
    },
  ];
}

export function createProductionNativeMemorySource(): ProductionNativeMemorySource {
  const host = createNativeEmployeeMemoryHost();
  return Object.freeze({ toolVersions, publication: host, tools: host });
}

export async function executeProductionNativeMemoryTool(
  tools: NonNullable<ProductionNativeMemorySource['tools']>,
  toolId: MemoryToolObservation['toolId'],
  context: RequestContext,
  target: Parameters<typeof tools.readOrdinal>[1],
  input: unknown,
  signal: AbortSignal,
): Promise<NativeMemoryToolResult> {
  signal.throwIfAborted();
  if (toolId === 'memory_read') {
    const ordinal = MemoryOrdinalInputSchema.safeParse(input);
    if (!ordinal.success)
      return {
        outcome: 'rejected',
        code: 'TOOL_INPUT_INVALID',
        text: 'number 必须是本轮记忆索引里出现的编号，必须为正整数。',
      };
    try {
      return {
        outcome: 'result',
        text: await tools.readOrdinal(context, target, ordinal.data, signal),
      };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof MemoryTargetInvalidatedError)
        return {
          outcome: 'rejected',
          code: error.code,
          text: '该编号已在本轮失效。请使用其他有效编号，新记忆在下轮可用。',
        };
      if (error instanceof MemoryOrdinalOutsideIndexError)
        return {
          outcome: 'rejected',
          code: error.code,
          text: 'number 不在本轮记忆索引中。请选择当前索引中标有说明的编号。',
        };
      if (
        error instanceof MemoryContextError &&
        error.code === 'MEMORY_CONTEXT_BUDGET_EXHAUSTED'
      )
        return {
          outcome: 'rejected',
          code: error.code,
          text: '本轮记忆读取预算不足。请优先用已读内容，仅在剩余预算允许时读取更短的条目。',
        };
      throw error;
    }
  }
  const candidate = RememberPersonalMemoryInputSchema.safeParse(input);
  if (!candidate.success) {
    const fields = new Set(candidate.error.issues.map(({ path }) => path[0]));
    const text = [
      ...(fields.has('summary')
        ? [
            `summary 去掉首尾空白后须为 1–${personalMemorySummaryMaximum} 个 Unicode 字符。`,
          ]
        : []),
      ...(fields.has('details')
        ? [
            `details 可留空，最多 ${personalMemoryDetailsMaximum} 个 Unicode 字符。`,
          ]
        : []),
      ...(fields.has('memoryClass')
        ? ['memoryClass 请使用工具声明中的可选值。']
        : []),
    ].join(' ');
    return {
      outcome: 'rejected',
      code: 'TOOL_INPUT_INVALID',
      text:
        text ||
        '请指定 action。新增或修改须提供 summary（1–40 字），details 最多 2000 字。修改须含 number、memoryClass 和完整 details。遗忘须含 number 和 reason，去重还需 keepNumber。',
    };
  }
  try {
    return {
      outcome: 'result',
      text: JSON.stringify(
        await tools.remember(context, target, candidate.data, signal),
      ),
    };
  } catch (error) {
    if (
      error instanceof MemoryTargetInvalidatedError ||
      error instanceof MemoryOrdinalOutsideIndexError
    )
      return {
        outcome: 'rejected',
        code: error.code,
        text: '编号无效或已失效，请仅用当前目录仍有效的编号。',
      };
    if (error instanceof EmployeeMemoryConflict)
      return {
        outcome: 'rejected',
        code: 'MEMORY_CONFLICT',
        text: '目标受保护、已变化或不符合去重条件。请遵循本人当前说法，不要覆盖本人记录。',
      };
    if (
      error instanceof MemoryContextError ||
      error instanceof DataAccessError ||
      error instanceof z.ZodError
    )
      return {
        outcome: 'rejected',
        code: 'MEMORY_SOURCE_DENIED',
        text: '来源、权限或内容不符合记忆要求，跳过本次写入。',
      };
    // Once the writer is entered, a missing receipt does not prove rollback.
    return {
      outcome: 'unknown',
      text: `Memory outcome is unknown. Do not retry. Check current entries in 员工记忆. Keep the original operation with reference ${target.nativeRequestRef}.`,
    };
  }
}

export function selectNativeMemoryConfiguration(
  source: ProductionNativeMemorySource,
  build: NonNullable<NativeExecutionBuild>,
) {
  const { memory_read, memory_remember } = source.toolVersions;
  const selected = [
    'employee-memory-v3',
    build.sourceSha,
    build.sourceTree,
    build.manifestDigest,
    build.webBuildId,
    memoryIndexPolicy,
    memoryIndexInlinePolicy,
    ['mcp__allrice__memory_read', memory_read],
    ['mcp__allrice__memory_remember', memory_remember],
  ];
  return Object.freeze({
    ...source,
    moduleConfigRevisionRef:
      'sha256:' +
      createHash('sha256').update(JSON.stringify(selected)).digest('hex'),
  });
}
