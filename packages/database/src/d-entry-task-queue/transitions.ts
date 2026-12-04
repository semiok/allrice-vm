export const active = [
  'reserved',
  'dispatching',
  'running',
  'recovering',
  'uncertain',
] as const;
export type Active = (typeof active)[number];
