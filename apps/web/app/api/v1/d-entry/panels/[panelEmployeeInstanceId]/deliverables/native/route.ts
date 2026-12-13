import { employeePanelsHandlers } from '../../../../../../../../lib/d-entry/employee-panels-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = employeePanelsHandlers.resolveNativeDelivery;
export const POST = employeePanelsHandlers.restoreNativeDelivery;
