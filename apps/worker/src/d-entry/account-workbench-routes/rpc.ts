import { dEntryEndpointDescription } from '@allrice/contracts';
import { type RequestContext } from '@allrice/contracts';
import { TYPERT_REMOTE as SESSION_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { serverResponseSchema } from '@deepseek-ai/dsh-client-connection';
import { accountResponseGuard } from '../../native-web/account-response-guard.js';
import { awaitAccountAuthorityRead } from '../account-stream-authority.js';

import { prepareReply } from './prepared-reply.js';

import type { DEntryAccountDocument } from '../account-workbench-http.js';

import {
  publicationCapture,
  type CapturedPublication,
} from './publication-capture.js';

export const sessionListResult =
  SESSION_REMOTE.methods['session/list'].result.create();

async function readSessionCatalog(
  rpcId: string,
  capture: CapturedPublication,
  invoke: (recheck?: true) => Promise<Response>,
) {
  let proof = { ...capture, sources: [...capture.sources] };
  let reply = await publicationCapture.run(proof, () => invoke());
  let bytes: Buffer | undefined;
  if (
    reply.ok &&
    reply.headers.get('content-type') === 'application/json' &&
    !accountResponseGuard.has(reply)
  ) {
    bytes = Buffer.from(await reply.arrayBuffer());
    const frame = serverResponseSchema.parse(
      JSON.parse(bytes.toString('utf8')),
    );
    if (
      frame.rpcId === rpcId &&
      !frame.result.ok &&
      frame.result.error.code === 'gateway/internal'
    ) {
      // Acquire a new catalog receipt using current authority. The failed
      // read's sources cannot authorize publication of the new snapshot.
      proof = { ...capture, sources: [...capture.sources] };
      reply = await publicationCapture.run(proof, () => invoke(true));
      bytes = undefined;
    }
  }
  Object.assign(capture, proof);
  return { reply, bytes };
}

export async function prepareAccountRpcReply(
  document: Pick<DEntryAccountDocument, 'rpc'>,
  rpc: Parameters<DEntryAccountDocument['rpc']>[1],
  rpcId: string,
  login: RequestContext,
  active: AbortSignal,
  capture: CapturedPublication,
  current: (signal: AbortSignal) => Promise<RequestContext>,
  promptReceiptDeadline?: number,
) {
  const { reply, bytes } =
    dEntryEndpointDescription(rpc.endpoint)?.handler === 'catalog' &&
    rpc.endpoint === 'session/list'
      ? await readSessionCatalog(rpcId, capture, async (recheck) => {
          const checked = recheck
            ? await awaitAccountAuthorityRead(active, (reading) =>
                current(reading),
              )
            : login;
          return document.rpc(checked, rpc, active);
        })
      : {
          reply:
            promptReceiptDeadline === undefined
              ? await document.rpc(login, rpc, active)
              : await document.rpc(login, rpc, active, promptReceiptDeadline),
          bytes: undefined,
        };
  const guard = accountResponseGuard.get(reply);
  const skill =
    rpc.endpoint === 'skills/list' && guard && 'skillFence' in guard
      ? guard
      : undefined;
  return prepareReply(
    { reply, bytes },
    { guard, skill },
    () => {
      active.throwIfAborted();
      skill?.assertCurrent();
    },
    () => {
      if (accountResponseGuard.delete(reply)) guard?.release();
    },
  );
}
