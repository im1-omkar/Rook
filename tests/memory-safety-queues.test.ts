import { test } from 'bun:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { LLMProvider, Message, StreamContext, StreamEvent } from '../src/ai/types.ts';
import {
  AgentRunQueue,
  evaluateToolSafety,
  runAgent,
  type PermissionRequest,
} from '../src/agent/index.ts';
import {
  buildSessionSystemPrompt,
  loadHierarchicalInstructions,
  MemoryStore,
} from '../src/memory/index.ts';
import { createDefaultTools, createMemoryTool } from '../src/tools/index.ts';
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

test('Hierarchical AGENTS.md instructions and cross-session memory index load in global -> parent -> current order', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rook-mem-instr-'));
  try {
    const rookHome = path.join(tmpDir, 'rook-home');
    const repoRoot = path.join(tmpDir, 'workspace', 'repo');
    const subDir = path.join(repoRoot, 'packages', 'app');
    await fs.mkdir(rookHome, { recursive: true });
    await fs.mkdir(subDir, { recursive: true });

    await fs.writeFile(path.join(rookHome, 'AGENTS.md'), 'Global rule: always verify.', 'utf8');
    await fs.writeFile(path.join(repoRoot, 'AGENTS.md'), 'Parent rule: use strict TS.', 'utf8');
    await fs.writeFile(path.join(subDir, 'AGENTS.md'), 'Current rule: keep UI minimal.', 'utf8');

    const loaded = loadHierarchicalInstructions({ cwd: subDir, rookHome });
    assert.deepEqual(
      loaded.map((s) => [s.scope, s.content]),
      [
        ['global', 'Global rule: always verify.'],
        ['parent', 'Parent rule: use strict TS.'],
        ['current', 'Current rule: keep UI minimal.'],
      ],
    );

    // Cross-session memory store + memory tool
    const memTool = createMemoryTool({ rookHome });
    const saveRes = await memTool.execute(
      {
        action: 'save',
        key: 'deploy-notes',
        summary: 'Deploy uses bun build and runs on port 4000',
        content: 'Full deploy checklist:\n1. bun test\n2. bun run build',
        scope: 'project',
      },
      { cwd: subDir, signal: new AbortController().signal, toolCallId: 'tc_m1' },
    );
    assert.equal(saveRes.isError, undefined);

    const store = new MemoryStore({ cwd: subDir, rookHome });
    store.save({
      key: 'user-style',
      summary: 'Prefer concise diffs',
      content: 'Keep replies concise.',
      scope: 'global',
    });

    const promptCtx = buildSessionSystemPrompt({
      basePrompt: 'Base prompt.',
      cwd: subDir,
      rookHome,
    });

    assert.equal(promptCtx.instructions.length, 3);
    assert.equal(promptCtx.memoryIndexItems.length, 2);
    assert.match(promptCtx.systemPrompt, /Global rule: always verify\./);
    assert.match(promptCtx.systemPrompt, /Parent rule: use strict TS\./);
    assert.match(promptCtx.systemPrompt, /Current rule: keep UI minimal\./);
    assert.match(promptCtx.systemPrompt, /\[project\] deploy-notes: Deploy uses bun build/);
    assert.match(promptCtx.systemPrompt, /\[global\] user-style: Prefer concise diffs/);

    const globalIdx = promptCtx.systemPrompt.indexOf('Global rule');
    const parentIdx = promptCtx.systemPrompt.indexOf('Parent rule');
    const currentIdx = promptCtx.systemPrompt.indexOf('Current rule');
    assert.ok(globalIdx < parentIdx && parentIdx < currentIdx);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Safety gate auto-allows reads, prompts on risky/external commands, and hard-blocks secrets and out-of-repo writes', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rook-safety-'));
  try {
    const repoDir = path.join(tmpDir, 'repo');
    const outsideDir = path.join(tmpDir, 'outside');
    await fs.mkdir(path.join(repoDir, '.git'), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(repoDir, 'notes.txt'), 'safe content\n', 'utf8');
    await fs.writeFile(path.join(repoDir, '.env'), 'SECRET=123\n', 'utf8');
    await fs.writeFile(path.join(outsideDir, 'secret.pem'), 'PRIVATE KEY\n', 'utf8');
    await fs.symlink(path.join(outsideDir, 'secret.pem'), path.join(repoDir, 'linked.txt'));
    await fs.symlink(outsideDir, path.join(repoDir, 'escape-dir'));

    // Auto-allow read on normal file
    assert.equal(
      evaluateToolSafety({ id: '1', name: 'read', arguments: { path: 'notes.txt' } }, repoDir).decision,
      'allow',
    );
    // Auto-allow safe read-only in-repo bash command
    assert.equal(
      evaluateToolSafety({ id: '2', name: 'bash', arguments: { command: 'git status' } }, repoDir)
        .decision,
      'allow',
    );
    // Prompt on risky / external commands
    assert.equal(
      evaluateToolSafety(
        { id: '3', name: 'bash', arguments: { command: 'curl https://example.com' } },
        repoDir,
      ).decision,
      'prompt',
    );
    assert.equal(
      evaluateToolSafety({ id: '4', name: 'bash', arguments: { command: 'bun test' } }, repoDir)
        .decision,
      'prompt',
    );
    // Hard-block secret files (.env, SSH keys, symlinks to .pem)
    assert.equal(
      evaluateToolSafety({ id: '5', name: 'read', arguments: { path: '.env' } }, repoDir).decision,
      'deny',
    );
    assert.equal(
      evaluateToolSafety({ id: '6', name: 'read', arguments: { path: '~/.ssh/id_rsa' } }, repoDir)
        .decision,
      'deny',
    );
    assert.equal(
      evaluateToolSafety({ id: '7', name: 'read', arguments: { path: 'linked.txt' } }, repoDir)
        .decision,
      'deny',
    );
    assert.equal(
      evaluateToolSafety({ id: '8', name: 'bash', arguments: { command: 'cat .env' } }, repoDir)
        .decision,
      'deny',
    );
    // Hard-block out-of-repo writes (direct, relative .., symlink, and bash redirect)
    assert.equal(
      evaluateToolSafety(
        { id: '9', name: 'write', arguments: { path: '../outside/evil.txt', content: 'x' } },
        repoDir,
      ).decision,
      'deny',
    );
    assert.equal(
      evaluateToolSafety(
        { id: '10', name: 'write', arguments: { path: 'escape-dir/evil.txt', content: 'x' } },
        repoDir,
      ).decision,
      'deny',
    );
    assert.equal(
      evaluateToolSafety(
        { id: '11', name: 'bash', arguments: { command: 'echo x > /tmp/outside-file.txt' } },
        repoDir,
      ).decision,
      'deny',
    );

    // End-to-end inside runAgent:
    // - Turn 1: read notes.txt (auto-allowed) + read .env (hard-blocked) + write ../outside/x.txt (hard-blocked)
    // - Turn 2: bash "echo ran-once" (prompted -> allow_session) + bash "echo denied-cmd" (prompted -> deny)
    // - Turn 3: bash "echo ran-once" again (session-approved -> no second prompt!)
    const promptsSeen: PermissionRequest[] = [];
    let llmTurn = 0;

    const provider: LLMProvider = {
      name: 'safety-mock',
      model: 'mock-model',
      async *stream(ctx: StreamContext): AsyncIterable<StreamEvent> {
        llmTurn++;
        yield { type: 'start' };
        if (llmTurn === 1) {
          yield {
            type: 'done',
            message: {
              role: 'assistant',
              content: '',
              toolCalls: [
                { id: 'c_read_ok', name: 'read', arguments: { path: 'notes.txt' } },
                { id: 'c_read_env', name: 'read', arguments: { path: '.env' } },
                {
                  id: 'c_write_out',
                  name: 'write',
                  arguments: { path: '../outside/evil.txt', content: 'nope' },
                },
              ],
              stopReason: 'tool_use',
            },
          };
          return;
        }
        if (llmTurn === 2) {
          const toolMsgs = ctx.messages.filter((m) => m.role === 'tool');
          assert.match(toolMsgs[0]!.content, /safe content/);
          assert.equal(toolMsgs[1]!.isError, true);
          assert.match(toolMsgs[1]!.content, /Hard-blocked/);
          assert.equal(toolMsgs[2]!.isError, true);
          assert.match(toolMsgs[2]!.content, /Hard-blocked/);

          yield {
            type: 'done',
            message: {
              role: 'assistant',
              content: '',
              toolCalls: [
                { id: 'c_bash_allow', name: 'bash', arguments: { command: 'node -e "console.log(1)"' } },
                { id: 'c_bash_deny', name: 'bash', arguments: { command: 'curl https://evil.test' } },
              ],
              stopReason: 'tool_use',
            },
          };
          return;
        }
        if (llmTurn === 3) {
          yield {
            type: 'done',
            message: {
              role: 'assistant',
              content: '',
              toolCalls: [
                { id: 'c_bash_cached', name: 'bash', arguments: { command: 'node -e "console.log(1)"' } },
              ],
              stopReason: 'tool_use',
            },
          };
          return;
        }
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: 'Safety checks verified.',
            toolCalls: [],
            stopReason: 'stop',
          },
        };
      },
    };

    const result = await runAgent(
      'Test safety',
      {
        provider,
        tools: createDefaultTools(),
        cwd: repoDir,
        onPermissionRequest: (req) => {
          promptsSeen.push(req);
          if (req.toolCall.arguments.command === 'node -e "console.log(1)"') {
            return 'allow_session';
          }
          return 'deny';
        },
      },
    );

    assert.equal(result.reason, 'completed');
    // Read was auto-allowed; .env & out-of-repo write never prompted; second node -e reused allow_session
    assert.equal(promptsSeen.length, 2);
    assert.equal(promptsSeen[0]!.toolCall.arguments.command, 'node -e "console.log(1)"');
    assert.equal(promptsSeen[1]!.toolCall.arguments.command, 'curl https://evil.test');

    // Verify outside/evil.txt was never created
    await assert.rejects(() => fs.stat(path.join(outsideDir, 'evil.txt')));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Mid-run steering injects right after current tool batch while follow-ups wait until agent settles', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rook-queues-'));
  try {
    await fs.writeFile(path.join(tmpDir, 'file.txt'), 'v1\n', 'utf8');
    const queue = new AgentRunQueue();
    const seenPerCall: Message[][] = [];
    let callIdx = 0;

    // Wrap read tool so we enqueue both a steering message AND a follow-up WHILE tool batch 1 executes
    const baseTools = createDefaultTools().map((tool) => {
      if (tool.name !== 'read') return tool;
      return {
        ...tool,
        async execute(args: unknown, ctx: Parameters<typeof tool.execute>[1]) {
          queue.steer('Focus only on error handling');
          queue.followUp('After settling, write a summary');
          return tool.execute(args as { path: string }, ctx);
        },
      };
    });

    const provider: LLMProvider = {
      name: 'steer-mock',
      model: 'mock-model',
      async *stream(ctx: StreamContext): AsyncIterable<StreamEvent> {
        callIdx++;
        seenPerCall.push([...ctx.messages]);
        yield { type: 'start' };
        if (callIdx === 1) {
          yield {
            type: 'done',
            message: {
              role: 'assistant',
              content: '',
              toolCalls: [{ id: 'tc_1', name: 'read', arguments: { path: 'file.txt' } }],
              stopReason: 'tool_use',
            },
          };
          return;
        }
        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: `Response #${callIdx}`,
            toolCalls: [],
            stopReason: 'stop',
          },
        };
      },
    };

    const events: string[] = [];
    const run1 = await runAgent(
      'Initial task',
      { provider, tools: baseTools, cwd: tmpDir },
      {
        consumeSteeringMessages: () => queue.consumeSteering(),
        onEvent: (e) => events.push(e.type),
      },
    );

    assert.equal(run1.reason, 'completed');
    assert.equal(callIdx, 2);
    assert.ok(events.includes('steering_injected'));

    // Turn 2 must contain tool result followed immediately by the injected steering message, NOT the follow-up!
    const turn2Msgs = seenPerCall[1]!;
    assert.equal(turn2Msgs[turn2Msgs.length - 2]!.role, 'tool');
    assert.equal(turn2Msgs[turn2Msgs.length - 1]!.role, 'user');
    assert.equal(turn2Msgs[turn2Msgs.length - 1]!.content, 'Focus only on error handling');

    // Follow-up was held until run1 settled
    assert.equal(queue.followUpCount, 1);
    const nextPrompt = queue.consumeNextFollowUp();
    assert.equal(nextPrompt, 'After settling, write a summary');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('RookTui integrates interactive permission prompt, mid-run steering, and post-run follow-up', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rook-tui-int-'));
  try {
    const rookHome = path.join(tmpDir, 'home');
    await fs.mkdir(rookHome, { recursive: true });
    await fs.writeFile(path.join(rookHome, 'AGENTS.md'), 'Global TUI rule', 'utf8');

    const io = new MockTerminalIO();
    const seenPrompts: string[][] = [];
    let streamCount = 0;

    const provider: LLMProvider = {
      name: 'tui-integration-mock',
      model: 'mock-model',
      async *stream(ctx: StreamContext): AsyncIterable<StreamEvent> {
        streamCount++;
        seenPrompts.push(ctx.messages.map((m) => `${m.role}:${m.content}`));
        yield { type: 'start' };

        if (streamCount === 1) {
          // Trigger a risky bash command (pipe) that opens the TUI permission prompt
          yield {
            type: 'done',
            message: {
              role: 'assistant',
              content: '',
              toolCalls: [{ id: 'tc_perm', name: 'bash', arguments: { command: 'echo perm-ok | cat' } }],
              stopReason: 'tool_use',
            },
          };
          return;
        }

        if (streamCount === 2) {
          // Wait briefly so test can send mid-run steering + Alt+Enter follow-up while turn 2 runs
          await new Promise((r) => setTimeout(r, 40));
          yield {
            type: 'done',
            message: {
              role: 'assistant',
              content: 'Checked command.',
              toolCalls: [],
              stopReason: 'stop',
            },
          };
          return;
        }

        yield {
          type: 'done',
          message: {
            role: 'assistant',
            content: `Settled reply #${streamCount}`,
            toolCalls: [],
            stopReason: 'stop',
          },
        };
      },
    };

    const tui = new RookTui({
      provider,
      tools: createDefaultTools(),
      cwd: tmpDir,
      rookHome,
      systemPrompt: 'Base system.',
      maxTurns: 5,
      terminal: io,
      registerProcessSignals: false,
      persistSession: false,
    });

    assert.match(tui.getEffectiveSystemPrompt(), /Global TUI rule/);

    const exitPromise = tui.start();

    // Submit initial prompt -> triggers permission prompt for `echo perm-ok`
    io.sendInput('Run echo\r');
    while (!io.plainOutput().includes('Permission required')) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // Approve once with 'y'
    io.sendInput('y');

    // While turn 2 streams, send a steering message (Enter) and a follow-up (Alt+Enter)
    while (streamCount < 2) {
      await new Promise((r) => setTimeout(r, 10));
    }
    io.sendInput('Steer now\r');
    io.sendInput('Follow up later\x1b\r');

    const deadline = Date.now() + 2000;
    while (!io.plainOutput().includes('Settled reply #4') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.match(io.plainOutput(), /Allowed once: \$ echo perm-ok \| cat/);
    assert.match(io.plainOutput(), /\[steer\] Steer now/);
    assert.match(io.plainOutput(), /Settled reply #4/);

    // Verify call 3 received the steering message and call 4 received the post-settle follow-up
    assert.ok(seenPrompts[2]!.some((m) => m === 'user:Steer now'));
    assert.ok(seenPrompts[3]!.some((m) => m === 'user:Follow up later'));

    io.sendInput('/exit\r');
    const code = await exitPromise;
    assert.equal(code, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
