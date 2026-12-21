import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentEvent, AgentTool } from '../agent/types.ts';
import type {
  AssistantMessage,
  LLMProvider,
  RawLLMTrace,
  StreamContext,
  StreamEvent,
  StreamOptions,
} from '../ai/types.ts';
import { getRookHomeDir, type InstructionSource } from '../memory/instructions.ts';
import type { MemoryIndexItem } from '../memory/memory-store.ts';
import { encodeCwdSlug } from '../session/session-manager.ts';
import type { ObservabilityRecord } from './types.ts';

export function isObservabilityEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.OBSERVABILITY ?? env.observability ?? env.ROOK_OBSERVABILITY;
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on';
}

export function getDefaultObservabilityDir(rookHome?: string): string {
  const envDir = process.env.ROOK_OBSERVABILITY_DIR;
  if (envDir && envDir.trim().length > 0) {
    return path.resolve(envDir);
  }
  return path.join(getRookHomeDir(rookHome), 'observability');
}

function findExistingObservabilityFile(dir: string, sessionId: string): string | undefined {
  try {
    const suffix = `_${sessionId}.jsonl`;
    const matches = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(suffix))
      .sort();
    const last = matches[matches.length - 1];
    return last ? path.join(dir, last) : undefined;
  } catch {
    return undefined;
  }
}

export interface CreateObservabilityOptions {
  sessionId: string;
  sessionFilePath?: string;
  cwd: string;
  model: string;
  systemPrompt: string;
  instructions: readonly InstructionSource[];
  memoryIndex: readonly MemoryIndexItem[];
  tools: readonly AgentTool[];
  resumed?: boolean;
  rookHome?: string;
  observabilityDir?: string;
  filePath?: string;
}

export class ObservabilityLogger {
  private readonly filePath: string;
  private readonly sessionId: string;
  private callSeq = 0;
  private currentRunId: string | undefined;
  private currentTurn: number | undefined;
  private toolStartTimes = new Map<string, number>();

  private constructor(filePath: string, sessionId: string) {
    this.filePath = filePath;
    this.sessionId = sessionId;
  }

  static create(options: CreateObservabilityOptions): ObservabilityLogger {
    const cwd = path.resolve(options.cwd);
    let filePath: string;

    if (options.filePath) {
      filePath = path.resolve(options.filePath);
    } else {
      const baseDir = options.observabilityDir
        ? path.resolve(options.observabilityDir)
        : getDefaultObservabilityDir(options.rookHome);
      const dir = path.join(baseDir, encodeCwdSlug(cwd));
      const existing = options.resumed
        ? findExistingObservabilityFile(dir, options.sessionId)
        : undefined;

      if (existing) {
        filePath = existing;
      } else {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        filePath = path.join(dir, `${stamp}_${options.sessionId}.jsonl`);
      }
    }

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, '', 'utf8');
    }

    const logger = new ObservabilityLogger(filePath, options.sessionId);
    logger.writeRecord({
      type: 'session_start',
      timestamp: new Date().toISOString(),
      sessionId: options.sessionId,
      ...(options.sessionFilePath ? { sessionFilePath: options.sessionFilePath } : {}),
      cwd,
      model: options.model,
      systemPrompt: options.systemPrompt,
      instructions: options.instructions.map((i) => ({ scope: i.scope, path: i.path })),
      memoryIndex: options.memoryIndex.map((m) => ({
        key: m.key,
        scope: m.scope,
        summary: m.summary,
      })),
      tools: options.tools.map((t) => ({ name: t.name, description: t.description })),
      ...(options.resumed !== undefined ? { resumed: options.resumed } : {}),
    });

    return logger;
  }

  getFilePath(): string {
    return this.filePath;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  writeRecord(record: ObservabilityRecord): void {
    fs.appendFileSync(this.filePath, JSON.stringify(record) + '\n', 'utf8');
  }

  handleAgentEvent(event: AgentEvent): void {
    const now = new Date().toISOString();

    switch (event.type) {
      case 'agent_start': {
        this.currentRunId = crypto.randomUUID().slice(0, 8);
        this.currentTurn = 0;
        this.toolStartTimes.clear();
        this.writeRecord({
          type: 'run_start',
          timestamp: now,
          runId: this.currentRunId,
          prompt: event.prompt,
        });
        break;
      }

      case 'turn_start': {
        this.currentTurn = event.turn;
        break;
      }

      case 'tool_call_start': {
        this.toolStartTimes.set(event.toolCall.id, Date.now());
        this.writeRecord({
          type: 'tool_call_start',
          timestamp: now,
          ...(this.currentRunId ? { runId: this.currentRunId } : {}),
          turn: event.turn,
          toolCallId: event.toolCall.id,
          toolName: event.toolCall.name,
          arguments: event.toolCall.arguments,
          ...(event.toolCall.rawArguments !== undefined
            ? { rawArguments: event.toolCall.rawArguments }
            : {}),
        });
        break;
      }

      case 'tool_call_end': {
        const started = this.toolStartTimes.get(event.toolResult.toolCallId);
        this.toolStartTimes.delete(event.toolResult.toolCallId);
        const durationMs = started !== undefined ? Date.now() - started : undefined;
        this.writeRecord({
          type: 'tool_call_end',
          timestamp: now,
          ...(this.currentRunId ? { runId: this.currentRunId } : {}),
          turn: event.turn,
          toolCallId: event.toolResult.toolCallId,
          toolName: event.toolResult.toolName,
          ...(durationMs !== undefined ? { durationMs } : {}),
          output: event.toolResult.content,
          isError: event.toolResult.isError,
        });
        break;
      }

      case 'steering_injected': {
        this.writeRecord({
          type: 'steering_injected',
          timestamp: now,
          ...(this.currentRunId ? { runId: this.currentRunId } : {}),
          turn: event.turn,
          content: event.content,
        });
        break;
      }

      case 'agent_end': {
        this.writeRecord({
          type: 'run_end',
          timestamp: now,
          runId: this.currentRunId ?? 'unknown',
          reason: event.reason,
          turns: event.turns,
          usage: event.usage,
          ...(event.error ? { error: event.error.message } : {}),
        });
        this.currentRunId = undefined;
        this.currentTurn = undefined;
        this.toolStartTimes.clear();
        break;
      }
    }
  }

  logCompaction(params: {
    trigger: 'auto' | 'manual';
    tokensBefore: number;
    tokensAfter: number;
    firstKeptEntryId: string | null;
    summary: string;
  }): void {
    this.writeRecord({
      type: 'compaction',
      timestamp: new Date().toISOString(),
      ...params,
    });
  }

  logSessionEnd(exitCode: number): void {
    this.writeRecord({
      type: 'session_end',
      timestamp: new Date().toISOString(),
      sessionId: this.sessionId,
      exitCode,
    });
  }

  wrapProvider(provider: LLMProvider): LLMProvider {
    const logger = this;

    return {
      get name() {
        return provider.name;
      },
      get model() {
        return provider.model;
      },
      async *stream(
        context: StreamContext,
        options: StreamOptions = {},
      ): AsyncIterable<StreamEvent> {
        const callSeq = ++logger.callSeq;
        const runId = logger.currentRunId;
        const turn = logger.currentTurn;
        const model = options.model ?? provider.model;
        const startedAt = Date.now();

        let requestLogged = false;
        const rawChunks: unknown[] = [];
        const streamEvents: StreamEvent[] = [];
        let finalMessage: AssistantMessage | undefined;
        let partialMessage: AssistantMessage | undefined;
        let streamError: { name: string; message: string } | undefined;

        const logRequest = (providerRequestBody?: Record<string, unknown>): void => {
          if (requestLogged) return;
          requestLogged = true;
          const cleanOptions: { maxTokens?: number; temperature?: number } = {
            ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
            ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
          };
          logger.writeRecord({
            type: 'llm_request',
            timestamp: new Date().toISOString(),
            callSeq,
            ...(runId ? { runId } : {}),
            ...(turn !== undefined ? { turn } : {}),
            provider: provider.name,
            model,
            ...(context.systemPrompt !== undefined ? { systemPrompt: context.systemPrompt } : {}),
            messages: context.messages,
            ...(context.tools !== undefined ? { tools: context.tools } : {}),
            ...(Object.keys(cleanOptions).length > 0 ? { options: cleanOptions } : {}),
            ...(providerRequestBody !== undefined ? { providerRequestBody } : {}),
          });
        };

        const upstreamTrace = options.trace;
        const trace: RawLLMTrace = {
          onRawRequest: (info) => {
            logRequest(info.body);
            upstreamTrace?.onRawRequest?.(info);
          },
          onRawChunk: (chunk) => {
            rawChunks.push(chunk);
            upstreamTrace?.onRawChunk?.(chunk);
          },
        };

        try {
          const inner = provider.stream(context, { ...options, trace });
          for await (const event of inner) {
            if (!requestLogged) {
              logRequest();
            }
            streamEvents.push(event);
            if (event.type === 'done') {
              finalMessage = event.message;
            } else if (event.type === 'error') {
              streamError = { name: event.error.name, message: event.error.message };
              if (event.partialMessage) {
                partialMessage = event.partialMessage;
              }
            }
            yield event;
          }
          if (!requestLogged) {
            logRequest();
          }
        } catch (err) {
          if (!requestLogged) {
            logRequest();
          }
          const e = err instanceof Error ? err : new Error(String(err));
          streamError = { name: e.name, message: e.message };
          throw err;
        } finally {
          logger.writeRecord({
            type: 'llm_response',
            timestamp: new Date().toISOString(),
            callSeq,
            ...(runId ? { runId } : {}),
            ...(turn !== undefined ? { turn } : {}),
            provider: provider.name,
            model,
            durationMs: Date.now() - startedAt,
            ...(finalMessage ? { message: finalMessage } : {}),
            ...(partialMessage ? { partialMessage } : {}),
            streamEvents,
            ...(rawChunks.length > 0 ? { rawChunks } : {}),
            ...(streamError ? { error: streamError } : {}),
          });
        }
      },
    };
  }
}
