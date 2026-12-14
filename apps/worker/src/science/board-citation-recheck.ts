import type { IncomingMessage, ServerResponse } from 'node:http';
import type { z } from 'zod';
import {
  ScienceCitationRecheckInputSchema,
  ScienceCitationRecheckResultSchema,
  UuidSchema,
} from '@allrice/contracts';
import {
  authenticateSession,
  DataAccessError,
  readScienceBundleSeries,
  reauthorizeScienceBoard,
  ScienceReviewBoardError,
} from '@allrice/database';
import { dEntryBearer, sendDEntryHttpProblem } from '../d-entry/http.js';
import {
  createCitationL1Verifier,
  normalizeDoi,
} from './citation-l1-verifier.js';

const inputSchema = ScienceCitationRecheckInputSchema.extend({
  organizationId: UuidSchema,
});
type ResultItem = z.infer<
  typeof ScienceCitationRecheckResultSchema
>['items'][number];

export function createScienceCitationRecheckHttp(lifetime: AbortSignal) {
  let verifier: ReturnType<typeof createCitationL1Verifier> | undefined;
  const pending = new Map<string, Promise<ResultItem>>();

  async function recheck(
    authorityKey: string,
    citations: readonly { doi: string; title?: string }[],
  ) {
    const missing = citations.filter(
      ({ doi }) => !pending.has(authorityKey + ':' + doi),
    );
    if (missing.length) {
      // Every DOI came from the authorized original receipt. Keep these
      // finite upstream reads shared even if one browser closes its panel.
      verifier ??= createCitationL1Verifier();
      const reading = verifier.verifyBatch(
        missing,
        AbortSignal.any([lifetime, AbortSignal.timeout(30_000)]),
      );
      for (const citation of missing) {
        const key = authorityKey + ':' + citation.doi;
        const entry = reading
          .then(({ summary }) => {
            const normalized = normalizeDoi(citation.doi);
            const row = normalized.valid
              ? summary.entries.find(({ doi }) => doi === normalized.doi)
              : undefined;
            return {
              doi: citation.doi,
              verdict: row?.status ?? 'warn_unverified',
              ...(row?.reasons.length && {
                detail: row.reasons.join(' · ').slice(0, 400),
              }),
            } satisfies ResultItem;
          })
          .finally(() => {
            if (pending.get(key) === entry) pending.delete(key);
          });
        pending.set(key, entry);
      }
    }
    return Promise.all(
      citations.map(({ doi }) => pending.get(authorityKey + ':' + doi)!),
    );
  }

  return async (
    request: IncomingMessage,
    response: ServerResponse,
    stopping: boolean,
  ) => {
    if (request.url !== '/internal/d-entry/science-citations/recheck')
      return false;
    if (stopping) {
      sendDEntryHttpProblem(response, new Error('Worker is stopping'));
      return true;
    }
    const disconnected = new AbortController();
    const signal = AbortSignal.any([disconnected.signal, lifetime]);
    const onClose = () => disconnected.abort();
    response.once('close', onClose);
    try {
      signal.throwIfAborted();
      if (request.method !== 'POST') throw new SyntaxError('Expected POST');
      const token = dEntryBearer(request);
      const bytes: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        signal.throwIfAborted();
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size > 65_536) throw new SyntaxError('Invalid citation request');
        bytes.push(buffer);
      }
      const {
        organizationId,
        workspaceId,
        employeeInstanceId,
        seriesId,
        versionId,
        dois,
      } = inputSchema.parse(
        JSON.parse(Buffer.concat(bytes, size).toString('utf8')),
      );
      const context = await authenticateSession(token, {
        organizationId,
        workspaceId,
      });
      if (!context?.sessionId || context.actor.type !== 'user')
        throw new DataAccessError('authentication_required');
      signal.throwIfAborted();
      const series = await readScienceBundleSeries(
        context,
        employeeInstanceId,
        seriesId,
        { workspaceId, versionId },
      );
      const original = series.versions.find(
        (version) => version.versionId === versionId,
      )?.receipt;
      const wanted = new Set(dois);
      const authorized = new Map(
        original?.citationSummary.items
          .filter(({ doi }) => wanted.has(doi))
          .map((item) => [item.doi, item]),
      );
      if (authorized.size !== wanted.size)
        throw new DataAccessError('not_found');
      signal.throwIfAborted();
      const items = await recheck(
        JSON.stringify([
          context.sessionId,
          organizationId,
          workspaceId,
          employeeInstanceId,
          versionId,
        ]),
        [...authorized.values()],
      );
      signal.throwIfAborted();
      await reauthorizeScienceBoard(
        context,
        { workspaceId, employeeInstanceId, versionIds: [versionId] },
        signal,
      );
      const result = ScienceCitationRecheckResultSchema.parse({
        organizationId,
        workspaceId,
        employeeInstanceId,
        viewerId: context.actor.id,
        seriesId,
        versionId,
        items,
      });
      response.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      response.end(JSON.stringify(result));
    } catch (error) {
      sendDEntryHttpProblem(
        response,
        error instanceof ScienceReviewBoardError
          ? new DataAccessError(
              error.code === 'bundle_not_found'
                ? 'not_found'
                : 'authorization_denied',
            )
          : error,
      );
    } finally {
      response.off('close', onClose);
    }
    return true;
  };
}
