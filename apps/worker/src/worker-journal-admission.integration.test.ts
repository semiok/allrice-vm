import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertNativeJournalContractCovers,
  productionAdmissionOpen,
  readNativeJournalContractHighWater,
  recordNativeJournalContract,
} from '@allrice/database';
import { expect, it, vi } from 'vitest';
import { createRuntimeFixtureDatabase } from '../../../packages/database/src/runtime.fixture.ts';
import { createWorkerJournalAdmission } from './worker-journal-admission.js';

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'preserves rollback before the signed gate opens and serializes the first admitted writer',
  async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const root = await mkdtemp(join(tmpdir(), 'allrice-journal-admission-'));
    try {
      const gate = join(root, 'admission.json');
      const env = {
        ALLRICE_DEPLOYMENT_PROFILE: 'onprem',
        ALLRICE_OPS_ADMISSION_FILE: gate,
        ALLRICE_RELEASE_SHA: 'candidate',
        ALLRICE_RELEASE_MANIFEST_DIGEST: 'signed-release',
      };
      const setGate = (state: 'open' | 'closed') =>
        writeFile(
          gate,
          JSON.stringify({
            state,
            sourceSha: 'candidate',
            manifestDigest: 'signed-release',
          }),
        );
      const predecessor = { current: 1, readsFrom: 1 };
      const contract = { current: 2, readsFrom: 1 };
      const read = () => readNativeJournalContractHighWater(fixture.db);
      const record = vi.fn(() =>
        recordNativeJournalContract(contract, fixture.db),
      );
      const candidate = createWorkerJournalAdmission({
        contract,
        read,
        record,
        installationOpen: () => productionAdmissionOpen(env),
      });
      await setGate('closed');
      await candidate.verify();
      await candidate.activate();
      expect(candidate.open()).toBe(false);
      expect(record).not.toHaveBeenCalled();
      assertNativeJournalContractCovers(predecessor, (await read()).highWater);

      await setGate('open');
      expect(candidate.open()).toBe(false);
      await Promise.all([candidate.activate(), candidate.activate()]);
      expect(record).toHaveBeenCalledOnce();
      expect(candidate.open()).toBe(true);
      expect(candidate.highWater()).toBe(2);
      const { highWater } = await read();
      expect(() =>
        assertNativeJournalContractCovers(predecessor, highWater),
      ).toThrow('DSH_NATIVE_JOURNAL_CONTRACT_AHEAD');

      await setGate('closed');
      expect(candidate.open()).toBe(false);
    } finally {
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  120_000,
);
