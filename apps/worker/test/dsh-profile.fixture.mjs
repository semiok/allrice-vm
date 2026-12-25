import { symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** Preserve Cordis relative plugin resolution when a test relocates a shipped profile.
 * @param {string} directory
 */
export async function linkDshMcpProjection(directory) {
  const filename = 'allrice-mcp-model-projection.mjs';
  await symlink(
    resolve(import.meta.dirname, '../dsh', filename),
    join(directory, filename),
  );
}
