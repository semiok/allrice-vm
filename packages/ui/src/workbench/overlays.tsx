'use client';

import { Dialog as BaseDialog } from '@base-ui/react/dialog';
import { Menu as BaseMenu } from '@base-ui/react/menu';
import { Popover as BasePopover } from '@base-ui/react/popover';
import { Select as BaseSelect } from '@base-ui/react/select';
import {
  createContext,
  forwardRef,
  useContext,
  type ComponentPropsWithRef,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from 'react';
import { classes } from './class-name';
import { IconButton } from './primitives';
import styles from './workbench.module.css';

type PortalContainer = ComponentPropsWithRef<
  typeof BaseDialog.Portal
>['container'];
const PortalContext = createContext<PortalContainer>(undefined);

export const Dialog = BaseDialog.Root;
export const DialogTrigger = BaseDialog.Trigger;

export const DialogContent = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof BaseDialog.Popup> & {
    size?: 'compact' | 'default' | 'confirm' | 'wide';
    container?: PortalContainer;
    backdrop?: 'soft';
  }
>(function DialogContent(
  { size = 'default', container, backdrop, className, children, ...props },
  ref,
) {
  const inherited = useContext(PortalContext);
  const target = container ?? inherited;
  return (
    <BaseDialog.Portal container={target}>
      <BaseDialog.Backdrop
        data-slot="workbench-dialog-backdrop"
        className={styles.backdrop}
        data-tone={backdrop}
      />
      <BaseDialog.Popup
        {...props}
        ref={ref}
        data-slot="workbench-dialog-content"
        data-size={size}
        className={classes(styles.dialog, className)}
      >
        <PortalContext.Provider value={target}>
          {children}
        </PortalContext.Provider>
      </BaseDialog.Popup>
    </BaseDialog.Portal>
  );
});

const closeGlyph = (
  <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="m4 4 8 8m0-8-8 8"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
    />
  </svg>
);

export function DialogHeader({
  className,
  leading,
  close,
  children,
  ...props
}: ComponentPropsWithRef<'header'> & {
  leading?: ReactNode;
  close?: ReactNode;
}) {
  if (leading !== undefined || close !== undefined) {
    return (
      <header
        {...props}
        className={classes(
          `${styles.dialogHeader} ${styles.dialogHeaderRow}`,
          className,
        )}
      >
        {leading && <span className={styles.dialogHeaderSlot}>{leading}</span>}
        <div className={styles.dialogHeaderHeading}>{children}</div>
        {close && <span className={styles.dialogHeaderSlot}>{close}</span>}
      </header>
    );
  }
  return (
    <header {...props} className={classes(styles.dialogHeader, className)}>
      {children}
    </header>
  );
}

/** Standard 32x32 bordered dialog close IconButton used across all 4.2 dialogs. */
export const DialogCloseButton = forwardRef<
  HTMLElement,
  Omit<
    ComponentPropsWithoutRef<typeof IconButton>,
    'variant' | 'aria-label'
  > & {
    'aria-label'?: string;
    icon?: ReactNode;
  }
>(function DialogCloseButton(
  { 'aria-label': ariaLabel = '关闭', icon, children, ...props },
  ref,
) {
  return (
    <IconButton {...props} ref={ref} variant="outline" aria-label={ariaLabel}>
      {children ?? icon ?? closeGlyph}
    </IconButton>
  );
});

export function DialogTitle({
  className,
  ...props
}: ComponentPropsWithRef<typeof BaseDialog.Title>) {
  return (
    <BaseDialog.Title
      {...props}
      className={classes(styles.dialogTitle, className)}
    />
  );
}

export function DialogDescription({
  className,
  ...props
}: ComponentPropsWithRef<typeof BaseDialog.Description>) {
  return (
    <BaseDialog.Description
      {...props}
      className={classes(styles.dialogDescription, className)}
    />
  );
}

export function DialogBody({
  className,
  ...props
}: ComponentPropsWithRef<'div'>) {
  return <div {...props} className={classes(styles.dialogBody, className)} />;
}

export function DialogFooter({
  className,
  ...props
}: ComponentPropsWithRef<'footer'>) {
  return (
    <footer {...props} className={classes(styles.dialogFooter, className)} />
  );
}

export const DialogClose = BaseDialog.Close;

type Position = Pick<
  ComponentPropsWithRef<typeof BaseSelect.Positioner>,
  'side' | 'align' | 'sideOffset' | 'alignOffset'
> & { container?: PortalContainer };

const caret = (
  <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="m4 6 4 4 4-4"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export const Select = BaseSelect.Root;
export const SelectValue = BaseSelect.Value;

export function SelectTrigger({
  className,
  children,
  ...props
}: ComponentPropsWithRef<typeof BaseSelect.Trigger>) {
  return (
    <BaseSelect.Trigger
      {...props}
      data-slot="workbench-select-trigger"
      className={classes(styles.selectTrigger, className)}
    >
      <span className={styles.selectLabel}>{children}</span>
      <BaseSelect.Icon className={styles.icon}>{caret}</BaseSelect.Icon>
    </BaseSelect.Trigger>
  );
}

export function SelectContent({
  container,
  side = 'bottom',
  align = 'start',
  sideOffset = 6,
  alignOffset,
  className,
  children,
  ...props
}: Position & ComponentPropsWithRef<typeof BaseSelect.Popup>) {
  const inherited = useContext(PortalContext);
  return (
    <BaseSelect.Portal container={container ?? inherited}>
      <BaseSelect.Positioner
        alignItemWithTrigger={false}
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        className={styles.positioner}
      >
        <BaseSelect.Popup
          {...props}
          data-slot="workbench-select-content"
          className={classes(
            styles.popup + ' ' + styles.selectPopup,
            className,
          )}
        >
          <BaseSelect.List className={styles.selectList}>
            {children}
          </BaseSelect.List>
        </BaseSelect.Popup>
      </BaseSelect.Positioner>
    </BaseSelect.Portal>
  );
}

export function SelectItem({
  className,
  children,
  ...props
}: ComponentPropsWithRef<typeof BaseSelect.Item>) {
  return (
    <BaseSelect.Item
      {...props}
      data-slot="workbench-select-item"
      className={classes(styles.popupItem, className)}
    >
      <BaseSelect.ItemText>{children}</BaseSelect.ItemText>
      <BaseSelect.ItemIndicator className={styles.icon}>
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="m3.5 8.5 3 3 6-7"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </BaseSelect.ItemIndicator>
    </BaseSelect.Item>
  );
}

export const Popover = BasePopover.Root;
export const PopoverTrigger = BasePopover.Trigger;
export const PopoverClose = BasePopover.Close;
export const PopoverTitle = BasePopover.Title;
export const PopoverDescription = BasePopover.Description;

export function PopoverContent({
  container,
  side = 'bottom',
  align = 'start',
  sideOffset = 6,
  alignOffset,
  className,
  ...props
}: Position & ComponentPropsWithRef<typeof BasePopover.Popup>) {
  const inherited = useContext(PortalContext);
  return (
    <BasePopover.Portal container={container ?? inherited}>
      <BasePopover.Positioner
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        className={styles.positioner}
      >
        <BasePopover.Popup
          {...props}
          data-slot="workbench-popover-content"
          className={classes(styles.popup + ' ' + styles.popover, className)}
        />
      </BasePopover.Positioner>
    </BasePopover.Portal>
  );
}

export const DropdownMenu = BaseMenu.Root;
export const DropdownMenuTrigger = BaseMenu.Trigger;
export const DropdownMenuSeparator = BaseMenu.Separator;

export function DropdownMenuContent({
  container,
  side = 'bottom',
  align = 'start',
  sideOffset = 6,
  alignOffset,
  className,
  ...props
}: Position & ComponentPropsWithRef<typeof BaseMenu.Popup>) {
  const inherited = useContext(PortalContext);
  return (
    <BaseMenu.Portal container={container ?? inherited}>
      <BaseMenu.Positioner
        side={side}
        align={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        className={styles.positioner}
      >
        <BaseMenu.Popup
          {...props}
          data-slot="workbench-menu-content"
          className={classes(styles.popup, className)}
        />
      </BaseMenu.Positioner>
    </BaseMenu.Portal>
  );
}

export function DropdownMenuItem({
  className,
  ...props
}: ComponentPropsWithRef<typeof BaseMenu.Item>) {
  return (
    <BaseMenu.Item
      {...props}
      data-slot="workbench-menu-item"
      className={classes(styles.popupItem, className)}
    />
  );
}
