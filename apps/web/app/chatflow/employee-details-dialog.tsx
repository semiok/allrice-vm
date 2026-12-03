'use client';

import { beginEmployeePageWrite } from '../../lib/d-entry/page-write-safety';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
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
  Button,
  IconChevronLeftOutlineRegular,
  IconCloseOutlineRegular,
  Modal,
} from '@deepseek-ai/dsh-client-ui-primitives';
import createCss from './employee-create.module.css';
import { DshDialog } from './dsh-upstream/Dialog';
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
import formCss from './employee-profile-form.module.css';
import { NativeDocumentPreview } from './native-document-preview';
import { DocumentToolbar } from './document-reader';
import {
  PersonalSceneFilePanel,
  type PersonalSceneFileWriteStore,
} from './personal-scene-files';
import { PersonalSceneReadPanel } from './personal-scene-reads';
import {
  workbenchJson,
  parseArtifactPreview,
  type ArtifactPreview,
} from '../../lib/chatflow/workbench-model';
import css from './employee-profile-details.module.css';
import { EmployeeCapabilityDanger } from './employee-capability-presentation';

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
  onOpenMemory?: (instanceId: string) => void;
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
      key={`${props.scopeId}/${props.workspaceId}/${props.instanceId ?? 'missing'}`}
      {...props}
      fileWrites={fileWrites.current}
    />
  );
}

function EmployeePersonaDetailsDialog({
  ariaLabel,
  title,
  onClose,
  onBack,
  backLabel,
  closeDisabled,
  initialFocusSelector,
  children,
}: ComponentProps<typeof DshDialog>) {
  const body = useRef<HTMLDivElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  const editing = !!onBack;
  useLayoutEffect(() => {
    const field =
      initialFocusSelector &&
      body.current?.querySelector<HTMLElement>(initialFocusSelector);
    (field || dismiss.current)?.focus({ preventScroll: true });
  }, [editing, initialFocusSelector]);
  return (
    <Modal
      open
      headless
      title={ariaLabel}
      className={
        editing ? `${createCss.dialog} ${formCss.editDialog}` : createCss.dialog
      }
      onClose={onClose}
    >
      <header>
        {editing && (
          <Button
            ref={dismiss}
            variant="ghost"
            size="sm"
            aria-label={backLabel}
            disabled={closeDisabled}
            onClick={onBack}
          >
            <IconChevronLeftOutlineRegular size={18} />
          </Button>
        )}
        <h2>{title}</h2>
        {!editing && (
          <Button
            ref={dismiss}
            variant="ghost"
            size="sm"
            aria-label="关闭"
            onClick={onClose}
          >
            <IconCloseOutlineRegular size={18} />
          </Button>
        )}
      </header>
      <div ref={body} className={editing ? formCss.editBody : css.personaBody}>
        {children}
      </div>
    </Modal>
  );
}

function EmployeeDetailsReader(
  props: EmployeeDetailsDialogProps & {
    fileWrites: PersonalSceneFileWriteStore;
  },
) {
  const skills = useEmployeeSkillsHostView();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    attempt: number;
    data?: EmployeeDetails;
    historicalCustom?: { name: string };
    sceneReadDone?: boolean;
    error?: string;
  }>();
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
  useEffect(
    () => () => {
      editRead.current?.abort();
      editWrite.current?.abort();
    },
    [],
  );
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
    void workbenchJson(
      props.organizationView
        ? `${organizationInstanceBase(props.organizationView, props.instanceId)}/content`
        : `/api/v1/employee-instances/${encodeURIComponent(props.instanceId)}/content?workspaceId=${encodeURIComponent(props.workspaceId)}`,
      props.headers,
      { signal: controller.signal, cache: 'no-store' },
    )
      .then((value) => {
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
        if (!controller.signal.aborted)
          setResult({
            attempt,
            data: next,
          });
      })
      .catch(async () => {
        if (controller.signal.aborted) return;
        const error =
          '无法读取这位 AI 员工的当前详情，请重新打开或联系管理员核对配发。';
        setResult({ attempt, error });
        if (props.organizationView) return;
        // Current content can be unavailable while the owner still has audit
        // access. This existing endpoint rechecks the real owner/history gate;
        // a navigation ID or old profile never grants read/edit authority.
        try {
          const value = (await workbenchJson(
            `/api/v1/employee-instances/${encodeURIComponent(props.instanceId!)}?workspaceId=${encodeURIComponent(props.workspaceId)}`,
            props.headers,
            { signal: controller.signal, cache: 'no-store' },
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
    props.headers,
    props.organizationView,
    sceneCatalog?.key,
    props.reuseSceneSnapshot,
    attempt,
  ]);
  // Preserve the existing owner/history reader when current content is gone.
  // This is not a fallback catalog and never restores maintenance authority.
  useEffect(() => {
    if (!sceneCatalog?.error || data || !props.instanceId || result?.error)
      return;
    const controller = new AbortController();
    void workbenchJson(
      `/api/v1/employee-instances/${encodeURIComponent(props.instanceId)}?workspaceId=${encodeURIComponent(props.workspaceId)}`,
      props.headers,
      { signal: controller.signal, cache: 'no-store' },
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
    sceneCatalog?.key,
    data,
    props.instanceId,
    props.workspaceId,
    props.headers,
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
        onAuthenticationRequired: props.onAuthenticationRequired,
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
        onAuthenticationRequired: props.onAuthenticationRequired,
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
      />
    ) : null;
  const capabilitiesLayer = props.capabilitiesOwner
    ? skills?.layer
    : props.capabilitiesLayer;
  const archiveAction =
    !props.organizationView &&
    data?.profile.canArchive === true &&
    props.onArchive ? (
      <EmployeeCapabilityDanger
        onRemove={() => props.onArchive?.(data.profile)}
      >
        归档这个员工
      </EmployeeCapabilityDanger>
    ) : null;
  const Dialog = props.personaOnly ? EmployeePersonaDetailsDialog : DshDialog;
  return capabilitiesLayer ? (
    <EmployeeSkillLayerDialog layer={capabilitiesLayer} />
  ) : (
    <Dialog
      ariaLabel={
        editor
          ? '编辑人设'
          : data
            ? `${data.profile.name}员工详情`
            : historicalCustom
              ? `${historicalCustom.name}员工详情`
              : 'AI 员工详情'
      }
      bodyClassName={
        editor
          ? formCss.editBody
          : `${css.body} ${sceneCatalog ? css.unifiedBody : ''}`
      }
      className={
        editor
          ? formCss.editDialog
          : `${css.dialog} ${!reference ? css.profileDialog : ''} ${sceneCatalog ? css.unifiedDialog : ''}`
      }
      onClose={editor ? cancelEdit : props.onClose}
      onBack={editor ? cancelEdit : undefined}
      backLabel="返回员工详情"
      closeDisabled={!!editor && saving}
      showCloseButton={!editor}
      title={editor ? '编辑人设' : 'AI 员工详情'}
      initialFocusSelector={editor?.instance ? 'input' : undefined}
    >
      {editor ? (
        editor.loading ? (
          <p role="status">正在读取员工设置…</p>
        ) : editor.instance && data ? (
          <>
            <EmployeeProfileForm
              key={`${editor.instance.id}/${editor.instance.revision}`}
              mode="edit"
              initialValue={employeeProfileFormFromRaw(
                editor.instance.profile,
                data.profile,
              )}
              busy={saving}
              error={editor.error}
              onSubmit={saveProfile}
              onCancel={cancelEdit}
            />
            {editor.error && (
              <Button variant="outline" type="button" onClick={refresh}>
                重新读取详情
              </Button>
            )}
          </>
        ) : (
          <>
            <p role="alert">{editor.error ?? '无法读取员工设置。'}</p>
            <Button variant="outline" type="button" onClick={refresh}>
              重新读取详情
            </Button>
          </>
        )
      ) : error ? (
        <>
          <p role="alert">{error}</p>
          <Button variant="outline" type="button" onClick={refresh}>
            重新读取
          </Button>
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
            onPreview={setReference}
            onEdit={
              props.organizationView ? undefined : () => void openEditor()
            }
            onPrepare={
              props.organizationView || !props.onPrepare ? undefined : prepare
            }
            view={props.organizationView ? 'shared' : 'personal'}
            sceneContent={
              props.personaOnly
                ? null
                : (props.capabilitiesContent ??
                  (sceneCatalog && props.onOpenScene && props.onCreateScene ? (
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
              !props.organizationView &&
              props.onOpenMemory && (
                <EmployeeMemoryEntry
                  scopeId={props.scopeId}
                  workspaceId={props.workspaceId}
                  instanceId={data.profile.instanceId}
                  headers={props.headers}
                  onOpen={props.onOpenMemory}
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
          {props.personaOnly && props.renderPlugins?.(data.profile.instanceId)}
          {archiveAction &&
            (props.personaOnly ? (
              <div className={css.personaArchive}>{archiveAction}</div>
            ) : (
              archiveAction
            ))}
        </>
      )}
    </Dialog>
  );
}

function organizationInstanceBase(
  view: { organizationId: string; userId: string },
  instanceId: string,
) {
  return `/api/v1/admin/organizations/${encodeURIComponent(view.organizationId)}/people/${encodeURIComponent(view.userId)}/ai-instances/${encodeURIComponent(instanceId)}`;
}

/** Preview the pinned revision through the existing ACL-aware file endpoints.
 * This deliberately reuses the document renderer, not the editable library. */
export function EmployeeReferencePreview({
  reference,
  workspaceId,
  headers,
  onBack,
  endpointBase,
}: {
  reference: ReferenceSelection;
  workspaceId: string;
  headers: Record<string, string>;
  onBack: () => void;
  endpointBase?: string;
}) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    preview?: ArtifactPreview;
    failed?: boolean;
  }>();
  const base = `${endpointBase ?? '/api/v1/references/revisions'}/${encodeURIComponent(reference.revisionId)}`;
  const query = `?workspaceId=${encodeURIComponent(workspaceId)}`;
  const key = `${workspaceId}/${reference.revisionId}/${attempt}`;
  const current = result?.key === key ? result : undefined;
  const readFailed = useCallback(() => setResult({ key, failed: true }), [key]);
  useEffect(() => {
    const controller = new AbortController();
    void workbenchJson(base + '/preview' + query, headers, {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then(parseArtifactPreview)
      .then((preview) => {
        if (!controller.signal.aborted) setResult({ key, preview });
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ key, failed: true });
      });
    return () => controller.abort();
  }, [base, query, headers, key]);
  return (
    <section className={css.preview} aria-label="参考资料预览">
      <Button size="sm" type="button" className={css.back} onClick={onBack}>
        ← 返回员工详情
      </Button>
      {current?.failed ? (
        <>
          <p role="alert">
            无法读取该版本的参考资料。资料可能已停用或当前无权访问。
          </p>
          <Button
            size="sm"
            type="button"
            className={css.retry}
            onClick={() => setAttempt((value) => value + 1)}
          >
            重新读取
          </Button>
        </>
      ) : !current?.preview ? (
        <p role="status">正在读取参考资料…</p>
      ) : (
        <>
          <DocumentToolbar
            title={reference.fileName}
            downloadUrl={base + '/download' + query}
            actions={[{ id: 'refresh', label: '刷新预览' }]}
            onAction={() => setAttempt((value) => value + 1)}
          >
            <span>v{reference.revision}</span>
          </DocumentToolbar>
          <div className={css.previewContent}>
            <NativeDocumentPreview
              preview={current.preview}
              fileName={reference.fileName}
              pageUrl={base + '/preview' + query}
              headers={headers}
              onReadFailure={readFailed}
            />
          </div>
          <p className={css.hint}>
            查看此员工引用的固定版本 v{reference.revision}。
          </p>
        </>
      )}
    </section>
  );
}
