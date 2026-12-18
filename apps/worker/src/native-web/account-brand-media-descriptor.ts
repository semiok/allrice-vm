import {
  BrandMediaAiOutputSchema,
  brandMediaAiTool,
  brandMediaNativeParameters,
  brandMediaTools,
  brandMediaUsage,
} from '@allrice/contracts';
import type { AccountBrandMediaDescriptor } from './account-brand-media.js';
import { historicalBrandSkill } from './account-capabilities/brand-media-wire.js';

export const accountBrandMediaDescriptor = {
  readTool: {
    name: brandMediaTools[0].dshWireName,
    description: brandMediaTools[0].description,
    parameters: brandMediaNativeParameters(brandMediaTools[0].input),
  },
  writeTool: {
    name: brandMediaAiTool,
    description:
      'Deliver the structured result of the currently admitted BrandMedia page action.',
    parameters: brandMediaNativeParameters(BrandMediaAiOutputSchema),
  },
  toolNames: [
    ...brandMediaTools.map(({ dshWireName }) => dshWireName),
    brandMediaAiTool,
  ],
  // rc.2 accepts this name. Personal ZIP Skill names are limited to 64
  // characters, so their name-only invocation and history stay distinct.
  skillName: historicalBrandSkill,
  skillContent: brandMediaUsage.content,
} satisfies AccountBrandMediaDescriptor;
