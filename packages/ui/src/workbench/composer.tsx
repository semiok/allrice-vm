'use client';

import type { ComponentPropsWithRef } from 'react';
import { classes } from './class-name';
import styles from './composer.module.css';

/** Shell for workbench composers using the public text and action controls. */
export function ComposerFrame({
  className,
  ...props
}: ComponentPropsWithRef<'form'>) {
  return <form {...props} className={classes(styles.frame, className)} />;
}
