'use client';

import { Button as BaseButton } from '@base-ui/react/button';
import { Switch as BaseSwitch } from '@base-ui/react/switch';
import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import { forwardRef, type ComponentPropsWithRef, type ReactNode } from 'react';
import { classes } from './class-name';
import styles from './workbench.module.css';

export interface ButtonProps extends ComponentPropsWithRef<typeof BaseButton> {
  variant?: 'outline' | 'ghost' | 'installed' | 'default';
  tone?: 'neutral' | 'danger';
  loading?: boolean;
  startIcon?: ReactNode;
  endIcon?: ReactNode;
}

export const Button = forwardRef<HTMLElement, Omit<ButtonProps, 'ref'>>(
  function Button(
    {
      variant = 'default',
      tone = 'neutral',
      loading = false,
      disabled,
      type = 'button',
      startIcon,
      endIcon,
      className,
      children,
      ...props
    },
    ref,
  ) {
    return (
      <BaseButton
        {...props}
        ref={ref}
        type={props.nativeButton === false ? undefined : type}
        disabled={disabled || loading}
        focusableWhenDisabled={loading || props.focusableWhenDisabled}
        aria-busy={loading || props['aria-busy']}
        data-slot="workbench-button"
        data-variant={variant}
        data-tone={tone}
        className={classes(styles.button, className)}
      >
        {startIcon && (
          <span className={styles.icon} aria-hidden="true">
            {startIcon}
          </span>
        )}
        {children}
        {endIcon && (
          <span className={styles.icon} aria-hidden="true">
            {endIcon}
          </span>
        )}
      </BaseButton>
    );
  },
);

export const IconButton = forwardRef<
  HTMLElement,
  Omit<ButtonProps, 'variant' | 'aria-label' | 'ref'> & {
    'aria-label': string;
    variant?: 'outline' | 'ghost';
  }
>(function IconButton({ className, variant = 'outline', ...props }, ref) {
  return (
    <Button
      {...props}
      ref={ref}
      variant={variant}
      className={classes(styles.iconButton, className)}
    />
  );
});

export function Switch({
  className,
  label,
  ...props
}: Omit<ComponentPropsWithRef<typeof BaseSwitch.Root>, 'children'> & {
  label?: string;
}) {
  return (
    <BaseSwitch.Root
      {...props}
      aria-label={props['aria-label'] ?? label}
      data-slot="workbench-switch"
      className={classes(styles.switchControl, className)}
    >
      <span className={styles.switchTrack} aria-hidden="true">
        <BaseSwitch.Thumb
          className={styles.switchThumb}
          data-slot="workbench-switch-thumb"
        />
      </span>
    </BaseSwitch.Root>
  );
}

export const Tabs = BaseTabs.Root;

export function TabsList({
  className,
  activateOnFocus = false,
  ...props
}: ComponentPropsWithRef<typeof BaseTabs.List>) {
  return (
    <BaseTabs.List
      {...props}
      activateOnFocus={activateOnFocus}
      data-slot="workbench-tabs-list"
      className={classes(styles.tabsList, className)}
    />
  );
}

export function TabsTrigger({
  className,
  ...props
}: ComponentPropsWithRef<typeof BaseTabs.Tab>) {
  return (
    <BaseTabs.Tab
      {...props}
      data-slot="workbench-tabs-trigger"
      className={classes(styles.tab, className)}
    />
  );
}

export const TabsContent = BaseTabs.Panel;

type Tone = 'neutral' | 'danger';

export function Badge({
  tone = 'neutral',
  className,
  ...props
}: ComponentPropsWithRef<'span'> & { tone?: Tone }) {
  return (
    <span
      {...props}
      data-slot="workbench-badge"
      data-tone={tone}
      className={classes(styles.badge, className)}
    />
  );
}

export function StatusNotice({
  tone = 'neutral',
  className,
  ...props
}: ComponentPropsWithRef<'div'> & { tone?: Tone }) {
  return (
    <div
      {...props}
      role={tone === 'danger' ? 'alert' : 'status'}
      data-slot="workbench-status-notice"
      data-tone={tone}
      className={classes(styles.notice, className)}
    />
  );
}
