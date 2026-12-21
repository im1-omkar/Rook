export type StopReason = 'stop' | 'tool_use' | 'length' | 'aborted' | 'error';

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  totalTokens: number;
}

export interface JSONSchemaProperty {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  description?: string;
  enum?: readonly (string | number | boolean)[];
  items?: JSONSchemaProperty;
  minimum?: number;
  maximum?: number;
}

export interface JSONSchemaObject {
  type: 'object';
  properties: Record<string, JSONSchemaProperty>;
  required?: readonly string[];
  additionalProperties?: boolean;
}

export interface Tool {
  name: string;
  description: string;
  parameters: JSONSchemaObject;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArguments?: string;
  parseError?: string;
}

export interface ToolResult {
  toolCallId: string;
  toolName: string;
  content: string;
  isError: boolean;
}

export interface UserMessage {
  role: 'user';
  content: string;
}

export interface AssistantMessage {
  role: 'assistant';
  content: string;
  reasoning?: string;
  toolCalls: ToolCall[];
  stopReason: StopReason;
  usage?: Usage;
}

export interface ToolResultMessage {
  role: 'tool';
  toolCallId: string;
  toolName: string;
  content: string;
  isError: boolean;
}

export type Message = UserMessage | AssistantMessage | ToolResultMessage;

export type StreamEvent =
  | { type: 'start' }
  | { type: 'text_delta'; delta: string }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'tool_call_start'; index: number; id: string; name: string }
  | { type: 'tool_call_delta'; index: number; argumentsDelta: string }
  | { type: 'tool_call_end'; index: number; toolCall: ToolCall }
  | { type: 'done'; message: AssistantMessage }
  | { type: 'error'; error: Error; partialMessage?: AssistantMessage };

export interface StreamContext {
  systemPrompt?: string;
  messages: readonly Message[];
  tools?: readonly Tool[];
}

export interface RawLLMTrace {
  onRawRequest?: (info: { provider: string; model: string; body: Record<string, unknown> }) => void;
  onRawChunk?: (chunk: unknown) => void;
}

export interface StreamOptions {
  signal?: AbortSignal;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  trace?: RawLLMTrace;
}

export interface LLMProvider {
  readonly name: string;
  readonly model: string;
  stream(context: StreamContext, options?: StreamOptions): AsyncIterable<StreamEvent>;
}
