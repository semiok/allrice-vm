import { nativePdfAssetResponse } from '../../../../lib/chatflow/native-document-asset';
export const runtime = 'nodejs';
/** Serve the exact official PDF worker, fonts and notices. */
export async function GET(request: Request) {
  return nativePdfAssetResponse(request);
}
