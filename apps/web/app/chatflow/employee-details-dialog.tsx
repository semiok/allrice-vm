'use client';

import { beginEmployeePageWrite } from '../../lib/d-entry/page-write-safety';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useOptionalWorkbenchQueryScope } from '@allrice/ui/workbench';
import {
  EmployeeDetailsSchema,
  EmployeeInstanceSchema,
  OrganizationAiSharedDetailsSchema,
  type EmployeeDetails,
  type EmployeeDetailsProfile,
  type EmployeeInstance,
  type ReferenceSelection,
} from '@allrice/contracts';
import {
  EmployeeDetailsArchiveAction,
  EmployeeDetailsModal,
  EmployeeDetailsRetry,
  EmployeeReferencePreview,
} from './employee-details-modal';
import { EmployeeMemoryEntry } from './employee-memory-entry';
import { EmployeeSceneList } from './employee-scene-dialog';
import {
  EmployeeSkillLayerDialog,
  useEmployeeSkillsHostView,
  type EmployeeSkillLayer,
} from './employee-skills-host';
import type {
  EmployeeSceneCatalogController,
  SceneCatalogEntry,
} from './use-employee-scene-catalog';
import {
  EmployeeProfileDetails,
  EmployeeProfileSkeleton,
} from './employee-profile-details';
import {
  EmployeeProfileForm,
  canEditEmployeePersona,
  employeeProfileFormFromRaw,
  mergeEmployeeProfileForm,
  type EmployeeProfileFormValues,
  type EmployeeProfileEditedFields,
} from './employee-profile-form';
import { readJson } from './chatflow-utils';
import { workbenchJson } from '../../lib/chatflow/workbench-model';
import {
  PersonalSceneFilePanel,
  type PersonalSceneFileWriteStore,
} from './personal-scene-files';
import { PersonalSceneReadPanel } from './personal-scene-reads';

export { EmployeeReferencePreview } from './employee-details-modal';

function authenticationFailed(cause: unknown) {
  return cause instanceof Error && 'status' in cause && cause.status === 401;
}

interface EmployeeDetailsDialogProps {
  open: boolean;
  scopeId: string;
  instanceId?: string;
  employeeId?: string;
  workspaceId: string;
  headers: Record<string, string>;
  onClose: () => void;
  onPrepare?: (text: string, instanceId: string) => void;
  onProfileUpdated?: (instance: EmployeeInstance) => void;
  onAuthenticationRequired?: () => void;
  onProfileAuthenticationRequired?: () => void;

  onArchive?: (profile: EmployeeDetailsProfile) => void;
  organizationView?: { organizationId: string; userId: string };
  sceneCatalog?: EmployeeSceneCatalogController;
  reuseSceneSnapshot?: boolean;
  onOpenScene?: (entry: SceneCatalogEntry) => void;
  onCreateScene?: () => void;
  capabilitiesContent?: ReactNode;
  capabilitiesLayer?: EmployeeSkillLayer | null;
  capabilitiesOwner?: boolean;
  personaOnly?: boolean;
  scopeDenied?: boolean;
  renderPlugins?: (employeeInstanceId: string) => ReactNode;
}

export function EmployeeDetailsDialog(props: EmployeeDetailsDialogProps) {
  // This dialog component stays mounted when closed. Private writes survive
  // reader/edit/reference navigation; every entry is scoped by its real viewer.
  const fileWrites = useRef<PersonalSceneFileWriteStore>(new Map());
  if (!props.open) return null;
  // A different viewer/workspace/instance must never render the previous read,
  // even for the frame before an effect or an aborted request settles.
  return (
    <EmployeeDetailsReader
      key={JSON.stringify([
        props.scopeId,
        props.workspaceId,
        props.instanceId,
        props.headers['x-allrice-expected-session-id'],
      ])}
      {...props}
      fileWrites={fileWrites.current}
    />
  );
}

function EmployeeDetailsReader(
  props: EmployeeDetailsDialogProps & {
    fileWrites: PersonalSceneFileWriteStore;
  },
) {
  const queryScope = useOptionalWorkbenchQueryScope();
  const evictDetails = useCallback(() => {
    if (queryScope && !queryScope.signal.aborted)
      void queryScope.evict('employee-details').catch(() => {});
  }, [queryScope]);
  const skills = useEmployeeSkillsHostView();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<
    | {
        attempt: number;
        data?: EmployeeDetails;
        historicalCustom?: { name: string };
        sceneReadDone?: boolean;
        error?: string;
      }
    | undefined
  >(() => {
    if (
      props.organizationView ||
      props.scopeDenied ||
      !props.instanceId ||
      (!props.personaOnly && props.sceneCatalog) ||
      !queryScope ||
      queryScope.signal.aborted
    )
      return undefined;
    const cached = queryScope.getData<EmployeeDetails>('employee-details');
    if (
      cached &&
      cached.profile.instanceId === props.instanceId &&
      (!props.employeeId || cached.content.employeeId === props.employeeId)
    )
      return { attempt: 0, data: cached };
    return undefined;
  });
  const [reference, setReference] = useState<ReferenceSelection | null>(null);
  const [editor, setEditor] = useState<{
    instance?: EmployeeInstance;
    loading: boolean;
    error?: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [prepareError, setPrepareError] = useState('');
  const editRead = useRef<AbortController | null>(null);
  const editWrite = useRef<AbortController | null>(null);
  const writeRequest = useRef<{ payload: string; id: string } | null>(null);
  const sceneCatalog =
    props.personaOnly || props.organizationView || !props.instanceId
      ? undefined
      : props.sceneCatalog;
  const latestSceneCatalog = useRef(sceneCatalog);
  latestSceneCatalog.current = sceneCatalog;
  const sceneReady =
    props.reuseSceneSnapshot ||
    (result?.attempt === attempt && result.sceneReadDone);
  const data = sceneCatalog
    ? sceneReady &&
      sceneCatalog.details?.profile.instanceId === props.instanceId
      ? sceneCatalog.details
      : undefined
    : result?.attempt === attempt
      ? result.data
      : undefined;
  const error = sceneCatalog
    ? sceneReady && !data && sceneCatalog.error
      ? '无法读取这位 AI 员工的当前详情，请重新打开或联系管理员核对配发。'
      : undefined
    : result?.attempt === attempt
      ? result.error
      : undefined;
  const historicalCustom =
    result?.attempt === attempt ? result.historicalCustom : undefined;
  const readDetails = useCallback(
    (url: string, signal: AbortSignal) =>
      workbenchJson(url, props.headers, { signal }).catch((cause: unknown) => {
        if (!signal.aborted && authenticationFailed(cause))
          props.onAuthenticationRequired?.();
        throw cause;
      }),
    [props.headers, props.onAuthenticationRequired],
  );
  useEffect(
    () => () => {
      editRead.current?.abort();
      editWrite.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (props.organizationView || latestSceneCatalog.current || !queryScope)
      return;
    const clearDenied = () => {
      editRead.current?.abort();
      editWrite.current?.abort();
      setEditor(null);
      setReference(null);
      setResult({
        attempt,
        error:
          '无法读取这位 AI 员工的当前详情，请重新打开或联系管理员核对配发。',
      });
    };
    if (queryScope.signal.aborted) {
      clearDenied();
      return;
    }
    queryScope.signal.addEventListener('abort', clearDenied, { once: true });
    return () => {
      queryScope.signal.removeEventListener('abort', clearDenied);
    };
  }, [attempt, props.organizationView, queryScope]);
  useEffect(() => {
    const controller = new AbortController();
    if (latestSceneCatalog.current) {
      if (props.reuseSceneSnapshot) latestSceneCatalog.current.ensureLoaded();
      else
        void latestSceneCatalog.current.load(true).then(() => {
          if (!controller.signal.aborted)
            setResult({ attempt, sceneReadDone: true });
        });
      return () => controller.abort();
    }
    if (!props.instanceId) {
      setResult({ attempt, error: '这位 AI 员工暂不可用，请关闭后重新选择。' });
      return () => controller.abort();
    }
    if (
      !props.organizationView &&
      (props.scopeDenied || queryScope?.signal.aborted)
    ) {
      setResult({
        attempt,
        error:
          '无法读取这位 AI 员工的当前详情，请重新打开或联系管理员核对配发。',
      });
      return () => controller.abort();
    }
    const readCurrent = async (signal: AbortSignal) => {
      const value = await readDetails(
        props.organizationView
          ? `${organizationInstanceBase(props.organizationView, props.instanceId!)}/content`
          : `/api/v1/employee-instances/${encodeURIComponent(props.instanceId!)}/content?workspaceId=${encodeURIComponent(props.workspaceId)}`,
        signal,
      );
      const shared = props.organizationView
        ? OrganizationAiSharedDetailsSchema.parse(value)
        : undefined;
      if (
        shared &&
        (shared.organizationId !== props.organizationView?.organizationId ||
          shared.userId !== props.organizationView?.userId)
      )
        throw new Error('Organization detail target changed');
      const next = shared?.details ?? EmployeeDetailsSchema.parse(value);
      if (
        next.profile.instanceId !== props.instanceId ||
        (props.employeeId && next.content.employeeId !== props.employeeId)
      )
        throw new Error('Employee detail target changed');
      return next;
    };
    let activeReadSignal: AbortSignal | undefined;
    const scopedRead: Promise<EmployeeDetails> =
      !props.organizationView && queryScope && !queryScope.signal.aborted
        ? (() => {
            const read = {
              resource: 'employee-details',
              read: (scopeSignal: AbortSignal) => {
                activeReadSignal = AbortSignal.any([
                  scopeSignal,
                  controller.signal,
                ]);
                return readCurrent(activeReadSignal);
              },
              staleTime: 60_000,
            };
            return attempt > 0
              ? queryScope
                  .revalidate('employee-details')
                  .then(() => queryScope.fetch(read))
              : queryScope.fetch(read);
          })()
        : readCurrent(controller.signal);
    void scopedRead
      .then((next) => {
        if (!controller.signal.aborted)
          setResult({
            attempt,
            data: next,
          });
      })
      .catch(async (cause: unknown) => {
        if (controller.signal.aborted) return;
        const superseded =
          !queryScope?.signal.aborted &&
          (activeReadSignal?.aborted ||
            (cause instanceof Error && cause.name === 'AbortError'));
        if (superseded) {
          const latest =
            queryScope?.getData<EmployeeDetails>('employee-details');
          if (
            latest &&
            latest.profile.instanceId === props.instanceId &&
            (!props.employeeId ||
              latest.content.employeeId === props.employeeId)
          ) {
            setResult({ attempt, data: latest });
          }
          return;
        }
        if (
          !props.organizationView &&
          queryScope &&
          !queryScope.signal.aborted &&
          cause instanceof Error &&
          'status' in cause &&
          [401, 403, 404].includes(Number(cause.status))
        ) {
          void queryScope.evict('employee-details').catch(() => {});
        }
        const error =
          '无法读取这位 AI 员工的当前详情，请重新打开或联系管理员核对配发。';
        setResult({ attempt, error });
        if (props.organizationView || authenticationFailed(cause)) return;
        // Current content can be unavailable while the owner still has audit
        // access. This existing endpoint rechecks the real owner/history gate;
        // a navigation ID or old profile never grants read/edit authority.
        try {
          const value = (await readDetails(
            `/api/v1/employee-instances/${encodeURIComponent(props.instanceId!)}?workspaceId=${encodeURIComponent(props.workspaceId)}`,
            controller.signal,
          )) as { instance: unknown };
          const instance = EmployeeInstanceSchema.parse(value.instance);
          if (
            instance.id !== props.instanceId ||
            instance.workspaceId !== props.workspaceId
          )
            throw Error('History instance target changed');
          if (!controller.signal.aborted && instance.kind === 'custom')
            setResult({
              attempt,
              error,
              historicalCustom: { name: instance.profile.name ?? 'AI 员工' },
            });
        } catch {
          // Keep the safe current-detail error when history is also denied.
        }
      });
    return () => controller.abort();
  }, [
    props.instanceId,
    props.employeeId,
    props.workspaceId,
    readDetails,
    props.organizationView,
    sceneCatalog?.key,
    props.reuseSceneSnapshot,
    attempt,
    queryScope,
  ]);
  // Preserve the existing owner/history reader when current content is gone.
  // This is not a fallback catalog and never restores maintenance authority.
  useEffect(() => {
    if (
      !sceneCatalog?.error ||
      sceneCatalog.instanceReadDenied ||
      data ||
      !props.instanceId ||
      result?.error
    )
      return;
    const controller = new AbortController();
    void readDetails(
      `/api/v1/employee-instances/${encodeURIComponent(props.instanceId)}?workspaceId=${encodeURIComponent(props.workspaceId)}`,
      controller.signal,
    )
      .then((value) => {
        const instance = EmployeeInstanceSchema.parse(
          value && typeof value === 'object' && 'instance' in value
            ? value.instance
            : undefined,
        );
        if (
          instance.id !== props.instanceId ||
          instance.workspaceId !== props.workspaceId
        )
          throw Error('History instance target changed');
        if (!controller.signal.aborted && instance.kind === 'custom')
          setResult((previous) => ({
            ...previous,
            attempt,
            historicalCustom: { name: instance.profile.name ?? 'AI 员工' },
          }));
      })
      .catch(() => {});
    return () => controller.abort();
  }, [
    sceneCatalog?.error,
    sceneCatalog?.instanceReadDenied,
    sceneCatalog?.key,
    data,
    props.instanceId,
    props.workspaceId,
    readDetails,
    attempt,
    result?.error,
  ]);
  const refresh = () => {
    editRead.current?.abort();
    setEditor(null);
    setPrepareError('');
    setReference(null);
    if (latestSceneCatalog.current) void latestSceneCatalog.current.load(true);
    else setAttempt((value) => value + 1);
  };
  const instanceUrl = props.instanceId
    ? `/api/v1/employee-instances/${encodeURIComponent(props.instanceId)}`
    : null;
  const cancelEdit = () => {
    if (editWrite.current) return;
    editRead.current?.abort();
    setEditor(null);
  };
  async function openEditor() {
    if (
      !instanceUrl ||
      !data ||
      props.organizationView ||
      !canEditEmployeePersona(data.profile)
    )
      return;
    editRead.current?.abort();
    const controller = new AbortController();
    editRead.current = controller;
    setEditor({ loading: true });
    setPrepareError('');
    let responseStatus = 0;
    try {
      const response = await fetch(
        `${instanceUrl}?workspaceId=${encodeURIComponent(props.workspaceId)}`,
        {
          headers: props.headers,
          cache: 'no-store',
          signal: controller.signal,
        },
      );
      responseStatus = response.status;
      const value = await readJson<{ instance: unknown }>(response, {
        onAuthenticationRequired:
          props.onProfileAuthenticationRequired ??
          props.onAuthenticationRequired,
      });
      const instance = EmployeeInstanceSchema.parse(value.instance);
      if (
        instance.id !== props.instanceId ||
        instance.workspaceId !== props.workspaceId ||
        instance.kind !== data.profile.kind ||
        instance.archivedAt ||
        instance.revision !== data.profile.revision ||
        JSON.stringify(instance.source) !== JSON.stringify(data.profile.source)
      )
        throw Error('员工设置已变化，请重新读取详情后再编辑。');
      if (!controller.signal.aborted) setEditor({ loading: false, instance });
    } catch (cause) {
      if (!controller.signal.aborted) {
        const message =
          cause instanceof Error ? cause.message : '无法读取员工设置。';
        setEditor({
          loading: false,
          error: message,
        });
        if ([401, 403, 404].includes(responseStatus)) {
          if (queryScope && !queryScope.signal.aborted)
            void queryScope.evict('employee-details').catch(() => {});
          latestSceneCatalog.current?.denyAccess(responseStatus);
          setResult({
            attempt,
            error: message,
            ...(sceneCatalog ? { sceneReadDone: true } : {}),
          });
        }
      }
    }
  }
  async function saveProfile(
    values: EmployeeProfileFormValues,
    editedFields: EmployeeProfileEditedFields,
  ) {
    if (
      !instanceUrl ||
      !editor?.instance ||
      editWrite.current ||
      !data ||
      props.organizationView ||
      !canEditEmployeePersona(data.profile)
    )
      return;
    if (!editedFields.size) {
      cancelEdit();
      return;
    }
    const current = editor.instance;
    const profile = mergeEmployeeProfileForm(
      current.profile,
      values,
      data.profile,
      editedFields,
    );
    if (
      Object.keys(profile).some(
        (field) =>
          !data.profile.editableFields?.some((allowed) => allowed === field),
      )
    )
      throw Error('员工设置已变化，请重新读取详情后再编辑。');
    const body = {
      workspaceId: props.workspaceId,
      expectedRevision: current.revision,
      profile,
    };
    const payload = JSON.stringify(body);
    if (writeRequest.current?.payload !== payload)
      writeRequest.current = { payload, id: crypto.randomUUID() };
    const controller = new AbortController();
    editWrite.current = controller;
    setSaving(true);
    setEditor({ ...editor, error: undefined });
    let responseStatus = 0;
    let settle: ReturnType<typeof beginEmployeePageWrite>;
    let confirmed: boolean | 'recorded' = false;
    try {
      settle = beginEmployeePageWrite(
        document,
        'employee:' + writeRequest.current.id,
      );
      const response = await fetch(instanceUrl, {
        method: 'PATCH',
        headers: { ...props.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, requestId: writeRequest.current.id }),
        signal: controller.signal,
      });
      responseStatus = response.status;
      confirmed = responseStatus >= 400 && responseStatus < 500;
      const value = await readJson<{ instance: unknown }>(response, {
        onAuthenticationRequired:
          props.onProfileAuthenticationRequired ??
          props.onAuthenticationRequired,
      });
      const instance = EmployeeInstanceSchema.parse(value.instance);
      if (
        instance.id !== current.id ||
        instance.workspaceId !== current.workspaceId ||
        instance.organizationId !== current.organizationId ||
        instance.ownerId !== current.ownerId ||
        instance.assignmentId !== current.assignmentId ||
        instance.kind !== current.kind ||
        JSON.stringify(instance.source) !== JSON.stringify(current.source) ||
        instance.archivedAt ||
        instance.revision !== current.revision + 1
      )
        throw Error('员工设置回执不匹配，请重新读取详情。');
      confirmed = 'recorded';
      if (queryScope && !queryScope.signal.aborted) {
        void queryScope.evict('employee-details').catch(() => {});
        void queryScope.evict('scene-catalog').catch(() => {});
      }
      if (!controller.signal.aborted) {
        props.onProfileUpdated?.(instance);
        refresh();
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        const message =
          cause instanceof Error ? cause.message : '保存未完成，请重试。';
        if ([401, 403, 404].includes(responseStatus)) {
          // A denied/revoked read must not keep the old private profile on screen.
          if (queryScope && !queryScope.signal.aborted)
            void queryScope.evict('employee-details').catch(() => {});
          setEditor({ loading: false, error: message });
          latestSceneCatalog.current?.denyAccess(responseStatus);
          setResult({
            attempt,
            error: message,
            ...(sceneCatalog ? { sceneReadDone: true } : {}),
          });
        } else setEditor({ loading: false, instance: current, error: message });
      }
    } finally {
      settle?.(confirmed);
      if (!controller.signal.aborted) {
        editWrite.current = null;
        setSaving(false);
      }
    }
  }
  function prepare(text: string) {
    if (!data || !props.onPrepare) return;
    try {
      props.onPrepare(text, data.profile.instanceId);
      props.onClose();
    } catch (cause) {
      setPrepareError(
        cause instanceof Error ? cause.message : '未能带入聊天，请重试。',
      );
    }
  }
  const workflowReadContent =
    !props.personaOnly && !props.organizationView && props.instanceId ? (
      <PersonalSceneReadPanel
        scopeId={props.scopeId}
        instanceId={props.instanceId}
        workspaceId={props.workspaceId}
        headers={props.headers}
        onAuthenticationRequired={props.onAuthenticationRequired}
      />
    ) : null;
  const capabilitiesLayer = props.capabilitiesOwner
    ? skills?.layer
    : props.capabilitiesLayer;
  const archiveAction =
    !props.organizationView &&
    data?.profile.canArchive === true &&
    props.onArchive ? (
      <EmployeeDetailsArchiveAction
        onArchive={() => props.onArchive?.(data.profile)}
      />
    ) : null;
  return capabilitiesLayer ? (
    <EmployeeSkillLayerDialog layer={capabilitiesLayer} />
  ) : (
    <EmployeeDetailsModal
      ariaLabel={
        editor
          ? '编辑人设'
          : data
            ? `${data.profile.name}员工详情`
            : historicalCustom
              ? `${historicalCustom.name}员工详情`
              : 'AI 员工详情'
      }
      size={editor || props.personaOnly ? 'default' : 'wide'}
      onClose={editor ? cancelEdit : props.onClose}
      onBack={editor ? cancelEdit : undefined}
      closeDisabled={!!editor && saving}
      title={editor ? '编辑人设' : 'AI 员工详情'}
      focusEditor={!!editor?.instance}
      form={!!(editor?.instance && data)}
    >
      {editor?.instance && data ? (
        <>
          <EmployeeProfileForm
            key={`${editor.instance.id}/${editor.instance.revision}`}
            mode="edit"
            focusNameOnMount
            initialValue={employeeProfileFormFromRaw(
              editor.instance.profile,
              data.profile,
            )}
            busy={saving}
            error={editor.error}
            onSubmit={saveProfile}
            onCancel={cancelEdit}
          />
          {editor.error && <EmployeeDetailsRetry editor onRetry={refresh} />}
        </>
      ) : (
        <>
          {editor ? (
            editor.loading ? (
              <p role="status">正在读取员工设置…</p>
            ) : (
              <EmployeeDetailsRetry
                editor
                description={editor.error ?? '无法读取员工设置。'}
                onRetry={refresh}
              />
            )
          ) : error ? (
            <>
              <EmployeeDetailsRetry description={error} onRetry={refresh} />
              {historicalCustom && workflowReadContent}
            </>
          ) : !data ? (
            <EmployeeProfileSkeleton />
          ) : reference ? (
            <EmployeeReferencePreview
              key={reference.revisionId}
              reference={reference}
              workspaceId={props.workspaceId}
              headers={props.headers}
              onBack={refresh}
              endpointBase={
                props.organizationView && props.instanceId
                  ? `${organizationInstanceBase(props.organizationView, props.instanceId)}/references`
                  : undefined
              }
            />
          ) : (
            <>
              {prepareError && <p role="alert">{prepareError}</p>}
              <EmployeeProfileDetails
                key={attempt}
                details={data}
                flatPersona={props.personaOnly}
                onPreview={setReference}
                onEdit={
                  props.organizationView ? undefined : () => void openEditor()
                }
                onPrepare={
                  props.organizationView || !props.onPrepare
                    ? undefined
                    : prepare
                }
                view={props.organizationView ? 'shared' : 'personal'}
                sceneContent={
                  props.personaOnly
                    ? null
                    : (props.capabilitiesContent ??
                      (sceneCatalog &&
                      props.onOpenScene &&
                      props.onCreateScene ? (
                        <EmployeeSceneList
                          controller={sceneCatalog}
                          employeeName={data.profile.name}
                          embedded
                          onChoose={props.onOpenScene}
                          onCreate={props.onCreateScene}
                        />
                      ) : undefined))
                }
                memoryEntry={
                  data.profile.canManageMemory === true &&
                  !props.organizationView &&
                  !props.scopeDenied &&
                  !queryScope?.signal.aborted &&
                  props.headers['x-allrice-expected-session-id'] && (
                    <EmployeeMemoryEntry
                      scopeId={props.scopeId}
                      workspaceId={props.workspaceId}
                      instanceId={data.profile.instanceId}
                      headers={props.headers}
                      name={data.profile.name}
                      signal={queryScope?.signal}
                      onAccessLost={evictDetails}
                      onAuthenticationRequired={props.onAuthenticationRequired}
                    />
                  )
                }
                workflowReadContent={workflowReadContent}
                workflowContent={
                  !props.personaOnly &&
                  !props.organizationView &&
                  props.instanceId && (
                    <PersonalSceneFilePanel
                      scopeId={props.scopeId}
                      instanceId={props.instanceId}
                      workspaceId={props.workspaceId}
                      headers={props.headers}
                      writes={props.fileWrites}
                    />
                  )
                }
              />
              {props.personaOnly &&
                props.renderPlugins?.(data.profile.instanceId)}
              {archiveAction}
            </>
          )}
        </>
      )}
    </EmployeeDetailsModal>
  );
}

function organizationInstanceBase(
  view: { organizationId: string; userId: string },
  instanceId: string,
) {
  return `/api/v1/admin/organizations/${encodeURIComponent(view.organizationId)}/people/${encodeURIComponent(view.userId)}/ai-instances/${encodeURIComponent(instanceId)}`;
}
