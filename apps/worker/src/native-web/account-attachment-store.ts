import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { createRequire } from 'node:module';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  rename,
  rm,
} from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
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
    // Only the public immutable reference defines the product's own export
    // name. The DSH provider remains responsible for reading its storage.
    const { attachmentId, name } = ref;
    if (
      !name ||
      Buffer.byteLength(name) > 255 ||
      name === '.' ||
      name === '..' ||
      name.includes('/') ||
      name.includes('\\') ||
      name.includes('\0')
    )
      throw Error('D_ENTRY_ATTACHMENT_PATH_DENIED');
    const key = createHash('sha256').update(attachmentId).digest('hex');
    return join(publication, 'files', key.slice(0, 2), key, name);
  }

  async publish(
    ref: FileAttachmentRef,
    authorize: () => Promise<void>,
    signal: AbortSignal,
  ) {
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
        await chmod(destination, 0o755);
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
        (directory.mode & 0o7777) !== 0o755
      )
        throw Error('D_ENTRY_ATTACHMENT_PUBLICATION_DENIED');
      directories.push(destination);
    }
    // Keep partial data off the employee-visible mount, including while
    // another namespace is being opened on the same account.
    const staging = '/work/.allrice-account-attachment-staging';
    await mkdir(staging, { mode: 0o700, recursive: true });
    const stage = await lstat(staging);
    if (
      !stage.isDirectory() ||
      stage.uid !== 0 ||
      stage.dev !== work.dev ||
      (stage.mode & 0o7777) !== 0o700
    )
      throw Error('D_ENTRY_ATTACHMENT_PUBLICATION_DENIED');
    const scratch = await mkdtemp(join(staging, 'upload-'));
    try {
      const staged = join(scratch, 'data');
      const handle = await open(staged, 'wx', 0o444);
      try {
        for await (const bytes of this.readFileStream(ref, signal)) {
          signal?.throwIfAborted();
          await handle.writeFile(bytes);
        }
        await handle.chmod(0o444);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await authorize();
      signal.throwIfAborted();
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
}
