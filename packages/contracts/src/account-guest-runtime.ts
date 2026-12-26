import { z } from 'zod';

export const SINGLE_COMPANY_NAMESPACES = 'single-company-namespaces';
export const HARDWARE_VIRTUALIZATION = 'hardware-virtualization';
export const AccountGuestRuntimeSchema = z.enum([
  HARDWARE_VIRTUALIZATION,
  SINGLE_COMPANY_NAMESPACES,
]);

export function singleCompanyAccountGuest(
  env: NodeJS.ProcessEnv = process.env,
) {
  return env.ALLRICE_ACCOUNT_GUEST_RUNTIME === SINGLE_COMPANY_NAMESPACES;
}
