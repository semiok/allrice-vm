import { randomUUID } from 'node:crypto';
import { decodeEmployeeFileMention } from '@allrice/contracts';
import { expect, it } from 'vitest';
import {
  draftSkills,
  editDraftText,
  replaceDraftRange,
  serializeDraftReferences,
  validateDraftReferences,
} from '../src/employee-draft-references';
import type { MentionTarget } from '../src/employee-mention-source';

function file(fileName: string): MentionTarget {
  return {
    fileName,
    pin: {
      kind: 'deliverable',
      objectId: randomUUID(),
      checksum: 'sha256:' + 'b'.repeat(64),
    },
  };
}

it('moves distinct same-name references across edits and encodes each pin on its own line', () => {
  const a = file('方案.pdf');
  const b = file(a.fileName);
  const base = replaceDraftRange(
    { text: '@方 以及 @方' },
    { start: 0, end: 2 },
    '@方案.pdf',
    { target: a },
  );
  const second = base.text.lastIndexOf('@方');
  const both = replaceDraftRange(
    base,
    { start: second, end: base.text.length },
    '@方案.pdf',
    { target: b },
  );
  const moved = editDraftText(both, '请核对 ' + both.text, {
    start: 0,
    end: 0,
  });
  const threadId = randomUUID();
  const lines = serializeDraftReferences(moved, threadId).split('\n');
  expect(
    lines
      .filter((line) => line.startsWith('[allrice-file'))
      .map(decodeEmployeeFileMention),
  ).toEqual([
    { threadId, label: a.fileName, pin: a.pin },
    { threadId, label: b.fileName, pin: b.pin },
  ]);
  const { start, end } = moved.references![0]!;
  const whole = editDraftText(
    moved,
    moved.text.slice(0, start) + moved.text.slice(end),
    { start, end },
  );
  expect(whole.references?.map(({ target }) => target.pin)).toEqual([b.pin]);
  const partial = editDraftText(
    moved,
    moved.text.slice(0, start + 1) + moved.text.slice(start + 2),
    { start: start + 1, end: start + 2 },
  );
  expect(() => serializeDraftReferences(partial, threadId)).toThrow(
    '草稿中的文件引用已变更',
  );
});

it('keeps only explicit skill spans and limits the encoded label', () => {
  const draft = replaceDraftRange(
    { text: '请用 /of' },
    { start: 3, end: 6 },
    '/office ',
    {
      skill: { name: 'office', revision: 'one' },
    },
  );
  expect(draftSkills(draft)).toEqual([{ name: 'office', revision: 'one' }]);
  expect(
    draftSkills(
      editDraftText(draft, '请用 /office-not ', { start: 10, end: 10 }),
    ),
  ).toEqual([]);
  const target = file('𠮷'.repeat(80) + '.pdf');
  const large = replaceDraftRange(
    { text: '@' },
    { start: 0, end: 1 },
    '@' + target.fileName,
    { target },
  );
  const encoded = serializeDraftReferences(large, randomUUID());
  expect(encoded.length).toBeLessThanOrEqual(2050);
});

it('preflights the wire format before there is a thread and preserves spaces in file names', () => {
  const select = (target: MentionTarget) =>
    replaceDraftRange(
      { text: '@' },
      { start: 0, end: 1 },
      '@' + target.fileName + ' ',
      { target },
    );
  const target = file('带空格的附件.txt  ');
  const document = select(target);
  expect(document.references?.[0]?.end).toBe(1 + target.fileName.length);
  expect(() => validateDraftReferences(document)).not.toThrow();
  const threadId = randomUUID();
  expect(
    serializeDraftReferences(document, threadId)
      .split('\n')
      .map(decodeEmployeeFileMention)
      .filter(Boolean),
  ).toEqual([{ threadId, label: target.fileName, pin: target.pin }]);

  const invalid = select(file('资料\ud800草稿.txt'));
  expect(() => validateDraftReferences(invalid)).toThrow('无法编码该文件引用');
  expect(() => serializeDraftReferences(invalid, threadId)).toThrow(
    '无法编码该文件引用',
  );
});
