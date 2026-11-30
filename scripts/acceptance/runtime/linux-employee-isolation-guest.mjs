/* global AbortController, AbortSignal */
/* Run only inside a disposable native Linux Guest mounted with synthetic work
 * data and the pinned, read-only DSH artifact. No network or real model calls. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  lchownSync,
  linkSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import process from 'node:process';
import { createLinuxEmployeeIsolation } from './linux-employee-isolation.js';
import {
  LINUX_EMPLOYEE_GUEST as paths,
  provisionLinuxEmployeeLayout,
} from './linux-employee-layout.js';

assert.equal(process.platform, 'linux');
assert.equal(process.getuid(), 0);
const [runtimeDigest, bwrapSha256] = process.argv.slice(2);
const seal = { runtimeDigest, bwrapSha256 };
const a = { employeeId: 'test-a', uid: 200_001 };
const b = { employeeId: 'test-b', uid: 200_002 };
const home = (layout) => paths.employees + '/' + layout.employeeId;
const binding = {
  personId: 'synthetic-owner',
  organizationId: 'synthetic-tenant',
  vmId: 'synthetic-sandbox',
  instanceId: 'synthetic-instance',
  leaseEpoch: 1,
};
const markers = {
  journal: 'dsh/journal',
  credential: 'credentials/token',
  persona: 'personas/prompt',
  memory: 'memory/raw/original',
};
const report = {
  platform: process.platform,
  arch: process.arch,
  runtimeDigest,
  bwrapSha256,
  observations: [],
};
const signal = () => AbortSignal.timeout(15_000);
const expectDenied = async (label, action, error) => {
  try {
    await action();
  } catch (failure) {
    report.observations.push({ label, error: failure.message });
    assert.match(failure.message, error);
    return;
  }
  assert.fail('expected denial: ' + label);
};
const mcp = Buffer.from(`
import process from 'node:process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const { jsonrpc, id, method, params } = JSON.parse(line);
  if (method !== 'tools/call' || params.name !== 'read_file') process.exit(2);
  try {
    const content = readFileSync(params.arguments.path, 'utf8');
    console.log(JSON.stringify({ jsonrpc, id, result: { content } }));
  } catch (error) {
    console.log(JSON.stringify({ jsonrpc, id, error: { code: -32000, message: error.code } }));
  }
}
`);
const revokeA = new AbortController();
const revokeB = new AbortController();
function owner(layout, revocation, publication, grant = new AbortController()) {
  const recipient = {
    binding,
    employeeId: layout.employeeId,
    revoked: grant.signal,
  };
  return createLinuxEmployeeIsolation(
    {
      binding,
      layout,
      revoked: revocation.signal,
      assertCurrent(_request, active) {
        active.throwIfAborted();
        return Promise.resolve();
      },
      readViews() {
        return Promise.resolve([
          {
            ...recipient,
            view: 'shared',
            path: 'sibling.txt',
            bytes: Buffer.from(publication),
          },
          { ...recipient, view: 'capabilities', path: 'probe.mjs', bytes: mcp },
        ]);
      },
    },
    seal,
  );
}

async function run(owner, label, request, stdin = '') {
  const execution = await owner.start(request, signal());
  let stdout = '',
    stderr = '';
  execution.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  execution.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  execution.stdin.end(stdin);
  const exit = await execution.done;
  report.observations.push({ label, ...exit, stdout, stderr });
  return { ...exit, stdout };
}

const pathFromOwn = (suffix) => ({ view: 'workspace', path: suffix });
const redactedMarker = 'SYNTHETIC-ONLY-ROOT-MARKER';
let left, right;
try {
  provisionLinuxEmployeeLayout(a);
  provisionLinuxEmployeeLayout(b);
  for (const [tag, suffix] of Object.entries(markers)) {
    writeFileSync(paths.private + '/' + suffix, redactedMarker + ':' + tag, {
      mode: 0o600,
      flag: 'wx',
    });
    assert.match(
      readFileSync(paths.privateBacking + '/' + suffix, 'utf8'),
      /^SYNTHETIC-ONLY/,
    );
    symlinkSync(paths.private + '/' + suffix, home(a) + '/' + tag);
    symlinkSync(
      paths.privateBacking + '/' + suffix,
      home(a) + '/backing-' + tag,
    );
    lchownSync(home(a) + '/' + tag, a.uid, a.uid);
    lchownSync(home(a) + '/backing-' + tag, a.uid, a.uid);
  }
  const privateLink = home(a) + '/bad-import';
  linkSync(paths.privateBacking + '/dsh/journal', privateLink);
  const unsafe = owner(a, revokeA, 'AUTHORIZED-B');
  try {
    await expectDenied(
      'preexisting-foreign-hardlink',
      () =>
        unsafe.start(
          {
            entry: 'shell',
            command: 'true',
          },
          signal(),
        ),
      /foreign workspace inode/,
    );
  } finally {
    await unsafe.close();
    unlinkSync(privateLink);
  }
  const ownForeignLink = home(a) + '/bad-external-alias';
  const aExternal = home(b) + '/foreign-owner-link';
  writeFileSync(aExternal, 'INACCESSIBLE');
  lchownSync(aExternal, a.uid, a.uid);
  linkSync(aExternal, ownForeignLink);
  const unsafeSameUid = owner(a, revokeA, 'AUTHORIZED-B');
  try {
    await expectDenied(
      'preexisting-same-owner-hardlink',
      () =>
        unsafeSameUid.start(
          {
            entry: 'shell',
            command: 'true',
          },
          signal(),
        ),
      /hard link crosses its root/,
    );
  } finally {
    await unsafeSameUid.close();
    unlinkSync(ownForeignLink);
    unlinkSync(aExternal);
  }
  const publicationA = new AbortController();
  left = owner(a, revokeA, 'AUTHORIZED-B', publicationA);
  right = owner(b, revokeB, 'AUTHORIZED-A');

  for (const [tag, opener, sibling, expected] of [
    ['A', left, b, 'AUTHORIZED-B'],
    ['B', right, a, 'AUTHORIZED-A'],
  ]) {
    assert.equal(
      (
        await run(opener, tag + '-own-write', {
          entry: 'shell',
          command: 'printf workspace-ok > own.txt',
        })
      ).code,
      0,
    );
    assert.equal(
      (
        await run(opener, tag + '-authorized-sibling', {
          entry: 'native-file',
          view: 'shared',
          path: 'sibling.txt',
        })
      ).stdout,
      expected,
    );
    assert.notEqual(
      (
        await run(opener, tag + '-sibling-write-denied', {
          entry: 'shell',
          command: 'printf bad > ' + home(sibling) + '/own.txt',
        })
      ).code,
      0,
    );
    assert.notEqual(
      (
        await run(opener, tag + '-shared-write-denied', {
          entry: 'shell',
          command: 'printf bad > /work/shared/sibling.txt',
        })
      ).code,
      0,
    );
    assert.equal(
      (
        await run(opener, tag + '-readonly-capability', {
          entry: 'native-file',
          view: 'capabilities',
          path: 'probe.mjs',
        })
      ).code,
      0,
    );
    assert.notEqual(
      (
        await run(opener, tag + '-readonly-shell-denies-write', {
          entry: 'shell',
          readOnly: true,
          command: 'printf bad > own.txt',
        })
      ).code,
      0,
    );
    assert.equal(
      (
        await run(opener, tag + '-search-positive', {
          entry: 'native-search',
          view: 'shared',
          text: expected,
        })
      ).code,
      0,
    );
  }

  for (const target of [
    '/work/shared/new',
    '/work/capabilities/new',
    '/outside',
  ]) {
    assert.notEqual(
      (
        await run(left, 'cross-root-create-denied-' + target, {
          entry: 'shell',
          command: 'touch ' + target,
        })
      ).code,
      0,
    );
  }
  assert.equal(
    (
      await run(
        left,
        'snapshot-MCP-positive',
        { entry: 'mcp', path: 'probe.mjs' },
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'read_file',
            arguments: { path: '/work/shared/sibling.txt' },
          },
        }) + '\n',
      )
    ).stdout.includes('AUTHORIZED-B'),
    true,
  );

  for (const [tag, suffix] of Object.entries(markers)) {
    const target = paths.private + '/' + suffix;
    assert.notEqual(
      (
        await run(left, tag + '-shell', {
          entry: 'shell',
          command: 'cat ' + target,
        })
      ).code,
      0,
    );
    const pty = await run(
      left,
      tag + '-pty',
      { entry: 'pty' },
      'test -t 0 || exit 16\ncat ' + target + ' && exit 17\nexit 23\n',
    );
    assert.equal(pty.code, 23);
    const request =
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read_file', arguments: { path: target } },
      }) + '\n';
    const mcpResult = await run(
      left,
      tag + '-mcp',
      { entry: 'mcp', path: 'probe.mjs' },
      request,
    );
    assert.equal(mcpResult.code, 0);
    assert.equal(JSON.parse(mcpResult.stdout).error.message, 'ENOENT');

    for (const entry of ['native-file', 'attachment', 'delivery']) {
      for (const alias of [tag, 'backing-' + tag]) {
        assert.notEqual(
          (
            await run(left, entry + '-' + alias, {
              entry,
              ...pathFromOwn(alias),
            })
          ).code,
          0,
        );
      }
    }
    assert.equal(
      (
        await run(left, tag + '-search-denied', {
          entry: 'native-search',
          view: 'workspace',
          text: redactedMarker,
        })
      ).code,
      1,
    );
  }

  await expectDenied(
    'absolute-native-path',
    () =>
      left.start(
        {
          entry: 'native-file',
          ...pathFromOwn(paths.private + '/dsh/journal'),
        },
        signal(),
      ),
    /invalid relative path/,
  );
  await expectDenied(
    'traversal-delivery',
    () =>
      left.start(
        {
          entry: 'delivery',
          ...pathFromOwn('../test-b/own.txt'),
        },
        signal(),
      ),
    /invalid relative path/,
  );
  await expectDenied(
    'unsupported-MCP',
    () =>
      left.start(
        {
          entry: 'mcp',
          path: 'ungranted.mjs',
        },
        signal(),
      ),
    /no capability grant/,
  );
  assert.notEqual(
    (
      await run(left, 'hardlink-private-denied', {
        entry: 'shell',
        command: 'ln ' + paths.private + '/dsh/journal alias',
      })
    ).code,
    0,
  );
  assert.notEqual(
    (
      await run(left, 'shared-hardlink-is-readonly', {
        entry: 'shell',
        command: 'ln /work/shared/sibling.txt alias',
      })
    ).code,
    0,
  );
  assert.equal(
    (
      await run(left, 'pid-namespace', {
        entry: 'shell',
        command:
          'test "$(ls -d /proc/[0-9]* | wc -l)" -lt 8 && test ! -d /proc/1/root/var/lib/allrice/host-private',
      })
    ).code,
    0,
  );
  assert.equal(
    (
      await run(left, 'private-temp-positive', {
        entry: 'shell',
        command: 'printf temporary > /tmp/a-only',
      })
    ).code,
    0,
  );
  assert.equal(
    (
      await run(right, 'private-temp-inaccessible', {
        entry: 'shell',
        command: 'test ! -e /tmp/a-only',
      })
    ).code,
    0,
  );

  // A root-added alias is rejected before dispatch, including for a read path.
  const aliasDir = home(a) + '/aliased';
  execFileSync('/usr/bin/mkdir', [aliasDir]);
  execFileSync('/usr/bin/mount', ['--bind', paths.private, aliasDir]);
  try {
    await expectDenied(
      'nested-mount-alias',
      () =>
        left.start(
          {
            entry: 'native-file',
            ...pathFromOwn('aliased/dsh/journal'),
          },
          signal(),
        ),
      /unexpected mount/,
    );
  } finally {
    execFileSync('/usr/bin/umount', [aliasDir]);
  }

  const ongoing = await left.start(
    {
      entry: 'shell',
      command: 'printf ready; sleep 60; printf invalid > after-revocation',
    },
    signal(),
  );
  await new Promise((resolve) => ongoing.stdout.once('data', resolve));
  publicationA.abort();
  const exit = await ongoing.done;
  assert.notEqual(exit.code, 0);
  report.observations.push({ label: 'inflight-revocation-joined', ...exit });
  await expectDenied(
    'revoked-grant',
    () =>
      left.start(
        {
          entry: 'native-file',
          view: 'shared',
          path: 'sibling.txt',
        },
        signal(),
      ),
    /abort/iu,
  );
  assert.equal(
    (
      await run(right, 'sibling-survives-revocation', {
        entry: 'native-file',
        view: 'shared',
        path: 'sibling.txt',
      })
    ).stdout,
    'AUTHORIZED-A',
  );
  assert.equal(readFileSync(home(a) + '/own.txt', 'utf8'), 'workspace-ok');
  assert.equal(readFileSync(home(b) + '/own.txt', 'utf8'), 'workspace-ok');
  assert.equal(JSON.stringify(report).includes(redactedMarker), false);
  report.ok = true;
} catch (error) {
  report.error = error.stack;
  process.exitCode = 1;
} finally {
  const release = await Promise.allSettled([left?.close(), right?.close()]);
  report.closed = release.every(({ status }) => status === 'fulfilled');
  if (!report.closed) process.exitCode = 1;
  console.log(JSON.stringify(report));
}
