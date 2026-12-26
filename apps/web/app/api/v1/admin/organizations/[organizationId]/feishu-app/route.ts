import { organizationFeishuAppHttp } from '../../../../../../../lib/organization-administration/feishu-app-http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  { params }: { params: Promise<{ organizationId: string }> },
) {
  return organizationFeishuAppHttp(request, (await params).organizationId);
}

export const PUT = GET;
