export class BrandMediaError extends Error {
  constructor(
    readonly code:
      | 'not_found'
      | 'version_conflict'
      | 'request_conflict'
      | 'generation_busy'
      | 'image_channel_unavailable'
      | 'source_too_long'
      | 'source_text_unavailable'
      | 'body_required'
      | 'body_text_unavailable'
      | 'export_requires_scheduled_or_published'
      | 'export_file_too_large'
      | 'invalid_state'
      | 'source_unavailable'
      | 'source_changed'
      | 'source_reference_invalid',
  ) {
    super(code);
  }
}
export function brandMediaFail(code: BrandMediaError['code']): never {
  throw new BrandMediaError(code);
}
