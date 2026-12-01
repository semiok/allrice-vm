import { constants } from 'node:fs';
import { createRequire } from 'node:module';
import { lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment';
import type { LocalAttachmentStore as AttachmentStore } from '@deepseek-ai/dsh-attachment-local';

// The same dedicated, read-only view is mounted in the A2 execution namespace.
// DSH's original store, including its image service and integrity check,
// remains in the Host-private path.
const publication = '/work/.allrice-account-attachments';
const cli = createRequire(process.argv[1]!);
const base = createRequire(cli.resolve('@deepseek-ai/dsh-base/package.json'));
const { LocalAttachmentStore } = (await import(
  pathToFileURL(base.resolve('@deepseek-ai/dsh-attachment-local')).href
)) as { LocalAttachmentStore: typeof AttachmentStore };

export default class AccountAttachmentStore extends LocalAttachmentStore {
  override fileHostPath(ref: FileAttachmentRef) {
    const path = relative(this.root, super.fileHostPath(ref));
    if (!path || isAbsolute(path) || path.startsWith('../') || path === '..')
      throw Error('D_ENTRY_ATTACHMENT_PATH_DENIED');
    return join(publication, path);
  }

  private async publish(ref: FileAttachmentRef, signal?: AbortSignal) {
    const target = this.fileHostPath(ref);
    const parent = dirname(target);
    // The worker uses /work's sealed volume. Each ancestor must be a
    // directory on that exact volume and writable only by Guest root.
    const work = await lstat('/work');
    if (!work.isDirectory() || work.uid !== 0 || work.mode & 0o7022)
      throw Error('D_ENTRY_ATTACHMENT_PUBLICATION_DENIED');
    const directories = ['/work'];
    for (const segment of relative('/work', parent).split(sep)) {
      const destination = join(directories.at(-1)!, segment);
      try {
        await mkdir(destination, { mode: 0o755 });
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !('code' in error) ||
          error.code !== 'EEXIST'
        )
          throw error;
      }
      const directory = await lstat(destination);
      if (
        !directory.isDirectory() ||
        directory.uid !== 0 ||
        directory.dev !== work.dev ||
        directory.mode & 0o7022
      )
        throw Error('D_ENTRY_ATTACHMENT_PUBLICATION_DENIED');
      directories.push(destination);
    }
    const scratch = await mkdtemp(join(parent, '.upload-'));
    try {
      const staged = join(scratch, 'data');
      const handle = await open(staged, 'wx', 0o444);
      try {
        for await (const bytes of this.readFileStream(ref, signal)) {
          signal?.throwIfAborted();
          await handle.writeFile(bytes);
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
      signal?.throwIfAborted();
      await rename(staged, target);
      for (const path of directories.reverse()) {
        const destination = await open(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
        );
        try {
          await destination.sync();
        } finally {
          await destination.close();
        }
      }
      return ref;
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  override async saveFile(input: Parameters<AttachmentStore['saveFile']>[0]) {
    return this.publish(await super.saveFile(input));
  }

  override async saveFileStream(
    input: Parameters<AttachmentStore['saveFileStream']>[0],
  ) {
    return this.publish(await super.saveFileStream(input), input.signal);
  }
}
