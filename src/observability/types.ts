import type { AgentStopStatus } from '../agent/types.ts';
import type {
  AssistantMessage,
  Message,
  StreamEvent,
  Tool,
  Usage,
} from '../ai/types.ts';

export interface ObservabilitySessionStartRecord {
  type: 'session_start';
  timestamp: string;
  sessionId: string;
  sessionFilePath?: string;
  cwd: string;
  model: string;
  systemPrompt: string;
  instructions: Array<{ scope: string; path: string }>;
  memoryIndex: Array<{ key: string; scope: string; summary: string }>;
  tools: Array<{ name: string; description: string }>;
  resumed?: boolean;
}

export interface ObservabilityRunStartRecord {
  type: 'run_start';
  timestamp: string;
  runId: string;
  prompt: string;
}

export interface ObservabilityLlmRequestRecord {
  type: 'llm_request';
  timestamp: string;
  callSeq: number;
  runId?: string;
  turn?: number;
  provider: string;
  model: string;
  systemPrompt?: string;
  messages: readonly Message[];
  tools?: readonly Tool[];
  options?: {
    maxTokens?: number;
    temperature?: number;
  };
  providerRequestBody?: Record<string, unknown>;
}

export interface ObservabilityLlmResponseRecord {
  type: 'llm_response';
  timestamp: string;
  callSeq: number;
  runId?: string;
  turn?: number;
  provider: string;
  model: string;
  durationMs: number;
  message?: AssistantMessage;
  partialMessage?: AssistantMessage;
  streamEvents: readonly StreamEvent[];
  rawChunks?: readonly unknown[];
  error?: {
    name: string;
    message: string;
  };
}

export interface ObservabilityToolCallStartRecord {
  type: 'tool_call_start';
  timestamp: string;
  runId?: string;
  turn: number;
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  rawArguments?: string;
}

export interface ObservabilityToolCallEndRecord {
  type: 'tool_call_end';
  timestamp: string;
  runId?: string;
  turn: number;
  toolCallId: string;
  toolName: string;
  durationMs?: number;
  output: string;
  isError: boolean;
}

export interface ObservabilitySteeringRecord {
  type: 'steering_injected';
  timestamp: string;
  runId?: string;
  turn: number;
  content: string;
}

export interface ObservabilityCompactionRecord {
  type: 'compaction';
  timestamp: string;
  trigger: 'auto' | 'manual';
  tokensBefore: number;
  tokensAfter: number;
  firstKeptEntryId: string | null;
  summary: string;
}

export interface ObservabilityRunEndRecord {
  type: 'run_end';
  timestamp: string;
  runId: string;
  reason: AgentStopStatus;
  turns: number;
  usage: Usage;
  error?: string;
}

export interface ObservabilitySessionEndRecord {
  type: 'session_end';
  timestamp: string;
  sessionId: string;
  exitCode: number;
}

export type ObservabilityRecord =
  | ObservabilitySessionStartRecord
  | ObservabilityRunStartRecord
  | ObservabilityLlmRequestRecord
  | ObservabilityLlmResponseRecord
  | ObservabilityToolCallStartRecord
  | ObservabilityToolCallEndRecord
  | ObservabilitySteeringRecord
  | ObservabilityCompactionRecord
  | ObservabilityRunEndRecord
  | ObservabilitySessionEndRecord;
