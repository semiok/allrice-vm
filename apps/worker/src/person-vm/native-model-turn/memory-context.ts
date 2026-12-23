import { isDeepStrictEqual } from 'node:util';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
} from '@allrice/person-vm';
import type { BusinessTransaction } from '../production-dentry-business.js';
import { memoryIndexPolicy } from '@allrice/contracts';
import type { getDatabase } from '@allrice/database';
import type {
  ModelCallBinding,
  ModelDispatchAuthority,
} from '@allrice/model-gateway';
import {
  executeProductionNativeMemoryTool,
  type MemoryRootObservation,
} from '../production-native-memory.js';
import type {
  NativeManagedToolObservation,
  NativeRequestObservation,
} from '../../native-web/prompt-observation.js';
import type { ProductionNativeModelExecution } from '../production-sources.js';
import {
  executeVocationalCall,
  isVocationalNativeTool,
  logVocationalToolFailure,
} from '../production-vocational-tools.js';
import {
  matchNativeToolObservation,
  nativeAdoptedTextProofVersion,
  recordNativeMemoryToolCall,
  bindNativeMemoryExecutionRef,
} from '../production-native-execution-evidence.js';
import type {
  NativeTurnCall,
  PromptOwner,
  ReadAuthorizedCall,
  RunInTurn,
  ToolReceipts,
} from './types.js';
import type { EvidenceReceipt } from './execution-record.js';
import { awaitAccountAuthorityRead } from '../model-authorization/authority-read.js';
import { reject } from './reference-request.js';

type TurnHost = Parameters<ProductionNativeModelExecution['attach']>[0];
type MemoryDispatch = {
  authority: ModelDispatchAuthority;
  start(
    document: string,
    transaction: ReturnType<typeof getDatabase>,
    transactionSignal?: AbortSignal,
  ): Promise<void>;
};
type AdoptedMemoryCall = NativeTurnCall &
  Required<
    Pick<NativeTurnCall, 'memoryEvidence' | 'memoryAuthor' | 'delivery'>
  >;

function hasAdoptedMemory(
  entry: NativeTurnCall | undefined,
): entry is AdoptedMemoryCall {
  return !!entry?.memoryEvidence && !!entry.memoryAuthor && !!entry.delivery;
}

export function createTurnMemoryContext(dependencies: {
  memory: TurnHost['nativeMemory'];
  calls: ReadonlyMap<string, NativeTurnCall>;
  toolRequests: ToolReceipts;
  run: RunInTurn;
  vocational: { workerId: string; storageRoot: string } | undefined;
  readAuthorizedCall: ReadAuthorizedCall;
  allowsPersonalMemory(call: ModelCallBinding): boolean;
}) {
  const { memory, calls, toolRequests, run, vocational, readAuthorizedCall } =
    dependencies;

  function matchesMemoryTools(
    observation: NativeRequestObservation | null | undefined,
  ) {
    const actual = observation?.memoryToolVersions;
    return (
      !!memory &&
      !!actual &&
      actual.memory_read === memory.toolVersions.memory_read &&
      actual.memory_remember === memory.toolVersions.memory_remember
    );
  }

  async function publishMemoryRoot(
    scope: PromptOwner,
    call: ModelCallBinding,
    receipt: EvidenceReceipt,
    active: AbortSignal,
    phase: 'seal' | 'dispatch',
    dispatch?: {
      authority: ModelDispatchAuthority;
      start(
        root: {
          executionRef: string;
          memoryIndexDocument: string;
        },
        transaction: ReturnType<typeof getDatabase>,
        transactionSignal: AbortSignal,
      ): Promise<void>;
    },
  ) {
    if (
      !memory ||
      !receipt.request.human ||
      receipt.origin.moduleConfigRevisionRef !==
        memory.moduleConfigRevisionRef ||
      !receipt.origin.human
    )
      return;
    // The DB reopens the same immutable B in its caller transaction. It
    // also rechecks its pinned sources before disclosing the original index.
    const { vmId, instanceId, leaseEpoch } = receipt.origin.vm;
    const firstIssue = receipt.firstIssue && phase === 'seal';
    if (
      firstIssue &&
      receipt.request.executionId !== receipt.origin.originalExecutionId
    )
      return reject();
    await scope.assertObserved(active);
    active.throwIfAborted();
    const original: MemoryRootObservation = {
      ...(firstIssue
        ? { mode: 'issue', nativeRequestRef: receipt.request.executionId }
        : { mode: 'restore' }),
      runId: receipt.run.runId,
      workspaceId: scope.identity.workspaceId,
      employeeInstanceId: call.employeeInstanceId,
      threadId: call.allriceThreadRef,
      originalPromptRequestId: receipt.origin.originalRequestId,
      originalTurn: receipt.origin.human.occurrence.turn,
      rootNativeSessionRef: receipt.origin.rootSessionRef,
      nativeOwnerRef: receipt.origin.nativeOwnerRef,
      nativeProfileRef: receipt.origin.nativeProfileRef,
      moduleConfigRevisionRef: receipt.origin.moduleConfigRevisionRef,
      vm: { vmId, instanceId, leaseEpoch },
    };
    const assertIssued = (issued: {
      executionRef: string;
      memoryIndexDocument: string;
    }) => {
      active.throwIfAborted();
      if (
        !issued.executionRef ||
        issued.executionRef.length > 256 ||
        Buffer.byteLength(issued.memoryIndexDocument) >
          memoryIndexPolicy.maximumInitialBytes
      )
        return reject();
    };
    if (dispatch) {
      const { authority, start } = dispatch;
      if (
        original.mode !== 'restore' ||
        !memory.publication.dispatchRoot ||
        (call.provider === 'openai-codex') !== !!authority.codex
      )
        return reject();
      await memory.publication.dispatchRoot(
        scope.context,
        original,
        active,
        authority.codex,
        (issued, transaction, transactionSignal) => {
          transactionSignal.throwIfAborted();
          scope.assertObservedNow();
          assertIssued(issued);
          return start(issued, transaction, transactionSignal);
        },
      );
      return;
    }
    const issued = await memory.publication.root(
      scope.context,
      original,
      active,
    );
    if (phase === 'seal') await scope.assertObserved(active);
    else scope.assertObservedNow();
    assertIssued(issued);
    if (
      phase === 'seal' &&
      !(await bindNativeMemoryExecutionRef(
        receipt,
        issued.executionRef,
        active,
      ))
    )
      return reject();
    return issued;
  }

  async function publishMemoryCall(
    prompt: PromptOwner,
    fact: NativeManagedToolObservation,
    signal: AbortSignal,
    argumentsFromTool?: { value: unknown },
  ) {
    using publication = createLinkedAbortSignal([signal, prompt.revoked]);
    return await run(publication.signal, async (active) => {
      const receipt = toolRequests.get(prompt)?.get(fact.attemptId);
      if (isVocationalNativeTool(fact.name)) {
        if (
          !vocational ||
          !receipt?.vocationalAdmission ||
          !argumentsFromTool
        ) {
          logVocationalToolFailure(
            fact.name,
            'binding',
            active,
            !vocational
              ? 'BACKEND_NOT_CONFIGURED'
              : !receipt
                ? 'RECEIPT_MISSING'
                : !receipt.vocationalAdmission
                  ? 'VOCATIONAL_ADMISSION_MISSING'
                  : 'ARGUMENTS_MISSING',
          );
          return null;
        }
        await prompt.assertObserved(active).catch((error: unknown) => {
          logVocationalToolFailure(fact.name, 'observation', active, error);
          throw error;
        });
        return executeVocationalCall({
          ...vocational,
          admission: receipt.vocationalAdmission,
          receipt,
          fact,
          args: argumentsFromTool.value,
          signal: active,
        });
      }
      const toolId =
        fact.name === 'mcp__allrice__memory_read'
          ? 'memory_read'
          : fact.name === 'mcp__allrice__memory_remember'
            ? 'memory_remember'
            : undefined;
      if (
        !memory ||
        'teamReturn' in fact ||
        !receipt?.memoryExecutionRef ||
        !toolId ||
        (toolId === 'memory_remember' && fact.executionParentRef !== null) ||
        fact.executionSessionRef !== prompt.sessionId ||
        fact.executionParentRef !== (prompt.parentSessionId ?? null) ||
        fact.dispatch.kind !== 'sealed-handler' ||
        fact.dispatch.version !== memory.toolVersions[toolId] ||
        !matchNativeToolObservation(receipt.request, fact)
      )
        return null;
      await receipt.business?.assertCurrent(active);
      const { occurrence, kind, digest } = fact.human;
      await prompt.assertObserved(active);
      active.throwIfAborted();
      const nativeRequestRef = await recordNativeMemoryToolCall(
        receipt,
        receipt.memoryExecutionRef,
        fact,
        active,
      );
      if (!nativeRequestRef) return null;
      await prompt.assertObserved(active);
      active.throwIfAborted();
      const result = await memory.publication.call(
        prompt.context,
        {
          executionRef: receipt.memoryExecutionRef,
          nativeRequestRef,
          nativeSessionRef: fact.executionSessionRef,
          parentSessionRef: fact.executionParentRef,
          callRef: fact.callId,
          toolId,
          toolVersion: fact.dispatch.version,
          humanSource: {
            kind,
            requestId: occurrence.requestId,
            occurrenceId: occurrence.messageId,
            sourceSessionRef: occurrence.sessionId,
            turn: occurrence.turn,
            proofVersion: nativeAdoptedTextProofVersion,
            proofDigest: digest,
          },
        },
        active,
      );
      await prompt.assertObserved(active);
      active.throwIfAborted();
      if (result.nativeRequestRef !== nativeRequestRef) return null;
      if (!memory.tools) return argumentsFromTool ? null : nativeRequestRef;
      if (!argumentsFromTool) return null;
      const target = {
        workspaceId: prompt.identity.workspaceId,
        employeeInstanceId: prompt.identity.employeeInstanceId,
        threadId: receipt.origin.threadId,
        nativeRequestRef,
      };
      const toolResult = await executeProductionNativeMemoryTool(
        memory.tools,
        toolId,
        prompt.context,
        target,
        argumentsFromTool.value,
        active,
      );
      // An independent contributing login can be withdrawn during memory I/O.
      if (receipt.request.contributingRequestIds.length > 1)
        await prompt.assertObserved(active);
      prompt.assertObservedNow();
      active.throwIfAborted();
      return toolResult;
    });
  }

  async function readAdoptedMemoryIndex(
    entry: AdoptedMemoryCall,
    attempt: Awaited<ReturnType<ReadAuthorizedCall>>['attempt'],
    call: ModelCallBinding,
    active: AbortSignal,
    phase: 'seal' | 'dispatch',
    dispatch?: MemoryDispatch,
  ) {
    const { memoryEvidence, memoryAuthor } = entry;
    const assertCurrent = () => {
      active.throwIfAborted();
      if (calls.get(call.native.callId) !== entry) return reject();
    };
    assertCurrent();
    if (!matchesMemoryTools(attempt.observation)) return reject();
    if (
      !isDeepStrictEqual(
        attempt.observation?.human,
        memoryEvidence.request.human,
      ) ||
      // The account's tool observer can move to the adopted Steer, while
      // the context being disclosed still belongs to the original Run.
      (entry.account &&
        memoryAuthor.requestId !== memoryEvidence.origin.originalRequestId)
    )
      return reject();
    const receipts = toolRequests.get(memoryAuthor);
    const attemptId = memoryEvidence.request.nativeAttemptId;
    const assertOriginal = (executionRef: string | undefined) => {
      assertCurrent();
      if (
        !executionRef ||
        executionRef !== receipts?.get(attemptId)?.memoryExecutionRef
      )
        return reject();
    };
    if (dispatch) {
      const { authority, start } = dispatch;
      await publishMemoryRoot(
        memoryAuthor,
        call,
        memoryEvidence,
        active,
        phase,
        {
          authority,
          async start(issued, transaction, transactionSignal) {
            if (entry.account) {
              await entry.account.assertAdmission(
                transactionSignal,
                transaction as unknown as BusinessTransaction,
              );
            }
            assertOriginal(issued.executionRef);
            return start(
              issued.memoryIndexDocument,
              transaction,
              transactionSignal,
            );
          },
        },
      );
      return;
    }
    const issued = await publishMemoryRoot(
      memoryAuthor,
      call,
      memoryEvidence,
      active,
      phase,
    );
    assertCurrent();
    if (phase === 'dispatch') assertOriginal(issued?.executionRef);
    if (phase === 'seal' && issued) {
      const receipt = receipts?.get(attemptId);
      if (
        !receipts ||
        !receipt ||
        receipt.request !== memoryEvidence.request ||
        toolRequests.get(memoryAuthor) !== receipts
      )
        return reject();
      // Sealing memory augments the existing tool authority for this attempt.
      receipts.set(attemptId, {
        ...receipt,
        memoryExecutionRef: issued.executionRef,
      });
    }
    return issued?.memoryIndexDocument;
  }

  async function readMemoryIndex(
    call: ModelCallBinding,
    signal: AbortSignal,
    phase: 'seal' | 'dispatch',
    dispatch?: MemoryDispatch,
  ) {
    const entry = calls.get(call.native.callId);
    if (
      entry?.account?.goal ||
      call.native.scheduledOnly ||
      call.native.scheduledMessageIds?.length ||
      !dependencies.allowsPersonalMemory(call)
    ) {
      if (dispatch) return reject();
      return undefined;
    }
    if (memory && entry?.business && !entry.memoryEvidence) {
      if (!entry.delivery) return reject();
      using activeLink = createLinkedAbortSignal([
        signal,
        entry.delivery,
        entry.route,
      ]);
      const active = activeLink.signal;
      if (dispatch) {
        const { codex } = dispatch.authority;
        if ((call.provider === 'openai-codex') !== !!codex) return reject();
        await entry.business.withConfirmedMemory(
          active,
          async (document, tx, transactionSignal, proof) => {
            if (
              document !== entry.confirmedMemoryDocument ||
              proof !== entry.confirmedMemoryProof
            )
              return reject();
            await dispatch.start(
              document,
              tx as unknown as ReturnType<typeof getDatabase>,
              transactionSignal,
            );
          },
          codex,
        );
        return;
      }
      if (phase !== 'seal') return reject();
      return await entry.business.withConfirmedMemory(
        active,
        async (document, _tx, _active, proof) => {
          entry.confirmedMemoryDocument = document;
          entry.confirmedMemoryProof = proof;
          // An empty index is still the document sealed for this attempt.
          return document;
        },
      );
    }
    if (!memory || !entry?.memoryEvidence || !entry.memoryAuthor) {
      if (dispatch) return reject();
      return undefined;
    }
    if (!hasAdoptedMemory(entry)) return reject();
    using activeLink = createLinkedAbortSignal([
      signal,
      entry.delivery,
      entry.memoryAuthor.revoked,
    ]);
    const active = activeLink.signal;
    const { attempt } = await readAuthorizedCall(call, active);
    return await readAdoptedMemoryIndex(
      entry,
      attempt,
      call,
      active,
      phase,
      dispatch,
    );
  }

  // The production account assertCall uses this same live readAuthorizedCall.
  // Pair it with the exact delivery owner before lending its result to the
  // reader. Other callers and phases keep their independent checks.
  async function prepareSeal(
    call: ModelCallBinding,
    signal: AbortSignal,
    delivery: AbortSignal,
  ) {
    const entry = calls.get(call.native.callId);
    if (
      !memory ||
      !dependencies.allowsPersonalMemory(call) ||
      !hasAdoptedMemory(entry) ||
      !entry.account ||
      entry.account.goal ||
      entry.delivery !== delivery ||
      entry.memoryAuthor !== entry.scope ||
      call.native.attemptKind !== 'assistant' ||
      call.native.scheduledMessageIds
    )
      return undefined;
    const sources = [signal, delivery, entry.memoryAuthor.revoked];
    using proof = createLinkedAbortSignal(sources);
    const active = proof.signal;
    const { owner, attempt } = await awaitAccountAuthorityRead(active, () =>
      readAuthorizedCall(call, active),
    );
    if (owner !== entry.account.guest) return reject();
    let consumed = false;
    return () => {
      if (consumed) return reject();
      consumed = true;
      return withLinkedAbortSignal(sources, (current) =>
        readAdoptedMemoryIndex(entry, attempt, call, current, 'seal'),
      );
    };
  }

  return {
    matchesMemoryTools,
    publishMemoryCall,
    readMemoryIndex: Object.assign(readMemoryIndex, { prepareSeal }),
  };
}
