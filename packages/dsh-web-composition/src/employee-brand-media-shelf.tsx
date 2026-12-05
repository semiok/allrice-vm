import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { Button, StatusNotice, Switch } from '@allrice/ui/workbench';
import { IconEditOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  brandMediaModule,
  brandMediaRelease,
  EmployeeModuleBindingSchema,
  type EmployeeModuleBinding,
} from '@allrice/contracts';
import { z } from 'zod';
import { createBrandMediaModuleClient } from '../../../apps/web/app/chatflow/brand-media/frontend-module-entry';
import { BrandMediaRequestError } from '../../../apps/web/app/chatflow/brand-media/frontend-request';
import { sameEmployeePluginGrant } from './employee-plugin-carrier-authority';
import {
  employeePluginDirectoryChanged,
  employeePluginGrantChanged,
} from './employee-plugin-carrier-http';
import { EmployeeVocationalPluginCard } from './employee-vocational-plugin-card';
import { EmployeeVocationalDialog } from './employee-vocational-dialog';
import {
  vocationalSkillHeaders,
  type VocationalSkillScope,
} from './employee-vocational-skills-http';
import css from './employee-vocational-catalog.module.css';

type Entry = Awaited<
  ReturnType<ReturnType<typeof createBrandMediaModuleClient>['catalog']>
>['modules'][number];
type Change = { id: string; enabled: boolean; revision: number | undefined };

const receipt = z.object({
  binding: EmployeeModuleBindingSchema,
  replayed: z.boolean(),
});
const title = brandMediaModule.displayName;
const description = '集中管理品牌内容的选题、稿件和发布排期。';

function owns(
  binding: EmployeeModuleBinding,
  scope: VocationalSkillScope,
  employeeInstanceId: string,
) {
  return (
    binding.organizationId === scope.organizationId &&
    binding.workspaceId === scope.workspaceId &&
    binding.ownerId === scope.personId &&
    binding.instanceId === employeeInstanceId
  );
}

function isCurrentRelease({ release, revision }: EmployeeModuleBinding) {
  return sameEmployeePluginGrant(
    { release, revision },
    { release: brandMediaRelease, revision },
  );
}

export function EmployeeBrandMediaShelf({
  scope,
  signal,
  employee,
  canManage,
  open,
}: {
  scope: VocationalSkillScope;
  signal: AbortSignal;
  employee?: {
    id: string;
    name: string;
    render(state: {
      enabled: boolean | undefined;
      content: ReactNode;
    }): ReactNode;
  };
  canManage: boolean;
  open?: (signal: AbortSignal, launcher: HTMLElement) => Promise<void>;
}) {
  const employeeInstanceId = employee?.id ?? scope.employeeInstanceId;
  const threadId = employee ? undefined : scope.threadId;
  const client = useMemo(
    () =>
      createBrandMediaModuleClient({
        organizationId: scope.organizationId,
        ownerId: scope.personId,
        workspaceId: scope.workspaceId,
        instanceId: employeeInstanceId,
        panelThreadId: threadId,
        headers: vocationalSkillHeaders(scope),
      }),
    [scope, employeeInstanceId, threadId],
  );
  const [entry, setEntry] = useState<Entry | null>();
  const [details, setDetails] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [uncertain, setUncertain] = useState<Change>();
  const operating = useRef(false);
  const detailsOpener = useRef<HTMLElement | null>(null);
  const openingRequest = useRef<AbortController>(undefined);
  const active = useRef<AbortSignal>(undefined);
  useEffect(() => {
    const owner = new AbortController();
    active.current = AbortSignal.any([owner.signal, signal]);
    setBusy(false);
    setError('');
    setUncertain(undefined);
    operating.current = false;
    const refresh = () => setRevision((value) => value + 1);
    window.addEventListener(employeePluginDirectoryChanged, refresh, {
      signal: active.current,
    });
    return () => owner.abort();
  }, [client, signal]);

  useEffect(() => {
    if (!active.current) return;
    const read = new AbortController();
    const owned = AbortSignal.any([read.signal, active.current]);
    setEntry(undefined);
    void client.catalog(owned).then(
      (catalog) => {
        if (owned.aborted) return;
        const result = catalog.modules.find(
          ({ descriptor }) => descriptor.id === brandMediaRelease.moduleId,
        );
        setEntry(
          result &&
            (!result.binding || owns(result.binding, scope, employeeInstanceId))
            ? result
            : null,
        );
      },
      () => {
        if (!owned.aborted) setEntry(null);
      },
    );
    return () => read.abort();
  }, [client, scope, employeeInstanceId, signal, revision]);

  const reload = () => setRevision((value) => value + 1);
  const binding = entry?.binding;
  const currentRelease = !!binding && isCurrentRelease(binding);
  const enabled = !!entry?.enabled && currentRelease;
  const writable =
    canManage &&
    (binding
      ? currentRelease && (enabled || !!binding.revokedAt)
      : entry?.available);
  const disabled = busy || !!uncertain || !writable;

  async function change(input: Change) {
    const lifetime = active.current;
    if (!canManage || operating.current || !lifetime || lifetime.aborted)
      return;
    operating.current = true;
    setBusy(true);
    setError('');
    try {
      const result = receipt.parse(
        input.revision === undefined
          ? await client.addFromPanel(input.id, lifetime)
          : await client.setEnabled(
              input.id,
              input.enabled,
              input.revision,
              lifetime,
            ),
      ).binding;
      lifetime.throwIfAborted();
      if (
        !owns(result, scope, employeeInstanceId) ||
        !isCurrentRelease(result) ||
        (result.revokedAt === null) !== input.enabled ||
        (input.revision !== undefined && result.revision !== input.revision + 1)
      )
        throw Error('Unexpected employee module receipt');
      setUncertain(undefined);
      setEntry(undefined);
      window.dispatchEvent(new Event(employeePluginDirectoryChanged));
      if (threadId)
        window.dispatchEvent(
          new Event(employeePluginGrantChanged({ ...scope, threadId })),
        );
    } catch (cause) {
      if (lifetime.aborted) return;
      if (
        cause instanceof BrandMediaRequestError &&
        cause.status < 500 &&
        cause.status !== 408
      ) {
        setUncertain(undefined);
        setEntry(undefined);
        reload();
        setError('插件状态或权限已变化，请重新核对。');
      } else {
        setUncertain(input);
        setError('暂时无法确认保存结果，请核对上次操作。');
      }
    } finally {
      if (!lifetime.aborted) {
        operating.current = false;
        setBusy(false);
      }
    }
  }

  function setEnabled(next: boolean) {
    if (disabled) return;
    void change({
      id: crypto.randomUUID(),
      enabled: next,
      revision: binding?.revision,
    });
  }

  async function openWorkspace(launcher: HTMLElement) {
    const lifetime = active.current;
    if (
      !scope.threadId ||
      !open ||
      !enabled ||
      busy ||
      uncertain ||
      operating.current ||
      !lifetime ||
      lifetime.aborted
    )
      return;
    const attempt = new AbortController();
    openingRequest.current = attempt;
    operating.current = true;
    setBusy(true);
    setError('');
    try {
      await open(AbortSignal.any([lifetime, attempt.signal]), launcher);
    } catch {
      if (!lifetime.aborted && !attempt.signal.aborted) {
        reload();
        setError('暂时无法打开品牌自媒体，请核对当前员工的权限。');
      }
    } finally {
      if (openingRequest.current === attempt)
        openingRequest.current = undefined;
      if (!lifetime.aborted) {
        operating.current = false;
        setBusy(false);
      }
    }
  }

  const status =
    entry === undefined
      ? '正在读取启用状态…'
      : entry === null
        ? '暂时无法读取启用状态。'
        : enabled
          ? '当前员工已启用'
          : binding
            ? '未启用'
            : '未安装';
  const feedback = (
    <>
      {error && <StatusNotice tone="danger">{error}</StatusNotice>}
      {uncertain ? (
        <Button
          type="button"
          variant="outline"
          disabled={busy || !canManage}
          onClick={() => void change(uncertain)}
        >
          核对上次操作
        </Button>
      ) : entry === null ? (
        <Button type="button" variant="outline" onClick={reload}>
          重试
        </Button>
      ) : enabled && !employee && !scope.threadId ? (
        <p className={css.muted}>打开当前员工的对话后可进入品牌自媒体。</p>
      ) : null}
    </>
  );
  const toggle = (
    <Switch
      label={
        employee ? `${employee.name} · ${title}` : `为当前员工启用 ${title}`
      }
      checked={enabled}
      disabled={disabled}
      onCheckedChange={setEnabled}
    />
  );
  if (employee)
    return employee.render({
      enabled: entry ? enabled : undefined,
      content: (
        <>
          <div className={css.bindingLine}>
            <span>{title}</span>
            {binding ? (
              toggle
            ) : entry?.available && canManage ? (
              <Button
                variant="outline"
                disabled={disabled}
                aria-label={`为${employee.name}安装并启用${title}`}
                onClick={() => setEnabled(true)}
              >
                安装并启用
              </Button>
            ) : (
              <span className={css.muted}>{status}</span>
            )}
          </div>
          {feedback}
        </>
      ),
    });

  const canOpen = enabled && !!open && !!scope.threadId;
  const action = canOpen
    ? {
        kind: 'open' as const,
        label: '打开',
        disabled: busy || !!uncertain,
        onClick: (event: MouseEvent<HTMLElement>) =>
          void openWorkspace(event.currentTarget),
      }
    : !enabled && writable
      ? {
          kind: binding ? ('enable' as const) : ('install' as const),
          label: binding ? '为当前员工启用' : '安装',
          disabled,
          onClick: () => setEnabled(true),
        }
      : undefined;
  return (
    <>
      <EmployeeVocationalPluginCard
        title={title}
        description={description}
        icon={<IconEditOutlineRegular size={16} />}
        status={status}
        actions={action ? [action] : []}
        onDetails={() => {
          detailsOpener.current =
            document.activeElement instanceof HTMLElement
              ? document.activeElement
              : null;
          setDetails(true);
        }}
      >
        {!details && feedback}
      </EmployeeVocationalPluginCard>
      {details && (
        <EmployeeVocationalDialog
          title={title}
          description={`应用插件 · AllRice 官方 · ${brandMediaRelease.contentVersion}`}
          blocked={busy && !openingRequest.current}
          returnFocus={() =>
            detailsOpener.current?.isConnected ? detailsOpener.current : null
          }
          onClose={() => {
            openingRequest.current?.abort();
            setDetails(false);
          }}
          footer={
            action && (
              <Button
                type="button"
                variant={canOpen ? 'default' : 'outline'}
                disabled={action.disabled}
                onClick={action.onClick}
              >
                {action.label}
              </Button>
            )
          }
        >
          <p>{description}</p>
          {enabled ? (
            <div className={css.bindingLine}>
              <span>为当前员工启用</span>
              {toggle}
            </div>
          ) : (
            <p role="status">{status}</p>
          )}
          {feedback}
        </EmployeeVocationalDialog>
      )}
    </>
  );
}
