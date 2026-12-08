import { readCapabilityScenes } from '../../../../../../../lib/d-entry/employee-capability-reads';
import { readEmployeePanelWorkflows } from '../../../../../../../lib/d-entry/employee-capability-workflows';
import type { PanelRoute } from '../../../../../../../lib/d-entry/employee-panels-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export function GET(request: Request, input: PanelRoute) {
  return new URL(request.url).searchParams.get('shelf') === '1'
    ? readEmployeePanelWorkflows(request, input, true)
    : readCapabilityScenes(request, input);
}
