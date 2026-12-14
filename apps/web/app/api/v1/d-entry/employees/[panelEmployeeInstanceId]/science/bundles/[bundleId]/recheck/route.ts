import { createScienceReviewBoardHandlers } from '../../../../../../../../../../lib/d-entry/science-review-board-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = createScienceReviewBoardHandlers().recheckCitations;
