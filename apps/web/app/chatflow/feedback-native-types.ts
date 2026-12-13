export type Translate<K extends string = string> = (
  key: K,
  params?: Record<string, string | number>,
) => string;
