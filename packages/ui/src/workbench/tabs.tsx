'use client';

import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import type { ComponentPropsWithRef } from 'react';
import { classes } from './class-name';
import styles from './workbench.module.css';

export const Tabs = BaseTabs.Root;

export function TabsList({
  className,
  activateOnFocus = false,
  variant,
  ...props
}: ComponentPropsWithRef<typeof BaseTabs.List> & { variant?: 'underline' }) {
  return (
    <BaseTabs.List
      {...props}
      activateOnFocus={activateOnFocus}
      data-slot="workbench-tabs-list"
      data-variant={variant}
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
