'use client';
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives';
import { nativeDocumentUrl } from '../../lib/chatflow/native-document-location';
import { loadNativeClientModule } from './native-client-module';

type Chunk = 'pdf' | 'excel';
/** Serialize native chunk registration so simultaneous PDF and Excel tabs cannot
 * replace one another's loader. Only pinned, locally served assets are accepted. */
export function loadNativeDocumentModule<T>(chunk: Chunk): Promise<T> {
  return loadNativeClientModule({
    packageId: '@deepseek-ai/dsh-client-ui-sidebar-documentpreview',
    chunk: `client.${chunk}.js`,
    url: nativeDocumentUrl(chunk),
    dependencies: {
      react: React,
      'react/jsx-runtime': jsxRuntime,
      '@deepseek-ai/dsh-client-ui-primitives/client': primitives,
    },
  });
}
export function previewBytes(base64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}
export function previewLocale(dictionary: Record<string, string>) {
  return (key: string, values?: Record<string, string | number>) =>
    Object.entries(values ?? {}).reduce(
      (text, [key, value]) => text.replaceAll(`{${key}}`, String(value)),
      dictionary[key] ?? key,
    );
}
