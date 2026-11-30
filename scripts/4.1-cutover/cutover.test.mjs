import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const directory = fileURLToPath(new URL('.', import.meta.url));

it.skipIf(process.platform === 'win32')(
  'rehearses both dispositions and every interrupted cutover without any live services',
  () => {
    const output = execFileSync(
      'python3',
      ['-m', 'unittest', 'discover', '-s', directory, '-v'],
      {
        cwd: directory,
        env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      },
    );
    expect(output).toBe('');
  },
  35_000,
);
