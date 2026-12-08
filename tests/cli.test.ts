import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

interface MockServer {
  baseURL: string;
  close(): Promise<void>;
}

async function startMockSSEServer(
  onRequest: (body: Record<string, unknown>, res: http.ServerResponse, req: http.IncomingMessage) => void,
): Promise<MockServer> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      onRequest(parsed, res, req);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  return {
    baseURL: `http://127.0.0.1:${addr.port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('CLI streams output, enforces max-turns cap, and exits cleanly on mid-stream SIGINT', async () => {
  let reqCount = 0;
  let streamHeldOpenRes: http.ServerResponse | undefined;

  const server = await startMockSSEServer((_body, res) => {
    reqCount++;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    // Stream first chunk and hold connection open until client aborts
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: 'Streaming partial output...' } }],
      })}\n\n`,
    );
    streamHeldOpenRes = res;
    res.on('close', () => {
      streamHeldOpenRes = undefined;
    });
  });

  try {
    const child = spawn(
      process.execPath,
      [
        path.resolve('src/cli/index.ts'),
        '--base-url',
        server.baseURL,
        '--model',
        'mock-model',
        '--max-turns',
        '3',
        'Say hello',
      ],
      {
        env: { ...process.env, OPENAI_API_KEY: 'test-key' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });

    // Wait until partial output is streamed to stdout
    const deadline = Date.now() + 3000;
    while (!stdout.includes('Streaming partial output...') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(stdout.includes('Streaming partial output...'), `stdout was: ${stdout}`);
    assert.equal(reqCount, 1);

    // Send SIGINT mid-stream
    child.kill('SIGINT');

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CLI hung after SIGINT mid-stream')), 3000);
      child.once('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    assert.equal(exitCode, 130);
    assert.match(stderr, /status=aborted/);
  } finally {
    streamHeldOpenRes?.end();
    await server.close();
  }
});

test('CLI exits cleanly on mid-bash SIGINT and kills child sleep process group', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rook-cli-bash-'));
  const pidFile = path.join(tmpDir, 'child.pid');

  const server = await startMockSSEServer((_body, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const args = JSON.stringify({
      command: `sleep 60 & echo $! > "${pidFile}"; wait`,
    });
    res.write(
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: 'call_bash_1', function: { name: 'bash', arguments: args } }],
            },
            finish_reason: 'tool_calls',
          },
        ],
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  try {
    const child = spawn(
      process.execPath,
      [
        path.resolve('src/cli/index.ts'),
        '--base-url',
        server.baseURL,
        '--model',
        'mock-model',
        '--cwd',
        tmpDir,
        'Run sleep',
      ],
      {
        env: { ...process.env, OPENAI_API_KEY: 'test-key' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stderr = '';
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });

    let sleepPid = 0;
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      try {
        const raw = (await fs.readFile(pidFile, 'utf8')).trim();
        const parsed = Number.parseInt(raw, 10);
        if (Number.isInteger(parsed) && parsed > 0) {
          sleepPid = parsed;
          break;
        }
      } catch {
        // Wait for bash to start sleep
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.ok(sleepPid > 0, `Expected child sleep PID to be written, stderr=${stderr}`);

    // Interrupt CLI mid-bash
    child.kill('SIGINT');

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CLI hung after SIGINT mid-bash')), 3000);
      child.once('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    assert.equal(exitCode, 130);
    assert.match(stderr, /status=aborted/);

    await new Promise((r) => setTimeout(r, 50));
    let psOut = '';
    try {
      psOut = execFileSync('ps', ['-o', 'pid=,comm=', '-p', String(sleepPid)], {
        encoding: 'utf8',
      }).trim();
    } catch {
      psOut = '';
    }
    assert.equal(psOut, '', `Expected zero orphan sleep processes, got: ${psOut}`);
  } finally {
    await server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('CLI enforces --max-turns safety cap', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rook-cli-turns-'));
  await fs.writeFile(path.join(tmpDir, 'note.txt'), 'hello\n', 'utf8');
  let turnsRequested = 0;

  const server = await startMockSSEServer((_body, res) => {
    turnsRequested++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: `call_${turnsRequested}`,
                  function: { name: 'read', arguments: '{"path":"note.txt"}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  try {
    const child = spawn(
      process.execPath,
      [
        path.resolve('src/cli/index.ts'),
        '--base-url',
        server.baseURL,
        '--model',
        'mock-model',
        '--max-turns',
        '2',
        '--cwd',
        tmpDir,
        'Loop forever',
      ],
      {
        env: { ...process.env, OPENAI_API_KEY: 'test-key' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stderr = '';
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
    });

    const exitCode = await new Promise<number | null>((resolve) => {
      child.once('close', (code) => resolve(code));
    });

    assert.equal(exitCode, 2);
    assert.equal(turnsRequested, 2);
    assert.match(stderr, /status=max_turns turns=2/);
  } finally {
    await server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
