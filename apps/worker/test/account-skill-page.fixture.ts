import { randomUUID } from 'node:crypto';
import type { DEntryIdentity } from '@allrice/contracts';
import {
  readSkillDispatchFence,
  SkillAuthorityError,
  type getDatabase,
} from '@allrice/database';
import type { PrincipalSkillObservation } from '@allrice/d-entry-principal/types';

/** Bridge an injected native RPC to the real Worker and Web publication checks. */
export function fixtureSkillPageAuthority(
  db: ReturnType<typeof getDatabase>,
  identity: DEntryIdentity,
  loginId: string | undefined,
  signal: AbortSignal,
) {
  const closed = new AbortController();
  const lifetime = AbortSignal.any([signal, closed.signal]);
  let observation: PrincipalSkillObservation | undefined;
  function current(active: AbortSignal) {
    if (!loginId) throw new SkillAuthorityError('scope_lost');
    return readSkillDispatchFence(
      identity,
      AbortSignal.any([active, lifetime]),
      db,
      undefined,
      loginId,
    );
  }

  return {
    close: () => closed.abort(),
    async seal<T extends object>(active: AbortSignal, read: () => Promise<T>) {
      const fence = await current(active);
      const result = await read();
      if ((await current(active)) !== fence)
        throw new SkillAuthorityError('catalog_changed');
      observation = { id: randomUUID(), fence };
      return { ...result, skillObservation: observation };
    },
    pinSkillPublication(proof: PrincipalSkillObservation) {
      const pinned = observation;
      const assertCurrent = () => {
        lifetime.throwIfAborted();
        if (
          !pinned ||
          pinned !== observation ||
          pinned.id !== proof.id ||
          pinned.fence !== proof.fence
        )
          throw new SkillAuthorityError('catalog_changed');
      };
      return {
        catalog: [],
        assertCurrent,
        async verify(active: AbortSignal) {
          assertCurrent();
          if ((await current(active)) !== proof.fence)
            throw new SkillAuthorityError('catalog_changed');
          assertCurrent();
        },
      };
    },
  };
}
