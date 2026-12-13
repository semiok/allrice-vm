import { createScienceReviewBoardHandlers } from '../../../../../../../../../lib/d-entry/science-review-board-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  route: {
    params: Promise<{ panelEmployeeInstanceId: string; objectId: string }>;
  },
) {
  return createScienceReviewBoardHandlers().previewRaster(request, route);
}
