import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { accountMcpFileLimit } from './wire.js';

export async function placeMcpAttachment(input: {
  cwd: string;
  employeeInstanceId: string;
  file: { filename: string; data: string };
  signal: AbortSignal;
  authorize(): Promise<void>;
}) {
  const { cwd, file, signal } = input;
  if (
    process.platform !== 'linux' ||
    cwd !== '/work/employees/' + input.employeeInstanceId ||
    Buffer.byteLength(file.filename) > 218 ||
    !/^[\p{L}\p{N}][\p{L}\p{N} _.-]*\.(pdf|docx?|xlsx?|pptx?)$/iu.test(
      file.filename,
    )
  )
    throw Error('MCP_FILE_PUBLICATION_DENIED');
  const bytes = Buffer.from(file.data, 'base64');
  if (!bytes.length || bytes.length > accountMcpFileLimit)
    throw Error('MCP_FILE_PUBLICATION_DENIED');

  const flags =
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const root = await open(cwd, flags);
  try {
    const rootStat = await root.stat();
    const parent = '/proc/self/fd/' + root.fd;
    const name = 'feishu-imports';
    const directory = join(parent, name);
    const created = await mkdir(directory, { mode: 0o700 }).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
        return false;
      },
    );
    const destination = await open(directory, flags);
    try {
      const stat = await destination.stat();
      if (stat.dev !== rootStat.dev || stat.mode & 0o7077)
        throw Error('MCP_FILE_PUBLICATION_DENIED');
      if (created && stat.uid === process.getuid?.())
        await destination.chown(rootStat.uid, rootStat.gid);
      const current = await destination.stat();
      if (current.uid !== rootStat.uid || current.gid !== rootStat.gid)
        throw Error('MCP_FILE_PUBLICATION_DENIED');
      const privateStaging = await mkdtemp(
        '/work/.allrice-host-private/mcp-import-',
      );
      try {
        const scratch = join(privateStaging, 'contents');
        const output = await open(scratch, 'wx', 0o400);
        try {
          await output.writeFile(bytes, { signal });
          await output.chown(rootStat.uid, rootStat.gid);
        } finally {
          await output.close();
        }
        await input.authorize();
        signal.throwIfAborted();
        const basename = randomUUID() + '-' + file.filename;
        await rename(
          scratch,
          join('/proc/self/fd/' + destination.fd, basename),
        );
        return { path: name + '/' + basename, bytes: bytes.length };
      } finally {
        await rm(privateStaging, { force: true, recursive: true });
      }
    } finally {
      await destination.close();
    }
  } finally {
    await root.close();
  }
}
