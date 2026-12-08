import { test } from 'bun:test';
import assert from 'node:assert/strict';
import {
  OpenAIProvider,
  type OpenAICompletionsClient,
  type OpenAIStreamChunk,
} from '../src/ai/openai-provider.ts';
import type { StreamEvent } from '../src/ai/types.ts';

function makeMockClient(
  chunks: OpenAIStreamChunk[],
  onCreate?: (body: Record<string, unknown>, options?: { signal?: AbortSignal }) => void,
): OpenAICompletionsClient {
  return {
    chat: {
      completions: {
        async create(body, options) {
          onCreate?.(body, options);
          async function* gen(): AsyncIterable<OpenAIStreamChunk> {
            for (const chunk of chunks) {
              yield chunk;
            }
          }
          return gen();
        },
      },
    },
  };
}

test('OpenAIProvider streams text deltas, usage, and cached token counts', async () => {
  let capturedBody: Record<string, unknown> | undefined;
  const client = makeMockClient(
    [
      { choices: [{ delta: { content: 'Hello ' } }] },
      { choices: [{ delta: { content: 'world!' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 120,
          completion_tokens: 15,
          total_tokens: 135,
          prompt_tokens_details: { cached_tokens: 80 },
        },
      },
    ],
    (body) => {
      capturedBody = body;
    },
  );

  const provider = new OpenAIProvider({ client, model: 'test-model' });
  const events: StreamEvent[] = [];

  for await (const event of provider.stream({
    systemPrompt: 'Be concise.',
    messages: [{ role: 'user', content: 'Hi' }],
  })) {
    events.push(event);
  }

  assert.equal(capturedBody?.model, 'test-model');
  assert.deepEqual(capturedBody?.stream_options, { include_usage: true });
  assert.equal(events[0]?.type, 'start');

  const textDeltas = events
    .filter((e): e is Extract<StreamEvent, { type: 'text_delta' }> => e.type === 'text_delta')
    .map((e) => e.delta);
  assert.deepEqual(textDeltas, ['Hello ', 'world!']);

  const done = events.find((e): e is Extract<StreamEvent, { type: 'done' }> => e.type === 'done');
  assert.ok(done);
  assert.equal(done.message.content, 'Hello world!');
  assert.equal(done.message.stopReason, 'stop');
  assert.deepEqual(done.message.usage, {
    inputTokens: 120,
    outputTokens: 15,
    cachedTokens: 80,
    totalTokens: 135,
  });
});

test('OpenAIProvider assembles streamed tool calls and maps length cutoff', async () => {
  const client = makeMockClient([
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call_1', function: { name: 'read', arguments: '{"pa' } },
            ],
          },
        },
      ],
    },
    {
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
    },
  ]);

  const provider = new OpenAIProvider({ client, model: 'test-model' });
  const events: StreamEvent[] = [];
  for await (const event of provider.stream({
    messages: [{ role: 'user', content: 'Read a.ts' }],
  })) {
    events.push(event);
  }

  const done = events.find((e): e is Extract<StreamEvent, { type: 'done' }> => e.type === 'done');
  assert.ok(done);
  assert.equal(done.message.stopReason, 'tool_use');
  assert.equal(done.message.toolCalls.length, 1);
  assert.deepEqual(done.message.toolCalls[0], {
    id: 'call_1',
    name: 'read',
    arguments: { path: 'a.ts' },
    rawArguments: '{"path":"a.ts"}',
  });

  // Also check length cutoff with truncated tool call JSON
  const cutoffClient = makeMockClient([
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'call_2', function: { name: 'write', arguments: '{"path":"b.ts","con' } },
            ],
          },
          finish_reason: 'length',
        },
      ],
    },
  ]);

  const cutoffProvider = new OpenAIProvider({ client: cutoffClient, model: 'test-model' });
  const cutoffEvents: StreamEvent[] = [];
  for await (const event of cutoffProvider.stream({
    messages: [{ role: 'user', content: 'Write b.ts' }],
  })) {
    cutoffEvents.push(event);
  }
  const cutoffDone = cutoffEvents.find(
    (e): e is Extract<StreamEvent, { type: 'done' }> => e.type === 'done',
  );
  assert.ok(cutoffDone);
  assert.equal(cutoffDone.message.stopReason, 'length');
  assert.ok(cutoffDone.message.toolCalls[0]?.parseError);
});
