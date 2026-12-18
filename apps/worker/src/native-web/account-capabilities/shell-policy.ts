import type { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import type * as LinuxAccount from '@allrice/person-vm/linux-account-guest';
import type {
  ShellExecution,
  ShellExecRequest,
  ShellExecSpec,
  ShellRunResult,
} from '@deepseek-ai/dsh-shell';
import type { HarnessError } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-repeat-tool-reminder';
import type {} from '@deepseek-ai/dsh-goal';
import type {} from '@deepseek-ai/dsh-subagent';
import { accountEmployeeToolUnavailable as unavailable } from './native-proof.js';
import { type CordisPlugin, type ShellExecutorClass } from './registry.js';

import type { AccountEmployeeWriteObservation } from './schedule-policy.js';

type AccountGuest = ReturnType<typeof LinuxAccount.createLinuxAccountGuest>;
export type ShellAuthority = {
  binding: DEntryEmployeeSessionBinding;
  signal: AbortSignal;
};

function outputTail(limit: number) {
  let end = 0;
  let tail = Buffer.alloc(0);
  return {
    async read(stream: AsyncIterable<Buffer>) {
      for await (const chunk of stream) {
        end += chunk.byteLength;
        // Don't retain the backing buffer of an unbounded input chunk.
        tail =
          chunk.byteLength >= limit
            ? Buffer.from(chunk.subarray(chunk.byteLength - limit))
            : Buffer.concat([
                tail.subarray(
                  Math.max(0, tail.length + chunk.byteLength - limit),
                ),
                chunk,
              ]);
      }
    },
    readFrom(offset: number) {
      const base = end - tail.length;
      return {
        text: tail.subarray(Math.max(0, offset - base)).toString('utf8'),
        nextOffset: end,
        lossy: offset < base,
      };
    },
  };
}

const maximumOutputBytes = 48 * 1024;
const maximumForegroundMs = 60_000;
const shellWorkdirError = (InputError: typeof HarnessError) =>
  new InputError(
    'workdir must resolve within the current employee workspace, for example ".". Omit it to use the current directory.',
    'TOOL_INPUT_INVALID',
  );

export function normalizeShellWorkdir(
  cwd: string,
  input: unknown,
  InputError: typeof HarnessError,
) {
  if (typeof input !== 'string' || input.includes('\0'))
    throw shellWorkdirError(InputError);
  const parts = input.split('/').filter((part) => part && part !== '.');
  if (posix.isAbsolute(input)) {
    const root = cwd.split('/').filter(Boolean);
    if (!root.every((part, index) => parts[index] === part))
      throw shellWorkdirError(InputError);
    parts.splice(0, root.length);
  }
  const relative: string[] = [];
  for (const part of parts) {
    if (part === '..') {
      if (!relative.length) throw shellWorkdirError(InputError);
      relative.pop();
    } else relative.push(part);
  }
  return relative.join('/') || '.';
}

function quoteShellPath(path: string) {
  return "'" + path.replaceAll("'", "'\\''") + "'";
}
export function assertShellTimeout(
  timeoutMs: unknown,
  InputError: typeof HarnessError,
) {
  if (
    typeof timeoutMs !== 'number' ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  )
    throw new InputError(
      'timeoutMs must be a positive number in milliseconds. Omit it to use the default.',
      'TOOL_INPUT_INVALID',
    );
}
export function assertSupportedShellFields(
  fields: readonly string[],
  InputError: typeof HarnessError,
) {
  if (fields.length)
    throw new InputError(
      `This host does not support the following command fields: ${fields.join(', ')}. Remove them.`,
      'TOOL_INPUT_UNSUPPORTED',
    );
}

/** Live rc.2 ShellExecutor. Every spec is minted for one native ToolRuntime
 * dispatch. Only the A2 broker can start a command. */
export function createAccountShellExecutor(
  ShellExecutorBase: ShellExecutorClass,
  current: AsyncLocalStorage<ShellAuthority>,
  linux: Pick<AccountGuest, 'run'>,
  InputError: typeof HarnessError,
  writes?: AccountEmployeeWriteObservation,
): CordisPlugin {
  const resolved = new WeakMap<ShellExecSpec, ShellAuthority>();
  return class AccountShell extends ShellExecutorBase {
    override get sandboxMode() {
      return 'workspace-write' as const;
    }

    resolve(request: ShellExecRequest): ShellExecSpec {
      const owner = current.getStore();
      if (!owner) throw Error(unavailable);
      owner.signal.throwIfAborted();
      const mode = request.sandboxPolicy?.mode;
      if (mode === 'workspace-write' && !writes) throw Error(unavailable);
      if (mode !== 'workspace-write' && mode !== 'read-only')
        throw new InputError(
          'sandboxPolicy.mode: this host supports workspace-write and read-only.',
          'TOOL_INPUT_UNSUPPORTED',
        );
      const timeoutMs = request.timeoutMs ?? maximumForegroundMs;
      assertShellTimeout(timeoutMs, InputError);
      if (request.onExpiry !== undefined && request.onExpiry !== 'kill')
        throw new InputError(
          'onExpiry: this host only supports "kill". Omit onExpiry to use that policy.',
          'TOOL_INPUT_UNSUPPORTED',
        );
      assertSupportedShellFields(
        (['env', 'stdin'] as const).filter(
          (field) => request[field] !== undefined,
        ),
        InputError,
      );
      const { cwd } = owner.binding;
      const workdir = posix.resolve(
        cwd,
        normalizeShellWorkdir(cwd, request.workdir ?? cwd, InputError),
      );
      const requestedOutput = request.stdoutMaxBytes ?? maximumOutputBytes;
      if (
        !Number.isSafeInteger(requestedOutput) ||
        requestedOutput <= 0 ||
        requestedOutput > maximumOutputBytes
      )
        throw new InputError(
          `stdoutMaxBytes must be an integer from 1 to ${maximumOutputBytes}. Omit it to use the default.`,
          'TOOL_INPUT_INVALID',
        );
      const spec = Object.freeze({
        command: request.command,
        workdir,
        timeoutMs: Math.min(timeoutMs, maximumForegroundMs),
        onExpiry: 'kill' as const,
        stdoutMaxBytes: requestedOutput,
        signal: request.signal,
        sandboxPolicy: request.sandboxPolicy,
      });
      resolved.set(spec, owner);
      return spec;
    }

    async execute(spec: ShellExecSpec): Promise<ShellExecution> {
      const owner = current.getStore();
      if (!owner || resolved.get(spec) !== owner) throw Error(unavailable);
      resolved.delete(spec);
      const stop = new AbortController();
      const deadline = new AbortController();
      const timedOut = Error('D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_TIMEOUT');
      const signal = AbortSignal.any([
        owner.signal,
        stop.signal,
        deadline.signal,
        ...(spec.signal ? [spec.signal] : []),
      ]);
      signal.throwIfAborted();
      const mode = spec.sandboxPolicy!.mode;
      if (mode === 'workspace-write' && !writes) throw Error(unavailable);
      const operationId = mode === 'workspace-write' ? randomUUID() : undefined;
      const timer = setTimeout(() => deadline.abort(timedOut), spec.timeoutMs);
      const stdout = outputTail(spec.stdoutMaxBytes);
      const stderr = outputTail(maximumOutputBytes);
      const sandbox = { mode, denied: false };
      let exitCode: ShellExecution['exitCode'] = null;
      let exitSignal: ShellExecution['signal'] = null;
      let status: ShellExecution['status'] = 'running';
      const { cwd, nativeSessionId } = owner.binding;
      const finish = operationId
        ? () => writes!.finish(nativeSessionId, operationId)
        : undefined;
      let execution;
      try {
        // Resolve symlinks in the A2 namespace and run from that same open
        // directory. Checking a path in a separate process would leave a race.
        const command =
          spec.workdir === cwd
            ? spec.command
            : `cd -P -- ${quoteShellPath(spec.workdir)} || exit $?\n` +
              `case "$PWD" in ${quoteShellPath(cwd)}|${quoteShellPath(cwd)}/*) ;; *) printf '%s\\n' 'workdir is outside the employee workspace' >&2; exit 1;; esac\n` +
              spec.command;
        if (operationId) {
          let acknowledged = false;
          try {
            await writes!.register(nativeSessionId, operationId, signal);
            acknowledged = true;
            // A2 registration is the current write fence. Check withdrawal
            // after its acknowledgement, just before entering the executor.
            signal.throwIfAborted();
          } catch (error) {
            if (writes!.discard)
              await writes!.discard(nativeSessionId, operationId);
            else if (acknowledged) await finish?.();
            throw error;
          }
        }
        signal.throwIfAborted();
        execution = await linux.run(
          nativeSessionId,
          {
            entry: 'shell',
            command,
            readOnly: mode === 'read-only',
          },
          signal,
          finish,
        );
      } catch (error) {
        clearTimeout(timer);
        throw Error(unavailable, { cause: error });
      }
      const result = (async (): Promise<ShellRunResult> => {
        try {
          // A2 has written its startup byte before returning the execution.
          // Foreground Bash accepts no caller input, so send EOF before joining.
          execution.stdin.end();
          const [exit, out, err] = await Promise.allSettled([
            execution.done.then(async (receipt) => {
              // A positive A2 join includes namespace, stream and directory
              // cleanup. The operation still needs its receipt on caller abort.
              await finish?.();
              return receipt;
            }),
            stdout.read(execution.stdout),
            stderr.read(execution.stderr),
          ]);
          // A failure to join the actual namespace must never read as a valid
          // tool result, even when cancellation or timeout happened first.
          if (exit.status === 'rejected') throw exit.reason;
          if (!signal.aborted) {
            if (out.status === 'rejected') throw out.reason;
            if (err.status === 'rejected') throw err.reason;
          }
          ({ code: exitCode, signal: exitSignal } = exit.value);
          status =
            signal.aborted || exit.value.revoked || exitSignal
              ? 'killed'
              : 'completed';
          const output = (reader: typeof stdout) => {
            const data = reader.readFrom(0);
            return { text: data.text, truncated: data.lossy };
          };
          return {
            exitCode,
            signal: exitSignal,
            aborted: signal.aborted && signal.reason !== timedOut,
            timedOut: signal.aborted && signal.reason === timedOut,
            timeoutMs: spec.timeoutMs,
            stdout: output(stdout),
            stderr: output(stderr),
            sandbox,
          };
        } catch (error) {
          status = 'killed';
          throw Error(unavailable, { cause: error });
        } finally {
          clearTimeout(timer);
        }
      })();
      const done = result.then(
        () => {},
        () => {},
      );
      let stdoutOffset = 0;
      let stderrOffset = 0;
      return {
        get status() {
          return status;
        },
        get exitCode() {
          return exitCode;
        },
        get signal() {
          return exitSignal;
        },
        sandbox,
        observed: { stdout, stderr },
        readOutput() {
          const out = stdout.readFrom(stdoutOffset);
          const err = stderr.readFrom(stderrOffset);
          stdoutOffset = out.nextOffset;
          stderrOffset = err.nextOffset;
          return {
            delta: out.text + (err.text ? '\n[stderr]\n' + err.text : ''),
            lossy: out.lossy || err.lossy,
          };
        },
        kill() {
          if (status !== 'running' || signal.aborted) return false;
          stop.abort();
          return true;
        },
        done,
        result: () => result,
      };
    }
  };
}
