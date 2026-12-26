import { Button, StatusNotice } from '@allrice/ui/workbench';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { isBrandMediaShelfHandoff } from './employee-plugin-carrier';
import { EmployeeVocationalCatalogCard } from './employee-vocational-catalog-card';
import {
  VocationalEmployeePicker,
  type EmployeeBindingReceipt,
  type VocationalChoice,
} from './employee-vocational-controls';
import {
  EmployeeVocationalDialog,
  EmployeeVocationalQuickDialog,
} from './employee-vocational-dialog';
import css from './employee-vocational-catalog.module.css';

export type VocationalPlugin = Readonly<{
  id: string;
  title: string;
  description: string;
  kind: 'panel' | 'conversation';
  source?: string;
  version?: string;
  installed: boolean | undefined;
  choices: readonly (VocationalChoice & { revision: string | undefined })[];
  canManage: boolean;
  revision: string;
  saving: boolean;
  reading?: boolean;
  initialReading: boolean;
  denied: boolean;
  opening?: boolean;
  requiresEmployees?: boolean;
  guide?: ReactNode;
  feedback?: ReactNode;
  setEmployees(
    ids: readonly string[],
    enabled: boolean,
    expectedRevision?: string,
    receipt?: EmployeeBindingReceipt,
  ): Promise<boolean>;
  saveSelection(
    ids: readonly string[],
    expectedRevision: string,
  ): Promise<boolean>;
  remove?: (expectedRevision: string) => Promise<boolean>;
  entry?: { label: string; open(launcher: HTMLElement): Promise<void> };
  cancelEntry(): void;
}>;

function pluginIcon({ id, kind, title, description }: VocationalPlugin) {
  return {
    kind: 'plugin' as const,
    moduleId: id,
    title,
    description,
    category: kind === 'panel' ? '工作台面板' : '对话能力',
  };
}

export function EmployeeVocationalPluginCard({
  plugin,
  loading,
  onDetails,
  onManage,
}: {
  plugin: VocationalPlugin;
  loading: boolean;
  onDetails(launcher: HTMLElement): void;
  onManage(launcher: HTMLElement): void;
}) {
  const waiting =
    loading && plugin.installed === undefined && !plugin.canManage;
  const meta = [plugin.source ?? 'AllRice 官方', plugin.version]
    .filter(Boolean)
    .join(' · ');
  return (
    <div className={css.pluginCard} aria-busy={waiting || undefined}>
      <EmployeeVocationalCatalogCard
        icon={pluginIcon(plugin)}
        meta={
          <>
            {meta}
            {waiting && (
              <span
                aria-hidden="true"
                className={css.pluginStatusSkeleton}
                data-slot="plugin-status-skeleton"
              />
            )}
          </>
        }
        state={
          plugin.installed
            ? 'installed'
            : plugin.installed === false || plugin.canManage
              ? 'available'
              : undefined
        }
        busy={plugin.saving}
        onDetails={onDetails}
        onManage={plugin.canManage ? onManage : undefined}
      />
    </div>
  );
}

export function EmployeeVocationalPluginDialog({
  plugin,
  initialMode,
  onClose,
  returnFocus,
}: {
  plugin: VocationalPlugin;
  initialMode: 'details' | 'manage';
  onClose(): void;
  returnFocus(): HTMLElement | null;
}) {
  const [mode, setMode] = useState(initialMode);
  const [removeRevision, setRemoveRevision] = useState<string>();
  const [draft, setDraft] = useState(() => ({
    revision: plugin.revision,
    employeeIds: plugin.choices
      .filter(({ checked }) => checked)
      .map(({ id }) => id),
  }));
  useEffect(() => {
    if (plugin.denied) onClose();
  }, [plugin.denied, onClose]);

  const changed = draft.revision !== plugin.revision;
  const launcher = useRef<HTMLButtonElement>(null);
  const bulkDisabled = plugin.choices.some(
    ({ revision }) => revision === undefined,
  );
  function manage() {
    setDraft({
      revision: plugin.revision,
      employeeIds: plugin.choices
        .filter(({ checked }) => checked)
        .map(({ id }) => id),
    });
    setMode('manage');
  }
  function close() {
    if (!isBrandMediaShelfHandoff(launcher.current)) plugin.cancelEntry();
    onClose();
  }
  if (mode === 'manage') {
    const installing = plugin.installed !== true;
    return (
      <EmployeeVocationalQuickDialog
        title={plugin.title}
        icon={pluginIcon(plugin)}
        installing={installing}
        choices={plugin.choices.map((choice) => ({
          ...choice,
          checked: draft.employeeIds.includes(choice.id),
        }))}
        pending={plugin.saving}
        blocked={!plugin.canManage || changed}
        bulkDisabled={bulkDisabled}
        canSave={
          !plugin.requiresEmployees ||
          !installing ||
          draft.employeeIds.length > 0
        }
        onClose={close}
        onDetails={() => setMode('details')}
        onChange={(ids, enabled) => {
          setDraft((current) => ({
            ...current,
            employeeIds: enabled
              ? [...new Set([...current.employeeIds, ...ids])]
              : current.employeeIds.filter((id) => !ids.includes(id)),
          }));
        }}
        onSave={async () => {
          if (await plugin.saveSelection(draft.employeeIds, draft.revision))
            setMode('details');
        }}
        returnFocus={returnFocus}
      >
        {changed && !plugin.saving && (
          <StatusNotice tone="danger">
            员工设置已变化，请重新打开后再保存。
          </StatusNotice>
        )}
        {plugin.requiresEmployees && installing && (
          <p>选择至少一位要启用的员工。</p>
        )}
        {plugin.feedback}
      </EmployeeVocationalQuickDialog>
    );
  }

  const removing = removeRevision !== undefined;
  const removeConflict = removing && removeRevision !== plugin.revision;
  return (
    <EmployeeVocationalDialog
      title={removing ? `卸载${plugin.title}？` : plugin.title}
      description={
        removing
          ? undefined
          : ['应用插件', plugin.source ?? 'AllRice 官方', plugin.version]
              .filter(Boolean)
              .join(' · ')
      }
      size={
        removing ? 'confirm' : plugin.kind === 'panel' ? 'compact' : 'default'
      }
      pluginDetail={!removing}
      icon={pluginIcon(plugin)}
      onClose={close}
      blocked={plugin.saving && !plugin.opening}
      returnFocus={returnFocus}
      footer={
        removing ? (
          <>
            <Button
              variant="outline"
              disabled={plugin.saving}
              onClick={() => setRemoveRevision(undefined)}
            >
              取消
            </Button>
            <Button
              tone="danger"
              loading={plugin.saving}
              disabled={!plugin.canManage || removeConflict}
              onClick={async () => {
                if (removing && (await plugin.remove?.(removeRevision)))
                  setRemoveRevision(undefined);
              }}
            >
              确认卸载
            </Button>
          </>
        ) : (
          <>
            {plugin.installed && plugin.remove && plugin.canManage && (
              <Button
                variant="ghost"
                disabled={plugin.saving}
                onClick={() => setRemoveRevision(plugin.revision)}
              >
                卸载
              </Button>
            )}
            {plugin.installed !== true && plugin.canManage && (
              <Button
                variant={plugin.entry ? 'outline' : 'default'}
                disabled={plugin.saving}
                onClick={manage}
              >
                安装
              </Button>
            )}
            {plugin.entry && (
              <Button
                ref={launcher}
                loading={plugin.opening}
                disabled={plugin.saving}
                onClick={(event) =>
                  void plugin.entry?.open(event.currentTarget)
                }
              >
                {plugin.entry.label}
              </Button>
            )}
          </>
        )
      }
    >
      {removing ? (
        <>
          <p>卸载后，账号下所有员工将停用{plugin.title}。</p>
          {removeConflict && (
            <StatusNotice tone="danger">
              员工授权已变化，请返回详情核对后再卸载。
            </StatusNotice>
          )}
        </>
      ) : (
        <>
          <p className={css.pluginDetailSummary}>{plugin.description}</p>
          {/* Keep local receipts while the directory rechecks a completed write. */}
          {plugin.installed !== false && !plugin.denied && (
            <VocationalEmployeePicker
              choices={plugin.choices}
              available={plugin.installed === true}
              disabled={!plugin.canManage || plugin.opening}
              busy={plugin.saving}
              reading={plugin.reading}
              bulkDisabled={bulkDisabled}
              commit={(ids, enabled, receipt) =>
                plugin.setEmployees(ids, enabled, undefined, receipt)
              }
              flat
            />
          )}
          {plugin.guide && (
            <div className={css.pluginDetailGuide}>{plugin.guide}</div>
          )}
        </>
      )}
      {plugin.feedback}
    </EmployeeVocationalDialog>
  );
}
