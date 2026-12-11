import { createSciencePackHandlers } from '../../../../../../../lib/d-entry/science-pack-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Route = { params: Promise<{ packId: string }> };

export async function PUT(request: Request, route: Route) {
  return createSciencePackHandlers().mePutIndustryPackEmployees(request, route);
}
