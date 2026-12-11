import { createScienceCitationGateHandlers } from '../../../../../../../../../../lib/d-entry/science-citation-gate-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  route: {
    params: Promise<{ panelEmployeeInstanceId: string; receiptId: string }>;
  },
) {
  return createScienceCitationGateHandlers().postReceiptOverride(
    request,
    route,
  );
}
