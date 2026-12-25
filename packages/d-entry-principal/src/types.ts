import { z } from 'zod';
import {
  DEntryIdentitySchema,
  UuidSchema,
  type dEntryScopedUnaryEndpoints,
} from '@allrice/contracts';
import type { Context } from '@deepseek-ai/cordis';
import type { DEntryIdentity } from '@allrice/contracts';
import type { RemoteAccessBaseline } from '@deepseek-ai/dsh-api-remote-access';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import type { TYPERT_REMOTE as Native } from '@deepseek-ai/dsh-api-session-controller/remote';
import type { TYPERT_REMOTE as Access } from '@deepseek-ai/dsh-api-remote-access/remote';
import type {
  RemoteEventDownlinkFrame,
  REMOTE_EVENT_STREAM_PAYLOAD,
} from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import type {
  PrincipalMap,
  TypertRemoteInputOptions,
  TypertRemoteValue,
} from '@deepseek-ai/dsh-typert-protocol';

const requeuedPromptSchema = z
  .strictObject({
    requestId: z.string().min(1).max(256),
    nativeRequestId: UuidSchema,
  })
  .refine(({ requestId, nativeRequestId }) => requestId !== nativeRequestId);
type RequeuedPrompt = Readonly<z.infer<typeof requeuedPromptSchema>>;

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'allrice-d-entry': Readonly<{
      kind: 'allrice-d-entry';
      scopeId: string;
      identity: DEntryIdentity;
      managedTurn?: 2;
      requeuedPrompt?: RequeuedPrompt;
    }>;
  }
}
export type DEntryPrincipal = PrincipalMap['allrice-d-entry'];
export type DEntryPrincipalIssue = Readonly<{
  scopeId: string;
  identity: DEntryIdentity;
  access: 'history' | 'execute';
  managedTurn?: 2;
  requeuedPrompt?: RequeuedPrompt;
  root: Readonly<{
    nativeSessionId: string;
    rootOriginDigest: string;
    rootBindingRef: string;
    forkedFromNativeSessionId?: string;
  }>;
}>;
export type DEntryScopeIssue =
  | DEntryPrincipalIssue
  | Readonly<{
      scopeId: string;
      identity: DEntryIdentity;
      access: 'page';
      root?: DEntryPrincipalIssue['root'];
      terminalOwner?: true;
    }>;
export type CloseCommand = 'close';
/** Only the authenticated Node owner exchanges these frames. A browser
 * principal never receives a locator, body or capability credential. */
export type PrincipalSkillRead =
  | Readonly<{ kind: 'list'; page?: true; history?: true }>
  | Readonly<{ kind: 'body'; name: string; revision: string; offset?: number }>;
export type PrincipalSkillSummary = Readonly<{
  name: string;
  description: string;
  whenToUse?: string;
  revision: string;
  userInvocable: boolean;
  modelInvocable: boolean;
  materialPack?: true;
}>;
export type PrincipalSkillResult =
  | Readonly<{
      kind: 'catalog';
      entries: readonly PrincipalSkillSummary[];
      fence?: string;
      observation?: string;
    }>
  | Readonly<{ kind: 'body'; content: string; next?: number }>
  | Readonly<{ kind: 'unavailable' }>;
export const PRINCIPAL_SKILL_BODY_MAX_LENGTH = 500_000;
export const PRINCIPAL_SKILL_FRAME_MAX_BYTES = 112 * 1024;
export type PrincipalScopeCommand =
  | CloseCommand
  | Readonly<{ type: 'skill-result'; id: string; result: PrincipalSkillResult }>
  | Readonly<{ type: 'skills-pending' | 'skills-stable' }>
  | Readonly<{ type: 'skills-changed' }>
  | Readonly<{ type: 'confirm-follow-delivery'; followId: string }>;

export const D_ENTRY_PAGE_UPLINK_BYTES = 262_144;
export type DEntryPageInput =
  | Readonly<{ type: 'input'; value?: JsonValue }>
  | Readonly<{ type: 'input-end' }>;
export type NonOwnerBaseline = Extract<RemoteAccessBaseline, { owner: false }>;
export type ScopeFrame =
  | Readonly<{
      type: 'opened';
      scopeId: string;
      principal: DEntryPrincipal;
      baseline: NonOwnerBaseline;
      followWithdrawals?: true;
    }>
  | Readonly<{ type: 'revoked'; scopeId: string }>
  | Readonly<{ type: 'follow-revoked'; scopeId: string; followId: string }>
  | Readonly<{
      type: 'follow-delivery-confirmed';
      scopeId: string;
      followId: string;
      validForMs?: number;
      processedForMs?: number;
    }>
  | Readonly<{
      type: 'skill-read';
      scopeId: string;
      id: string;
      read: PrincipalSkillRead;
    }>
  | Readonly<{ type: 'skill-cancel'; scopeId: string; id: string }>
  | Readonly<{ type: 'closed'; scopeId: string }>;
export type InputOf<M> = M extends {
  input(options?: TypertRemoteInputOptions): TypertRemoteValue<infer I>;
}
  ? I
  : never;
export type OutputOf<M> = M extends { result: TypertRemoteValue<infer O> }
  ? O
  : never;
type NativeMethods = typeof Native.methods;
type AccessMethods = typeof Access.methods;
export type NativeUnary = (typeof dEntryScopedUnaryEndpoints)[number];
type Calls<K extends keyof NativeMethods> = {
  [E in K]: Readonly<{
    scopeId: string;
    endpoint: E;
    args: InputOf<NativeMethods[E]>;
  }>;
}[K];
export type DEntryScopedUnaryCall = Calls<NativeUnary>;
export type DEntryScopedUnaryResult = {
  [E in NativeUnary]: Readonly<{
    endpoint: E;
    value: OutputOf<NativeMethods[E]>;
  }>;
}[NativeUnary];
export type DEntryPageNativeCall = Readonly<{
  kind: 'page';
  scopeId: string;
  endpoint: string;
  args: Readonly<Record<string, JsonValue>>;
  followId?: string;
}>;
export type PrincipalSkillObservation = Readonly<{ id: string; fence: string }>;
export type DEntryPageNativeResult = Readonly<{
  kind: 'page';
  endpoint: string;
  value?: JsonValue;
  modelDisclosure?: JsonValue;
  skillObservation?: PrincipalSkillObservation;
  accountStopBeforeFirstText?: true;
  attachments: readonly Readonly<{
    path: readonly (string | number)[];
    bytes: Uint8Array;
  }>[];
}>;
export type DEntryScopedStreamCall =
  | Calls<'session/control' | 'session/follow'>
  | Readonly<{
      scopeId: string;
      endpoint: 'remoteAccess/follow';
      args: InputOf<AccessMethods['remoteAccess/follow']>;
    }>
  | Readonly<{
      kind: 'events';
      scopeId: string;
      payload: typeof REMOTE_EVENT_STREAM_PAYLOAD;
    }>;
type ScopedEventFrame =
  | Extract<RemoteEventDownlinkFrame, { type: 'ready' }>
  | (Omit<Extract<RemoteEventDownlinkFrame, { type: 'emit' }>, 'args'> & {
      readonly args: readonly JsonValue[];
    });
export type DEntryScopedStreamFrame =
  | Readonly<{ type: 'closed'; scopeId: string }>
  | Readonly<{
      type: 'item';
      scopeId: string;
      value:
        | OutputOf<NativeMethods['session/control']>
        | OutputOf<NativeMethods['session/follow']>
        | OutputOf<AccessMethods['remoteAccess/follow']>
        | ScopedEventFrame;
    }>;
type StreamItem = Extract<DEntryScopedStreamFrame, { type: 'item' }>;
export type DEntryPageNativeItem = Readonly<{
  type: 'page-item';
  scopeId: string;
  value: JsonValue;
  modelDisclosure?: JsonValue;
  checkedModelBaseline?: true;
}>;
export type DEntryPageNativeError = Readonly<{
  type: 'page-error';
  scopeId: string;
  error: Readonly<{ code: string; message: string; details: JsonValue }>;
}>;
/** Native follow EOF. The consumer still requests close and joins its ACK. */
export type DEntryPageNativeEnd = Readonly<{
  type: 'page-end';
  scopeId: string;
}>;
export type DEntryPrincipalStream = AsyncIterable<StreamItem> & {
  close(): Promise<void>;
};
export interface DEntryPrincipalControlScope {
  readonly opened: Extract<ScopeFrame, { type: 'opened' }>;
  readonly revoked: AbortSignal;
  subscribeSkillChanges?(changed: () => void): () => void;
  pinSkillPublication?(observation: PrincipalSkillObservation): {
    readonly catalog?: readonly PrincipalSkillSummary[];
    verify(signal: AbortSignal): Promise<void>;
    assertCurrent(): void;
  };
  invoke(
    call: DEntryScopedUnaryCall,
    signal: AbortSignal,
  ): Promise<DEntryScopedUnaryResult>;
  invokePage(
    call: DEntryPageNativeCall,
    signal: AbortSignal,
  ): Promise<DEntryPageNativeResult>;
  stream(
    call: DEntryScopedStreamCall,
    signal: AbortSignal,
    observed?: {
      item(frame: StreamItem): void;
      terminal(): void;
    },
  ): DEntryPrincipalStream;
  streamPage(
    call: DEntryPageNativeCall,
    signal: AbortSignal,
  ): AsyncIterable<DEntryPageNativeItem> & {
    readonly revoked?: AbortSignal;
    readonly failed?: AbortSignal;
    confirmDelivery?(
      waitedForAuthority: boolean,
    ): Promise<number | undefined> | undefined;
    send(input: DEntryPageInput): void;
  };
  close(): Promise<void>;
}
export interface DEntryPrincipalActivity {
  run(signal: AbortSignal): Promise<DEntryPrincipalControlScope>;
  close(): Promise<void>;
}
export type PrincipalClientContext = Context;

const scopeSchema = z
  .object({
    scopeId: UuidSchema,
    identity: DEntryIdentitySchema,
    access: z.enum(['history', 'execute']),
    managedTurn: z.literal(2).optional(),
    requeuedPrompt: requeuedPromptSchema.optional(),
    root: z
      .object({
        nativeSessionId: z.string().min(1),
        rootOriginDigest: z.string().min(1),
        rootBindingRef: z.string().min(1),
        forkedFromNativeSessionId: z.string().min(1).optional(),
      })
      .strict(),
  })
  .strict();
export const DEntryPrincipalIssueSchema = scopeSchema.refine(
  (issue) =>
    issue.access === 'execute' ||
    (issue.managedTurn === undefined && issue.requeuedPrompt === undefined),
);
export const DEntryScopeIssueSchema = z.union([
  DEntryPrincipalIssueSchema,
  scopeSchema.omit({ managedTurn: true, requeuedPrompt: true }).extend({
    access: z.literal('page'),
    root: scopeSchema.shape.root.optional(),
    terminalOwner: z.literal(true).optional(),
  }),
]);
