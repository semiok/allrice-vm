export type ScienceReviewBoardErrorCode =
  | 'pack_not_enabled'
  | 'bundle_not_found'
  | 'annotation_not_found'
  | 'checksum_mismatch'
  | 'annotation_conflict'
  | 'annotation_limit'
  | 'invalid_annotation_state';

export class ScienceReviewBoardError extends Error {
  constructor(readonly code: ScienceReviewBoardErrorCode) {
    super(code);
    this.name = 'ScienceReviewBoardError';
  }
}
