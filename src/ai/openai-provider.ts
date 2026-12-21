import OpenAI from 'openai';
import type {
  AssistantMessage,
  LLMProvider,
  Message,
  StopReason,
  StreamContext,
  StreamEvent,
  StreamOptions,
  Tool,
  ToolCall,
  Usage,
} from './types.ts';

export const DEFAULT_NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1';
export const DEFAULT_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';

export interface OpenAIStreamChunk {
  choices?: ReadonlyArray<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: ReadonlyArray<{
        index?: number;
        id?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    } | null;
  } | null;
}

export interface OpenAICompletionsClient {
  chat: {
    completions: {
      create(
        body: Record<string, unknown>,
        options?: { signal?: AbortSignal },
      ): Promise<AsyncIterable<OpenAIStreamChunk>>;
    };
  };
}

export interface OpenAIProviderConfig {
  apiKey?: string;
  baseURL?: string;
  model?: string;
  defaultMaxTokens?: number;
  client?: OpenAICompletionsClient;
}

interface ToolCallBuffer {
  id: string;
  name: string;
  rawArgs: string;
  started: boolean;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!(err instanceof Error)) return false;
  return err.name === 'AbortError' || err.name === 'APIUserAbortError';
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function toOpenAIMessages(context: StreamContext): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = [];

  if (context.systemPrompt) {
    result.push({
      role: 'system',
      content: context.systemPrompt,
    });
  }

  for (const msg of context.messages) {
    result.push(convertMessage(msg));
  }

  return result;
}

function convertMessage(msg: Message): Record<string, unknown> {
  switch (msg.role) {
    case 'user':
      return { role: 'user', content: msg.content };
    case 'assistant': {
      const hasTools = msg.toolCalls.length > 0;
      const out: Record<string, unknown> = {
        role: 'assistant',
        content: msg.content.length > 0 ? msg.content : hasTools ? null : '',
      };
      if (hasTools) {
        out.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: tc.rawArguments ?? JSON.stringify(tc.arguments),
          },
        }));
      }
      return out;
    }
    case 'tool':
      return {
        role: 'tool',
        tool_call_id: msg.toolCallId,
        content: msg.content,
      };
  }
}

function toOpenAITools(tools: readonly Tool[]): Record<string, unknown>[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

function parseToolCall(index: number, buf: ToolCallBuffer): ToolCall {
  const id = buf.id || `call_${index}`;
  const raw = buf.rawArgs.trim();

  if (raw === '') {
    return {
      id,
      name: buf.name,
      arguments: {},
      rawArguments: buf.rawArgs,
    };
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {
        id,
        name: buf.name,
        arguments: {},
        rawArguments: buf.rawArgs,
        parseError: `Tool arguments must be a JSON object, received ${Array.isArray(parsed) ? 'array' : typeof parsed}`,
      };
    }
    return {
      id,
      name: buf.name,
      arguments: parsed as Record<string, unknown>,
      rawArguments: buf.rawArgs,
    };
  } catch (err) {
    return {
      id,
      name: buf.name,
      arguments: {},
      rawArguments: buf.rawArgs,
      parseError: `Invalid JSON arguments: ${toError(err).message}`,
    };
  }
}

function mapStopReason(finishReason: string | null, toolCallCount: number): StopReason {
  if (finishReason === 'length') return 'length';
  if (finishReason === 'content_filter') return 'error';
  if (finishReason === 'tool_calls' || finishReason === 'function_call') return 'tool_use';
  if (toolCallCount > 0) return 'tool_use';
  return 'stop';
}

export function resolveOpenAIConfig(config: OpenAIProviderConfig = {}): {
  apiKey: string | undefined;
  baseURL: string | undefined;
  model: string;
} {
  const envOpenAIKey = process.env.OPENAI_API_KEY;
  const envNvidiaKey = process.env.NVIDIA_API_KEY;
  const apiKey = config.apiKey ?? envOpenAIKey ?? envNvidiaKey;

  const baseURL =
    config.baseURL ??
    process.env.OPENAI_BASE_URL ??
    process.env.NVIDIA_BASE_URL ??
    (envNvidiaKey || !envOpenAIKey ? DEFAULT_NVIDIA_BASE_URL : undefined);

  const model = config.model ?? process.env.ROOK_MODEL ?? DEFAULT_MODEL;

  return { apiKey, baseURL, model };
}

export class OpenAIProvider implements LLMProvider {
  readonly name = 'openai-compatible';
  readonly model: string;
  private readonly client: OpenAICompletionsClient;
  private readonly defaultMaxTokens: number | undefined;

  constructor(config: OpenAIProviderConfig = {}) {
    const resolved = resolveOpenAIConfig(config);
    this.model = resolved.model;
    this.defaultMaxTokens = config.defaultMaxTokens;

    if (config.client) {
      this.client = config.client;
    } else {
      if (!resolved.apiKey) {
        throw new Error(
          'Missing API key. Set NVIDIA_API_KEY or OPENAI_API_KEY (or pass apiKey in OpenAIProviderConfig).',
        );
      }
      this.client = new OpenAI({
        apiKey: resolved.apiKey,
        ...(resolved.baseURL ? { baseURL: resolved.baseURL } : {}),
      }) as unknown as OpenAICompletionsClient;
    }
  }

  async *stream(
    context: StreamContext,
    options: StreamOptions = {},
  ): AsyncIterable<StreamEvent> {
    const model = options.model ?? this.model;
    const body: Record<string, unknown> = {
      model,
      messages: toOpenAIMessages(context),
      stream: true,
      stream_options: { include_usage: true },
    };

    if (context.tools && context.tools.length > 0) {
      body.tools = toOpenAITools(context.tools);
    }

    const maxTokens = options.maxTokens ?? this.defaultMaxTokens;
    if (maxTokens !== undefined) {
      body.max_tokens = maxTokens;
    }
    if (options.temperature !== undefined) {
      body.temperature = options.temperature;
    }

    let content = '';
    let reasoning = '';
    const toolBuffers = new Map<number, ToolCallBuffer>();
    let finishReason: string | null = null;
    let usage: Usage | undefined;

    try {
      if (options.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      options.trace?.onRawRequest?.({ provider: this.name, model, body });

      const responseStream = await this.client.chat.completions.create(
        body,
        options.signal ? { signal: options.signal } : undefined,
      );

      yield { type: 'start' };

      for await (const chunk of responseStream) {
        if (options.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        options.trace?.onRawChunk?.(chunk);

        if (chunk.usage) {
          const inputTokens = chunk.usage.prompt_tokens ?? 0;
          const outputTokens = chunk.usage.completion_tokens ?? 0;
          const cachedTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? 0;
          usage = {
            inputTokens,
            outputTokens,
            cachedTokens,
            totalTokens: chunk.usage.total_tokens ?? inputTokens + outputTokens,
          };
        }

        const choice = chunk.choices?.[0];
        if (!choice) continue;

        if (choice.finish_reason) {
          finishReason = choice.finish_reason;
        }

        const delta = choice.delta;
        if (!delta) continue;

        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
          reasoning += delta.reasoning_content;
          yield { type: 'thinking_delta', delta: delta.reasoning_content };
        }

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          content += delta.content;
          yield { type: 'text_delta', delta: delta.content };
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tcDelta of delta.tool_calls) {
            const idx = tcDelta.index ?? 0;
            let buf = toolBuffers.get(idx);
            if (!buf) {
              buf = { id: '', name: '', rawArgs: '', started: false };
              toolBuffers.set(idx, buf);
            }

            if (tcDelta.id) {
              buf.id = tcDelta.id;
            }
            if (tcDelta.function?.name) {
              buf.name += tcDelta.function.name;
            }

            if (!buf.started && (buf.id || buf.name)) {
              if (!buf.id) buf.id = `call_${idx}`;
              buf.started = true;
              yield { type: 'tool_call_start', index: idx, id: buf.id, name: buf.name };
            }

            if (typeof tcDelta.function?.arguments === 'string' && tcDelta.function.arguments.length > 0) {
              if (!buf.started) {
                if (!buf.id) buf.id = `call_${idx}`;
                buf.started = true;
                yield { type: 'tool_call_start', index: idx, id: buf.id, name: buf.name };
              }
              buf.rawArgs += tcDelta.function.arguments;
              yield {
                type: 'tool_call_delta',
                index: idx,
                argumentsDelta: tcDelta.function.arguments,
              };
            }
          }
        }
      }

      if (options.signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const sortedEntries = [...toolBuffers.entries()].sort(([a], [b]) => a - b);
      const toolCalls: ToolCall[] = [];
      for (const [idx, buf] of sortedEntries) {
        if (!buf.started) {
          if (!buf.id) buf.id = `call_${idx}`;
          buf.started = true;
          yield { type: 'tool_call_start', index: idx, id: buf.id, name: buf.name };
        }
        const toolCall = parseToolCall(idx, buf);
        toolCalls.push(toolCall);
        yield { type: 'tool_call_end', index: idx, toolCall };
      }

      const message: AssistantMessage = {
        role: 'assistant',
        content,
        ...(reasoning.length > 0 ? { reasoning } : {}),
        toolCalls,
        stopReason: mapStopReason(finishReason, toolCalls.length),
        ...(usage ? { usage } : {}),
      };

      yield { type: 'done', message };
    } catch (err) {
      const error = toError(err);
      const aborted = isAbortError(err, options.signal);
      const partialMessage: AssistantMessage = {
        role: 'assistant',
        content,
        ...(reasoning.length > 0 ? { reasoning } : {}),
        toolCalls: [],
        stopReason: aborted ? 'aborted' : 'error',
        ...(usage ? { usage } : {}),
      };
      yield { type: 'error', error, partialMessage };
    }
  }
}
