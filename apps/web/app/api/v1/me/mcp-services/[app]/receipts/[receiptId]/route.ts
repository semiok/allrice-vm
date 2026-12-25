export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export {
  getMcpServiceReceipt as GET,
  acknowledgeMcpServiceReceipt as POST,
} from '../../../../../../../../lib/d-entry/mcp-services-http';
