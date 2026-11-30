export const runtime = 'nodejs';

const headers = { 'cache-control': 'private, no-store' };

// A previous document URL must never bootstrap the retired frame carrier.
export function GET() {
  return new Response(null, { status: 410, headers });
}

export function HEAD() {
  return new Response(null, {
    status: 405,
    headers: { ...headers, Allow: 'GET' },
  });
}
