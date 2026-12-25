import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  ScienceCitationRecheckInputSchema,
  ScienceCitationRecheckResultSchema,
  UuidSchema,
} from '@allrice/contracts';
import {
  authenticateSession,
  DataAccessError,
  getScienceDeliveryReceipt,
  readScienceBundleSeries,
  reauthorizeScienceBoard,
  ScienceReviewBoardError,
  ScienceCitationGateError,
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
type RecheckCitation = {
  entryIndex: number;
  doi: string;
  previous: ResultItem['verdict'];
  declaration?: { title?: string; firstAuthor?: string; year?: number };
};

export function createScienceCitationRecheckHttp(
  lifetime: AbortSignal,
  createVerifier = createCitationL1Verifier,
) {
  let verifier: ReturnType<typeof createVerifier> | undefined;
  const pending = new Map<string, Promise<ResultItem>>();

  async function recheck(
    authorityKey: string,
    citations: readonly RecheckCitation[],
  ) {
    const keyFor = ({ entryIndex }: RecheckCitation) =>
      authorityKey + ':' + entryIndex;
    const checkId = ({ entryIndex }: RecheckCitation) => 'entry-' + entryIndex;
    const missing = citations.filter(
      (citation) => !pending.has(keyFor(citation)),
    );
    if (missing.length) {
      // Every DOI came from the authorized original receipt. Keep these
      // finite upstream reads shared even if one browser closes its panel.
      verifier ??= createVerifier();
      const reading = verifier.verifyBatch(
        missing.map((citation) => ({
          id: checkId(citation),
          doi: citation.doi,
          ...citation.declaration,
        })),
        AbortSignal.any([lifetime, AbortSignal.timeout(30_000)]),
      );
      for (const citation of missing) {
        const key = keyFor(citation);
        const entry = reading
          .then(({ summary }) => {
            const row = summary.entries.find(
              ({ id }) => id === checkId(citation),
            );
            const { entryIndex, doi } = citation;
            const verdict = row?.status ?? 'warn_unverified';
            // Earlier receipts have provider metadata only. A successful DOI
            // lookup cannot verify an absent original title, author or year.
            if (
              !citation.declaration &&
              (verdict === 'verified' ||
                citation.previous.startsWith('blocked_'))
            )
              return {
                entryIndex,
                doi,
                verdict: citation.previous,
                detail: 'citation_declaration_unavailable',
              } satisfies ResultItem;
            return {
              entryIndex,
              doi,
              verdict,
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
      citations.map((citation) => pending.get(keyFor(citation))!),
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
        receiptId,
        entries,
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
      if (original?.id !== receiptId) throw new DataAccessError('not_found');
      const authorized = new Map(
        original.citationSummary.items.map((item) => [item.entryIndex, item]),
      );
      const selected = entries.map(({ entryIndex, doi }) => {
        const item = authorized.get(entryIndex);
        if (item?.doi !== doi) throw new DataAccessError('not_found');
        return { entryIndex, doi, previous: item.verdict };
      });
      const receipt = await getScienceDeliveryReceipt(context, {
        workspaceId,
        employeeInstanceId,
        receiptId: original.id,
      }).catch((error: unknown) => {
        // Some retained receipts can only be decoded by the board's legacy
        // projection. Their DOI stays eligible without an auditable claim.
        if (error instanceof z.ZodError) return undefined;
        throw error;
      });
      if (
        receipt &&
        receipt.deliverableVersionId !== versionId &&
        receipt.override?.publishedVersionId !== versionId
      )
        throw new DataAccessError('not_found');
      signal.throwIfAborted();
      const items = await recheck(
        JSON.stringify([
          context.sessionId,
          organizationId,
          workspaceId,
          employeeInstanceId,
          versionId,
          receiptId,
        ]),
        selected.map((citation) => {
          const originalEntry =
            receipt?.citationSummary.entries[citation.entryIndex];
          const normalized = normalizeDoi(citation.doi);
          const declaration =
            normalized.valid && originalEntry?.doi === normalized.doi
              ? originalEntry.declaration
              : undefined;
          return { ...citation, declaration };
        }),
      );
      signal.throwIfAborted();
      await reauthorizeScienceBoard(
        context,
        {
          workspaceId,
          employeeInstanceId,
          versionIds: [versionId],
          requireRelease: true,
        },
        signal,
      );
      const result = ScienceCitationRecheckResultSchema.parse({
        organizationId,
        workspaceId,
        employeeInstanceId,
        viewerId: context.actor.id,
        seriesId,
        versionId,
        receiptId,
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
          : error instanceof ScienceCitationGateError &&
              error.code === 'pack_not_enabled'
            ? new DataAccessError('authorization_denied')
            : error,
      );
    } finally {
      response.off('close', onClose);
    }
    return true;
  };
}
