import { expect, it, vi } from 'vitest';
import { accountUpgradeAdmission } from './account-upgrade-drain.js';

it('joins a claim admitted before quiescence, declines later claims and reopens on refusal', async () => {
  let finish!: () => void;
  const write = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const before = accountUpgradeAdmission.run(() => write);
  const gate = accountUpgradeAdmission.freeze();
  const after = vi.fn(async () => 'admitted');
  const joined = vi.fn();
  void gate.joined.then(joined);
  try {
    await expect(accountUpgradeAdmission.run(after)).resolves.toBeUndefined();
    expect(joined).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
    finish();
    await before;
    await gate.joined;
    expect(joined).toHaveBeenCalledOnce();
  } finally {
    finish();
    gate.resume();
  }
  await expect(accountUpgradeAdmission.run(after)).resolves.toBe('admitted');
});
