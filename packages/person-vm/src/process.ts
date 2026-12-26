import { spawn } from 'node:child_process';
import { PersonVmError } from './contract.ts';

export type CommandWorkDisk = Readonly<{
  hostPath: string;
  device: string;
  inode: string;
}>;

export type Command = {
  executable: string;
  args: readonly string[];
  env: Record<string, string>;
  input?: Uint8Array;
  workDisk?: CommandWorkDisk;
  /** Additional exit codes that the executable defines as success. */
  additionalSuccessExitCodes?: readonly number[];
  /** Native job wait prints a confirmed guest exit before exiting nonzero.
   * Only that protocol consumer may opt in and must validate its JSON result. */
  readNonzeroExit?: boolean;
  signal: AbortSignal;
};
export type CommandRunner = (command: Command) => Promise<string>;

/** No shell, inherited secrets, detached child, raw stderr, or unjoined abort. */
export const runCommand: CommandRunner = async (command) => {
  command.signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command.executable, [...command.args], {
      // Next augments ProcessEnv with a required NODE_ENV; a child allowlist
      // need not contain it. Preserve this exact dictionary without inheritance.
      env: command.env as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    let interrupted = false;
    const kill = () => {
      const previouslyFailed = failed;
      failed = true;
      return child.kill('SIGKILL') && !previouslyFailed;
    };
    const abort = () => {
      interrupted ||= kill();
    };
    command.signal.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (data: Buffer) => {
      size += data.length;
      if (size > 4 * 1024 * 1024) kill();
      else chunks.push(data);
    });
    child.stderr.resume();
    child.stdin.on('error', () => {
      failed = true;
    });
    child.on('error', () => {
      failed = true;
    });
    child.on('close', (code, termination) => {
      command.signal.removeEventListener('abort', abort);
      if (
        failed ||
        code === null ||
        (code !== 0 &&
          !command.additionalSuccessExitCodes?.includes(code) &&
          !command.readNonzeroExit) ||
        command.signal.aborted
      ) {
        reject(
          new PersonVmError(
            'PROVIDER_FAILED',
            interrupted && termination === 'SIGKILL'
              ? { cause: command.signal.reason }
              : undefined,
          ),
        );
      } else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    child.stdin.end(command.input);
    if (command.signal.aborted) abort();
  });
};

export function hostEnvironment(home: string): Record<string, string> {
  return { HOME: home, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
}
