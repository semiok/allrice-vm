import type { RequestContext } from '@allrice/contracts';
import type {
  PersonVmBinding,
  PersonVmAdmissionBindingPort,
  PersonVmAdmissionBoundary,
} from '@allrice/person-vm';
import type { IncomingMessage, ServerResponse } from 'node:http';

type EgressModelDenial = 'D_ENTRY_ACCOUNT_SUBAGENT_MODEL_DENIED';

export class EgressError extends Error {
  constructor(
    readonly code:
      | 'DENIED'
      | 'STALE_BINDING'
      | 'UNAVAILABLE'
      | 'INVALID_RESPONSE'
      | 'LIMIT_EXCEEDED'
      | 'POLICY_INVALID',
    readonly modelDenial?: EgressModelDenial,
  ) {
    super(code);
    this.name = 'EgressError';
  }
}

export type EgressResponse = Readonly<{
  status: number;
  contentType: string;
  body: Uint8Array;
}>;
export type EgressRequest = Readonly<{
  method: string;
  path: string;
  body: Uint8Array;
}>;
export type EgressReadRoute = Readonly<{
  id: string;
  /** Exact local path. No arbitrary URL or CONNECT tunnel is exposed. */
  path: string;
  /** Registered protocol adapter, e.g. npm package paths. Not a guest regex. */
  matches?(path: string): boolean;
  /** Host-owned parser reconstructs a fixed semantic upstream target. */
  target(query: URLSearchParams, path: string): URL;
  /** Host-configured origins, not supplied by guest or upstream metadata. */
  origins: readonly string[];
  maxResponseBytes: number;
  timeoutMs: number;
  /** Must reject responses outside the registered business result schema. */
  validate(response: EgressResponse): void;
  transform?(
    response: EgressResponse,
    path: string,
    gatewayOrigin: string,
  ): EgressResponse;
}>;
export interface EgressTransport {
  /** Settles only after the owned response/request transport has closed, including cancellation. */
  read(
    url: URL,
    options: { maxBytes: number; signal: AbortSignal },
  ): Promise<EgressResponse>;
}
export interface EgressAuthority {
  /** Trusted identity service, never parse a guest RequestContext. */
  context(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<RequestContext>;
  /** Current enterprise/employee/business permission, checked on each request. */
  allow(
    context: RequestContext,
    binding: PersonVmBinding,
    routeId: string,
    signal: AbortSignal,
  ): Promise<void>;
}
export type EgressDependencies = {
  vm: PersonVmAdmissionBindingPort;
  /** Same shared PG host as vm; read operations own exactly one permit. */
  admission: PersonVmAdmissionBoundary;
  authority: EgressAuthority;
  transport: EgressTransport;
  /** Actual ModelGatewayPort.revoke adapter; must abort AND await drain. */
  revokeModel(binding: PersonVmBinding, signal: AbortSignal): Promise<void>;
};

/** All values come from host configuration. No new defaults or limits here. */
export type EgressPolicy = Readonly<{ routes: readonly EgressReadRoute[] }>;
export type ManagedHostService = Readonly<{
  id: string;
  path: string;
  method: 'GET' | 'POST';
  /** Protocol endpoints can advertise their sole method on the exact path. */
  methodNotAllowed?: true;
  /** Optional budget for the full request, including resolution and authorization. */
  timeoutMs?: number;
  /** Service owns admission AND complete call identity; local capability is insufficient. */
  admissionOwner: 'service';
}> &
  (
    | Readonly<{
        resolve?: never;
        /** This service is authorized at the VM context and owns its resources. */
        handle(
          request: IncomingMessage,
          response: ServerResponse,
          trusted: { context: RequestContext; binding: PersonVmBinding },
          signal: AbortSignal,
        ): Promise<void>;
      }>
    | Readonly<{
        handle?: never;
        /** Resolve the actual authorized operation context before the gateway
         * applies current binding and route policy. No dispatch here. */
        resolve(
          request: IncomingMessage,
          binding: PersonVmBinding,
          signal: AbortSignal,
          assertNoCapability?: (value: string) => void,
        ): Promise<{
          context: RequestContext;
          /** Optional earlier deadline for the resolved read through dispatch. */
          deadline?: AbortSignal;
          close?(): Promise<void>;
          onAuthorizationFailure?(
            error: unknown,
            signal: AbortSignal,
          ): 'DENIED' | void;
          dispatch(
            response: ServerResponse,
            signal: AbortSignal,
          ): Promise<void>;
        }>;
      }>
  );

/** Upstream credentials are NEVER returned. This is a VM-specific local capability. */
export type GuestEgressAccess = Readonly<{
  origin: string;
  capability: string;
  publicProxyUrl?: string;
}>;
export interface EgressProvisioner {
  /** Configured addressing only. Empty lease ports select port 0 for actual
   * listener allocation; nonempty ports must select that durable VM row port. */
  endpoint(
    vmId: string,
    gatewayPorts: readonly number[],
    signal: AbortSignal,
  ): Promise<{ host: string; port: number; guestOrigin: string }>;
  /** Trusted disk/config writer installs only into this exact VM/epoch, before boot. */
  install(
    binding: PersonVmBinding,
    mount: string,
    access: GuestEgressAccess,
    signal: AbortSignal,
  ): Promise<void>;
  /** Reclaim the exact retained access file. No credential is issued or
   * staged into the running Guest during this operation. */
  readRetained?(
    binding: PersonVmBinding,
    mount: string,
    origin: string,
    signal: AbortSignal,
  ): Promise<{
    access: GuestEgressAccess;
    claim(signal: AbortSignal): Promise<void>;
    abandon(): void;
  }>;
  /** Remove only this epoch's access; never remove a newer epoch. */
  remove(binding: PersonVmBinding, signal: AbortSignal): Promise<void>;
}
