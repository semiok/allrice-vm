import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type * as NativeGoal from '@deepseek-ai/dsh-goal';
import { guardAccountGoalService } from './account-goal-guest.js';

// This module is staged outside node_modules. Resolve through the sealed rc.2
// CLI so the GoalService and its agent/projection services have one identity.
const requireFromCli = createRequire(process.argv[1]!);
const native: typeof NativeGoal = await import(
  pathToFileURL(requireFromCli.resolve('@deepseek-ai/dsh-goal')).href
);

export default guardAccountGoalService(native.GoalService);
