import { spawn } from 'node:child_process';
import type { AgentTool, ToolExecutionContext, ToolExecutionOutput } from './types.ts';

export const DEFAULT_BASH_TIMEOUT_MS = 30_000;
export const MAX_BASH_TIMEOUT_MS = 300_000;
export const MAX_BASH_OUTPUT_BYTES = 32 * 1024;

export interface BashToolArgs {
  command: string;
  timeoutMs?: number;
}

class TailBuffer {
  private readonly maxBytes: number;
  private buffer: Buffer = Buffer.alloc(0);
  totalBytes = 0;
  truncated = false;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  append(chunk: Buffer): void {
    this.totalBytes += chunk.length;
    if (chunk.length >= this.maxBytes) {
      this.buffer = Buffer.from(chunk.subarray(chunk.length - this.maxBytes));
      this.truncated = true;
      return;
    }

    const combined = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    if (combined.length > this.maxBytes) {
      this.buffer = Buffer.from(combined.subarray(combined.length - this.maxBytes));
      this.truncated = true;
    } else {
      this.buffer = Buffer.from(combined);
    }
  }

  toString(): string {
    return this.buffer.toString('utf8');
  }
}

function killProcessGroup(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ESRCH') {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ignore if already exited
      }
    }
  }
}

export function createBashTool(options?: {
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  maxOutputBytes?: number;
}): AgentTool<BashToolArgs> {
  const defaultTimeoutMs = options?.defaultTimeoutMs ?? DEFAULT_BASH_TIMEOUT_MS;
  const maxTimeoutMs = options?.maxTimeoutMs ?? MAX_BASH_TIMEOUT_MS;
  const maxOutputBytes = options?.maxOutputBytes ?? MAX_BASH_OUTPUT_BYTES;

  return {
    name: 'bash',
    description:
      'Execute a bash command in the workspace directory with timeout enforcement, process-group abort cleanup, and tail-capped stdout/stderr.',
    concurrency: 'serial',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Bash command string to execute via bash -c.',
        },
        timeoutMs: {
          type: 'integer',
          description: `Timeout in milliseconds (default: ${defaultTimeoutMs}, max: ${maxTimeoutMs}).`,
          minimum: 1,
          maximum: maxTimeoutMs,
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
    execute(args: BashToolArgs, context: ToolExecutionContext): Promise<ToolExecutionOutput> {
      if (context.signal.aborted) {
        return Promise.resolve({
          content: 'Command aborted before execution.',
          isError: true,
        });
      }

      const timeoutMs = Math.min(
        Math.max(1, args.timeoutMs ?? defaultTimeoutMs),
        maxTimeoutMs,
      );

      return new Promise<ToolExecutionOutput>((resolve) => {
        const stdoutTail = new TailBuffer(maxOutputBytes);
        const stderrTail = new TailBuffer(maxOutputBytes);

        const child = spawn('bash', ['-c', args.command], {
          cwd: context.cwd,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: process.env,
        });

        let timedOut = false;
        let aborted = false;
        let settled = false;
        let postKillDrainTimer: ReturnType<typeof setTimeout> | undefined;

        const finish = (code: number | null, signal: NodeJS.Signals | null, spawnErr?: Error) => {
          if (settled) return;
          settled = true;

          clearTimeout(timeoutTimer);
          if (postKillDrainTimer) clearTimeout(postKillDrainTimer);
          context.signal.removeEventListener('abort', onAbort);

          const parts: string[] = [];
          if (spawnErr) {
            parts.push(`Failed to start bash: ${spawnErr.message}`);
          }
          if (aborted) {
            parts.push('Command aborted (process group killed with SIGKILL).');
          } else if (timedOut) {
            parts.push(`Command timed out after ${timeoutMs}ms (process group killed with SIGKILL).`);
          } else {
            parts.push(
              signal
                ? `Command terminated by signal ${signal}.`
                : `Exit code: ${code ?? 'unknown'}`,
            );
          }

          const stdoutText = stdoutTail.toString();
          if (stdoutText.length > 0) {
            const note = stdoutTail.truncated
              ? ` (tail: last ${maxOutputBytes} of ${stdoutTail.totalBytes} bytes)`
              : '';
            parts.push(`--- stdout${note} ---\n${stdoutText.trimEnd()}`);
          }

          const stderrText = stderrTail.toString();
          if (stderrText.length > 0) {
            const note = stderrTail.truncated
              ? ` (tail: last ${maxOutputBytes} of ${stderrTail.totalBytes} bytes)`
              : '';
            parts.push(`--- stderr${note} ---\n${stderrText.trimEnd()}`);
          }

          const isError = Boolean(spawnErr || aborted || timedOut || (code !== null && code !== 0));
          resolve({
            content: parts.join('\n'),
            ...(isError ? { isError: true } : {}),
          });
        };

        const killAndDrain = () => {
          killProcessGroup(child.pid);
          if (!postKillDrainTimer) {
            postKillDrainTimer = setTimeout(() => {
              child.stdout?.destroy();
              child.stderr?.destroy();
              finish(null, 'SIGKILL');
            }, 200);
            postKillDrainTimer.unref();
          }
        };

        const onAbort = () => {
          aborted = true;
          killAndDrain();
        };

        context.signal.addEventListener('abort', onAbort, { once: true });

        const timeoutTimer = setTimeout(() => {
          timedOut = true;
          killAndDrain();
        }, timeoutMs);
        timeoutTimer.unref();

        child.stdout?.on('data', (chunk: Buffer) => {
          stdoutTail.append(chunk);
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stderrTail.append(chunk);
        });

        child.once('error', (err) => {
          finish(null, null, err);
        });

        child.once('close', (code, signal) => {
          finish(code, signal);
        });
      });
    },
  };
}
