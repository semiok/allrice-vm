import {
  stripLegacyWorkbenchSelectors,
  renderAccountWorkbenchDocument,
} from '../../../../lib/d-entry/account-workbench-http';
import { accountDocumentRoutingHeader } from '@allrice/contracts';
import { hasDEntryAccountHttpPublication } from '@allrice/database';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(request: Request) {
  if (request.headers.get(accountDocumentRoutingHeader) === '1') {
    if (!hasDEntryAccountHttpPublication())
      return new Response(null, {
        status: 403,
        headers: { 'cache-control': 'private, no-store' },
      });
    return renderAccountWorkbenchDocument(request);
  }
  const url = new URL(request.url);
  const query = stripLegacyWorkbenchSelectors(url.searchParams);
  return new Response(null, {
    status: 307,
    headers: {
      location: query === url.searchParams ? '/' + url.search : '/?' + query,
      'cache-control': 'private, no-store',
    },
  });
}

export function HEAD() {
  return new Response(null, {
    status: 405,
    headers: { Allow: 'GET', 'cache-control': 'private, no-store' },
  });
}
