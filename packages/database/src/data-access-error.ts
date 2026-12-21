export class DataAccessError extends Error {
  constructor(
    public readonly code:
      | 'authentication_required'
      | 'authorization_denied'
      | 'not_found'
      | 'quota_exceeded'
      | 'grant_invalid',
  ) {
    super(code);
  }
}
