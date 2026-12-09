import type {
  AssistantMessage,
  LLMProvider,
  Message,
  StopReason,
  StreamEvent,
  Tool,
  ToolCall,
  ToolResult,
  Usage,
} from '../ai/types.ts';
import type { PermissionHandler, SafetyGateOptions } from './safety.ts';

export type ToolExecutionMode = 'parallel' | 'serial';

export interface ToolExecutionContext {
  cwd: string;
  signal: AbortSignal;
  toolCallId: string;
}

export interface ToolExecutionOutput {
  content: string;
  isError?: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface AgentTool<TArgs = any> extends Tool {
  readonly concurrency: ToolExecutionMode;
  execute(args: TArgs, context: ToolExecutionContext): Promise<ToolExecutionOutput>;
}

export type AgentStopStatus = 'completed' | 'max_turns' | 'aborted' | 'error';

export type AgentEvent =
  | { type: 'agent_start'; prompt: string }
  | { type: 'turn_start'; turn: number }
  | { type: 'stream_event'; event: StreamEvent }
  | { type: 'message_complete'; turn: number; message: AssistantMessage }
  | { type: 'tool_call_start'; turn: number; toolCall: ToolCall }
  | { type: 'tool_call_end'; turn: number; toolResult: ToolResult }
  | { type: 'steering_injected'; turn: number; content: string }
  | { type: 'turn_end'; turn: number; stopReason: StopReason }
  | {
      type: 'agent_end';
      reason: AgentStopStatus;
      turns: number;
      messages: readonly Message[];
      usage: Usage;
      error?: Error;
    };

export interface AgentConfig {
  provider: LLMProvider;
  tools: readonly AgentTool[];
  cwd: string;
  model?: string;
  systemPrompt?: string;
  maxTurns?: number;
  maxTokens?: number;
  temperature?: number;
  /** Pre-tool safety policy options (pass false to disable safety gate). */
  safety?: SafetyGateOptions | false;
  /** Optional handler invoked when a tool call requires user confirmation. */
  onPermissionRequest?: PermissionHandler;
  /** Session-scoped allowlist of approved permission pattern keys. */
  approvedPatterns?: Set<string>;
}

export interface AgentRunOptions {
  signal?: AbortSignal;
  initialMessages?: readonly Message[];
  onEvent?: (event: AgentEvent) => void;
  /** Dequeue steering messages to inject right after the current tool batch finishes. */
  consumeSteeringMessages?: () => readonly string[];
}

export interface AgentRunResult {
  reason: AgentStopStatus;
  turns: number;
  messages: Message[];
  finalText: string;
  usage: Usage;
  lastUsage?: Usage;
  error?: Error;
}
