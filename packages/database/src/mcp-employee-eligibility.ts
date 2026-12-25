import { EmployeeManifestSchema } from '@allrice/contracts';

/** Tenant grants only narrow an immutable pre-authorized policy. Explicit
 * denials are never removed and the published package is never rewritten. */
export function mcpEmployeeEligibility(
  manifest: unknown,
  transport: 'streamable_http' | 'local_stdio' = 'streamable_http',
): string[] {
  const parsed = EmployeeManifestSchema.safeParse(manifest);
  if (!parsed.success || parsed.data.schemaVersion !== 2)
    return ['需要发布新版员工策略'];
  const value = parsed.data,
    reasons: string[] = [];
  const requiredTools =
    transport === 'local_stdio'
      ? ['local.mcp.discover', 'local.mcp.call']
      : ['cloud.mcp.call'];
  for (const tool of requiredTools)
    if (!value.capabilityBindings.toolNames.includes(tool))
      reasons.push(`员工版本未声明 ${tool}`);
  const requiredCapabilities =
    transport === 'local_stdio'
      ? (['secret:use', 'storage:write'] as const)
      : (['secret:use', 'network:outbound'] as const);
  for (const capability of requiredCapabilities) {
    if (value.securityPolicy.deniedCapabilities.includes(capability))
      reasons.push(`员工策略明确禁止 ${capability}`);
    else if (!value.capabilities.includes(capability))
      reasons.push(`员工版本未许可 ${capability}`);
  }
  if (!value.securityPolicy.connectorIdentityModes.includes('service'))
    reasons.push('员工版本未许可 Service Connector 身份');
  return reasons;
}
