import {
  controlAccountWorkbench,
  probeAccountWorkbench,
} from '../../../../../../lib/d-entry/account-workbench-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Params = { params: Promise<{ operation: string }> };

export async function POST(request: Request, { params }: Params) {
  return controlAccountWorkbench(request, (await params).operation);
}

export async function GET(request: Request, { params }: Params) {
  if ((await params).operation !== 'admission')
    return new Response(null, { status: 404 });
  return probeAccountWorkbench(request);
}
