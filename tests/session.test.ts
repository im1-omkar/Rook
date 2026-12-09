import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { LLMProvider, Message, StreamContext, StreamEvent } from '../src/ai/types.ts';
import { runAgent } from '../src/agent/loop.ts';
import { parseCliArgs } from '../src/cli/index.ts';
import {
  compactSession,
  SessionManager,
  shouldAutoCompact,
  type SessionEntry,
} from '../src/session/index.ts';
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

test('SessionManager persists append-only JSONL tree entries with id/parentId and supports in-place branching', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rook-session-tree-'));
  try {
    const session = SessionManager.create({
      cwd: tmpDir,
      model: 'mock-model',
      sessionsDir: tmpDir,
    });

    const u1 = session.appendMessage({ role: 'user', content: 'Turn 1' });
    const a1 = session.appendMessage({
      role: 'assistant',
      content: 'Answer 1',
      toolCalls: [],
      stopReason: 'stop',
    });
    const u2 = session.appendMessage({ role: 'user', content: 'Turn 2 branch A' });
    const a2 = session.appendMessage({
      role: 'assistant',
      content: 'Answer 2 branch A',
      toolCalls: [],
      stopReason: 'stop',
    });

    assert.equal(u1.parentId, null);
    assert.equal(a1.parentId, u1.id);
    assert.equal(u2.parentId, a1.id);
    assert.equal(a2.parentId, u2.id);

    const filePath = session.getFilePath()!;
    const beforeBranchRaw = await fs.readFile(filePath, 'utf8');
    const beforeLines = beforeBranchRaw.trim().split('\n');
    assert.equal(beforeLines.length, 5); // header + 4 entries

    // Branch in-place from a1 (end of Turn 1)
    session.branch(a1.id);
    const u2b = session.appendMessage({ role: 'user', content: 'Turn 2 branch B' });
    const a2b = session.appendMessage({
      role: 'assistant',
      content: 'Answer 2 branch B',
      toolCalls: [],
      stopReason: 'stop',
    });

    assert.equal(u2b.parentId, a1.id);
    assert.equal(a2b.parentId, u2b.id);

    // Verify strictly append-only: earlier lines are byte-for-byte unchanged
    const afterBranchRaw = await fs.readFile(filePath, 'utf8');
    assert.ok(afterBranchRaw.startsWith(beforeBranchRaw));
    const afterLines = afterBranchRaw.trim().split('\n');
    assert.equal(afterLines.length, 7);

    // Re-open from disk and check both branches
    const reopened = SessionManager.open(filePath);
    assert.deepEqual(
      reopened.buildContext().messages.map((m) => m.content),
      ['Turn 1', 'Answer 1', 'Turn 2 branch B', 'Answer 2 branch B'],
    );

    reopened.branch(a2.id);
    assert.deepEqual(
      reopened.buildContext().messages.map((m) => m.content),
      ['Turn 1', 'Answer 1', 'Turn 2 branch A', 'Answer 2 branch A'],
    );

    // Tree structure reflects fork at Turn 1
    const tree = reopened.getTreeTurns();
    assert.equal(tree.length, 3);
    assert.equal(tree[0]!.depth, 0);
    assert.equal(tree[1]!.depth, 1);
    assert.equal(tree[2]!.depth, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('parseCliArgs and CLI --resume resume previous JSONL session across runs', async () => {
  const parsedBare = parseCliArgs(['--resume', '--model', 'm1']);
  assert.equal(parsedBare.resume, true);
  assert.equal(parsedBare.model, 'm1');

  const parsedWithId = parseCliArgs(['-r', 'abc123', '-p', 'next']);
  assert.equal(parsedWithId.resume, 'abc123');
  assert.equal(parsedWithId.print, true);
  assert.equal(parsedWithId.prompt, 'next');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rook-cli-resume-'));
  const sessionsDir = path.join(tmpDir, 'sessions');
  const seenRequests: Array<Array<{ role: string; content: unknown }>> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<{ role: string; content: unknown }>;
      };
      seenRequests.push(body.messages);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const idx = seenRequests.length;
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: `Reply ${idx}` }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseURL = `http://127.0.0.1:${addr.port}/v1`;
  const sessionFile = path.join(tmpDir, 'my-session.jsonl');

  const runSubprocess = (args: string[]) =>
    new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [path.resolve('src/cli/index.ts'), ...args], {
        env: {
          ...process.env,
          OPENAI_API_KEY: 'test-key',
          ROOK_SESSIONS_DIR: sessionsDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.once('close', resolve);
    });

  try {
    const code1 = await runSubprocess([
      '--base-url',
      baseURL,
      '--model',
      'mock-model',
      '--cwd',
      tmpDir,
      '--session',
      sessionFile,
      '-p',
      'First question',
    ]);
    assert.equal(code1, 0);

    const code2 = await runSubprocess([
      '--base-url',
      baseURL,
      '--model',
      'mock-model',
      '--cwd',
      tmpDir,
      '--resume',
      sessionFile,
      '-p',
      'Second question',
    ]);
    assert.equal(code2, 0);

    assert.equal(seenRequests.length, 2);
    const secondMsgs = seenRequests[1]!.filter((m) => m.role !== 'system');
    assert.deepEqual(
      secondMsgs.map((m) => [m.role, m.content]),
      [
        ['user', 'First question'],
        ['assistant', 'Reply 1'],
        ['user', 'Second question'],
      ],
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Prompt-cache-safe compaction never prunes mid-run, triggers at 80%, and stores compaction entry', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rook-compact-'));
  try {
    // 1. Verify runAgent NEVER prunes old messages mid-run even across multi-turn tool loop
    const seenPrefixes: Message[][] = [];
    let loopCall = 0;
    const midRunProvider: LLMProvider = {
      name: 'mid-run-check',
      model: 'mock-model',
      async *stream(ctx: StreamContext): AsyncIterable<StreamEvent> {
        loopCall++;
        seenPrefixes.push([...ctx.messages]);
        yield { type: 'start' };
        if (loopCall < 3) {
          yield {
            type: 'done',
            message: {
              role: 'assistant',
              content: '',
              toolCalls: [{ id: `tc_${loopCall}`, name: 'read', arguments: { path: 'a.txt' } }],
              stopReason: 'tool_use',
              usage: { inputTokens: 900, outputTokens: 50, cachedTokens: 0, totalTokens: 950 },
            },
          };
        } else {
          yield {
            type: 'done',
            message: {
              role: 'assistant',
              content: 'Finished multi-step run.',
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 950, outputTokens: 20, cachedTokens: 800, totalTokens: 970 },
            },
          };
        }
      },
    };

    await fs.writeFile(path.join(tmpDir, 'a.txt'), 'hello\n', 'utf8');
    const priorHistory: Message[] = [
      { role: 'user', content: 'Old turn 1' },
      { role: 'assistant', content: 'Old answer 1', toolCalls: [], stopReason: 'stop' },
    ];
    const runResult = await runAgent(
      'Current prompt',
      {
        provider: midRunProvider,
        tools: createDefaultTools(),
        cwd: tmpDir,
      },
      { initialMessages: priorHistory },
    );

    assert.equal(runResult.reason, 'completed');
    assert.equal(seenPrefixes.length, 3);
    // Prefix on turn 2 and turn 3 must preserve turn 1's exact messages (never pruned mid-run)
    for (let i = 0; i < seenPrefixes[0]!.length; i++) {
      assert.deepEqual(seenPrefixes[1]![i], seenPrefixes[0]![i]);
      assert.deepEqual(seenPrefixes[2]![i], seenPrefixes[0]![i]);
    }

    // 2. Verify RookTui triggers auto-compaction post-run at >= 80% context usage and stores CompactionEntry
    assert.equal(shouldAutoCompact({ contextTokens: 799, contextWindow: 1000 }), false);
    assert.equal(shouldAutoCompact({ contextTokens: 800, contextWindow: 1000 }), true);

    const tuiCalls: Array<{ isSummary: boolean; messages: Message[] }> = [];
    let turnNum = 0;
    const tuiProvider: LLMProvider = {
      name: 'mock-compact-provider',
      model: 'mock-model',
      async *stream(ctx: StreamContext): AsyncIterable<StreamEvent> {
        const isSummary = Boolean(ctx.systemPrompt?.includes('Summarize the conversation'));
        tuiCalls.push({ isSummary, messages: [...ctx.messages] });
        yield { type: 'start' };

        if (isSummary) {
          yield { type: 'text_delta', delta: 'Summary: discussed step 1 and step 2.' };
          yield {
            type: 'done',
            message: {
              role: 'assistant',
              content: 'Summary: discussed step 1 and step 2.',
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 0, totalTokens: 120 },
            },
          };
          return;
        }

        turnNum++;
        const totalTokens = turnNum === 1 ? 400 : turnNum === 2 ? 850 : 220;
        const reply = `Reply for turn ${turnNum}`;
        yield { type: 'text_delta', delta: reply };
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: reply,
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: totalTokens - 20, outputTokens: 20, cachedTokens: 0, totalTokens },
          },
        };
      },
    };

    const io = new MockTerminalIO();
    const session = SessionManager.create({
      cwd: tmpDir,
      model: 'mock-model',
      sessionsDir: tmpDir,
    });

    const tui = new RookTui({
      provider: tuiProvider,
      tools: createDefaultTools(),
      cwd: tmpDir,
      systemPrompt: 'Be concise.',
      maxTurns: 5,
      terminal: io,
      registerProcessSignals: false,
      session,
      contextWindow: 1000,
      compactionThreshold: 0.8,
      keepRecentTokens: 40,
    });

    const exitPromise = tui.start();

    // Turn 1: 400 / 1000 (40%) -> no compaction
    io.sendInput('First prompt\r');
    while (turnNum < 1) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(
      session.getEntries().some((e) => e.type === 'compaction'),
      false,
    );

    // Turn 2: 850 / 1000 (85% >= 80%) -> triggers auto-compaction post-run
    io.sendInput('Second prompt\r');
    while (tuiCalls.filter((c) => c.isSummary).length < 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 30));

    const entries = session.getEntries();
    const compactionEntry = entries.find(
      (e): e is Extract<SessionEntry, { type: 'compaction' }> => e.type === 'compaction',
    );
    assert.ok(compactionEntry, 'Expected a compaction entry stored in JSONL tree');
    assert.equal(compactionEntry.trigger, 'auto');
    assert.equal(compactionEntry.tokensBefore, 850);
    assert.match(compactionEntry.summary, /Summary: discussed step 1 and step 2/);
    assert.match(io.plainOutput(), /Auto-compacted context/);

    // Turn 3 uses the compacted summary + kept recent turn
    io.sendInput('Third prompt\r');
    while (turnNum < 3) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 25));

    const thirdCall = tuiCalls.filter((c) => !c.isSummary)[2]!;
    assert.ok(thirdCall.messages[0]!.content.includes('<compaction_summary>'));
    assert.equal(thirdCall.messages[thirdCall.messages.length - 1]!.content, 'Third prompt');

    // In-place branching to Turn 1 via /branch restores pre-compaction context!
    const firstTurnId = entries.find(
      (e) => e.type === 'message' && e.message.role === 'user',
    )!.id;
    io.sendInput(`/branch ${firstTurnId}\r`);
    await new Promise((r) => setTimeout(r, 25));
    assert.match(io.plainOutput(), /Branched in-place/);

    const branchedContext = session.buildContext();
    assert.deepEqual(
      branchedContext.messages.map((m) => m.content),
      ['First prompt', 'Reply for turn 1'],
    );

    io.sendInput('/exit\r');
    const code = await exitPromise;
    assert.equal(code, 0);

    // 3. Also test repeated compaction directly via compactSession
    const reCompacted = await compactSession({
      session,
      provider: tuiProvider,
      force: true,
    });
    assert.equal(reCompacted.compacted, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
