import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createBashTool } from '../src/tools/bash.ts';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

test('bash tool spawns detached PGID and SIGKILLs child sleep processes on abort with zero orphans', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rook-bash-abort-'));
  const pidFile = path.join(tmpDir, 'sleep.pid');
  try {
    const bash = createBashTool();
    const controller = new AbortController();

    const runPromise = bash.execute(
      {
        command: `sleep 60 & echo $! > "${pidFile}"; wait`,
        timeoutMs: 15_000,
      },
      { cwd: tmpDir, signal: controller.signal, toolCallId: 'tc_bash_abort' },
    );

    // Wait until the child sleep process has written its PID and is live in ps
    let childPid = 0;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        const raw = (await fs.readFile(pidFile, 'utf8')).trim();
        const parsed = Number.parseInt(raw, 10);
        if (Number.isInteger(parsed) && parsed > 0 && isPidAlive(parsed)) {
          childPid = parsed;
          break;
        }
      } catch {
        // Not written yet
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.ok(childPid > 0, 'Expected child sleep PID to be spawned and alive');

    // Abort mid-run -> should SIGKILL the entire process group
    controller.abort();
    const result = await runPromise;

    assert.equal(result.isError, true);
    assert.match(result.content, /aborted/i);

    // Give kernel a brief moment to reap/remove PID and verify via ps that zero orphan remains
    await new Promise((r) => setTimeout(r, 50));
    let psOut = '';
    try {
      psOut = execFileSync('ps', ['-o', 'pid=,comm=', '-p', String(childPid)], {
        encoding: 'utf8',
      }).trim();
    } catch {
      psOut = '';
    }
    assert.equal(psOut, '', `Expected zero orphan processes for pid ${childPid}, got: ${psOut}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('bash tool enforces timeout and caps stdout/stderr tail', async () => {
  const bash = createBashTool({ maxOutputBytes: 256 });

  const tailRes = await bash.execute(
    {
      command: 'python3 -c "print(\'A\' * 1000 + \'TAIL_MARKER\')"',
    },
    { cwd: process.cwd(), signal: new AbortController().signal, toolCallId: 'tc_tail' },
  );
  assert.equal(tailRes.isError, undefined);
  assert.match(tailRes.content, /tail: last 256 of/);
  assert.match(tailRes.content, /TAIL_MARKER$/);

  const timeoutRes = await bash.execute(
    { command: 'sleep 5', timeoutMs: 80 },
    { cwd: process.cwd(), signal: new AbortController().signal, toolCallId: 'tc_timeout' },
  );
  assert.equal(timeoutRes.isError, true);
  assert.match(timeoutRes.content, /timed out/i);
});
