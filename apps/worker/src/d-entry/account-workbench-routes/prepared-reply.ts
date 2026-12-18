/** A prepared domain result can outlive its read only while the core sender
 * can still prove its authority. It carries no transport or socket. */
export type PreparedReply<Body, Authority> = Readonly<{
  body: Body;
  authority: Authority;
  assertCurrent(): void;
  dispose(): void;
}>;

export function prepareReply<Body, Authority>(
  body: Body,
  authority: Authority,
  assertCurrent: () => void,
  dispose: () => void = () => {},
): PreparedReply<Body, Authority> {
  return { body, authority, assertCurrent, dispose };
}
