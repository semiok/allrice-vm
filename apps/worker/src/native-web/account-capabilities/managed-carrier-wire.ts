import type { z as Zod } from 'zod';

export function managedCarrierOffer(z: typeof Zod) {
  return z.strictObject({
    version: z.literal(2),
    worker: z.uuid(),
    adapterId: z.hex().length(64),
    carrier: z.uuid(),
    offer: z.base64url().length(43),
    jobId: z.string().min(1).max(256),
    host: z.strictObject({
      organizationId: z.uuid(),
      personId: z.uuid(),
      vmId: z.uuid(),
      instanceId: z.uuid(),
      generation: z.uuid(),
      leaseEpoch: z.int().nonnegative(),
    }),
  });
}

export type ManagedCarrierOffer = Zod.infer<
  ReturnType<typeof managedCarrierOffer>
>;

export type OpenManagedCarrier = (
  target: Pick<ManagedCarrierOffer, 'adapterId' | 'carrier' | 'jobId' | 'host'>,
  lifetime: AbortSignal,
) => {
  proof: ManagedCarrierOffer;
  confirm(ack: unknown): boolean;
  close(): void;
};
