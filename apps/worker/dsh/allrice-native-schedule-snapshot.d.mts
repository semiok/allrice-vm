export declare class NativeScheduleSnapshotTooLarge extends Error {}

export declare function readNativeScheduleSnapshot(
  root: string,
  employeeId: string,
  signal: AbortSignal,
): Promise<unknown>;
