export type StateClassName<State> =
  string | ((state: State) => string | undefined);

export function classes(base: string | undefined, extra?: string): string;
export function classes<State>(
  base: string | undefined,
  extra?: StateClassName<State>,
): string | ((state: State) => string);
export function classes<State>(
  base: string | undefined,
  extra?: StateClassName<State>,
) {
  if (!base) throw new Error('Missing workbench CSS module class');
  const join = (value?: string) => (value ? base + ' ' + value : base);
  return typeof extra === 'function'
    ? (state: State) => join(extra(state))
    : join(extra);
}
