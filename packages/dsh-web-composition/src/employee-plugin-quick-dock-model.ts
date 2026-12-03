export const employeePluginQuickLimit = 4;

export function splitEmployeePluginShortcuts<T>(available: readonly T[]) {
  return {
    inline: available.slice(0, employeePluginQuickLimit),
    overflow: Math.max(0, available.length - employeePluginQuickLimit),
  };
}

type Insertion = {
  readonly start: number;
  readonly end: number;
  readonly draftRev: number;
};

/** Place the example after any selected text, including a structured reference. */
export function exampleInsertion(span: Insertion, example: string) {
  return {
    span: { ...span, start: span.end },
    text: span.end === 0 ? example + '\n' : '\n' + example + '\n',
  };
}
