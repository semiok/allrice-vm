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
): PendingNativeTitle {
  const superseded = new Set(
    pending && pending.until > now ? pending.superseded : undefined,
  );
  superseded.add(previous);
  return { title, until: now + projectionGraceMs, superseded };
}

export function retainNativeTitle(
  pending: PendingNativeTitle,
  pendingAtRead: PendingNativeTitle | undefined,
  storedTitle: string,
  now: number,
) {
  if (pending.until <= now) return false;
  // Renaming back can reuse persisted text before the new projection lands.
  if (pending.superseded.has(storedTitle)) return true;
  return storedTitle !== pending.title && pending !== pendingAtRead;
}
