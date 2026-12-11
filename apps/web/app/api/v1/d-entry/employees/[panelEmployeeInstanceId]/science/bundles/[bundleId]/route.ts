import { createScienceReviewBoardHandlers } from '../../../../../../../../../lib/d-entry/science-review-board-http';

// Next.js App Router requires a single dynamic directory name under `bundles/`;
// `[bundleId]` carries `seriesId` here and `versionId` on `/annotations` & `/revision-draft`.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  route: {
    params: Promise<{ panelEmployeeInstanceId: string; bundleId: string }>;
  },
) {
  return createScienceReviewBoardHandlers().readBundleSeries(request, route);
}
