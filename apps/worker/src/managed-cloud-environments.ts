import { randomUUID } from 'node:crypto';
import {
  cloudPlatform,
  BrowserProfileSchema,
  CloudExecutionProfileSchema,
  cloudPythonImageV1,
  runtimeFeatureEnabled,
  sidebarBrowserEnabled,
} from '@allrice/contracts';
import { recordManagedCloudEnvironment } from '@allrice/database';
import { CloudRunnerBackend } from './cloud-runner/backend.js';
import {
  hasConnectedBrowserDriver,
  startBrowserControlDriver,
} from './browser-control/driver.js';

/** Reuse the shipping drivers for platform preparation. No tenant task, model
 * call, private account, or user input is executed by these probes. */
export async function refreshManagedCloudEnvironments(workerId: string) {
  const browserProfile = BrowserProfileSchema.parse({
    version: 1,
    network: 'public_https',
    origins: [],
    allowUploads: true,
    allowDownloads: true,
    allowHumanCredentials: true,
  });
  const [compute, browser] = await Promise.all([
    (async () => {
      if (!runtimeFeatureEnabled('ALLRICE_CLOUD_RUNNER_ENABLED'))
        return {
          available: false,
          profile: null,
          reason: 'platform_cloud_paused',
        };
      try {
        const backend = new CloudRunnerBackend();
        const verified = await backend.preflight();
        const capacity = await backend.capacity();
        if (capacity.slots === 0) throw Error('cloud_resources_insufficient');
        // Separate runtime readiness must not rewrite the legacy grant profile
        // or invalidate a frozen Node operation. Execution probes it again.
        let python;
        try {
          await backend.preflight(cloudPythonImageV1);
          python = {
            available: true,
            imageDigest: cloudPythonImageV1,
            reason: null,
          };
        } catch {
          python = {
            available: false,
            imageDigest: cloudPythonImageV1,
            reason: 'platform_python_preparing',
          };
        }
        return {
          available: true,
          reason: null,
          python,
          profile: CloudExecutionProfileSchema.parse({
            ...verified,
            runtimeVersion: 'release-20260831.0',
            runtimeChecksum: cloudPlatform.runtimeChecksum,
            network: 'none',
            maximumConcurrency: capacity.slots,
          }),
        };
      } catch {
        return {
          available: false,
          profile: null,
          reason: 'platform_cloud_preparing',
        };
      }
    })(),
    (async () => {
      if (!runtimeFeatureEnabled('ALLRICE_BROWSER_CONTROL_ENABLED'))
        return {
          available: false,
          profile: null,
          reason: 'platform_browser_paused',
        };
      let driver;
      const live = sidebarBrowserEnabled();
      try {
        driver = await startBrowserControlDriver({
          profileId: randomUUID(),
          profile: browserProfile,
          live: live ? true : undefined,
          assertCurrent: async () => {},
          requestApproval: async () => {
            throw Error('probe_write_denied');
          },
          requestSent: () => {},
          requestStarted: () => () => {},
        });
        if (live) await driver.observeText(1);
        else await driver.observe(1);
        return { available: true, profile: browserProfile, reason: null };
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === 'BROWSER_NODE_CAPACITY'
        ) {
          return hasConnectedBrowserDriver(live)
            ? { available: true, profile: browserProfile, reason: null }
            : null;
        }
        return {
          available: false,
          profile: null,
          reason: 'platform_browser_preparing',
        };
      } finally {
        await driver?.close();
      }
    })(),
  ]);
  await recordManagedCloudEnvironment({ workerId, compute, browser });
  return { compute: compute.available, browser: browser?.available ?? null };
}
