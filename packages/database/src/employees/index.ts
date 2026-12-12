/** Canonical employee-domain surface. */
export * from './employee-config.ts';
export * from './employee-quality.ts';
export * from './employeehub.ts';
export * from './employee-instances.ts';
export {
  preparePersonNativeWebRoster,
  preparePersonNativeWebRosterInTransaction,
  readPersonAutomationRoster,
  readPersonNativeWebRoster,
  readPersonNativeWebRosterInTransaction,
  type PersonNativeWebRoster,
} from './native-web-roster.ts';
export { EmployeeAccessBusyError } from './employee-access-cancellation.ts';
export * from './platform-employees.ts';
export { EmployeePublicationTargetError } from './publication-targets.ts';
