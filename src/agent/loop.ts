import type {
  AssistantMessage,
  Message,
  StopReason,
  Tool,
  ToolCall,
  ToolResult,
  ToolResultMessage,
  Usage,
} from '../ai/types.ts';
import type {
  AgentConfig,
  AgentEvent,
  AgentRunOptions,
  AgentRunResult,
  AgentStopStatus,
  AgentTool,
} from './types.ts';
import { evaluateToolSafety } from './safety.ts';
import { validateToolArguments } from './validate.ts';

export const DEFAULT_MAX_TURNS = 20;

function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 };
}

function addUsage(acc: Usage, delta?: Usage): void {
  if (!delta) return;
  acc.inputTokens += delta.inputTokens;
  acc.outputTokens += delta.outputTokens;
  acc.cachedTokens += delta.cachedTokens;
  acc.totalTokens += delta.totalTokens;
}

function toToolDefinitions(tools: readonly AgentTool[]): Tool[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
}

interface PreparedCall {
  index: number;
  toolCall: ToolCall;
  tool: AgentTool | undefined;
  validationError: string | undefined;
}

async function checkToolSafety(
  toolCall: ToolCall,
  config: AgentConfig,
  approvedPatterns: Set<string>,
): Promise<{ allowed: true } | { allowed: false; errorContent: string }> {
  if (config.safety === false) {
    return { allowed: true };
  }

  const evaluation = evaluateToolSafety(toolCall, config.cwd, config.safety);
  if (evaluation.decision === 'deny') {
    return { allowed: false, errorContent: evaluation.reason };
  }

  if (evaluation.decision === 'prompt') {
    const key = evaluation.patternKey ?? toolCall.name;
    if (approvedPatterns.has(key)) {
      return { allowed: true };
    }
    if (config.onPermissionRequest) {
      const decision = await config.onPermissionRequest({
        toolCall,
        reason: evaluation.reason,
        summary: evaluation.summary,
        patternKey: key,
      });
      if (decision === 'deny') {
        return {
          allowed: false,
          errorContent: `Permission denied by user for ${evaluation.summary} (${evaluation.reason}).`,
        };
      }
      if (decision === 'allow_session') {
        approvedPatterns.add(key);
      }
    }
  }

  return { allowed: true };
}

async function executePreparedCall(
  prepared: PreparedCall,
  config: AgentConfig,
  approvedPatterns: Set<string>,
  signal: AbortSignal,
): Promise<ToolResult> {
  const { toolCall, tool, validationError } = prepared;
  if (!tool) {
    return {
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      content: `Unknown tool "${toolCall.name}".`,
      isError: true,
    };
  }
  if (validationError) {
    return {
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      content: validationError,
      isError: true,
    };
  }

  const gate = await checkToolSafety(toolCall, config, approvedPatterns);
  if (!gate.allowed) {
    return {
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      content: gate.errorContent,
      isError: true,
    };
  }

  try {
    const out = await tool.execute(toolCall.arguments, {
      cwd: config.cwd,
      signal,
      toolCallId: toolCall.id,
    });
    return {
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      content: out.content,
      isError: Boolean(out.isError),
    };
  } catch (err) {
    return {
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      content: `Tool "${toolCall.name}" threw an unexpected error: ${
        err instanceof Error ? err.message : String(err)
      }`,
      isError: true,
    };
  }
}

async function executeToolCallsInBatches(
  toolCalls: readonly ToolCall[],
  toolMap: ReadonlyMap<string, AgentTool>,
  config: AgentConfig,
  approvedPatterns: Set<string>,
  signal: AbortSignal,
  turn: number,
  emit: (event: AgentEvent) => void,
): Promise<ToolResult[]> {
  const prepared: PreparedCall[] = toolCalls.map((toolCall, index) => {
    const tool = toolMap.get(toolCall.name);
    if (!tool) {
      return { index, toolCall, tool: undefined, validationError: undefined };
    }
    const validation = validateToolArguments(tool, toolCall);
    return {
      index,
      toolCall,
      tool,
      validationError: validation.ok ? undefined : validation.error,
    };
  });

  const canRunParallel = (item: PreparedCall): boolean => {
    if (item.tool === undefined || item.validationError !== undefined) return false;
    if (item.tool.concurrency !== 'parallel') return false;
    if (config.safety !== false && config.onPermissionRequest) {
      const ev = evaluateToolSafety(item.toolCall, config.cwd, config.safety);
      if (ev.decision === 'prompt' && !approvedPatterns.has(ev.patternKey ?? item.toolCall.name)) {
        return false;
      }
    }
    return true;
  };

  const results: ToolResult[] = new Array<ToolResult>(prepared.length);

  // Group contiguous parallel-safe calls into Promise.all batches; run serial calls one by one.
  let i = 0;
  while (i < prepared.length) {
    if (signal.aborted) {
      break;
    }

    const current = prepared[i]!;
    if (!canRunParallel(current)) {
      emit({ type: 'tool_call_start', turn, toolCall: current.toolCall });
      const res = await executePreparedCall(current, config, approvedPatterns, signal);
      results[current.index] = res;
      emit({ type: 'tool_call_end', turn, toolResult: res });
      i++;
      continue;
    }

    const batch: PreparedCall[] = [current];
    let j = i + 1;
    while (j < prepared.length) {
      const next = prepared[j]!;
      if (!canRunParallel(next)) break;
      batch.push(next);
      j++;
    }

    for (const item of batch) {
      emit({ type: 'tool_call_start', turn, toolCall: item.toolCall });
    }

    const batchResults = await Promise.all(
      batch.map((item) => executePreparedCall(item, config, approvedPatterns, signal)),
    );

    for (let k = 0; k < batch.length; k++) {
      const item = batch[k]!;
      const res = batchResults[k]!;
      results[item.index] = res;
      emit({ type: 'tool_call_end', turn, toolResult: res });
    }

    i = j;
  }

  return results.filter((r): r is ToolResult => r !== undefined);
}

export async function runAgent(
  prompt: string,
  config: AgentConfig,
  options: AgentRunOptions = {},
): Promise<AgentRunResult> {
  const maxTurns = config.maxTurns ?? DEFAULT_MAX_TURNS;
  const controller = new AbortController();
  const signal = options.signal ?? controller.signal;
  const emit = options.onEvent ?? (() => {});

  const toolMap = new Map<string, AgentTool>();
  for (const tool of config.tools) {
    toolMap.set(tool.name, tool);
  }
  const toolDefs = toToolDefinitions(config.tools);

  const messages: Message[] = [...(options.initialMessages ?? []), { role: 'user', content: prompt }];
  const approvedPatterns = config.approvedPatterns ?? new Set<string>();
  const totalUsage = emptyUsage();
  let lastUsage: Usage | undefined;
  let turns = 0;
  let finalText = '';

  const finish = (reason: AgentStopStatus, error?: Error): AgentRunResult => {
    emit({
      type: 'agent_end',
      reason,
      turns,
      messages,
      usage: totalUsage,
      ...(error ? { error } : {}),
    });
    return {
      reason,
      turns,
      messages,
      finalText,
      usage: totalUsage,
      ...(lastUsage ? { lastUsage } : {}),
      ...(error ? { error } : {}),
    };
  };

  emit({ type: 'agent_start', prompt });

  while (turns < maxTurns) {
    if (signal.aborted) {
      return finish('aborted');
    }

    turns++;
    emit({ type: 'turn_start', turn: turns });

    let assistantMessage: AssistantMessage | undefined;
    let streamError: Error | undefined;
    let partialAborted = false;

    for await (const event of config.provider.stream(
      {
        ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
        messages,
        ...(toolDefs.length > 0 ? { tools: toolDefs } : {}),
      },
      {
        signal,
        ...(config.model ? { model: config.model } : {}),
        ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
        ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
      },
    )) {
      emit({ type: 'stream_event', event });
      if (event.type === 'done') {
        assistantMessage = event.message;
      } else if (event.type === 'error') {
        streamError = event.error;
        if (event.partialMessage) {
          addUsage(totalUsage, event.partialMessage.usage);
          partialAborted = event.partialMessage.stopReason === 'aborted';
          if (event.partialMessage.content) {
            finalText = event.partialMessage.content;
          }
        }
      }
    }

    if (streamError || !assistantMessage) {
      if (signal.aborted || partialAborted) {
        emit({ type: 'turn_end', turn: turns, stopReason: 'aborted' });
        return finish('aborted');
      }
      const err = streamError ?? new Error('Provider stream ended without a completion message.');
      emit({ type: 'turn_end', turn: turns, stopReason: 'error' });
      return finish('error', err);
    }

    addUsage(totalUsage, assistantMessage.usage);
    if (assistantMessage.usage) {
      lastUsage = assistantMessage.usage;
    }
    if (assistantMessage.content.length > 0) {
      finalText = assistantMessage.content;
    }
    messages.push(assistantMessage);
    emit({ type: 'message_complete', turn: turns, message: assistantMessage });

    // Cutoff guard: reject tool calls when stopReason is 'length' (arguments may be truncated)
    if (assistantMessage.stopReason === 'length') {
      if (assistantMessage.toolCalls.length === 0) {
        emit({ type: 'turn_end', turn: turns, stopReason: 'length' });
        return finish('completed');
      }

      for (const toolCall of assistantMessage.toolCalls) {
        emit({ type: 'tool_call_start', turn: turns, toolCall });
        const rejected: ToolResult = {
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          content:
            'Tool call rejected: assistant response reached max_tokens (stopReason=length) and tool arguments may be truncated. Please continue with smaller tool calls or a concise response.',
          isError: true,
        };
        emit({ type: 'tool_call_end', turn: turns, toolResult: rejected });
        const toolMsg: ToolResultMessage = {
          role: 'tool',
          toolCallId: rejected.toolCallId,
          toolName: rejected.toolName,
          content: rejected.content,
          isError: true,
        };
        messages.push(toolMsg);
      }

      emit({ type: 'turn_end', turn: turns, stopReason: 'length' });
      continue;
    }

    if (assistantMessage.toolCalls.length === 0) {
      const steeringBatch = options.consumeSteeringMessages?.() ?? [];
      const injected = steeringBatch.map((s) => s.trim()).filter((s) => s.length > 0);
      if (injected.length > 0 && turns < maxTurns) {
        for (const content of injected) {
          messages.push({ role: 'user', content });
          emit({ type: 'steering_injected', turn: turns, content });
        }
        emit({ type: 'turn_end', turn: turns, stopReason: assistantMessage.stopReason });
        continue;
      }
      const stopReason: StopReason = assistantMessage.stopReason;
      emit({ type: 'turn_end', turn: turns, stopReason });
      return finish('completed');
    }

    const toolResults = await executeToolCallsInBatches(
      assistantMessage.toolCalls,
      toolMap,
      config,
      approvedPatterns,
      signal,
      turns,
      emit,
    );

    const resultIds = new Set(toolResults.map((r) => r.toolCallId));
    for (const res of toolResults) {
      messages.push({
        role: 'tool',
        toolCallId: res.toolCallId,
        toolName: res.toolName,
        content: res.content,
        isError: res.isError,
      });
    }

    if (signal.aborted) {
      // Keep assistant tool_calls paired with tool results so multi-turn history stays valid
      for (const tc of assistantMessage.toolCalls) {
        if (!resultIds.has(tc.id)) {
          const abortedResult: ToolResult = {
            toolCallId: tc.id,
            toolName: tc.name,
            content: 'Tool call aborted by user.',
            isError: true,
          };
          emit({ type: 'tool_call_end', turn: turns, toolResult: abortedResult });
          messages.push({
            role: 'tool',
            toolCallId: abortedResult.toolCallId,
            toolName: abortedResult.toolName,
            content: abortedResult.content,
            isError: true,
          });
        }
      }
      emit({ type: 'turn_end', turn: turns, stopReason: 'aborted' });
      return finish('aborted');
    }

    // Inject any pending steering messages right after the current tool batch finishes
    const steeringBatch = options.consumeSteeringMessages?.() ?? [];
    for (const rawSteer of steeringBatch) {
      const content = rawSteer.trim();
      if (!content) continue;
      messages.push({ role: 'user', content });
      emit({ type: 'steering_injected', turn: turns, content });
    }

    emit({ type: 'turn_end', turn: turns, stopReason: assistantMessage.stopReason });
  }

  return finish('max_turns');
}
  