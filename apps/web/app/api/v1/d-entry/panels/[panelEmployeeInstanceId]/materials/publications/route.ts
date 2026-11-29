import type { NextRequest } from 'next/server';
import {
  employeePanelsHandlers,
  type PanelRoute,
} from '../../../../../../../../lib/d-entry/employee-panels-http';
import { portalGate } from '../../../../../../../../proxy';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export function POST(request: NextRequest, route: PanelRoute) {
  return portalGate(request) ?? employeePanelsHandlers.publish(request, route);
}

// The Proxy exclusion applies to the pathname, including methods Next would
// normally answer before our POST handler. Preserve the portal gate for them.
function methodNotAllowed(request: NextRequest) {
  return portalGate(request) ?? new Response(null, { status: 405 });
}
export {
  methodNotAllowed as DELETE,
  methodNotAllowed as GET,
  methodNotAllowed as HEAD,
  methodNotAllowed as PATCH,
  methodNotAllowed as PUT,
};
export function OPTIONS(request: NextRequest) {
  return (
    portalGate(request) ??
    new Response(null, {
      status: 204,
      headers: { Allow: 'OPTIONS, POST' },
    })
  );
}
