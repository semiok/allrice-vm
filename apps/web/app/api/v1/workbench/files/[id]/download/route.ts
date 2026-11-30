import { UuidSchema } from '@allrice/contracts';
import {
  workbenchFileContext,
  workbenchFileError,
  workbenchFileHeaders,
  readWorkbenchFileForRequest,
} from '../../../../../../../lib/workbench-files';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
import { readWorkbenchFile } from '@allrice/database';
import { getStorageAdapter } from '../../../../../../../lib/storage/runtime';
export async function GET(
  request: Request,
  route: { params: Promise<{ id: string }> },
) {
  try {
    const context = await workbenchFileContext(request),
      { id } = await route.params;
    const file = await readWorkbenchFile(context, UuidSchema.parse(id));
    const stream = await getStorageAdapter().get(file.object);
    try {
      await readWorkbenchFileForRequest(request, context, id);
    } catch (error) {
      await stream.cancel();
      throw error;
    }
    let sanitized = '';
    for (const character of file.row.file_name) {
      const safe =
        character === '\\' ||
        character === '/' ||
        character.charCodeAt(0) < 32 ||
        character.charCodeAt(0) === 127
          ? '-'
          : character;
      if (sanitized.length + safe.length > 255) break;
      sanitized += safe;
    }
    const name = sanitized || 'allrice-file';
    return new Response(stream, {
      headers: {
        ...workbenchFileHeaders,
        'Content-Type': file.object.mediaType,
        'Content-Length': String(file.object.sizeBytes),
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      },
    });
  } catch (error) {
    return workbenchFileError(error);
  }
}
