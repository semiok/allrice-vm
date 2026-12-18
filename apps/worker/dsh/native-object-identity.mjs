import { isNativeForkHeader } from './allrice-native-run-journal.mjs';

const cordisOriginal = Symbol.for('cordis.original');
export const original = (value) => value?.[cordisOriginal] ?? value;

export function isNativeOrdinaryRoot(header) {
  return (
    isNativeForkHeader(header) ||
    (!header.parentSession && !header.isSeeded && header.origin === undefined)
  );
}
