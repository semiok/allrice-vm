import { z } from 'zod';

/** Project validation patterns for the model. Capture-free matching semantics
 * are unchanged by ordinary groups when there are no backreferences. */
export function toToolJsonSchema<T extends z.ZodType>(
  schema: T,
  options?: Omit<z.core.ToJSONSchemaParams, 'override'>,
) {
  return z.toJSONSchema(schema, {
    ...options,
    override({ jsonSchema }) {
      const { pattern } = jsonSchema;
      if (typeof pattern !== 'string' || /\\[1-9k]/.test(pattern)) return;
      // Consume escapes and character classes before looking for a group.
      jsonSchema.pattern = pattern.replace(
        /\\[\s\S]|\[(?:\\[\s\S]|[^\\\]])*\]|\(\?:/g,
        (token) => (token === '(?:' ? '(' : token),
      );
    },
  });
}
