import { posix } from 'node:path';
import { DataAccessError } from '@allrice/database';
import { z } from 'zod';

// The lookup parameter is the public rc.2 WorkspaceFiles Session address.
// The account Host itself never accepts a workspace root from this envelope.
export const accountDirectoryRequest = z.strictObject({
  args: z.strictObject({
    workspaceFileScopeId: z.string().min(1).max(256),
    path: z.string().max(1024),
  }),
});

export const accountDirectoryListing = z.strictObject({
  path: z.string().max(512),
  entries: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(255),
        type: z.enum(['file', 'directory', 'other']),
      }),
    )
    .max(512),
  truncated: z.boolean(),
});

export const accountDirectoryReply = z.union([
  accountDirectoryListing,
  z.strictObject({ error: z.literal('not-found') }),
  z.strictObject({
    error: z.literal('not-directory'),
    kind: z.enum(['file', 'symlink', 'other']),
  }),
]);

export function accountDirectoryPath(cwd: string, requested: string) {
  const deny = () => new DataAccessError('authorization_denied');
  const absolute = requested.startsWith('/');
  const base =
    absolute && requested.endsWith('/') ? requested.slice(0, -1) : requested;
  if (absolute && base !== cwd && !base.startsWith(cwd + '/')) throw deny();
  const relative = absolute ? posix.relative(cwd, base) : base;
  // Reject the original spelling as well. Normalization must not turn an
  // attempted traversal back into a different valid workspace entry.
  const suffix = absolute ? base.slice(cwd.length + 1) : base;
  if (suffix === '') return '';
  if (
    suffix !== relative ||
    suffix.length > 512 ||
    suffix
      .split('/')
      .some(
        (segment) =>
          !segment ||
          segment === '.' ||
          segment === '..' ||
          Array.from(segment, (char) => char.charCodeAt(0)).some(
            (unit) => unit < 32 || unit === 127,
          ),
      )
  )
    throw deny();
  return relative;
}
