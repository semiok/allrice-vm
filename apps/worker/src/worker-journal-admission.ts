import { assertNativeJournalContractCovers } from '@allrice/database';

type Contract = Readonly<{ current: number; readsFrom: number }>;
type HighWater = Readonly<{ highWater: number }>;

/** Candidate readiness can prove readability without committing a writer. */
export function createWorkerJournalAdmission(input: {
  contract: Contract;
  installationOpen(): boolean;
  read(): Promise<HighWater>;
  record(): Promise<HighWater>;
}) {
  let observed: HighWater | undefined;
  let committed: HighWater | undefined;
  let pending: Promise<void> | undefined;

  async function verify() {
    observed = await input.read();
    assertNativeJournalContractCovers(input.contract, observed.highWater);
  }

  return {
    verify,
    async activate() {
      if (!input.installationOpen() || committed) return;
      pending ??= input
        .record()
        .then((receipt) => {
          committed = receipt;
        })
        .finally(() => {
          pending = undefined;
        });
      await pending;
    },
    open: () => !!committed && input.installationOpen(),
    highWater: () => committed?.highWater,
    status: () => committed ?? observed,
  };
}
