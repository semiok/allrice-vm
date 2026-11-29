const projectionGraceMs = 2_000;

export type PendingNativeTitle = {
  title: string;
  until: number;
  superseded: ReadonlySet<string>;
};

export function rememberNativeTitle(
  title: string,
  previous: string,
  pending: PendingNativeTitle | undefined,
  now: number,
  previousNative?: string,
): PendingNativeTitle {
  const superseded = new Set(
    pending && pending.until > now ? pending.superseded : undefined,
  );
  superseded.add(previous);
  if (previousNative) superseded.add(previousNative);
  return { title, until: now + projectionGraceMs, superseded };
}

export function retainNativeTitle(
  pending: PendingNativeTitle,
  pendingAtRead: PendingNativeTitle | undefined,
  storedTitle: string,
  now: number,
) {
  if (pending.until <= now) return false;
  // A matching read can arrive before an in-flight intermediate projection.
  // Keep the guard for known older titles, while accepting an independent
  // newer title from a read started after the native observation.
  return (
    storedTitle === pending.title ||
    pending.superseded.has(storedTitle) ||
    pending !== pendingAtRead
  );
}
