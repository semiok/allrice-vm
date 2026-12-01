import { GoalService } from '@deepseek-ai/dsh-goal';

function disabled() {
  throw Error('D_ENTRY_GOAL_DISABLED');
}

// Keep native projections, historical reads and disarm. All durable mutations
// stay closed until the release has a Host-issued, generation-scoped admission.
export default class ReadonlyGoal extends GoalService {
  create() {
    return disabled();
  }

  edit() {
    return disabled();
  }

  pause() {
    return disabled();
  }

  resume() {
    return disabled();
  }

  complete() {
    return disabled();
  }

  block() {
    return disabled();
  }

  clear() {
    return disabled();
  }
}
