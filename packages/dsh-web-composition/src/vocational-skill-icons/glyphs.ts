import { approvedGlyphs } from './approved-glyphs';
import { semanticGlyphs } from './semantic-glyphs';

export const vocationalGlyphs = { ...semanticGlyphs, ...approvedGlyphs };
export type VocationalGlyph = keyof typeof vocationalGlyphs;
