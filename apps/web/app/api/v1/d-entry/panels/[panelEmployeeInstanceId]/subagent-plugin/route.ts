import { employeeApplicationPluginResponse } from '../../../../../../../lib/d-entry/employee-application-plugin-http';
import type { PanelRoute } from '../../../../../../../lib/d-entry/employee-panels-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(request: Request, input: PanelRoute) {
  return employeeApplicationPluginResponse(request, input, false);
}

export function POST(request: Request, input: PanelRoute) {
  return employeeApplicationPluginResponse(request, input, true);
}
