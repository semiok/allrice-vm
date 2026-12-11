'use client';

import type { ReactNode, Ref } from 'react';
import { Badge, Button, IconButton } from '@allrice/ui/workbench';
import {
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconCloseOutlineRegular,
  IconRightUpOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import css from './employee-capability-presentation.module.css';

export function EmployeeCapabilityAddButton({
  children,
  disabled,
  onClick,
}: {
  children: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={css.add}
      disabled={disabled}
      startIcon={
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M12 5v14M5 12h14" />
        </svg>
      }
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

export function EmployeeCapabilityRow({
  name,
  description,
  version,
  disabled,
  onOpen,
}: {
  name: string;
  description: string;
  version: string;
  disabled?: boolean;
  onOpen: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      className={css.row}
      aria-label={name}
      aria-description={description}
      disabled={disabled}
      onClick={onOpen}
    >
      <span className={css.rowMain}>
        <strong>{name}</strong>
        <span className={css.caption}>{description}</span>
      </span>
      <span className={css.version}>{version}</span>
      <IconChevronRightOutlineRegular
        size={14}
        className={css.rowChevron}
        aria-hidden="true"
      />
    </Button>
  );
}

export function EmployeeCapabilityHeading({
  id,
  title,
  kind,
  description,
  action,
}: {
  id: string;
  title: string;
  kind: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <>
      <div className={css.heading}>
        <h3 id={id}>
          {title} <span>{kind}</span>
        </h3>
        {action}
      </div>
      <p className={css.description}>{description}</p>
    </>
  );
}

export function EmployeeCapabilityDetailsHeader({
  title,
  version,
  titleRef,
  backLabel,
  onBack,
  onClose,
  disabled,
  updateDisabled,
  startDisabled,
  starting,
  onUpdate,
  onStart,
  action,
}: {
  title: string;
  version?: string;
  titleRef?: Ref<HTMLHeadingElement>;
  backLabel: string;
  onBack: () => void;
  onClose?: () => void;
  disabled?: boolean;
  updateDisabled?: boolean;
  startDisabled?: boolean;
  starting?: boolean;
  onUpdate?: () => void;
  onStart?: () => void;
  action?: ReactNode;
}) {
  return (
    <header
      className={
        onClose
          ? `${css.detailHeader} ${css.detailHeaderClosable}`
          : css.detailHeader
      }
    >
      <IconButton
        type="button"
        variant="ghost"
        className={css.back}
        aria-label={backLabel}
        disabled={disabled}
        onClick={onBack}
        data-modal-autofocus
      >
        <IconChevronLeftOutlineRegular size={16} />
      </IconButton>
      <div className={css.title}>
        <h2 ref={titleRef} tabIndex={-1}>
          {title}
        </h2>
        {version && <Badge>{version}</Badge>}
      </div>
      {(action || onUpdate || onStart) && (
        <div className={css.actions}>
          {action}
          {onUpdate && (
            <Button
              type="button"
              variant="outline"
              disabled={disabled || updateDisabled}
              onClick={onUpdate}
            >
              更新
            </Button>
          )}
          {onStart && (
            <Button
              type="button"
              disabled={disabled || startDisabled}
              loading={starting}
              onClick={onStart}
            >
              开始工作
            </Button>
          )}
        </div>
      )}
      {onClose && (
        <IconButton
          className={css.close}
          aria-label="关闭"
          disabled={disabled}
          onClick={onClose}
        >
          <IconCloseOutlineRegular size={16} />
        </IconButton>
      )}
    </header>
  );
}

export function EmployeeCapabilityEmpty({
  title,
  icon,
}: {
  title: string;
  icon: ReactNode;
}) {
  return (
    <div className={css.empty}>
      {icon}
      <h3>{title}</h3>
    </div>
  );
}

/** A real link when usable; disabled states never retain a navigation target. */
export function EmployeePluginOpenLink({
  href,
  pluginName,
  children,
  disabled,
  onOpen,
  onPrefetchStart,
  onPrefetchCancel,
  buttonRef,
  compact = false,
}: {
  href: string;
  pluginName: string;
  children: string;
  disabled?: boolean;
  onOpen?: () => void;
  onPrefetchStart?: () => void;
  onPrefetchCancel?: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
  compact?: boolean;
}) {
  const icon = !compact ? (
    <IconRightUpOutlineRegular size={14} aria-hidden="true" />
  ) : undefined;
  const compactSize = compact ? 'sm' : undefined;
  const compactClass = compact ? css.pluginOpen : undefined;
  return disabled ? (
    <Button
      ref={buttonRef}
      size={compactSize}
      className={compactClass}
      aria-label={`${children} ${pluginName}`}
      endIcon={icon}
      disabled
    >
      {children}
    </Button>
  ) : onOpen ? (
    <Button
      ref={buttonRef}
      size={compactSize}
      className={compactClass}
      onPointerEnter={onPrefetchStart}
      onPointerLeave={onPrefetchCancel}
      onFocus={onPrefetchStart}
      onBlur={onPrefetchCancel}
      onPointerDown={onPrefetchCancel}
      onClick={onOpen}
      aria-label={`${children} ${pluginName}`}
      endIcon={icon}
    >
      {children}
    </Button>
  ) : (
    <Button
      variant="default"
      size={compactSize}
      nativeButton={false}
      endIcon={icon}
      className={
        compact ? `${css.primaryLink} ${css.pluginOpen}` : css.primaryLink
      }
      render={(props) => (
        <a
          {...props}
          role={undefined}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`${children} ${pluginName}，在新标签页打开`}
        />
      )}
    >
      {children}
    </Button>
  );
}

export function EmployeeCapabilityDanger({
  children,
  description,
  disabled,
  onRemove,
}: {
  children: ReactNode;
  description?: string;
  disabled?: boolean;
  onRemove: () => void;
}) {
  return (
    <div className={css.dangerZone}>
      {description && <p className={css.caption}>{description}</p>}
      <Button
        type="button"
        variant="ghost"
        tone="danger"
        className={css.dangerAction}
        disabled={disabled}
        onClick={onRemove}
      >
        {children}
      </Button>
    </div>
  );
}

/** Display seam only. Production hosts currently mount the approved empty view.
 * Populated entries and actions require a real authorized catalog and callbacks. */
export function EmployeePluginSection({
  headingId,
  plugins,
  onDetails,
  onAdd,
  compactOpen = false,
}: {
  headingId: string;
  plugins: ReadonlyArray<{
    id: string;
    name: string;
    description: string;
    href: string;
    onOpen?: () => void;
    onPrefetchStart?: () => void;
    onPrefetchCancel?: () => void;
    openButtonRef?: Ref<HTMLButtonElement>;
    opening?: boolean;
  }>;
  onDetails?: (id: string) => void;
  onAdd?: () => void;
  compactOpen?: boolean;
}) {
  return (
    <section
      className={`${css.typography} ${css.detailContainer}`}
      aria-labelledby={headingId}
    >
      <EmployeeCapabilityHeading
        id={headingId}
        title="插件"
        kind="Plugins"
        description="带有独立界面的工具，点击打开新页面。"
        action={
          onAdd && (
            <EmployeeCapabilityAddButton onClick={onAdd}>
              添加插件
            </EmployeeCapabilityAddButton>
          )
        }
      />
      {plugins.length ? (
        <div className={css.list}>
          {plugins.map((plugin) => (
            <div className={css.pluginRow} key={plugin.id}>
              <div className={css.pluginInfo}>
                <div className={css.pluginHeading}>
                  <strong>{plugin.name}</strong>
                </div>
                <p className={css.caption}>{plugin.description}</p>
              </div>
              <div className={css.pluginActions}>
                <EmployeePluginOpenLink
                  compact={compactOpen}
                  href={plugin.href}
                  onOpen={plugin.onOpen}
                  onPrefetchStart={plugin.onPrefetchStart}
                  onPrefetchCancel={plugin.onPrefetchCancel}
                  pluginName={plugin.name}
                  buttonRef={plugin.openButtonRef}
                  disabled={plugin.opening}
                >
                  打开
                </EmployeePluginOpenLink>
                {onDetails && (
                  <Button
                    type="button"
                    variant="ghost"
                    className={css.pluginDetailsButton}
                    endIcon={
                      <IconChevronRightOutlineRegular
                        size={14}
                        aria-hidden="true"
                      />
                    }
                    onClick={() => onDetails(plugin.id)}
                  >
                    详情
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <EmployeeCapabilityEmpty
          title="还没有插件"
          icon={
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              aria-hidden="true"
            >
              <path d="M8 3v4M16 3v4M6 7h12v4a6 6 0 0 1-6 6v4M6 7v4a6 6 0 0 0 6 6" />
            </svg>
          }
        />
      )}
    </section>
  );
}

/** Presentation only, for the same future authorized plugin host as the list.
 * Removing a binding and its confirmation belong to that caller, not this view. */
export function EmployeePluginDetails({
  name,
  description,
  version,
  employeeName,
  href,
  backLabel,
  onBack,
  onRemove,
  disabled,
}: {
  name: string;
  description: string;
  version?: string;
  employeeName: string;
  href: string;
  backLabel: string;
  onBack: () => void;
  onRemove?: () => void;
  disabled?: boolean;
}) {
  return (
    <div className={css.detailContainer}>
      <EmployeeCapabilityDetailsHeader
        title={name}
        version={version}
        backLabel={backLabel}
        onBack={onBack}
        action={
          <EmployeePluginOpenLink
            href={href}
            pluginName={name}
            disabled={disabled}
          >
            打开插件
          </EmployeePluginOpenLink>
        }
      />
      <div className={css.pluginBody}>
        <section>
          <h3>插件介绍</h3>
          <p>{description}</p>
        </section>
        <section>
          <h3>使用说明</h3>
          <p>点击「打开插件」，在新页面使用。</p>
        </section>
        {onRemove && (
          <EmployeeCapabilityDanger
            description={`只从 ${employeeName} 移除，其他员工不受影响。`}
            disabled={disabled}
            onRemove={onRemove}
          >
            从此员工移除
          </EmployeeCapabilityDanger>
        )}
      </div>
    </div>
  );
}
