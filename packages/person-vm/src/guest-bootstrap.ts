import {
  PersonVmError,
  type PersonVmBinding,
  type PersonVmRuntimePort,
} from './contract.ts';
import type {
  PersonVmNativeWebAuthRequest,
  PersonVmNativeWebAuth,
} from './native-web-auth.ts';
import type { PersonVmWebStartup } from './web-endpoints.ts';

/** Host-only structural projection of MET267's public VmMemoryGuestPlan. */
export type PersonVmMemoryGuestPlan = Readonly<{
  files: readonly Readonly<{ path: string; contents: string; mode: number }>[];
  initialize: Readonly<{ executable: 'node'; args: readonly string[] }>;
  launcher: string;
  env: Readonly<Record<string, string>>;
}>;
export type PersonVmGuestCommand = Readonly<{
  executable: string;
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
  workdir?: string;
}>;
export type PersonVmJobExit = Readonly<{ exitCode: number; timedOut: boolean }>;
export type PersonVmGuestLaunchDispatch = (
  signal: AbortSignal,
  dispatch: (signal: AbortSignal) => Promise<string>,
) => Promise<string>;
declare const nativeWebGuestAddress: unique symbol;
export type PersonVmNativeWebGuestAddress = string & {
  readonly [nativeWebGuestAddress]: true;
};
export interface PersonVmManagedJob {
  readonly binding: PersonVmBinding;
  readonly jobId: string;
  /** A successful native wait proves completion, including a nonzero guest exit. */
  wait(signal: AbortSignal): Promise<PersonVmJobExit>;
  /** Observe a ready service without holding a native wait process. A lost
   * application connection requests a prompt recheck, never proves exit. */
  observeExit?(
    signal: AbortSignal,
    connectionLost: AbortSignal,
  ): Promise<PersonVmJobExit>;
  /** Exact guest process-group kill followed by wait, never just CLI termination. */
  cancelAndWait(signal: AbortSignal): Promise<PersonVmJobExit>;
}
export interface PersonVmStartingScope {
  readonly binding: PersonVmBinding;
  readonly signal: AbortSignal;
  assertCurrent(): Promise<void>;
}
export interface PersonVmBootstrapScope extends PersonVmStartingScope {
  /** Only after person memory init; always prepends the installed native launcher.
   * The runtime owner retains the returned job, not this expiring startup scope. */
  launch(
    command: PersonVmGuestCommand,
    dispatch?: PersonVmGuestLaunchDispatch,
    /** Accept the exact job before the closing startup authority check. */
    ownJob?: (job: PersonVmManagedJob) => void,
  ): Promise<PersonVmManagedJob>;
  /** Fixed native probe of the current sandbox's assigned Web interface. */
  readNativeWebGuestAddress?(
    signal?: AbortSignal,
  ): Promise<PersonVmNativeWebGuestAddress>;
  /** Fixed nonce artifact only, captured privately. The reader joins on cancellation. */
  readNativeWebAuth?(
    request: PersonVmNativeWebAuthRequest,
    signal?: AbortSignal,
  ): Promise<PersonVmNativeWebAuth>;
}
export interface PersonVmGuestBootstrapPort {
  bootstrap(
    scope: PersonVmStartingScope,
    plan: PersonVmMemoryGuestPlan,
    employee?: {
      employeeInstanceId: string;
      files: PersonVmMemoryGuestPlan['files'];
    },
  ): Promise<
    Pick<
      PersonVmBootstrapScope,
      'launch' | 'readNativeWebGuestAddress' | 'readNativeWebAuth'
    >
  >;
}

/** Internal service kernel: the actual lease stays owned through callback and
 * every started native operation. No detached promise is a join certificate. */
export async function bootstrapPersonVm(input: {
  binding: PersonVmBinding;
  signal: AbortSignal;
  assertCurrent(): Promise<void>;
  native: PersonVmGuestBootstrapPort;
  runtime: PersonVmRuntimePort;
  web?: PersonVmWebStartup;
}) {
  const closed = new AbortController();
  let active = true,
    failed = false;
  const pending = new Set<Promise<unknown>>();
  const scope: PersonVmStartingScope = Object.freeze({
    binding: Object.freeze({ ...input.binding }),
    signal: AbortSignal.any([input.signal, closed.signal]),
    assertCurrent: async () => {
      if (!active) throw new PersonVmError('LEASE_LOST');
      scope.signal.throwIfAborted();
      await input.assertCurrent();
      if (!active) throw new PersonVmError('LEASE_LOST');
      scope.signal.throwIfAborted();
    },
  });
  function track<T>(work: () => Promise<T>): Promise<T> {
    const operation = (async () => {
      await scope.assertCurrent();
      const result = await work();
      await scope.assertCurrent();
      return result;
    })();
    pending.add(operation);
    void operation.then(
      () => pending.delete(operation),
      () => {
        failed = true;
        pending.delete(operation);
      },
    );
    return operation;
  }
  try {
    const launcher = await track(async () => {
      const plan = input.web
        ? await input.runtime.memoryGuestPlan(
            scope.binding,
            scope.signal,
            input.web,
          )
        : await input.runtime.memoryGuestPlan(scope.binding, scope.signal);
      // This fence closes the plan read and authorizes the following guest work.
      await scope.assertCurrent();
      return input.native.bootstrap(scope, plan);
    });
    const bootstrapScope = Object.freeze({
      ...scope,
      launch: (
        command: PersonVmGuestCommand,
        dispatch?: PersonVmGuestLaunchDispatch,
        ownJob?: (job: PersonVmManagedJob) => void,
      ) =>
        track(async () => {
          const job = await (dispatch
            ? launcher.launch(command, dispatch)
            : launcher.launch(command));
          ownJob?.(job);
          return job;
        }),
      ...(launcher.readNativeWebGuestAddress
        ? {
            readNativeWebGuestAddress: (signal?: AbortSignal) =>
              track(() => launcher.readNativeWebGuestAddress!(signal)),
          }
        : {}),
      ...(launcher.readNativeWebAuth
        ? {
            readNativeWebAuth: (
              request: PersonVmNativeWebAuthRequest,
              signal?: AbortSignal,
            ) => track(() => launcher.readNativeWebAuth!(request, signal)),
          }
        : {}),
    });
    if (input.web)
      await input.runtime.start(
        scope.binding,
        scope.signal,
        bootstrapScope,
        input.web,
      );
    else await input.runtime.start(scope.binding, scope.signal, bootstrapScope);
  } finally {
    // Final service owner checks run only after this public capability closes.
    active = false;
    closed.abort();
    await Promise.allSettled([...pending]);
  }
  if (failed) throw new PersonVmError('CLEANUP_INCOMPLETE');
}
