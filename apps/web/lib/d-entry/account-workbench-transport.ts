import type { z } from 'zod';
import type { DEntryProfileInjectionSchema } from '@allrice/contracts';
import type { nativeProfileDocument } from './profile-browser';

/** The account Host has already admitted the carrier. It guards native
 * startup restoration, RPCs, and all logical streams through A1. */
export interface AccountDocumentTransport {
  readonly transport: ReturnType<typeof nativeProfileDocument>['transport'];
  readonly uploadAttachment?: (
    path: string,
    init: RequestInit,
  ) => Promise<Response>;
  bootstrap(
    signal: AbortSignal,
  ): Promise<readonly z.infer<typeof DEntryProfileInjectionSchema>[]>;
  cancel(): void;
  close(): Promise<void>;
}
