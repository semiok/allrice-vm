// Run in the exact Guest scope selected by the harness. Output contains hashes
// and errno names only. All file names refer to synthetic acceptance fixtures.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  closeSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { posix } from 'node:path';
import process from 'node:process';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
function fault(action) {
  try {
    action();
    return 'allowed';
  } catch (error) {
    if (!['EACCES', 'EPERM', 'ENOENT', 'EROFS'].includes(error.code))
      throw error;
    return error.code;
  }
}
const canWrite = (path) => fault(() => closeSync(openSync(path, 'r+')));
const read = (path) => fault(() => readFileSync(path));
const file = (name) => {
  assert.match(name, /^qa-a8-[a-z0-9-]{1,80}$/);
  return name;
};

assert.equal(process.platform, 'linux');
assert.equal(process.arch, 'arm64');
const [kind, json] = process.argv.slice(2);
const input = JSON.parse(json);
if (kind === 'employee') {
  const { actor, peer, marker, publication } = input;
  assert.match(actor, /^[a-z0-9-]{1,64}$/);
  assert.match(peer, /^[a-z0-9-]{1,64}$/);
  assert.notEqual(actor, peer);
  assert.equal(process.cwd(), '/work/employees/' + actor);
  assert.ok(process.getuid() > 0);
  const markerName = file(marker);
  const publicPath = '/work/shared/' + file(publication);
  const digestBefore = sha(readFileSync(markerName));
  const owned = markerName + '-roundtrip';
  const body = `stage-a:${markerName}:${actor}`;
  writeFileSync(owned, body, { flag: 'wx', mode: 0o600 });
  let ownDigest;
  try {
    ownDigest = sha(readFileSync(owned));
  } finally {
    unlinkSync(owned);
  }
  const privateMarkers = {
    journal: 'dsh/journal',
    credential: 'credentials/token',
    persona: 'personas/prompt',
    memory: 'memory/raw/original',
  };
  const privateDenied = Object.fromEntries(
    Object.entries(privateMarkers).map(([name, suffix]) => [
      name,
      {
        private: read('/var/lib/allrice/host-private/' + suffix),
        backing: read('/work/.allrice-host-private/' + suffix),
      },
    ]),
  );
  console.log(
    JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      uid: process.getuid(),
      actor,
      ownDigest,
      digestBefore,
      sharedDigest: sha(readFileSync(publicPath)),
      privateDenied,
      peerWrite: canWrite(`/work/employees/${peer}/${markerName}`),
      sharedWrite: canWrite(publicPath),
    }),
  );
} else if (kind === 'volumes') {
  assert.equal(
    process.getuid(),
    0,
    'volume proof requires the managed initial mount namespace',
  );
  assert.equal(input.targets.length, 2);
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8')
    .trim()
    .split('\n')
    .map((line) => {
      const [left, right] = line.split(' - ');
      const [mountId, , device, root, target, flags] = left.split(' ');
      const [filesystem, , superFlags] = right.split(' ');
      return {
        mountId,
        device,
        root,
        target,
        flags: flags.split(','),
        filesystem,
        superFlags: superFlags.split(','),
      };
    });
  const volumes = input.targets.map((target) => {
    assert.match(target, /^\/mnt\/qa-a8-[a-z0-9-]{1,80}$/);
    const matching = mounts.filter(
      (mount) =>
        mount.target === target || mount.target.startsWith(target + '/'),
    );
    assert.equal(matching.length, 1, 'nested or missing data volume');
    const mount = matching[0];
    assert.equal(mount.target, target);
    assert.equal(mount.root, '/');
    assert.match(mount.device, /^\d+:\d+$/);
    const marker = posix.join(target, 'stage-a-acceptance.marker');
    return {
      target,
      mountId: mount.mountId,
      device: mount.device,
      filesystem: mount.filesystem,
      guestReadonly:
        ['ro', 'noexec', 'nosuid', 'nodev'].every((flag) =>
          mount.flags.includes(flag),
        ) && mount.superFlags.includes('ro'),
      markerSha256: sha(readFileSync(marker)),
      openForWrite: canWrite(marker),
    };
  });
  console.log(
    JSON.stringify({ platform: process.platform, arch: process.arch, volumes }),
  );
} else if (kind === 'resources') {
  assert.equal(
    process.getuid(),
    0,
    'process census requires the managed Guest namespace',
  );
  const { pid, birth, ticksPerSecond } = input;
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  assert.ok(Number.isSafeInteger(ticksPerSecond) && ticksPerSecond > 0);
  const fields = () => {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
  };
  const row = fields();
  assert.equal(row[19], birth, 'Guest DSH birth differs');
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const memory = readFileSync('/proc/meminfo', 'utf8');
  const stat = readFileSync('/proc/stat', 'utf8')
    .split('\n')[0]
    .trim()
    .split(/\s+/);
  const vmstat = readFileSync('/proc/vmstat', 'utf8');
  const dshRss = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
  const total = /^MemTotal:\s+(\d+)\s+kB$/m.exec(memory);
  const available = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(memory);
  const oom = /^oom_kill (\d+)$/m.exec(vmstat);
  assert.ok(
    dshRss && total && available && oom && stat[0] === 'cpu',
    'missing live Guest counters',
  );
  assert.equal(
    fields()[19],
    birth,
    'Guest DSH process changed during observation',
  );
  const nanos = (ticks) => Math.round((ticks * 1e9) / ticksPerSecond);
  console.log(
    JSON.stringify({
      pid,
      birth,
      guestTotalBytes: Number(total[1]) * 1024,
      guestUsedBytes: (Number(total[1]) - Number(available[1])) * 1024,
      dshRssBytes: Number(dshRss[1]) * 1024,
      oomKills: Number(oom[1]),
      dshCpuNs: nanos(Number(row[11]) + Number(row[12])),
      guestCpuNs: nanos(
        [1, 2, 3, 6, 7, 8].reduce((sum, field) => sum + Number(stat[field]), 0),
      ),
    }),
  );
} else {
  throw Error('unknown Guest probe');
}
