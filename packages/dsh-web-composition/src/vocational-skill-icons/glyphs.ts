import { approvedGlyphs } from './approved-glyphs';
import { semanticGlyphs } from './semantic-glyphs';

export const vocationalGlyphs = { ...approvedGlyphs, ...semanticGlyphs };
export type VocationalGlyph = keyof typeof vocationalGlyphs;
