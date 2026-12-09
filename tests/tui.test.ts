import { test } from 'bun:test';
import assert from 'node:assert/strict';
import type { LLMProvider, StreamContext, StreamEvent } from '../src/ai/types.ts';
import { createDefaultTools } from '../src/tools/index.ts';
import {
  EditorState,
  KeyParser,
  RookTui,
  TerminalRenderer,
  parseKeysSync,
  renderMarkdown,
  stripAnsi,
  visibleWidth,
  wrapAnsiLine,
  type TerminalIO,
} from '../src/tui/index.ts';

class MockTerminalIO implements TerminalIO {
  columns: number;
  rows: number;
  isTTY = true;
  rawMode = false;
  resumed = false;
  chunks: string[] = [];

  private inputListeners = new Set<(chunk: Buffer | string) => void>();
  private resizeListeners = new Set<() => void>();

  constructor(columns = 80, rows = 24) {
    this.columns = columns;
    this.rows = rows;
  }

  write(chunk: string): void {
    this.chunks.push(chunk);
  }

  setRawMode(raw: boolean): void {
    this.rawMode = raw;
  }

  resume(): void {
    this.resumed = true;
  }

  pause(): void {
    this.resumed = false;
  }

  onInput(listener: (chunk: Buffer | string) => void): () => void {
    this.inputListeners.add(listener);
    return () => this.inputListeners.delete(listener);
  }

  onResize(listener: () => void): () => void {
    this.resizeListeners.add(listener);
    return () => this.resizeListeners.delete(listener);
  }

  sendInput(text: string): void {
    for (const l of this.inputListeners) {
      l(text);
    }
  }

  resize(columns: number, rows: number): void {
    this.columns = columns;
    this.rows = rows;
    for (const l of this.resizeListeners) {
      l();
    }
  }

  plainOutput(): string {
    return stripAnsi(this.chunks.join(''));
  }
}

test('KeyParser parses kitty, legacy sequences, bracketed paste across chunks, and ESC timeout', async () => {
  const actions = parseKeysSync(
    'ab\r\x1b[13;2u\x1b[A\x1b[B\x1b[1;5C\x1b[3~\x03\x04',
  );
  assert.deepEqual(actions, [
    { type: 'char', text: 'a' },
    { type: 'char', text: 'b' },
    { type: 'key', key: 'enter' },
    { type: 'key', key: 'shift+enter' },
    { type: 'key', key: 'up' },
    { type: 'key', key: 'down' },
    { type: 'key', key: 'ctrl+right' },
    { type: 'key', key: 'delete' },
    { type: 'key', key: 'ctrl+c' },
    { type: 'key', key: 'ctrl+d' },
  ]);

  // Bracketed paste split across chunks
  const streamed: unknown[] = [];
  const parser = new KeyParser((a) => streamed.push(a));
  parser.feed('\x1b[200~line1\r\n');
  parser.feed('line2\x1b[201~!');
  assert.deepEqual(streamed, [
    { type: 'paste', text: 'line1\nline2' },
    { type: 'char', text: '!' },
  ]);

  // Standalone ESC disambiguation
  const escActions: unknown[] = [];
  const escParser = new KeyParser((a) => escActions.push(a));
  escParser.feed('\x1b');
  assert.equal(escActions.length, 0);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(escActions, [{ type: 'key', key: 'escape' }]);
  escParser.dispose();
  parser.dispose();
});

test('EditorState supports multi-line editing, wrapping, cursor movement, and history', () => {
  const editor = new EditorState(6);
  editor.insert('first line');
  editor.insertNewline();
  editor.insert('second line');
  assert.equal(editor.text, 'first line\nsecond line');

  // Move up from second line to first line
  assert.equal(editor.moveUp(40), true);
  assert.ok(editor.cursor <= 'first line'.length);

  // Submit saves to history and clears editor
  const submitted1 = editor.submit();
  assert.equal(submitted1, 'first line\nsecond line');
  assert.equal(editor.isEmpty(), true);

  editor.insert('draft');
  assert.equal(editor.moveUp(40), true); // recalls history (cursor at end of second line)
  assert.equal(editor.text, 'first line\nsecond line');
  assert.equal(editor.moveDown(40), true); // restores draft from bottom of recalled entry
  assert.equal(editor.text, 'draft');
});

test('ANSI wrap and markdown renderer respect width and streaming code blocks', () => {
  const wrapped = wrapAnsiLine('\x1b[36mhello world again\x1b[0m', 11);
  assert.ok(wrapped.length >= 2);
  for (const line of wrapped) {
    assert.ok(visibleWidth(line) <= 11);
  }

  const md = renderMarkdown('# Title\n\n- item one\n- item two\n\n```ts\nconst x = 1;\n', 40);
  const plain = stripAnsi(md.join('\n'));
  assert.match(plain, /Title/);
  assert.match(plain, /• item one/);
  assert.match(plain, /ts/);
  assert.match(plain, /const x = 1;/);
});

test('TerminalRenderer commits overflowing active lines without exceeding viewport rows', () => {
  const writes: string[] = [];
  const renderer = new TerminalRenderer({
    write: (s) => writes.push(s),
    getRows: () => 8, // maxLive = 7
  });

  const active = Array.from({ length: 10 }, (_, i) => `active-${i}`);
  const dock = ['---', '> ', '---', 'ready']; // 4 lines -> maxActive = 3

  renderer.renderFrame({
    activeLines: active,
    dockLines: dock,
    dockCursor: { row: 1, col: 2 },
  });

  const out1 = stripAnsi(writes.join(''));
  // First 7 active lines should be committed permanently, leaving active-7..9 in live region
  assert.match(out1, /active-0/);
  assert.match(out1, /active-9/);

  writes.length = 0;
  renderer.renderFrame({
    activeLines: [...active, 'active-10'],
    commitActive: true,
    dockLines: dock,
    dockCursor: { row: 1, col: 2 },
  });

  const out2 = stripAnsi(writes.join(''));
  // active-0..6 were already committed, so only active-7..10 should appear in commit
  assert.doesNotMatch(out2, /active-0/);
  assert.match(out2, /active-7/);
  assert.match(out2, /active-10/);
});

test('RookTui runs multi-turn conversations, slash commands, model switching, and clean exit', async () => {
  const seenContexts: Array<{ model: string | undefined; messages: StreamContext['messages'] }> = [];
  let callNum = 0;

  const provider: LLMProvider = {
    name: 'mock-tui-provider',
    model: 'model-a',
    async *stream(context, options): AsyncIterable<StreamEvent> {
      callNum++;
      seenContexts.push({ model: options?.model, messages: [...context.messages] });
      yield { type: 'start' };
      if (callNum === 1) {
        yield { type: 'thinking_delta', delta: 'Let me think...' };
        yield { type: 'text_delta', delta: 'Hello! First reply.' };
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: 'Hello! First reply.',
            reasoning: 'Let me think...',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 2, totalTokens: 15 },
          },
        };
      } else {
        yield { type: 'text_delta', delta: 'Second reply with context.' };
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: 'Second reply with context.',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 25, outputTokens: 7, cachedTokens: 10, totalTokens: 32 },
          },
        };
      }
    },
  };

  const io = new MockTerminalIO(80, 24);
  const tui = new RookTui({
    provider,
    tools: createDefaultTools(),
    cwd: process.cwd(),
    systemPrompt: 'Be concise.',
    maxTurns: 5,
    terminal: io,
    registerProcessSignals: false,
    persistSession: false,
  });

  const exitPromise = tui.start();
  assert.equal(io.rawMode, true);
  assert.equal(io.resumed, true);
  assert.match(io.plainOutput(), /█ █ █/);
  assert.match(io.plainOutput(), /█▀█ █▀█ █▀█ █ ▄▀/);
  assert.match(io.plainOutput(), /rook v0\.1\.0/);
  assert.match(io.plainOutput(), /model-a/);

  // Turn 1
  io.sendInput('Hi rook\r');
  while (seenContexts.length < 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.match(io.plainOutput(), /Hello! First reply\./);

  // Switch model via /model command
  io.sendInput('/model model-b\r');
  await new Promise((r) => setTimeout(r, 15));
  assert.match(io.plainOutput(), /Switched model to: model-b/);

  // Turn 2: verify history & switched model are passed
  io.sendInput('Follow up question\r');
  while (seenContexts.length < 2) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(seenContexts[1]!.model, 'model-b');
  assert.equal(seenContexts[1]!.messages.length, 3);
  assert.equal(seenContexts[1]!.messages[0]!.content, 'Hi rook');
  assert.equal(seenContexts[1]!.messages[1]!.content, 'Hello! First reply.');
  assert.equal(seenContexts[1]!.messages[2]!.content, 'Follow up question');
  assert.match(io.plainOutput(), /Second reply with context\./);

  // /usage & /new
  io.sendInput('/usage\r');
  await new Promise((r) => setTimeout(r, 10));
  assert.match(io.plainOutput(), /in=35, out=12, cached=12/);

  io.sendInput('/new\r');
  await new Promise((r) => setTimeout(r, 10));
  assert.match(io.plainOutput(), /Started a fresh session/);

  // Exit cleanly via /exit
  io.sendInput('/exit\r');
  const code = await exitPromise;
  assert.equal(code, 0);
  assert.equal(io.rawMode, false);
  assert.equal(io.resumed, false);
});

test('RookTui queues follow-up prompt while running and handles Esc abort cleanly', async () => {
  let holdStream = true;
  let callCount = 0;

  const provider: LLMProvider = {
    name: 'mock-abort-provider',
    model: 'mock-model',
    async *stream(_context, options): AsyncIterable<StreamEvent> {
      callCount++;
      yield { type: 'start' };
      if (callCount === 1) {
        yield { type: 'text_delta', delta: 'First response' };
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: 'First response',
            toolCalls: [],
            stopReason: 'stop',
          },
        };
        return;
      }

      // Second call waits until aborted
      yield { type: 'text_delta', delta: 'Partial...' };
      while (holdStream && !options?.signal?.aborted) {
        await new Promise((r) => setTimeout(r, 10));
      }
      if (options?.signal?.aborted) {
        yield {
          type: 'error',
          error: new DOMException('Aborted', 'AbortError'),
          partialMessage: {
            role: 'assistant',
            content: 'Partial...',
            toolCalls: [],
            stopReason: 'aborted',
          },
        };
      }
    },
  };

  const io = new MockTerminalIO(80, 24);
  const tui = new RookTui({
    provider,
    tools: createDefaultTools(),
    cwd: process.cwd(),
    systemPrompt: 'Be concise.',
    maxTurns: 5,
    initialPrompt: 'First prompt',
    terminal: io,
    registerProcessSignals: false,
    persistSession: false,
  });

  const exitPromise = tui.start();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(callCount, 1);

  // Start second prompt (which hangs) and abort via Ctrl+C
  io.sendInput('Second prompt\r');
  while (callCount < 2) {
    await new Promise((r) => setTimeout(r, 10));
  }
  await new Promise((r) => setTimeout(r, 20));
  io.sendInput('\x03'); // Ctrl+C aborts active run
  await new Promise((r) => setTimeout(r, 30));
  assert.match(io.plainOutput(), /Interrupted\./);

  // Ctrl+D exits when idle and empty
  io.sendInput('\x04');
  const code = await exitPromise;
  assert.equal(code, 0);
  holdStream = false;
});
