import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordManagedCloudEnvironment } from '@allrice/database';
import {
  hasConnectedBrowserDriver,
  startBrowserControlDriver,
} from './browser-control/driver.js';
import { refreshManagedCloudEnvironments } from './managed-cloud-environments.js';

vi.mock('@allrice/database', () => ({
  recordManagedCloudEnvironment: vi.fn(),
}));
vi.mock('./browser-control/driver.js', () => ({
  startBrowserControlDriver: vi.fn(),
  hasConnectedBrowserDriver: vi.fn(),
}));

describe('managed browser capacity during health refresh', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it.each([true, false])(
    'does not degrade a saturated node (matching connected Chromium: %s)',
    async (connected) => {
      vi.stubEnv('ALLRICE_CLOUD_RUNNER_ENABLED', '0');
      vi.stubEnv('ALLRICE_BROWSER_CONTROL_ENABLED', '1');
      vi.stubEnv('ALLRICE_SIDEBAR_BROWSER_ENABLED', '1');
      vi.mocked(startBrowserControlDriver).mockRejectedValueOnce(
        Error('BROWSER_NODE_CAPACITY'),
      );
      vi.mocked(hasConnectedBrowserDriver).mockReturnValueOnce(connected);
      await refreshManagedCloudEnvironments('worker');
      expect(hasConnectedBrowserDriver).toHaveBeenCalledWith(true);
      expect(recordManagedCloudEnvironment).toHaveBeenCalledWith(
        expect.objectContaining({
          browser: connected
            ? expect.objectContaining({ available: true })
            : null,
        }),
      );
    },
  );
});
