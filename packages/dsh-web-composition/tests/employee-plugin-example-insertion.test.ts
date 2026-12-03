import { describe, expect, it } from 'vitest';
import { exampleInsertion } from '../src/employee-plugin-example-insertion';

describe('employee plugin example', () => {
  it('inserts after the range and retains its editor revision guard', () => {
    const range = { start: 2, end: 7, draftRev: 4 };
    expect(exampleInsertion(range, 'Example')).toEqual({
      span: { start: 7, end: 7, draftRev: 4 },
      text: '\nExample\n',
    });
    expect(range.start).toBe(2);
    expect(
      exampleInsertion({ start: 0, end: 0, draftRev: 0 }, 'Example').text,
    ).toBe('Example\n');
  });
});
