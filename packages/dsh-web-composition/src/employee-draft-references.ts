import {
  EmployeeFileMentionPinSchema,
  DEntryDraftSkillSchema,
  decodeEmployeeFileMention,
  encodeEmployeeFileMention,
  type DEntryDraftSkill,
} from '@allrice/contracts';
import { z } from 'zod';
import type { MentionTarget } from './employee-mention-source';

const range = { start: z.int().nonnegative(), end: z.int().positive() };
export const draftReferenceSchema = z.strictObject({
  ...range,
  target: z.strictObject({
    fileName: z.string().min(1),
    pin: EmployeeFileMentionPinSchema,
  }),
  invalid: z.literal(true).optional(),
});
export const draftSkillSpanSchema = DEntryDraftSkillSchema.extend(range);
export type DraftReference = z.infer<typeof draftReferenceSchema>;
export type DraftSkillSpan = z.infer<typeof draftSkillSpanSchema>;
export type DraftDocument = {
  text: string;
  references?: readonly DraftReference[];
  skills?: readonly DraftSkillSpan[];
};

type Range = { start: number; end: number };
export type DraftEdit = Range & { inputType?: string };

export function editDraftText(
  document: DraftDocument,
  text: string,
  edit?: DraftEdit,
) {
  if (text === document.text) return document;
  const previous = document.text;
  const delta = text.length - previous.length;
  let start = edit?.start ?? 0;
  let end = edit?.end ?? 0;
  if (edit && start === end && delta < 0) {
    if (edit.inputType?.endsWith('Backward'))
      start = Math.max(0, start + delta);
    if (edit.inputType?.endsWith('Forward')) end -= delta;
  }
  if (
    !edit ||
    end + delta < start ||
    previous.slice(0, start) !== text.slice(0, start) ||
    previous.slice(end) !== text.slice(end + delta)
  ) {
    // Some editing commands have no usable beforeinput selection (including
    // IME replacements). Find the smallest replacement in the two strings.
    start = 0;
    while (start < text.length && previous[start] === text[start]) start++;
    end = previous.length;
    while (
      end > start &&
      end + delta > start &&
      previous[end - 1] === text[end + delta - 1]
    )
      end--;
  }
  const update = <T extends Range>(span: T) => {
    if (span.end <= start) return span;
    if (span.start >= end)
      return { ...span, start: span.start + delta, end: span.end + delta };
  };
  return {
    text,
    references: document.references?.flatMap((reference) => {
      const moved = update(reference);
      if (moved) return [moved];
      if (start <= reference.start && end >= reference.end) return [];
      const from = Math.min(start, reference.start);
      const to = Math.max(end, reference.end) + delta;
      return to > from
        ? [{ ...reference, start: from, end: to, invalid: true as const }]
        : [];
    }),
    skills: document.skills?.flatMap((skill) => {
      const moved = update(skill);
      return moved && skillAt(text, moved) ? [moved] : [];
    }),
  };
}

export function replaceDraftRange(
  document: DraftDocument,
  range: Range,
  value: string,
  selection?: { target: MentionTarget } | { skill: DEntryDraftSkill },
): DraftDocument {
  const text =
    document.text.slice(0, range.start) +
    value +
    document.text.slice(range.end);
  const next = editDraftText(document, text, range);
  const { start } = range;
  if (selection && 'target' in selection)
    return {
      ...next,
      references: [
        ...(next.references ?? []),
        {
          start,
          end: start + 1 + selection.target.fileName.length,
          target: selection.target,
        },
      ],
    };
  if (selection && 'skill' in selection)
    return {
      ...next,
      skills: [
        ...(next.skills ?? []),
        {
          start,
          end: start + 1 + selection.skill.name.length,
          ...selection.skill,
        },
      ],
    };
  return next;
}

function skillAt(text: string, { start, end, name }: DraftSkillSpan) {
  return (
    text.slice(start, end) === '/' + name &&
    (start === 0 || /\s/.test(text[start - 1]!)) &&
    (end === text.length || /\s/.test(text[end]!))
  );
}

export function draftSkills(document: DraftDocument) {
  const selected = new Map<string, DEntryDraftSkill>();
  for (const skill of document.skills ?? []) {
    const { name, revision } = skill;
    const prior = selected.get(name);
    if (
      !skillAt(document.text, skill) ||
      (prior && prior.revision !== revision)
    )
      throw Error('草稿中的技能已变更，请重新选择。');
    selected.set(name, { name, revision });
  }
  return [...selected.values()];
}

function encodeDraftReferences(document: DraftDocument, threadId: string) {
  const seen = new Set<string>();
  let position = 0;
  const references = [...(document.references ?? [])].sort(
    (a, b) => a.start - b.start,
  );
  return references.map(({ start, end, target, invalid }) => {
    if (
      invalid ||
      start < position ||
      end <= start ||
      document.text.slice(start, end) !== '@' + target.fileName
    )
      throw Error('草稿中的文件引用已变更，请删除该引用并重新选择。');
    seen.add(JSON.stringify(EmployeeFileMentionPinSchema.parse(target.pin)));
    if (seen.size > 3) throw Error('一条消息最多引用三个文件。');
    position = end;
    const mention = {
      threadId,
      label: target.fileName.slice(0, 160).replace(/[\uD800-\uDBFF]$/, ''),
      pin: target.pin,
    };
    let encoded: string;
    try {
      if (/[\uD800-\uDFFF]/u.test(target.fileName))
        throw Error('Invalid file name');
      encoded = encodeEmployeeFileMention(mention);
      // The wire format is ASCII, so the length is also the byte count.
      const decoded =
        encoded.length <= 2048 && decodeEmployeeFileMention(encoded);
      if (!decoded || encodeEmployeeFileMention(decoded) !== encoded)
        throw Error('Invalid file reference');
    } catch {
      throw Error('无法编码该文件引用，请重新选择。');
    }
    return { start, end, encoded };
  });
}

export function validateDraftReferences(document: DraftDocument) {
  // Preflight has no thread yet. The encoded preview never leaves the draft.
  encodeDraftReferences(document, '00000000-0000-4000-8000-000000000000');
}

export function serializeDraftReferences(
  document: DraftDocument,
  threadId: string,
) {
  let position = 0;
  let output = '';
  for (const { start, end, encoded } of encodeDraftReferences(
    document,
    threadId,
  )) {
    output += document.text.slice(position, start) + '\n' + encoded + '\n';
    position = end;
  }
  return output + document.text.slice(position);
}
