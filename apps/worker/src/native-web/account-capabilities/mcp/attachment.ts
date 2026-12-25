import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chown, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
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
  const work = await open('/work', flags);
  try {
    const workStat = await work.stat();
    if (workStat.uid !== 0 || workStat.mode & 0o7022)
      throw Error('MCP_FILE_PUBLICATION_DENIED');
    const parent = '/proc/self/fd/' + work.fd;
    const privateRoot = await open(
      join(parent, '.allrice-host-private'),
      flags,
    );
    try {
      const privateStat = await privateRoot.stat();
      if (
        privateStat.uid !== 0 ||
        privateStat.dev !== workStat.dev ||
        (privateStat.mode & 0o7777) !== 0o700
      )
        throw Error('MCP_FILE_PUBLICATION_DENIED');
      const root = await open(cwd, flags);
      try {
        const rootStat = await root.stat();
        if (
          rootStat.uid !== 199_999 ||
          rootStat.gid !== 199_999 ||
          rootStat.dev !== workStat.dev
        )
          throw Error('MCP_FILE_PUBLICATION_DENIED');
        const staging = await mkdtemp(
          join('/proc/self/fd/' + privateRoot.fd, 'mcp-import-'),
        );
        try {
          const directory = join(staging, 'feishu-imports');
          await mkdir(directory, { mode: 0o700 });
          const basename = randomUUID() + '-' + file.filename;
          const staged = join(directory, basename);
          const output = await open(staged, 'wx', 0o400);
          try {
            await output.writeFile(bytes, { signal });
            await output.chown(rootStat.uid, rootStat.gid);
            await output.sync();
          } finally {
            await output.close();
          }
          await chown(directory, rootStat.uid, rootStat.gid);
          const target = join('/proc/self/fd/' + root.fd, 'feishu-imports');
          await input.authorize();
          signal.throwIfAborted();
          try {
            // A newly published directory is already nonempty and owned by
            // the employee. Concurrent imports cannot replace it with theirs.
            await rename(directory, target);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
            const destination = await open(target, flags);
            try {
              const stat = await destination.stat();
              if (
                stat.dev !== rootStat.dev ||
                stat.mode & 0o7077 ||
                stat.uid !== rootStat.uid ||
                stat.gid !== rootStat.gid
              )
                throw Error('MCP_FILE_PUBLICATION_DENIED');
              signal.throwIfAborted();
              await rename(
                staged,
                join('/proc/self/fd/' + destination.fd, basename),
              );
            } finally {
              await destination.close();
            }
          }
          return { path: 'feishu-imports/' + basename, bytes: bytes.length };
        } finally {
          await rm(staging, { force: true, recursive: true });
        }
      } finally {
        await root.close();
      }
    } finally {
      await privateRoot.close();
    }
  } finally {
    await work.close();
  }
}
