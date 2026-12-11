import { createScienceReviewBoardHandlers } from '../../../../../../../../../../lib/d-entry/science-review-board-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  route: {
    params: Promise<{ panelEmployeeInstanceId: string; bundleId: string }>;
  },
) {
  return createScienceReviewBoardHandlers().postAnnotation(request, route);
}

export async function PATCH(
  request: Request,
  route: {
    params: Promise<{ panelEmployeeInstanceId: string; bundleId: string }>;
  },
) {
  return createScienceReviewBoardHandlers().patchAnnotation(request, route);
}
