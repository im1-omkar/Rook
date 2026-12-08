import { test } from 'bun:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  AssistantMessage,
  LLMProvider,
  StreamContext,
  StreamEvent,
} from '../src/ai/types.ts';
import { runAgent } from '../src/agent/loop.ts';
import type { AgentEvent, AgentTool } from '../src/agent/types.ts';
import { createDefaultTools } from '../src/tools/index.ts';

function createScriptedProvider(
  turns: Array<(ctx: StreamContext) => AssistantMessage>,
): LLMProvider {
  let callIndex = 0;
  return {
    name: 'scripted-mock',
    model: 'mock-model',
    async *stream(context: StreamContext): AsyncIterable<StreamEvent> {
      const handler = turns[callIndex++];
      if (!handler) {
        throw new Error(`Unexpected LLM call #${callIndex}`);
      }
      const message = handler(context);
      yield { type: 'start' };
      if (message.content) {
        yield { type: 'text_delta', delta: message.content };
      }
      yield { type: 'done', message };
    },
  };
}

test('agent loop runs read tools in parallel, fixes a bug in a test repo, and stops cleanly', async () => {
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rook-agent-repo-'));
  try {
    await fs.writeFile(
      path.join(repoDir, 'math.mjs'),
      'export function add(a, b) {\n  return a - b; // deliberate bug\n}\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(repoDir, 'math.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { add } from './math.mjs';\nassert.equal(add(2, 3), 5);\n",
      'utf8',
    );

    // Track concurrent execution of parallel read tools
    let activeReads = 0;
    let maxConcurrentReads = 0;
    const baseTools = createDefaultTools();
    const wrappedTools: AgentTool[] = baseTools.map((tool) => {
      if (tool.name !== 'read') return tool;
      return {
        ...tool,
        async execute(args, ctx) {
          activeReads++;
          maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
          await new Promise((r) => setTimeout(r, 30));
          try {
            return await tool.execute(args, ctx);
          } finally {
            activeReads--;
          }
        },
      };
    });

    const provider = createScriptedProvider([
      // Turn 1: Read both files in parallel
      () => ({
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'tc_r1', name: 'read', arguments: { path: 'math.mjs' } },
          { id: 'tc_r2', name: 'read', arguments: { path: 'math.test.mjs' } },
        ],
        stopReason: 'tool_use',
        usage: { inputTokens: 50, outputTokens: 20, cachedTokens: 0, totalTokens: 70 },
      }),
      // Turn 2: Edit math.mjs and run node math.test.mjs
      (ctx) => {
        const toolResults = ctx.messages.filter((m) => m.role === 'tool');
        assert.equal(toolResults.length, 2);
        assert.match(toolResults[0]!.content, /return a - b/);
        assert.match(toolResults[1]!.content, /assert\.equal\(add\(2, 3\), 5\)/);
        return {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'tc_e1',
              name: 'edit',
              arguments: {
                path: 'math.mjs',
                oldText: '  return a - b; // deliberate bug',
                newText: '  return a + b;',
              },
            },
            {
              id: 'tc_b1',
              name: 'bash',
              arguments: { command: 'node math.test.mjs' },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 100, outputTokens: 30, cachedTokens: 40, totalTokens: 130 },
        };
      },
      // Turn 3: Verify test passed and reply cleanly
      (ctx) => {
        const lastTool = ctx.messages[ctx.messages.length - 1];
        assert.equal(lastTool?.role, 'tool');
        assert.equal(lastTool.isError, false);
        assert.match(lastTool.content, /Exit code: 0/);
        return {
          role: 'assistant',
          content: 'Fixed the subtraction bug in math.mjs and verified math.test.mjs passes.',
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 120, outputTokens: 15, cachedTokens: 80, totalTokens: 135 },
        };
      },
    ]);

    const events: AgentEvent[] = [];
    const result = await runAgent('Read math.mjs and math.test.mjs, then fix the bug.', {
      provider,
      tools: wrappedTools,
      cwd: repoDir,
    }, {
      onEvent: (e) => events.push(e),
    });

    assert.equal(result.reason, 'completed');
    assert.equal(result.turns, 3);
    assert.equal(maxConcurrentReads, 2, 'Expected both read calls to execute in parallel');
    assert.match(result.finalText, /Fixed the subtraction bug/);
    assert.deepEqual(result.usage, {
      inputTokens: 270,
      outputTokens: 65,
      cachedTokens: 120,
      totalTokens: 335,
    });
    assert.ok(events.some((e) => e.type === 'agent_end' && e.reason === 'completed'));
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
});

test('agent loop rejects tool calls on length cutoff and validates bad arguments', async () => {
  let executedCount = 0;
  const dummyTool: AgentTool<{ path: string }> = {
    name: 'read',
    description: 'read',
    concurrency: 'parallel',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
      additionalProperties: false,
    },
    async execute() {
      executedCount++;
      return { content: 'ok' };
    },
  };

  const provider = createScriptedProvider([
    // Turn 1: stopReason is length -> tool call must be rejected without running execute()
    () => ({
      role: 'assistant',
      content: 'Let me read...',
      toolCalls: [{ id: 'tc_len', name: 'read', arguments: { path: 'a.ts' } }],
      stopReason: 'length',
    }),
    // Turn 2: invalid arguments (missing required `path`, extra field) -> validation rejects without running execute()
    (ctx) => {
      const toolMsg = ctx.messages.find((m) => m.role === 'tool');
      assert.ok(toolMsg?.isError);
      assert.match(toolMsg.content, /stopReason=length/);
      return {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc_bad', name: 'read', arguments: { wrong: 123 } }],
        stopReason: 'tool_use',
      };
    },
    // Turn 3: stop cleanly
    (ctx) => {
      const last = ctx.messages[ctx.messages.length - 1];
      assert.equal(last?.role, 'tool');
      assert.equal(last.isError, true);
      assert.match(last.content, /Missing required argument "path"/);
      return {
        role: 'assistant',
        content: 'Recovered cleanly.',
        toolCalls: [],
        stopReason: 'stop',
      };
    },
  ]);

  const result = await runAgent('Test guards', {
    provider,
    tools: [dummyTool],
    cwd: process.cwd(),
  });

  assert.equal(executedCount, 0);
  assert.equal(result.reason, 'completed');
  assert.equal(result.turns, 3);
});
