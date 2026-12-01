import { addEmployeeBrandMediaModule } from '../../../../../../../lib/d-entry/employee-brand-media-http';
import { readCapabilityModules } from '../../../../../../../lib/d-entry/employee-capability-reads';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = readCapabilityModules;
export const POST = addEmployeeBrandMediaModule;
