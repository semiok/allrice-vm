import { renderAccountWorkbenchDocument } from '../../../../lib/d-entry/account-workbench-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = renderAccountWorkbenchDocument;

export function HEAD() {
  return new Response(null, {
    status: 405,
    headers: { Allow: 'GET', 'cache-control': 'private, no-store' },
  });
}
