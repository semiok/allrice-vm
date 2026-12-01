/* global AbortController, AbortSignal */
/* Run only inside a disposable native Linux Guest mounted with synthetic work
 * data and the pinned, read-only DSH artifact. No network or real model calls. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  lchownSync,
  linkSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import process from 'node:process';
import { createLinuxEmployeeIsolation } from './linux-employee-isolation.js';
import {
  LINUX_EMPLOYEE_GUEST as paths,
  linuxAccountWorkspaceUid,
  provisionLinuxEmployeeLayout,
} from './linux-employee-layout.js';

assert.equal(process.platform, 'linux');
assert.equal(process.getuid(), 0);
const [runtimeDigest, bwrapSha256] = process.argv.slice(2);
const seal = { runtimeDigest, bwrapSha256 };
const a = {
  employeeId: 'test-a',
  uid: linuxAccountWorkspaceUid,
  previousAccountUid: 200_001,
};
const b = {
  employeeId: 'test-b',
  uid: linuxAccountWorkspaceUid,
  previousAccountUid: 200_002,
};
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
      peerEmployeeIds: [a.employeeId, b.employeeId],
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
  async function collect(stream) {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  }
  execution.stdin.end(stdin);
  const [exit, stdout, stderr] = await Promise.all([
    execution.done,
    collect(execution.stdout),
    collect(execution.stderr),
  ]);
  report.observations.push({ label, ...exit, stdout, stderr });
  return { ...exit, stdout };
}

const pathFromOwn = (suffix) => ({ view: 'workspace', path: suffix });
const redactedMarker = 'SYNTHETIC-ONLY-ROOT-MARKER';
let left, right;
try {
  await provisionLinuxEmployeeLayout({
    employeeId: b.employeeId,
    uid: b.previousAccountUid,
  });
  const retained = home(b) + '/retained.txt';
  writeFileSync(retained, 'retained-private-mode', { mode: 0o600 });
  lchownSync(retained, b.previousAccountUid, b.previousAccountUid);

  await provisionLinuxEmployeeLayout(a);
  await provisionLinuxEmployeeLayout(b);
  assert.equal(statSync(retained).uid, b.uid);
  assert.equal(statSync(retained).mode & 0o777, 0o600);
  assert.equal(readFileSync(retained, 'utf8'), 'retained-private-mode');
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
      /workspace hard link is unsupported/,
    );
  } finally {
    await unsafeSameUid.close();
    unlinkSync(ownForeignLink);
    unlinkSync(aExternal);
  }
  const invalidUtf8 = Buffer.concat([
    Buffer.from(home(a) + '/'),
    Buffer.from([255]),
  ]);
  const replacement = home(a) + '/\ufffd';
  writeFileSync(replacement, 'own UTF-8 file');
  lchownSync(replacement, a.uid, a.uid);
  writeFileSync(aExternal, 'INACCESSIBLE');
  lchownSync(aExternal, a.uid, a.uid);
  linkSync(aExternal, invalidUtf8);
  const unsafeFilename = owner(a, revokeA, 'AUTHORIZED-B');
  try {
    await expectDenied(
      'raw-filename-hardlink',
      () =>
        unsafeFilename.start(
          {
            entry: 'shell',
            command: 'true',
          },
          signal(),
        ),
      /workspace hard link is unsupported/,
    );
  } finally {
    await unsafeFilename.close();
    unlinkSync(invalidUtf8);
    unlinkSync(aExternal);
  }

  const publicationA = new AbortController();
  left = owner(a, revokeA, 'AUTHORIZED-B', publicationA);
  right = owner(b, revokeB, 'AUTHORIZED-A');

  const peers = [
    ['A', left, b, 'AUTHORIZED-B'],
    ['B', right, a, 'AUTHORIZED-A'],
  ];
  for (const [tag, opener] of peers) {
    assert.equal(
      (
        await run(opener, tag + '-own-write', {
          entry: 'shell',
          command: 'printf workspace-ok > own.txt',
        })
      ).code,
      0,
    );
  }

  for (const [tag, opener, sibling, expected] of peers) {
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
    const target = home(sibling) + '/own.txt';
    const read = await run(opener, tag + '-peer-file-view', {
      entry: 'native-file',
      view: 'account-employees',
      path: sibling.employeeId + '/own.txt',
    });
    assert.equal(read.code, 0);
    assert.equal(read.stdout, 'workspace-ok');
    const shell = await run(opener, tag + '-peer-files-readonly', {
      entry: 'shell',
      command:
        'ls ' +
        home(sibling) +
        ' && cat ' +
        target +
        ' && ' +
        '! (printf bad > ' +
        target +
        ') && ' +
        '! rm ' +
        target +
        ' && ! mv ' +
        target +
        ' ' +
        target +
        '.moved && ' +
        '! chmod 777 ' +
        target,
    });
    assert.equal(shell.code, 0);
    assert.match(shell.stdout, /workspace-ok/);
    const pty = await run(
      opener,
      tag + '-peer-pty-readonly',
      { entry: 'pty' },
      'cat ' +
        target +
        ' || exit 1\n' +
        'echo own-terminal > terminal.txt || exit 2\n' +
        'rm ' +
        target +
        ' && exit 3\n' +
        'exit 0\n',
    );
    assert.equal(pty.code, 0);
    assert.match(pty.stdout, /workspace-ok/);
    assert.equal(readFileSync(target, 'utf8'), 'workspace-ok');
    assert.equal(
      (
        await run(opener, tag + '-private-roots-absent', {
          entry: 'shell',
          command:
            'test ! -e ' +
            paths.private +
            ' && test ! -e ' +
            paths.privateBacking,
        })
      ).code,
      0,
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

  assert.notEqual(
    (
      await run(left, 'hardlink-creation-denied', {
        entry: 'shell',
        command: 'ln own.txt linked.txt',
      })
    ).code,
    0,
  );

  assert.notEqual(
    (
      await run(left, 'persistent-fifo-creation-denied', {
        entry: 'shell',
        command: 'mkfifo private.pipe',
      })
    ).code,
    0,
  );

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
    execFileSync('/usr/bin/rmdir', [aliasDir]);
  }

  assert.equal(
    (
      await run(left, 'prepare-owner-mode-000', {
        entry: 'shell',
        command:
          'mkdir mode000 && printf private > mode000/locked && chmod 000 mode000',
      })
    ).code,
    0,
  );
  const deep = Array(96).fill('d').join('/');
  assert.equal(
    (
      await run(left, 'prepare-deep-audit-tree', {
        entry: 'shell',
        command: 'mkdir -p ' + deep + ' && printf deep > ' + deep + '/record',
      })
    ).code,
    0,
  );
  const audited = owner(a, revokeA, 'AUTHORIZED-B');
  try {
    assert.equal(
      (
        await run(audited, 'deep-tree-reopens-after-audit', {
          entry: 'native-file',
          ...pathFromOwn(deep + '/record'),
        })
      ).stdout,
      'deep',
    );
    assert.notEqual(
      (
        await run(audited, 'audit-does-not-alter-owner-mode', {
          entry: 'native-file',
          ...pathFromOwn('mode000/locked'),
        })
      ).code,
      0,
    );
  } finally {
    await audited.close();
  }

  const original = '/work/test-a-original';
  renameSync(home(a), original);
  execFileSync('/usr/bin/install', [
    '-d',
    '-m',
    '700',
    '-o',
    String(a.uid),
    '-g',
    String(a.uid),
    home(a),
  ]);
  try {
    await expectDenied(
      'changed-workspace-root',
      () =>
        left.start(
          {
            entry: 'native-file',
            ...pathFromOwn('own.txt'),
          },
          signal(),
        ),
      /workspace root changed/,
    );
  } finally {
    execFileSync('/usr/bin/rmdir', [home(a)]);
    renameSync(original, home(a));
  }

  const terminal = await left.start({ entry: 'pty' }, signal());
  assert.equal(typeof terminal.resize, 'function');
  await Promise.all([terminal.resize(30, 100), terminal.resize(41, 113)]);
  terminal.stdin.end('stty size\nexit\n');
  let terminalOutput = '';
  for await (const chunk of terminal.stdout) terminalOutput += chunk;
  assert.equal((await terminal.done).code, 0);
  assert.match(terminalOutput, /\r?\n41 113\r?\n/);
  report.observations.push({
    label: 'confined-pty-resize',
    rows: 41,
    columns: 113,
  });

  const localSocket = await run(left, 'persistent-workspace-ipc-denied', {
    entry: 'shell',
    command:
      'node -e ' +
      JSON.stringify(
        "require('node:net').createServer().listen('scope.sock').on('error', e => { console.error(e.code); process.exitCode = e.code === 'EPERM' ? 23 : 24; })",
      ),
  });
  assert.equal(localSocket.code, 23);
  assert.throws(() => readFileSync(home(a) + '/scope.sock'), {
    code: 'ENOENT',
  });

  const ongoing = await left.start(
    {
      entry: 'shell',
      command:
        'printf private > /tmp/live-only; printf ready; sleep 60; printf invalid > after-revocation',
    },
    signal(),
  );
  const output = ongoing.stdout[Symbol.asyncIterator]();
  assert.equal((await output.next()).value.toString(), 'ready');
  const namespacePids = readdirSync('/proc').filter((entry) => {
    if (!/^\d+$/.test(entry)) return false;
    try {
      const status = readFileSync('/proc/' + entry + '/status', 'utf8');
      return (
        new RegExp('^Uid:\\s+' + a.uid + '\\s', 'm').test(status) &&
        /^NSpid:\s+\d+\s+1$/m.test(status)
      );
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return false;
      throw error;
    }
  });
  assert.equal(namespacePids.length, 1);
  const pinnedPid = openSync('/proc/' + namespacePids[0], 'r');
  try {
    assert.equal(
      (
        await run(right, 'concurrent-temp-isolation', {
          entry: 'shell',
          command: 'test ! -e /tmp/live-only',
        })
      ).code,
      0,
    );
    publicationA.abort();
    const exit = await ongoing.done;
    assert.notEqual(exit.code, 0);
    assert.equal(exit.revoked, true);
    await assert.rejects(() => output.next(), { name: 'AbortError' });
    let namespaceExited;
    try {
      namespaceExited = /^State:\s+[ZX]\s/m.test(
        readFileSync('/proc/self/fd/' + pinnedPid + '/status', 'utf8'),
      );
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
      namespaceExited = true;
    }
    assert.equal(namespaceExited, true);
    report.observations.push({
      label: 'inflight-revocation-joined',
      namespaceExited,
      ...exit,
    });
    assert.throws(() => readFileSync(home(a) + '/after-revocation'), {
      code: 'ENOENT',
    });
  } finally {
    closeSync(pinnedPid);
  }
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
