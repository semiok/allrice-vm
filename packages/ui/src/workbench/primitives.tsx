'use client';

import { Button as BaseButton } from '@base-ui/react/button';
import { Switch as BaseSwitch } from '@base-ui/react/switch';
import {
  forwardRef,
  type ComponentPropsWithoutRef,
  type ComponentPropsWithRef,
  type ReactNode,
} from 'react';
import { classes } from './class-name';
import styles from './workbench.module.css';

export interface ButtonProps extends ComponentPropsWithRef<typeof BaseButton> {
  variant?: 'outline' | 'ghost' | 'installed' | 'default';
  size?:
    | 'md'
    | 'sm'
    | 'xs'
    | 'field'
    | 'inline'
    | 'tile'
    | 'compact'
    | 'menu-trigger'
    | 'menu-item'
    | 'sidebar-action';
  tone?: 'neutral' | 'danger' | 'success';
  loading?: boolean;
  startIcon?: ReactNode;
  endIcon?: ReactNode;
}

export const Button = forwardRef<HTMLElement, Omit<ButtonProps, 'ref'>>(
  function Button(
    {
      variant = 'default',
      size,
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
        data-size={size}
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

export const BackButton = forwardRef<
  HTMLElement,
  Omit<ButtonProps, 'variant' | 'size' | 'ref'>
>(function BackButton({ className, ...props }, ref) {
  return (
    <Button
      {...props}
      ref={ref}
      variant="ghost"
      className={classes(styles.backButton, className)}
    />
  );
});

export const IconButton = forwardRef<
  HTMLElement,
  Omit<ButtonProps, 'variant' | 'aria-label' | 'ref'> & {
    'aria-label': string;
    variant?: 'outline' | 'ghost';
    shape?: 'circle';
  }
>(function IconButton(
  { className, variant = 'outline', shape, ...props },
  ref,
) {
  return (
    <Button
      {...props}
      ref={ref}
      variant={variant}
      data-shape={shape}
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

type Tone = 'neutral' | 'danger';

export function Badge({
  variant,
  tone = 'neutral',
  className,
  ...props
}: ComponentPropsWithRef<'span'> & {
  tone?: Tone | 'success';
  variant?: 'outline';
}) {
  return (
    <span
      {...props}
      data-slot="workbench-badge"
      data-variant={variant}
      data-tone={tone}
      className={classes(styles.badge, className)}
    />
  );
}

export function StatusNotice({
  tone = 'neutral',
  className,
  ...props
}: ComponentPropsWithRef<'div'> & { tone?: Tone | 'warning' }) {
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

/** Status text uses the same typography as a DSH tool step. */
export function ToolFlowStatus({
  as: Element = 'p',
  className,
  ...props
}: ComponentPropsWithoutRef<'div'> & { as?: 'p' | 'div' }) {
  return (
    <Element
      {...props}
      role="status"
      className={classes(styles.toolFlowStatus, className)}
    />
  );
}

/** A read-only user bubble for a transcript displayed outside a live Session. */
export function UserMessageBubble({
  className,
  ...props
}: ComponentPropsWithRef<'p'>) {
  return (
    <p {...props} className={classes(styles.userMessageBubble, className)} />
  );
}
