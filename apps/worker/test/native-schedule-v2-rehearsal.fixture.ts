import * as cordis from '@deepseek-ai/cordis';
import * as schedule from '@deepseek-ai/dsh-schedule';
import * as domain from '@deepseek-ai/dsh-storage-domain';
import * as time from '@deepseek-ai/dsh-util-time';
import { StorageError } from '@deepseek-ai/dsh-storage';
import {
  createNativeScheduleV2Codec,
  type NativeScheduleV2Descriptor,
} from '../src/native-schedule-v2-storage.ts';

export const scheduleV2Descriptor = {
  name: 'schedule',
  version: 2,
  compatibleVersions: [1],
  tables: ['tasks'],
  hasGlobal: false,
} satisfies NativeScheduleV2Descriptor;

/** Rehearse with the exact installed Host libraries that ship with the Worker. */
export function scheduleV2Rehearsal() {
  return {
    schedule,
    domain,
    time,
    cordis,
    codec: createNativeScheduleV2Codec({
      scheduleDomain: schedule.scheduleDomain,
      StorageError,
    }),
  };
}
