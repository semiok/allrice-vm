import { GoalService } from '@deepseek-ai/dsh-goal';

/** @returns {never} */
function disabled() {
  throw Error('D_ENTRY_GOAL_DISABLED');
}

// Keep native projections, historical reads and disarm. All durable mutations
// stay closed until the release has a Host-issued, generation-scoped admission.
export default class ReadonlyGoal extends GoalService {
  /** @override */
  create() {
    return disabled();
  }

  /** @override */
  edit() {
    return disabled();
  }

  /** @override */
  pause() {
    return disabled();
  }

  /** @override */
  resume() {
    return disabled();
  }

  /** @override */
  complete() {
    return disabled();
  }

  /** @override */
  block() {
    return disabled();
  }

  /** @override */
  clear() {
    return disabled();
  }
}
