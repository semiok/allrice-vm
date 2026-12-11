import { sciencePackHandlers } from '../../../../../../../lib/d-entry/science-pack-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Route = { params: Promise<{ organizationId: string }> };

export async function GET(request: Request, route: Route) {
  return sciencePackHandlers.adminGetIndustryPacks(request, route);
}

export async function PUT(request: Request, route: Route) {
  return sciencePackHandlers.adminPutIndustryPacks(request, route);
}
