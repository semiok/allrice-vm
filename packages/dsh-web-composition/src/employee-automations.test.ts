import { describe, expect, it } from 'vitest';
import { bindScheduleCreateCardScope } from './employee-automations';
import styles from './employee-automations.module.css';

describe('bindScheduleCreateCardScope', () => {
  it('attaches and removes the scheduleCardScope class cleanly on dispose', () => {
    const tokens = new Set<string>();
    const root = {
      classList: {
        add(token: string) {
          tokens.add(token);
        },
        remove(token: string) {
          tokens.delete(token);
        },
        contains(token: string) {
          return tokens.has(token);
        },
      },
    } as unknown as HTMLElement;

    const dispose = bindScheduleCreateCardScope(root);
    expect(root.classList.contains(styles.scheduleCardScope!)).toBe(true);

    dispose();
    expect(root.classList.contains(styles.scheduleCardScope!)).toBe(false);
  });
});
