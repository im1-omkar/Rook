import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  OpenAIProvider,
  type OpenAICompletionsClient,
  type OpenAIStreamChunk,
} from '../src/ai/openai-provider.ts';
import type { LLMProvider, StreamContext, StreamEvent } from '../src/ai/types.ts';
import {
  isObservabilityEnabled,
  ObservabilityLogger,
  type ObservabilityRecord,
} from '../src/observability/index.ts';
import { SessionManager } from '../src/session/index.ts';
import { createDefaultTools } from '../src/tools/index.ts';
import { RookTui, stripAnsi, type TerminalIO } from '../src/tui/index.ts';

class MockTerminalIO implements TerminalIO {
  columns = 90;
  rows = 24;
  isTTY = true;
  chunks: string[] = [];
  private inputListeners = new Set<(chunk: Buffer | string) => void>();
  private resizeListeners = new Set<() => void>();

  write(chunk: string): void {
    this.chunks.push(chunk);
  }
  setRawMode(): void {}
  resume(): void {}
  pause(): void {}
  onInput(listener: (chunk: Buffer | string) => void): () => void {
    this.inputListeners.add(listener);
    return () => this.inputListeners.delete(listener);
  }
  onResize(listener: () => void): () => void {
    this.resizeListeners.add(listener);
    return () => this.resizeListeners.delete(listener);
  }
  sendInput(text: string): void {
    for (const l of this.inputListeners) l(text);
  }
  plainOutput(): string {
    return stripAnsi(this.chunks.join(''));
  }
}

test('isObservabilityEnabled supports OBSERVABILITY, lowercase observability, and ROOK_OBSERVABILITY', () => {
  assert.equal(isObservabilityEnabled({}), false);
  assert.equal(isObservabilityEnabled({ OBSERVABILITY: 'false' }), false);
  assert.equal(isObservabilityEnabled({ OBSERVABILITY: 'true' }), true);
  assert.equal(isObservabilityEnabled({ observability: 'true' }), true);
  assert.equal(isObservabilityEnabled({ ROOK_OBSERVABILITY: '1' }), true);
});

test('ObservabilityLogger captures exact OpenAIProvider request body, raw chunks, and responses', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rook-obs-openai-'));
  try {
    const rawChunksFixture: OpenAIStreamChunk[] = [
      { choices: [{ delta: { reasoning_content: 'Checking...' } }] },
      { choices: [{ delta: { content: 'Exact hello!' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
      {
        choices: [],
        usage: { prompt_tokens: 15, completion_tokens: 4, total_tokens: 19 },
      },
    ];

    const client: OpenAICompletionsClient = {
      chat: {
        completions: {
          async create() {
            async function* gen(): AsyncIterable<OpenAIStreamChunk> {
              for (const chunk of rawChunksFixture) {
                yield chunk;
              }
            }
            return gen();
          },
        },
      },
    };

    const provider = new OpenAIProvider({ client, model: 'obs-model' });
    const tools = createDefaultTools();
    const logger = ObservabilityLogger.create({
      sessionId: 'sess-exact-1',
      cwd: tmpDir,
      model: 'obs-model',
      systemPrompt: 'System prompt text',
      instructions: [],
      memoryIndex: [],
      tools,
      observabilityDir: tmpDir,
    });

    const wrapped = logger.wrapProvider(provider);
    const events: StreamEvent[] = [];
    for await (const ev of wrapped.stream({
      systemPrompt: 'System prompt text',
      messages: [{ role: 'user', content: 'Say exact hello' }],
      tools: [{ name: 'read', description: 'read file', parameters: { type: 'object', properties: {} } }],
    })) {
      events.push(ev);
    }

    logger.logSessionEnd(0);

    const lines = (await fs.readFile(logger.getFilePath(), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as ObservabilityRecord);

    assert.equal(lines[0]!.type, 'session_start');
    const req = lines.find((r) => r.type === 'llm_request');
    const res = lines.find((r) => r.type === 'llm_response');
    assert.ok(req && req.type === 'llm_request');
    assert.ok(res && res.type === 'llm_response');

    assert.equal(req.systemPrompt, 'System prompt text');
    assert.equal(req.messages[0]!.content, 'Say exact hello');
    assert.equal(req.providerRequestBody?.model, 'obs-model');
    assert.ok(Array.isArray(req.providerRequestBody?.messages));
    assert.ok(Array.isArray(req.providerRequestBody?.tools));

    assert.equal(res.message?.content, 'Exact hello!');
    assert.equal(res.message?.reasoning, 'Checking...');
    assert.deepEqual(res.rawChunks, rawChunksFixture);
    assert.equal(lines[lines.length - 1]!.type, 'session_end');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('RookTui creates observability JSONL at session start and logs context, exact responses, tools, and /new', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rook-obs-tui-'));
  try {
    const obsDir = path.join(tmpDir, 'obs');
    await fs.writeFile(path.join(tmpDir, 'hello.txt'), 'world\n', 'utf8');

    let turn = 0;
    const provider: LLMProvider = {
      name: 'mock-obs-tui',
      model: 'mock-model',
      async *stream(_ctx: StreamContext): AsyncIterable<StreamEvent> {
        turn++;
        yield { type: 'start' };
        if (turn === 1) {
          yield {
            type: 'tool_call_start',
            index: 0,
            id: 'tc_read_1',
            name: 'read',
          };
          yield {
            type: 'done',
            message: {
              role: 'assistant',
              content: '',
              toolCalls: [
                {
                  id: 'tc_read_1',
                  name: 'read',
                  arguments: { path: 'hello.txt' },
                  rawArguments: '{"path":"hello.txt"}',
                },
              ],
              stopReason: 'tool_use',
              usage: { inputTokens: 30, outputTokens: 10, cachedTokens: 0, totalTokens: 40 },
            },
          };
          return;
        }

        yield { type: 'text_delta', delta: 'Read world successfully.' };
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: 'Read world successfully.',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 55, outputTokens: 8, cachedTokens: 20, totalTokens: 63 },
          },
        };
      },
    };

    const io = new MockTerminalIO();
    const session1 = SessionManager.create({
      cwd: tmpDir,
      model: 'mock-model',
      sessionsDir: path.join(tmpDir, 'sessions'),
    });

    const tui = new RookTui({
      provider,
      tools: createDefaultTools(),
      cwd: tmpDir,
      systemPrompt: 'Base system.',
      maxTurns: 5,
      terminal: io,
      registerProcessSignals: false,
      session: session1,
      sessionsDir: path.join(tmpDir, 'sessions'),
      observability: true,
      observabilityDir: obsDir,
    });

    const exitPromise = tui.start();

    // Immediately after start(), corresponding observability JSONL file must already exist with session_start!
    const obsLogger1 = tui.getObservabilityLogger();
    assert.ok(obsLogger1);
    const obsFile1 = obsLogger1.getFilePath();
    assert.ok(obsFile1.includes(session1.getSessionId()));
    const startRecords = (await fs.readFile(obsFile1, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as ObservabilityRecord);
    assert.equal(startRecords.length, 1);
    assert.equal(startRecords[0]!.type, 'session_start');
    assert.match(io.plainOutput(), /observe/);

    // Run a tool-calling turn
    io.sendInput('Read hello.txt\r');
    const deadline = Date.now() + 2000;
    while (!io.plainOutput().includes('Read world successfully.') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const runRecords = (await fs.readFile(obsFile1, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as ObservabilityRecord);

    const llmReqs = runRecords.filter(
      (r): r is Extract<ObservabilityRecord, { type: 'llm_request' }> => r.type === 'llm_request',
    );
    const llmRess = runRecords.filter(
      (r): r is Extract<ObservabilityRecord, { type: 'llm_response' }> => r.type === 'llm_response',
    );
    const toolStarts = runRecords.filter(
      (r): r is Extract<ObservabilityRecord, { type: 'tool_call_start' }> =>
        r.type === 'tool_call_start',
    );
    const toolEnds = runRecords.filter(
      (r): r is Extract<ObservabilityRecord, { type: 'tool_call_end' }> =>
        r.type === 'tool_call_end',
    );

    assert.equal(llmReqs.length, 2);
    assert.equal(llmRess.length, 2);
    assert.equal(toolStarts.length, 1);
    assert.equal(toolEnds.length, 1);
    assert.equal(toolStarts[0]!.toolName, 'read');
    assert.deepEqual(toolStarts[0]!.arguments, { path: 'hello.txt' });
    assert.equal(toolStarts[0]!.rawArguments, '{"path":"hello.txt"}');
    assert.match(toolEnds[0]!.output, /world/);
    assert.equal(toolEnds[0]!.isError, false);

    // Second LLM request includes the assistant tool call and tool result in context
    assert.equal(llmReqs[1]!.messages.some((m) => m.role === 'tool' && m.content.includes('world')), true);
    assert.equal(llmRess[1]!.message?.content, 'Read world successfully.');

    // /new creates a second corresponding observability JSONL file for the new session
    io.sendInput('/new\r');
    await new Promise((r) => setTimeout(r, 20));
    const obsLogger2 = tui.getObservabilityLogger();
    assert.ok(obsLogger2);
    assert.notEqual(obsLogger2.getFilePath(), obsFile1);
    const obs2Content = await fs.readFile(obsLogger2.getFilePath(), 'utf8');
    assert.match(obs2Content, /"type":"session_start"/);

    io.sendInput('/exit\r');
    const code = await exitPromise;
    assert.equal(code, 0);

    const obs2EndContent = await fs.readFile(obsLogger2.getFilePath(), 'utf8');
    assert.match(obs2EndContent, /"type":"session_end"/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('CLI respects observability = true in .env and writes session observability JSONL', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rook-obs-cli-'));
  const obsDir = path.join(tmpDir, 'obs-out');
  await fs.writeFile(path.join(tmpDir, '.env'), 'observability = true\n', 'utf8');

  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      `data: ${JSON.stringify({
        choices: [{ delta: { content: 'CLI observed!' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };

  try {
    const exitCode = await new Promise<number | null>((resolve) => {
      const child = spawn(
        process.execPath,
        [
          path.resolve('src/cli/index.ts'),
          '--base-url',
          `http://127.0.0.1:${addr.port}/v1`,
          '--model',
          'cli-obs-model',
          '--cwd',
          tmpDir,
          '--no-session',
          '-p',
          'Ping',
        ],
        {
          env: {
            ...process.env,
            OPENAI_API_KEY: 'test-key',
            ROOK_OBSERVABILITY_DIR: obsDir,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      child.once('close', resolve);
    });

    assert.equal(exitCode, 0);

    const subdirs = await fs.readdir(obsDir);
    assert.equal(subdirs.length, 1);
    const files = await fs.readdir(path.join(obsDir, subdirs[0]!));
    assert.equal(files.length, 1);

    const records = (await fs.readFile(path.join(obsDir, subdirs[0]!, files[0]!), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as ObservabilityRecord);

    assert.ok(records.some((r) => r.type === 'session_start'));
    assert.ok(records.some((r) => r.type === 'llm_request' && r.providerRequestBody?.model === 'cli-obs-model'));
    assert.ok(records.some((r) => r.type === 'llm_response' && r.message?.content === 'CLI observed!' && (r.rawChunks?.length ?? 0) > 0));
    assert.ok(records.some((r) => r.type === 'session_end' && r.exitCode === 0));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
