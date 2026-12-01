import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyServiceBuildIdentity } from '../../packages/database/dist/service-build-identity.js';
import { assertReadonlyGuestMounts } from '../../packages/person-vm/dist/readonly-artifact.js';

try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  if (input.report) {
    assertReadonlyGuestMounts(input.report, input.mounts);
    process.stdout.write(JSON.stringify({ verified: true }));
  } else {
    const build = await verifyServiceBuildIdentity({
      entrypoint: join(input.releaseRoot, 'apps/worker/dist/index.js'),
      service: 'worker',
      mode: 'production',
      claimedSha: input.sourceSha,
    });
    if (!build) throw Error('UNVERIFIED_WORKER_RELEASE');
    process.stdout.write(
      JSON.stringify({
        sourceSha: build.sourceSha,
        sourceTree: build.sourceTree,
        manifestDigest: build.manifestDigest,
      }),
    );
  }
} catch {
  process.exitCode = 1;
}
