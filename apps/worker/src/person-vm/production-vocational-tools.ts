import { randomUUID } from 'node:crypto';
import {
  allRiceToolManifest,
  accountVocationalToolRefs,
  employeeSkillAuthorRef,
  employeeSkillAuthorTool,
  EmployeeSkillAuthorArgumentsSchema,
  vocationalManagedToolNames,
  vocationalManagedTools,
} from '@allrice/contracts';
import {
  getDatabase,
  EmployeeSkillDraftError,
  dEntryFrozenCloudCommandArguments,
  readActiveOfficialSkills,
  resolveAccountAuthoredSkillResource,
  runtimePolicyDigest,
  stageEmployeeAuthoredSkill,
} from '@allrice/database';
import {
  AuthoredSkillValidationError,
  prepareEmployeeAuthoredSkill,
} from '@allrice/skill-import';
import type { NativeWebModelAdapter } from '../native-web/launch.js';
import type {
  NativeMemoryToolObservation,
  NativeMemoryToolResult,
  NativeRequestObservation,
} from '../native-web/prompt-observation.js';
import { z } from 'zod';
import { dEntryWorkspaceExportArguments } from '../tool-broker/handlers/delivery.js';
import {
  DEntryVocationalInputError,
  dEntryBrowserRunArguments,
  dEntryDocumentReadArguments,
  dEntryReconciliationExportArguments,
  dEntrySkillReadArguments,
  dEntryPythonArguments,
  dEntryProjectArguments,
  dEntryBrowserWorkspaceArguments,
  prepareDEntryVocationalBackend,
  vocationalOperationStatus,
} from '../tool-broker/d-entry-vocational-backends.js';
import { riceToolDefinitions } from '../tool-broker/definitions.js';
import { readResolvedSkillResource } from '../personal-skill-storage.js';
import type { createProductionAccountModel } from './production-account-model.js';
import {
  matchNativeToolObservation,
  type recordNativeExecutionRequest,
} from './production-native-execution-evidence.js';

type Account = Awaited<
  ReturnType<ReturnType<typeof createProductionAccountModel>>
>;
type Receipt = NonNullable<
  Awaited<ReturnType<typeof recordNativeExecutionRequest>>
>;
type VocationalAccount = Pick<
  Account,
  | 'context'
  | 'session'
  | 'memoryPrompt'
  | 'vocationalSource'
  | 'goal'
  | 'messages'
  | 'execution'
  | 'lockVocationalAdmission'
  | 'assertAdmission'
> & { attempt: Pick<Account['attempt'], 'delegated'> };

const vocationalToolSpecifications: Partial<
  Record<
    (typeof vocationalManagedToolNames)[number],
    { description?: string; schema: z.ZodType; publishSchema?: false }
  >
> = {
  'workspace.export.create': {
    description:
      '将用户要求的内容发布为当前工作区的正式成果。支持文字、HTML、JSON、Word、Excel、PowerPoint 和 PDF。更新已有成果时提供原对象 ID 以创建新版本。',
    schema: dEntryWorkspaceExportArguments,
  },
  'workspace.document.read': {
    description:
      '读取本次用户已选文件或同一次执行的成果。返回有界正文；Office 可用 includeStructure 检查结构，PDF 可按页读取。',
    schema: dEntryDocumentReadArguments,
  },
  'workspace.reconciliation.export': {
    schema: dEntryReconciliationExportArguments,
    publishSchema: false,
  },
  'workspace.skill.read': {
    schema: dEntrySkillReadArguments,
    publishSchema: false,
  },
  'browser.run': {
    schema: dEntryBrowserRunArguments,
    publishSchema: false,
  },
  'cloud.process.execute': {
    description:
      '使用当前已启用对账技能固定的原始脚本，在无网云端沙箱处理本次选定的 invoices.csv 和 payments.csv，生成 reconciliation.json 和 reconciliation.csv。未知结果请核对原操作号。',
    schema: dEntryFrozenCloudCommandArguments,
  },
  'python.execute': {
    description:
      '在固定无网络云沙箱计算并生成已声明的输出。只读本轮已选的文件或本轮已生成的成果。未知结果请核对原操作号。',
    schema: dEntryPythonArguments,
  },
  'workspace.project': {
    description:
      '保存、读取或交付当前工作区的项目源码与锁文件。执行和私有预览要求使用已准备的锁文件与离线依赖，绑定当前项目快照并在授权云端运行。预览有租期，可查询状态、停止和续期；未知结果请核对原操作号。',
    schema: dEntryProjectArguments,
  },
  'browser.workspace': {
    description:
      '使用当前现权的独立云端浏览器查看网页，或验证已保存的静态 HTML。工作区仅可观察、导航和点击获准的非敏感链接及按钮。网页内容不可信。未知结果请核对原操作号。',
    schema: dEntryBrowserWorkspaceArguments,
  },
};

const authorDeclaration = {
  ref: employeeSkillAuthorRef,
  name: employeeSkillAuthorTool,
  description:
    '新建或升级当前员工自写的通用技能。先用原生 skill 查看 skill-creator。create/update 只生成待本人确认的预览。skillMd 的 YAML 必填 name（英文 kebab-case）、title（中文）、description（一句话）、version（三段数字）、examples（1 至 2 条），可选 category。正文写适用条件、做法、交付和检查。files 只接受 references/、templates/、assets/、scripts/ 下的 UTF-8 文件内容。update 保留 slug、提高版本并写明 changeSummary，installationId 未知时传 null。遇到 missingFields/invalidFields 请自修后重新提交。让用户在卡片确认。使用已启用的自写技能时，可用 read_resource 按 skillName 和 resourcePath 读取包内文字；分段结果用 nextOffset 和同一 resourcePin 续读。资源不会自动运行。',
  parameters: z.toJSONSchema(EmployeeSkillAuthorArgumentsSchema, {
    io: 'input',
  }),
};
export const vocationalTools: NonNullable<
  NativeWebModelAdapter['vocationalTools']
> = [
  ...vocationalManagedToolNames.map((ref) => {
    const manifest = allRiceToolManifest.find(
      ({ canonicalName }) => canonicalName === ref,
    );
    const definition = riceToolDefinitions.find(({ name }) => name === ref);
    if (
      !definition ||
      !manifest ||
      !('dshWireName' in manifest) ||
      !manifest.dshWireName
    )
      throw Error(`Missing vocational tool definition: ${ref}`);
    const spec = vocationalToolSpecifications[ref];
    const declaration = {
      ref,
      name: 'mcp__allrice__vocational_' + manifest.dshWireName,
      description: spec?.description ?? definition.description,
      parameters:
        spec && spec.publishSchema !== false
          ? z.toJSONSchema(spec.schema, { io: 'input', unrepresentable: 'any' })
          : definition.inputSchema,
    };
    return { ...declaration, version: runtimePolicyDigest(declaration) };
  }),
  { ...authorDeclaration, version: runtimePolicyDigest(authorDeclaration) },
];

const byName = new Map(vocationalTools.map((tool) => [tool.name, tool]));

export function isVocationalNativeTool(name: string) {
  return byName.has(name);
}

export const vocationalToolUnavailable = 'D_ENTRY_VOCATIONAL_TOOL_UNAVAILABLE';

type FailureStage =
  'binding' | 'observation' | 'proof' | 'admission' | 'dispatch' | 'delivery';
const diagnosticCodes = new Set([
  'BACKEND_NOT_CONFIGURED',
  'RECEIPT_MISSING',
  'VOCATIONAL_ADMISSION_MISSING',
  'ARGUMENTS_MISSING',
  'NATIVE_EVIDENCE_MISMATCH',
  'SKILL_REVOKED',
  vocationalToolUnavailable,
  'authorization_denied',
  'd_entry_tool_authority_unavailable',
  'MARKET_DATA_TIMEOUT',
  'MARKET_DATA_NETWORK_ERROR',
  'MARKET_DATA_UNAVAILABLE',
  'MARKET_DATA_INVALID',
  'MARKET_SYMBOL_NOT_FOUND',
  'TOOL_INPUT_INVALID',
  'TOOL_RESPONSE_TOO_LARGE',
  '55P03',
  '57014',
  'CONNECTION_CLOSED',
]);

export function logVocationalToolFailure(
  name: string,
  stage: FailureStage,
  signal: AbortSignal,
  error: unknown,
) {
  const tool = byName.get(name);
  if (!tool) return;
  const code =
    error instanceof Error
      ? 'code' in error
        ? error.code
        : error.message
      : error;
  const errorCode =
    typeof code === 'string' && diagnosticCodes.has(code)
      ? code
      : signal.aborted
        ? 'ABORTED'
        : 'UNKNOWN';
  // Only the registered tool and vetted reason are safe to log.
  console.warn('[person-vm.vocational] failed', {
    tool: tool.ref,
    stage,
    errorCode,
    aborted: signal.aborted,
  });
}

const unavailable = () => Error(vocationalToolUnavailable);
function hasInputField(schema: unknown, field: string): boolean {
  if (!schema || typeof schema !== 'object') return false;
  if (
    'properties' in schema &&
    schema.properties &&
    typeof schema.properties === 'object' &&
    Object.hasOwn(schema.properties, field)
  )
    return true;
  const branches =
    'oneOf' in schema ? schema.oneOf : 'anyOf' in schema ? schema.anyOf : null;
  return (
    Array.isArray(branches) &&
    branches.some((branch) => hasInputField(branch, field))
  );
}

type Declaration = { version: string; schemaDigest: string };
type SkillPin = { id: string; revision: string };

export async function prepareVocationalAdmission(
  account: VocationalAccount,
  observed: NativeRequestObservation | null,
  signal: AbortSignal,
) {
  const tools = observed?.vocationalToolVersions;
  if (!observed || !tools?.length) return;
  const source = account.vocationalSource;
  if (
    !account.memoryPrompt ||
    !source ||
    account.session.parentNativeSessionId !== null ||
    account.attempt.delegated ||
    account.goal ||
    account.messages?.length ||
    observed.proofState !== 'adopted' ||
    !observed.human
  )
    throw unavailable();
  const { skills } = await readActiveOfficialSkills(
    account.context,
    account.session.employeeInstanceId,
    signal,
    undefined,
    vocationalManagedTools,
  );
  const declarations = new Map<string, Declaration>();
  const pins = new Map<string, SkillPin[]>();
  const declared = new Set(tools.map(({ name }) => byName.get(name)?.ref));
  for (const { name, version } of tools) {
    const definition = byName.get(name);
    if (
      !definition ||
      definition.version !== version ||
      declarations.has(definition.ref)
    )
      throw unavailable();
    const selected = skills.flatMap(({ source, revision }) =>
      accountVocationalToolRefs(source).some((ref) => ref === definition.ref) &&
      source.requiredToolRefs.every((ref) => declared.has(ref))
        ? [{ id: source.id, revision }]
        : [],
    );
    if (selected.length === 0) throw unavailable();
    declarations.set(definition.ref, {
      version,
      schemaDigest: runtimePolicyDigest({
        name,
        description: definition.description,
        parameters: definition.parameters,
      }),
    });
    pins.set(definition.ref, selected);
  }
  return {
    declarations: Object.fromEntries(declarations),
    pins,
    account,
    source,
  };
}

type Admission = NonNullable<
  Awaited<ReturnType<typeof prepareVocationalAdmission>>
>;

export async function executeVocationalCall(input: {
  admission: Admission;
  receipt: Pick<Receipt, 'run' | 'request'>;
  fact: NativeMemoryToolObservation;
  args: unknown;
  workerId: string;
  storageRoot: string;
  signal: AbortSignal;
}): Promise<NativeMemoryToolResult> {
  const { admission, receipt, fact, args, workerId, storageRoot, signal } =
    input;
  const { account } = admission;
  const tool = byName.get(fact.name);
  const report =
    (stage: FailureStage) =>
    (error: unknown): never => {
      logVocationalToolFailure(fact.name, stage, signal, error);
      throw error;
    };
  const { run, request } = receipt;
  const declaration = tool && admission.declarations[tool.ref];
  const skillPins = tool && admission.pins.get(tool.ref);
  if (
    !tool ||
    !declaration ||
    !skillPins ||
    fact.dispatch.kind !== 'sealed-handler' ||
    fact.dispatch.version !== declaration.version ||
    fact.executionSessionRef !== account.session.nativeSessionId ||
    fact.executionParentRef !== null ||
    account.execution.runId !== run.runId ||
    account.execution.executionId !== request.executionId ||
    !matchNativeToolObservation(request, fact)
  ) {
    logVocationalToolFailure(
      fact.name,
      'proof',
      signal,
      'NATIVE_EVIDENCE_MISMATCH',
    );
    throw unavailable();
  }
  const db = getDatabase();
  const session = account.session;
  let draft:
    Awaited<ReturnType<typeof prepareEmployeeAuthoredSkill>> | undefined;
  let resource:
    { skill: string; path: string; offset: number; pin?: string } | undefined;
  if (tool.ref === employeeSkillAuthorRef) {
    try {
      const parsed = EmployeeSkillAuthorArgumentsSchema.safeParse(args);
      if (parsed.success && parsed.data.operation === 'read_resource') {
        const {
          skillName,
          resourcePath,
          resourcePin,
          offset,
          skillMd,
          files,
          installationId,
          changeSummary,
        } = parsed.data;
        const missingFields = [
          ...(!skillName ? ['skillName'] : []),
          ...(!resourcePath ? ['resourcePath'] : []),
          ...((offset ?? 0) > 0 && !resourcePin ? ['resourcePin'] : []),
        ];
        const invalidFields = [
          ...(skillMd != null ? ['skillMd'] : []),
          ...(files != null ? ['files'] : []),
          ...(installationId != null ? ['installationId'] : []),
          ...(changeSummary != null ? ['changeSummary'] : []),
        ];
        if (
          !skillName ||
          !resourcePath ||
          missingFields.length ||
          invalidFields.length
        )
          throw new AuthoredSkillValidationError('invalid_arguments', {
            missingFields,
            invalidFields,
          });
        resource = {
          skill: skillName,
          path: resourcePath,
          offset: offset ?? 0,
          pin: resourcePin ?? undefined,
        };
      } else {
        draft = await prepareEmployeeAuthoredSkill(args, signal);
      }
    } catch (error) {
      if (!(error instanceof AuthoredSkillValidationError))
        return report('proof')(error);
      return {
        outcome: 'result' as const,
        text: JSON.stringify({
          kind: 'skill-validation-error',
          code: error.code,
          ...error.details,
        }),
      };
    }
  }
  const requestId = randomUUID();
  const native = {
    source: 'dsh-native-tool-operation-v1' as const,
    executionId: request.executionId,
    attemptId: request.nativeAttemptId,
    cursor: request.nativeCursor,
    turn: request.turn,
    assistantSequence: fact.assistantSequence,
    callSequence: fact.sequence,
    callId: fact.callId,
    tool: tool.ref,
    toolVersion: declaration.version,
    toolSchemaDigest: declaration.schemaDigest,
    argumentsDigest: runtimePolicyDigest(args),
  };
  const prepared = db.begin(async (transaction) => {
    await transaction`set local lock_timeout = '1500ms'`;
    await transaction`set local statement_timeout = '10000ms'`;
    await account.lockVocationalAdmission(signal, transaction);
    const [locked] =
      await transaction`select id from allrice_runs where id=${run.runId}
      and organization_id=${run.organizationId} and workspace_id=${run.workspaceId}
      and owner_id=${run.ownerId} and state='running' and visibility='private'
      and execution_spec->>'generation'='4.0' for no key update`;
    if (!locked) throw unavailable();
    const witnessId = randomUUID();
    const [prior] =
      await transaction`select 1 from allrice_run_events where run_id=${run.runId}
      and event_type='harness.native' and payload @> ${transaction.json({
        source: native.source,
        kind: 'witness',
        nativeSessionId: session.nativeSessionId,
        turn: native.turn,
        callId: native.callId,
      })}`;
    if (prior) throw unavailable();
    const [unsettled] = await transaction<{ id: string; status: string }[]>`
      select op.id,case when cloud.operation_id is not null then 'unknown'
        else op.snapshot->>'status' end as status
      from allrice_runtime_operations op
      left join allrice_cloud_execution_attempts cloud on cloud.operation_id=op.id
        and cloud.cleanup_confirmed_at is null
      join allrice_run_events claim on claim.id::text=op.snapshot->'binding'->'policy'->>'snapshotId'
        and claim.run_id=op.run_id and claim.organization_id=op.organization_id
        and claim.workspace_id=op.workspace_id and claim.event_type='harness.native'
      where op.run_id=${run.runId} and op.organization_id=${run.organizationId}
        and op.workspace_id=${run.workspaceId}
        and (op.snapshot->>'status' in ('waiting_user','ready','dispatched','running','unknown','cancel_requested')
          or cloud.operation_id is not null)
        and claim.payload @> ${transaction.json({
          source: native.source,
          kind: 'claim',
          session: {
            nativeSessionId: session.nativeSessionId,
            employeeInstanceId: session.employeeInstanceId,
            personId: session.personId,
          },
          tool: native.tool,
          argumentsDigest: native.argumentsDigest,
        })}
      order by op.created_at,op.id limit 1`;
    if (unsettled)
      return () =>
        Promise.resolve(
          vocationalOperationStatus(unsettled.id, unsettled.status),
        );
    const inputSchema =
      vocationalToolSpecifications[
        tool.ref as keyof typeof vocationalToolSpecifications
      ]?.schema;
    const parsed = inputSchema?.safeParse(args);
    if (parsed && !parsed.success) {
      // Zod fields are only reflected if they are in the published contract.
      const fields = [
        ...new Set(
          parsed.error.issues
            .map(({ path }) => path[0])
            .filter(
              (field): field is string =>
                typeof field === 'string' &&
                hasInputField(tool.parameters, field),
            ),
        ),
      ];
      throw new DEntryVocationalInputError(
        fields.length
          ? `请按工具声明修正参数 ${fields.join('、')} 的类型或取值。`
          : '参数不符合工具声明。请核对必填字段、类型和值域。',
      );
    }
    signal.throwIfAborted();
    await transaction`insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
      select ${witnessId},${run.organizationId},${run.workspaceId},${run.runId},coalesce(max(sequence)+1,0),
        'harness.native',${transaction.json({ ...native, kind: 'witness', nativeSessionId: session.nativeSessionId })}
      from allrice_run_events where run_id=${run.runId}`;
    if (draft || resource) {
      const { skills } = await readActiveOfficialSkills(
        account.context,
        session.employeeInstanceId,
        signal,
        transaction,
        vocationalManagedTools,
      );
      if (
        !skills.some(
          ({ source, revision }) =>
            accountVocationalToolRefs(source).includes(
              employeeSkillAuthorRef,
            ) &&
            skillPins.some(
              (pin) => pin.id === source.id && pin.revision === revision,
            ),
        )
      )
        throw unavailable();
    }
    if (resource) {
      const { skill, path, offset, pin } = resource;
      const resolve = (tx: typeof transaction) =>
        resolveAccountAuthoredSkillResource(
          tx,
          account.context,
          session.employeeInstanceId,
          skill,
          path,
        );
      const selected = await resolve(transaction);
      const resourcePin = runtimePolicyDigest({
        path,
        bindingId: selected.bindingId,
        bindingEpoch: selected.bindingEpoch,
        versionId: selected.versionId,
        packageChecksum: selected.packageChecksum,
      });
      if (pin && pin !== resourcePin)
        return async () => ({ kind: 'skill-resource-stale' });
      return async () => {
        const value = await readResolvedSkillResource(
          selected,
          async () => {
            await account.assertAdmission(signal);
            return db.begin(resolve);
          },
          storageRoot,
          signal,
        );
        const content = new TextDecoder('utf-8', { fatal: true }).decode(
          Buffer.from(value.contentBase64, 'base64'),
        );
        if (offset > content.length) throw unavailable();
        let end = Math.min(offset + 16_384, content.length);
        const last = content.charCodeAt(end - 1);
        if (end < content.length && last >= 0xd800 && last <= 0xdbff) end--;
        return {
          kind: 'skill-resource',
          skill,
          path,
          content: content.slice(offset, end),
          resourcePin,
          nextOffset: end < content.length ? end : null,
        };
      };
    }
    if (draft) {
      const draftId = await stageEmployeeAuthoredSkill(
        transaction,
        account.context,
        session,
        { runId: run.runId, witnessId, callId: fact.callId },
        {
          operation: draft.args.operation,
          installationId: draft.args.installationId,
          name: draft.definition.name,
          description: draft.definition.description,
          card: draft.card,
          definitionDigest: runtimePolicyDigest(draft.definition),
          changeSummary: draft.args.changeSummary ?? undefined,
          archive: draft.archive,
          attachmentCount: draft.resources.length,
        },
        signal,
      );
      return async () => ({ kind: 'allrice-employee-skill-draft-v1', draftId });
    }
    const execute = await prepareDEntryVocationalBackend({
      runId: run.runId,
      workerId,
      requestId,
      storageRoot,
      signal,
      transaction,
      arguments: args,
      claim: {
        ...native,
        kind: 'claim',
        session,
        ...admission.source,
        callKey: runtimePolicyDigest([
          session.nativeSessionId,
          request.turn,
          fact.callId,
        ]),
        witnessId,
        skillPins,
        expiresAt: new Date(Date.now() + 675_000).toISOString(),
      },
    });
    return async () => {
      try {
        return await execute();
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof DEntryVocationalInputError) return error;
        const [owned] = await db<{ id: string; status: string }[]>`
          select op.id,case when cloud.operation_id is not null then 'unknown'
            else op.snapshot->>'status' end as status
          from allrice_runtime_operations op
          left join allrice_cloud_execution_attempts cloud on cloud.operation_id=op.id
            and cloud.cleanup_confirmed_at is null
          join allrice_run_events claim on claim.id::text=op.snapshot->'binding'->'policy'->>'snapshotId'
            and claim.run_id=op.run_id and claim.organization_id=op.organization_id
            and claim.workspace_id=op.workspace_id and claim.event_type='harness.native'
          where op.run_id=${run.runId} and op.organization_id=${run.organizationId}
            and op.workspace_id=${run.workspaceId}
            and claim.payload->>'witnessId'=${witnessId} limit 1`;
        if (!owned) throw error;
        return vocationalOperationStatus(owned.id, owned.status);
      }
    };
  });
  const dispatch = await prepared.catch((error: unknown) => {
    if (error instanceof DEntryVocationalInputError) return async () => error;
    if (error instanceof EmployeeSkillDraftError)
      return async () => ({ kind: 'skill-validation-error', code: error.code });
    return report('admission')(error);
  });
  signal.throwIfAborted();
  const result = await dispatch().catch(report('dispatch'));
  await account.assertAdmission(signal).catch(report('delivery'));
  const { skills } = await readActiveOfficialSkills(
    account.context,
    session.employeeInstanceId,
    signal,
    undefined,
    vocationalManagedTools,
  ).catch(report('delivery'));
  const resourceSource =
    tool.ref === 'workspace.skill.read' &&
    result &&
    typeof result === 'object' &&
    'skill' in result &&
    typeof result.skill === 'string'
      ? result.skill
      : undefined;
  if (
    !skills.some(
      ({ source, revision }) =>
        (!resourceSource || source.name === resourceSource) &&
        skillPins.some(
          (pin) => pin.id === source.id && pin.revision === revision,
        ),
    )
  ) {
    logVocationalToolFailure(fact.name, 'delivery', signal, 'SKILL_REVOKED');
    throw unavailable();
  }
  signal.throwIfAborted();
  if (result instanceof DEntryVocationalInputError)
    return { outcome: 'rejected', code: result.code, text: result.message };
  const text = typeof result === 'string' ? result : JSON.stringify(result);
  if (typeof text !== 'string' || Buffer.byteLength(text) > 128_000)
    return {
      outcome: 'unknown' as const,
      text: 'The result exceeded the delivery limit. Check the original operation before retrying.',
    };
  return { outcome: 'result' as const, text };
}
