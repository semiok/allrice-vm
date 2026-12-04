import { DataAccessError } from '../data.ts';

export function deny(): never {
  throw new DataAccessError('authorization_denied');
}
