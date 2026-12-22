import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import {
  brandMediaContextName,
  historicalBrandReader,
  historicalBrandSkill,
  historicalBrandTools,
  isBrandSkillCall,
} from './brand-media-wire.js';
import {
  readAccountToolDisclosure,
  type AccountHistorySourcePolicy,
} from './tool-disclosure.js';

function isBrandTool(name: string, args: string) {
  return (
    historicalBrandTools.some((tool) => tool === name) ||
    isBrandSkillCall(name, args, historicalBrandSkill)
  );
}

/** The unplugged plugin confers no authority. Journal pins, including old
 * receipts and replaced results, are still evidence of protected inputs. */
export function classifyOfflineBrandHistory(
  events: readonly SessionEvent[],
  sessionId: string,
  provedResourceResult?: (sequence: number) => boolean,
  policy?: AccountHistorySourcePolicy,
) {
  return readAccountToolDisclosure(
    events,
    isBrandTool,
    'brand-media',
    {
      sessionId,
      grant: null,
      readTool: historicalBrandReader,
      dataTools: historicalBrandTools,
      restoreHistory: false,
      withholdUnknownBrandProof: true,
      ...(provedResourceResult && { provedResourceResult }),
      protectedInput({ source }) {
        // A suggestion in the catalog is not a loaded source.
        return (
          (source.kind === 'skill-invocation' &&
            source.name === historicalBrandSkill) ||
          (source.kind === 'runtime-context' &&
            source.form === 'snapshot' &&
            source.sections.some(({ name }) => name === brandMediaContextName))
        );
      },
    },
    undefined,
    undefined,
    policy,
  );
}
