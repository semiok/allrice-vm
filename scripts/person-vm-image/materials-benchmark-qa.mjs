import assert from 'node:assert/strict';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { hostEnvironment } from '../../packages/person-vm/dist/process.js';

// Like employee-profile.mjs, every command uses only the chosen QA environment.
export function benchmarkEnvironment(home) {
  assert.equal(realpathSync(home), home);
  const config = join(home, 'msb-config.json');
  assert.equal(realpathSync(config), config);
  const settings = JSON.parse(readFileSync(config, 'utf8'));
  assert.equal(settings.home, home);
  for (const key of [
    'cache',
    'sandboxes',
    'volumes',
    'snapshots',
    'logs',
    'secrets',
  ]) {
    const path = join(home, key);
    assert.equal(settings.paths[key], path);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat) assert(stat.isDirectory(), path);
  }
  return { ...hostEnvironment(home), MSB_HOME: home, MSB_CONFIG_PATH: config };
}

export function benchmarkPlan(manifest, launch, allowSkip) {
  const selected = [];
  const skipped = [];
  const env = new Set(
    launch.readOnlyVolumes
      .filter((v) => v.role === 'env')
      .map((v) => v.artifactId),
  );
  const data = new Set(
    launch.readOnlyVolumes
      .filter((v) => v.role === 'data')
      .map((v) => v.guestMount),
  );
  const pending = manifest.vm.readOnlyVolumes.filter(
    (v) => v.status === 'pending',
  );
  for (const skill of manifest.skills) {
    const { envArtifactId, refdataMounts } = skill.requirements;
    const missing = refdataMounts.filter((mount) => !data.has(mount));
    if (!env.has(envArtifactId)) missing.push(envArtifactId);
    if (!missing.length) selected.push(skill);
    else {
      assert(
        allowSkip &&
          missing.every((id) =>
            pending.some((v) => v.artifactId === id || v.guestMount === id),
          ),
        skill.name + ' missing ' + missing.join(', '),
      );
      skipped.push(skill.name);
    }
  }
  return { selected, skipped };
}

// Record the random name before create, even if the CLI later loses its reply.
// A stop/rm failure must not mask the original failure or publish success.
export async function runBenchmarkVm(
  { name, imageRef, cli, save },
  createArgs,
  run,
) {
  let createdAt;
  const status = () => {
    const rows = JSON.parse(cli('list', '--format', 'json')).filter(
      (row) => row.name === name,
    );
    if (!rows.length) return 'absent';
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.equal(row.image, imageRef);
    assert(row.created_at && row.status && row.status !== 'absent');
    createdAt ??= row.created_at;
    assert.equal(row.created_at, createdAt, 'Benchmark VM identity changed');
    return row.status;
  };
  assert.equal(status(), 'absent');
  save('attempt.json', { name, imageRef });
  const failures = [];
  let result;
  try {
    cli('create', imageRef, '--name', name, ...createArgs);
    assert.equal(status(), 'Running');
    result = await run(createdAt);
  } catch (error) {
    failures.push(error);
  }
  const cleanupErrors = [];
  let state;
  const refresh = () => {
    state = 'unconfirmed';
    state = status();
  };
  try {
    refresh();
    if (state === 'Running') {
      try {
        cli('stop', name);
      } catch (error) {
        cleanupErrors.push(error);
      }
      refresh();
    }
    if (['Created', 'Stopped', 'Crashed'].includes(state)) {
      try {
        cli('rm', name);
      } catch (error) {
        cleanupErrors.push(error);
      }
      refresh();
    }
    assert.equal(state, 'absent', 'Benchmark VM cleanup incomplete: ' + name);
  } catch (error) {
    cleanupErrors.push(error);
  }
  try {
    save('cleanup.json', {
      name,
      imageRef,
      createdAt,
      state,
      primaryError: failures[0]?.message ?? null,
      cleanupErrors: cleanupErrors.map((error) => error.message),
    });
  } catch (error) {
    cleanupErrors.push(error);
  }
  if (failures.length || cleanupErrors.length)
    throw new AggregateError(
      [...failures, ...cleanupErrors],
      'Benchmark or cleanup failed: ' + name,
    );
  return result;
}
