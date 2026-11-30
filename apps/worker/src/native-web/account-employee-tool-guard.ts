import type { Context } from '@deepseek-ai/cordis';

/** Account tools require the A2 broker to resolve the live A1 session and
 * execute under its employee namespace. With no broker-owned tool registration
 * in this profile, deny stock execution, including agent-local tool overrides.
 * This guard belongs to the account Cordis scope. The legacy Host never installs it.
 */
export function installAccountEmployeeToolGuard(ctx: Context) {
  ctx.tools.guard(() => 'D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE');
}
