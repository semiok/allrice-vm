import { sciencePackHandlers } from '../../../../../lib/d-entry/science-pack-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  return sciencePackHandlers.meGetIndustryPacks(request);
}
