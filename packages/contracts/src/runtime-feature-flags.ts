import { installationAllows } from './deployment.ts';

/** Implemented employee capabilities default on in development. Explicit 0 is
 * reserved for an operational shutdown; UI and executors share this decision. */
export const employeeRuntimeFeatureFlags = [
  'ALLRICE_EXPERIENCE_REVIEW_ENABLED',
  'ALLRICE_WORKBENCH_ENABLED',
  'ALLRICE_CHANGESET_ENABLED',
  'ALLRICE_LOCAL_COMMAND_ENABLED',
  'ALLRICE_LOCAL_SERVICE_ENABLED',
  'ALLRICE_LOCAL_MCP_ENABLED',
  'ALLRICE_LOCAL_BROWSER_ENABLED',
  'ALLRICE_LOCAL_PREVIEW_ENABLED',
  'ALLRICE_BROWSER_CONTROL_ENABLED',
  'ALLRICE_CLOUD_RUNNER_ENABLED',
  'ALLRICE_CLOUD_MCP_ENABLED',
  'ALLRICE_RUNTIME_POLICY_ENABLED',
  'ALLRICE_BRIDGE_OPERATION_LEDGER_ENABLED',
  'ALLRICE_BRIDGE_WSS_ENABLED',
] as const;
export function runtimeFeatureEnabled(
  name:
    | (typeof employeeRuntimeFeatureFlags)[number]
    | 'ALLRICE_SANDBOX_NETWORK_ENABLED',
  environment: Record<string, string | undefined> = process.env,
) {
  if (
    name === 'ALLRICE_CLOUD_MCP_ENABLED' &&
    !installationAllows('cloudMcp', environment)
  )
    return false;
  if (
    name === 'ALLRICE_CLOUD_RUNNER_ENABLED' &&
    !installationAllows('cloudRunner', environment)
  )
    return false;
  // Staged rollout: development mode never grants new outbound access by itself.
  if (name === 'ALLRICE_SANDBOX_NETWORK_ENABLED')
    return environment[name] === '1';
  return (
    environment[name] === '1' ||
    (environment[name] === undefined &&
      environment.ALLRICE_ENV === 'development')
  );
}

export function rapidEmployeeIterationEnabled() {
  return process.env.ALLRICE_ENV === 'development';
}
