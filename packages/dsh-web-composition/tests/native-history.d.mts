export const processSession: string;
export const documentSession: string;
export const deliveryName: string;

export function importFromHost(
  hostRequire: NodeJS.Require,
  name: string,
): Promise<unknown>;

export function prepareNativeHistory(
  hostRequire: NodeJS.Require,
  root: string,
  mobile?: boolean,
  managedDeliveryPaths?: boolean,
  redactedHistory?: boolean,
): Promise<{
  workspace: string;
  sessions: string;
  counts: Record<string, number>;
}>;
