import { installDEntryAccountWorkbench } from '../d-entry/account-workbench-http.js';
import {
  createStageAAccountWorkbenchOwner,
  type OpenAccountNativeCarrier,
} from '../d-entry/account-workbench-owner.js';
import { createStageAAccountPersonVm } from '../native-web/account-runtime.js';
import type { createProductionPersonVmProviders } from './production-providers.js';
import { startDEntryPersonVmHost } from './start-dentry-person-vm-host.js';

type Providers = Awaited<ReturnType<typeof createProductionPersonVmProviders>>;
type VmOptions = Parameters<typeof createStageAAccountPersonVm>[0];
type RuntimeOptions = Parameters<typeof createStageAAccountPersonVm>[1];

/** Assemble the production providers and install only an authenticated account
 * carrier. The durable A8 gate independently controls all ingress. */
export function installProductionAccountWorkbench(input: {
  providers: Pick<
    Providers,
    'native' | 'disk' | 'resolveLaunchProfile' | 'memoryGuestPlan'
  >;
  vm: Omit<VmOptions, 'native' | 'disk'>;
  runtime: Omit<
    RuntimeOptions,
    'accountStore' | 'resolveLaunchProfile' | 'memoryGuestPlan'
  >;
  openCarrier(
    input: Parameters<OpenAccountNativeCarrier>[0] & {
      runtime: ReturnType<typeof createStageAAccountPersonVm>;
    },
  ): ReturnType<OpenAccountNativeCarrier>;
}) {
  return startDEntryPersonVmHost(
    'account',
    input.runtime.lifetime,
    async () => {
      const { native, disk, resolveLaunchProfile, memoryGuestPlan } =
        input.providers;
      native.requireAccountLaunchProfile();
      const runtime = createStageAAccountPersonVm(
        { ...input.vm, native, disk },
        {
          ...input.runtime,
          resolveLaunchProfile,
          memoryGuestPlan,
        },
      );
      const workbench = createStageAAccountWorkbenchOwner({
        runtime,
        openCarrier: (scope) => input.openCarrier({ ...scope, runtime }),
        lifetime: input.runtime.lifetime,
      });
      const uninstall = installDEntryAccountWorkbench(workbench);
      return {
        runtime,
        async close() {
          uninstall();
          const joined = await Promise.allSettled([
            workbench.close(),
            runtime.close(),
          ]);
          const errors = joined.flatMap((result) =>
            result.status === 'rejected' ? [result.reason] : [],
          );
          if (errors.length)
            throw new AggregateError(
              errors,
              'D_ENTRY_ACCOUNT_WORKBENCH_NOT_JOINED',
            );
        },
      };
    },
  );
}
