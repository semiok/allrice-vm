import {
  BrandMediaAiRunSchema,
  BrandMediaWorkspaceBootstrapResultSchema,
  type RequestContext,
} from '@allrice/contracts';
import {
  dEntryAccountPublicationDigest,
  BrandContentError,
  ArtifactReviewError,
  EmployeeInstanceError,
  BrandMediaError,
  EmployeeModuleError,
  DataAccessError,
  type DEntryAccountPublication,
  type DEntryAccountPublicationSource,
  ReferenceRuntimeError,
} from '@allrice/database';
import { createLinkedAbortSignal } from '@allrice/person-vm';
import { DEntryNativeUnavailable } from '../native-owner.js';

import type {
  DEntryAccountDocument,
  DEntryAccountWorkbenchOwner,
} from '../account-workbench-http.js';

import { prepareReply, type PreparedReply } from './prepared-reply.js';

export function brandMediaFailure(
  cause: unknown,
  requestId: string,
  bootstrap = false,
) {
  const archived =
    bootstrap &&
    cause instanceof EmployeeInstanceError &&
    cause.code === 'instance_archived';
  if (
    !archived &&
    !(cause instanceof BrandMediaError || cause instanceof EmployeeModuleError)
  )
    throw cause;
  const revoked =
    cause instanceof EmployeeModuleError && cause.code === 'module_unavailable';
  const status = revoked ? 403 : 409;
  let code = revoked ? 'AUTHORIZATION_DENIED' : 'CONFLICT';
  if (archived) code = 'EMPLOYEE_INSTANCE_ARCHIVED';
  else if (bootstrap && !revoked && cause instanceof EmployeeModuleError)
    code = 'VERSION_CONFLICT';
  const messages: Record<string, string> = {
    generation_busy: '该选题或稿件还有一项生成未结清。',
    image_channel_unavailable:
      '当前员工没有可用的受管配图渠道。请确认平台已启用配图，并使用已授权的 Codex 渠道。',
    source_too_long: '稿件或参考资料超出单次生成的字数上限，请拆分后重试。',
    source_text_unavailable:
      '参考资料的正文暂不可读，请使用含可提取文字的文档或上传纯文本。',
    source_unavailable: '原稿或参考资料已不可用，请重新选择。',
    source_changed: '原稿或参考资料已更新，请核对最新版本。',
    module_unavailable: '当前员工的品牌自媒体授权已撤回。',
    instance_archived: 'AI 员工已归档，请恢复后继续。',
  };
  return {
    status,
    value: {
      error: {
        code,
        message: messages[cause.code] ?? '选题或稿件已有更新，请刷新后重试。',
        requestId,
        retryable: false,
      },
    },
  };
}

const unavailable = () => new DEntryNativeUnavailable();
const denied = () => new DataAccessError('authorization_denied');

type Bootstrap = NonNullable<DEntryAccountDocument['brandMediaBootstrap']>;
type BrandMediaAi = NonNullable<
  DEntryAccountWorkbenchOwner['startBrandMediaAi']
>;

export async function prepareBrandMediaAiReply(
  start: BrandMediaAi,
  login: RequestContext,
  ticket: Parameters<BrandMediaAi>[1],
  service: AbortSignal,
) {
  try {
    // The accepted button action owns admission even if its observer closes.
    using budget = createLinkedAbortSignal([service], { timeoutMs: 60_000 });
    const run = await start(login, ticket, budget.signal);
    return prepareReply(
      BrandMediaAiRunSchema.parse(run),
      { status: 200 },
      () => {},
    );
  } catch (cause) {
    const problem = brandMediaFailure(cause, login.requestId);
    return prepareReply(problem.value, { status: problem.status }, () => {});
  }
}

export async function prepareBrandMediaBootstrap(
  document: Pick<
    DEntryAccountDocument,
    'brandMediaBootstrap' | 'scope' | 'personId' | 'vmId'
  >,
  login: RequestContext,
  input: Parameters<Bootstrap>[1],
  navigation: { signal: AbortSignal; assert(): void },
  assertEligible: () => void,
  assertConnected: () => void,
  deliver: (
    reply: PreparedReply<
      string,
      {
        sources: DEntryAccountPublicationSource[];
        brandMedia: NonNullable<DEntryAccountPublication['brandMedia']>;
      }
    >,
  ) => void,
) {
  if (!document.brandMediaBootstrap) throw unavailable();
  await document.brandMediaBootstrap(
    login,
    input,
    navigation.signal,
    (result, assertLive) => {
      assertConnected();
      navigation.assert();
      const view = BrandMediaWorkspaceBootstrapResultSchema.parse(result);
      const { identity, root } = view;
      const { selection, calendar } = input;
      if (
        identity.personId !== document.personId ||
        identity.organizationId !== document.scope.organizationId ||
        identity.workspaceId !== document.scope.workspaceId ||
        identity.employeeInstanceId !== selection.employeeInstanceId ||
        (selection.threadId && identity.threadId !== selection.threadId) ||
        root.vmId !== document.vmId ||
        root.organizationId !== identity.organizationId ||
        root.workspaceId !== identity.workspaceId ||
        root.personId !== identity.personId ||
        root.employeeInstanceId !== identity.employeeInstanceId ||
        root.threadId !== identity.threadId
      )
        throw denied();
      const body = JSON.stringify(view);
      deliver(
        prepareReply(
          body,
          {
            sources: [
              {
                employeeInstanceId: root.employeeInstanceId,
                employeeRevision: identity.employeeRevision,
                employeeVersionId: identity.employeeVersionId,
                threadId: root.threadId,
                nativeSessionId: root.nativeSessionId,
                nativeWorkspaceId: root.nativeWorkspaceId,
              },
            ],
            brandMedia: {
              root,
              calendar,
              authenticatedAt: login.authenticatedAt,
              digest: dEntryAccountPublicationDigest(body),
            },
          },
          () => {
            assertEligible();
            assertLive();
          },
        ),
      );
    },
  );
}

export function brandMediaBootstrapFailure(cause: unknown, requestId: string) {
  let error = cause;
  if (error instanceof BrandContentError && error.code === 'authority_denied')
    throw denied();
  if (
    error instanceof ReferenceRuntimeError ||
    error instanceof ArtifactReviewError
  )
    error = new BrandMediaError('source_unavailable');
  if (
    error instanceof BrandContentError &&
    (error.code === 'source_unavailable' ||
      error.code === 'source_changed' ||
      error.code === 'source_reference_invalid')
  )
    error = new BrandMediaError(error.code);
  return brandMediaFailure(error, requestId, true);
}
