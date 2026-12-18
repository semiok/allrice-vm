import { AsyncLocalStorage } from 'node:async_hooks';
import {
  type DEntryAccountHostKey,
  type DEntryModelDisclosure,
} from '@allrice/contracts';
import {
  DataAccessError,
  type DEntryAccountPublication,
  type DEntryAccountPublicationSource,
} from '@allrice/database';

import type { DEntryAccountDelegationTeamPublication } from './team.js';

export type PublicationOwner = Readonly<{
  host: DEntryAccountHostKey;
  jobId: string;
}>;
export type CapturedPublication = {
  owner?: PublicationOwner;
  selection?: DEntryAccountPublicationSource;
  sources: DEntryAccountPublicationSource[];
  mutable?: true;
  modelDisclosure?: DEntryModelDisclosure;
  delegation?: NonNullable<DEntryAccountPublication['delegation']>;
  delegationTeam?: NonNullable<DEntryAccountPublication['delegationTeam']>;
  delegationBodySources?: DEntryAccountPublicationSource[];
  teamPeerNativeSessionIds?: ReadonlySet<string>;
};
export const publicationCapture = new AsyncLocalStorage<CapturedPublication>();

/** Comes from the carrier that the document verified, never a lookup of
 * whichever generation happens to own the VM when the reply is sent. */
export function captureDEntryAccountPublicationOwner(
  owner: PublicationOwner,
  selection?: DEntryAccountPublicationSource,
) {
  const capture = publicationCapture.getStore();
  if (!capture) return;
  capture.owner = owner;
  if (selection) capture.selection = selection;
  else delete capture.selection;
}

export function captureDEntryAccountPublicationSource(
  source: () => DEntryAccountPublicationSource,
) {
  publicationCapture.getStore()?.sources.push(source());
}

export function requireDEntryAccountMutablePublication() {
  const capture = publicationCapture.getStore();
  if (capture) capture.mutable = true;
}

export function captureDEntryModelDisclosure(
  modelDisclosure: DEntryModelDisclosure,
) {
  const capture = publicationCapture.getStore();
  if (!capture?.owner) throw denied();
  capture.modelDisclosure = modelDisclosure;
}

export function hasDEntryAccountPublicationCapture() {
  return publicationCapture.getStore()?.owner !== undefined;
}

export function captureDEntryAccountDelegationPublication(
  publication: DEntryAccountDelegationTeamPublication,
) {
  const capture = publicationCapture.getStore();
  if (!capture) return;
  capture.sources = [...publication.sources];
  capture.delegation = publication.delegation;
  capture.delegationTeam = publication.delegationTeam;
  capture.delegationBodySources = publication.bodySources.length
    ? [...publication.bodySources]
    : undefined;
  capture.teamPeerNativeSessionIds = publication.peerNativeSessionIds;
}

const denied = () => new DataAccessError('authorization_denied');
