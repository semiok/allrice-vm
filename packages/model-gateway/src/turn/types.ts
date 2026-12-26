import type { Sql } from 'postgres';
import type { ModelSourceHistoryProof } from '@allrice/contracts';
import type { ModelGatewayError } from '../contract.ts';
import type {
  ModelCallBinding,
  ModelGatewayAuthority,
  ModelGatewayAdmission,
  ModelGatewayStore,
  GatewayModelInput,
  GatewayProvider,
  ModelDispatchAuthority,
  ModelVisualReference,
} from '../contract.ts';
import type {
  PersonVmAdmissionPermit,
  PersonVmBinding,
} from '@allrice/person-vm';

export type PreparedModelReferences = {
  messages: GatewayModelInput['messages'];
  visualReferences?: readonly ModelVisualReference[];
  materialHistory?: readonly ModelSourceHistoryProof[];
  materialLoginIds?: readonly string[];
  withCurrent(
    signal: AbortSignal,
    authority: ModelDispatchAuthority | void,
    dispatch: (
      transaction?: Sql,
      transactionSignal?: AbortSignal,
    ) => Promise<void>,
    transaction?: Sql,
  ): Promise<void>;
};

export type ModelGatewayOptions = {
  ownerId: string;
  authority: ModelGatewayAuthority;
  store: ModelGatewayStore;
  provider: GatewayProvider | ((binding: ModelCallBinding) => GatewayProvider);
  admission: ModelGatewayAdmission;
  observeFailure?(
    binding: ModelCallBinding,
    failure: {
      stage: string;
      code: string;
      durationMs: number;
    },
  ): void;
  /** Host-owned context selected for the authenticated, redeemed attempt. */
  readTrustedContext?(
    binding: ModelCallBinding,
    signal: AbortSignal,
    phase: 'seal' | 'dispatch',
  ): Promise<string | undefined>;
  withTrustedContext?(
    binding: ModelCallBinding,
    signal: AbortSignal,
    authority: ModelDispatchAuthority | void,
    dispatch: (
      document: string,
      transaction?: Sql,
      transactionSignal?: AbortSignal,
    ) => Promise<void>,
  ): Promise<void>;
  prepareReferences?(
    binding: ModelCallBinding,
    messages: GatewayModelInput['messages'],
    signal: AbortSignal,
    assertVisualInput?: (signal: AbortSignal) => Promise<void>,
  ): Promise<PreparedModelReferences | undefined>;
  confirmTransportStopped?(
    ownerId: string,
    signal: AbortSignal,
  ): Promise<string>;
};

export type ActiveModelTurn = {
  key: string;
  controller: AbortController;
  done: Promise<void>;
};

export type UnconfirmedModelJoin = {
  binding: PersonVmBinding;
  failures: ModelGatewayError[];
};

export type TurnLifecycle = {
  active: Set<ActiveModelTurn>;
  isClosed(): boolean;

  revoked: ReadonlySet<string>;
  unfinishedPermits: Set<PersonVmAdmissionPermit>;
  unconfirmedJoins: Map<string, UnconfirmedModelJoin>;
};
