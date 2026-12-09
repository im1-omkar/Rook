import type { LLMProvider, Message, Usage } from '../ai/types.ts';
import { createCompactionSummaryMessages, type SessionManager } from './session-manager.ts';
import type { CompactionEntry, MessageEntry, SessionEntry } from './types.ts';

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_COMPACTION_THRESHOLD = 0.8;
export const DEFAULT_KEEP_RECENT_TOKENS = 16_000;

export function resolveContextWindow(model: string, override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  const envRaw = process.env.ROOK_CONTEXT_WINDOW;
  if (envRaw) {
    const parsed = Number.parseInt(envRaw, 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }

  const lower = model.toLowerCase();
  if (lower.includes('claude')) return 200_000;
  if (lower.includes('gemini-2') || lower.includes('gemini-1.5') || lower.includes('gemini-4')) {
    return 1_000_000;
  }
  if (lower.includes('o1') || lower.includes('o3') || lower.includes('o4') || lower.includes('gpt-5')) {
    return 200_000;
  }
  return DEFAULT_CONTEXT_WINDOW;
}

export function estimateMessageTokens(message: Message): number {
  let chars = 16; // role & framing overhead
  chars += message.content.length;
  if (message.role === 'assistant') {
    if (message.reasoning) chars += message.reasoning.length;
    for (const tc of message.toolCalls) {
      chars += tc.name.length + (tc.rawArguments?.length ?? JSON.stringify(tc.arguments).length) + 16;
    }
  } else if (message.role === 'tool') {
    chars += message.toolName.length + message.toolCallId.length;
  }
  return Math.max(1, Math.ceil(chars / 4));
}

export function estimateMessagesTokens(messages: readonly Message[]): number {
  let total = 0;
  for (const m of messages) {
    total += estimateMessageTokens(m);
  }
  return total;
}

export function estimateContextTokens(
  messages: readonly Message[],
  lastUsage?: Usage,
): number {
  if (lastUsage) {
    const reported = Math.max(lastUsage.totalTokens, lastUsage.inputTokens + lastUsage.outputTokens);
    if (reported > 0) {
      return reported;
    }
  }
  return estimateMessagesTokens(messages);
}

export function shouldAutoCompact(params: {
  contextTokens: number;
  contextWindow: number;
  threshold?: number;
}): boolean {
  const threshold = params.threshold ?? DEFAULT_COMPACTION_THRESHOLD;
  if (params.contextWindow <= 0) return false;
  return params.contextTokens >= Math.floor(params.contextWindow * threshold);
}

export interface CompactionSplit {
  previousSummary?: string;
  entriesToSummarize: MessageEntry[];
  keptEntries: MessageEntry[];
  firstKeptEntryId: string | null;
  tokensBefore: number;
}

export function selectCompactionSplit(
  branchEntries: readonly SessionEntry[],
  options?: { keepRecentTokens?: number; force?: boolean; reportedTokensBefore?: number },
): CompactionSplit | null {
  let lastCompactionIdx = -1;
  let previousSummary: string | undefined;

  for (let i = 0; i < branchEntries.length; i++) {
    const entry = branchEntries[i]!;
    if (entry.type === 'compaction') {
      lastCompactionIdx = i;
      previousSummary = entry.summary;
    }
  }

  const activeMessageEntries: MessageEntry[] = [];
  if (lastCompactionIdx >= 0) {
    const comp = branchEntries[lastCompactionIdx] as CompactionEntry;
    if (comp.firstKeptEntryId !== null) {
      const keptIdx = branchEntries.findIndex((e) => e.id === comp.firstKeptEntryId);
      if (keptIdx >= 0 && keptIdx < lastCompactionIdx) {
        for (let i = keptIdx; i < lastCompactionIdx; i++) {
          const e = branchEntries[i]!;
          if (e.type === 'message') activeMessageEntries.push(e);
        }
      }
    }
    for (let i = lastCompactionIdx + 1; i < branchEntries.length; i++) {
      const e = branchEntries[i]!;
      if (e.type === 'message') activeMessageEntries.push(e);
    }
  } else {
    for (const e of branchEntries) {
      if (e.type === 'message') activeMessageEntries.push(e);
    }
  }

  if (activeMessageEntries.length === 0) {
    return null;
  }

  const keepRecentTokens = options?.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS;

  // Find valid user-message boundaries so we never split mid-turn or orphan tool results
  const userIndices: number[] = [];
  for (let i = 0; i < activeMessageEntries.length; i++) {
    if (activeMessageEntries[i]!.message.role === 'user') {
      userIndices.push(i);
    }
  }

  // Pick the earliest user turn that keeps ~keepRecentTokens while still summarizing older turns
  let splitIdx = -1;
  if (userIndices.length >= 2) {
    let recentTokens = 0;
    let chosenUserPos = userIndices.length - 1;
    for (let u = userIndices.length - 1; u >= 1; u--) {
      const start = userIndices[u]!;
      const end = u + 1 < userIndices.length ? userIndices[u + 1]! : activeMessageEntries.length;
      let turnTokens = 0;
      for (let m = start; m < end; m++) {
        turnTokens += estimateMessageTokens(activeMessageEntries[m]!.message);
      }
      if (u < userIndices.length - 1 && recentTokens + turnTokens > keepRecentTokens) {
        break;
      }
      recentTokens += turnTokens;
      chosenUserPos = u;
    }
    splitIdx = userIndices[chosenUserPos]!;
  } else if (options?.force) {
    // Manual compaction with only 1 turn: summarize everything
    splitIdx = activeMessageEntries.length;
  } else {
    return null;
  }

  const entriesToSummarize = activeMessageEntries.slice(0, splitIdx);
  const keptEntries = activeMessageEntries.slice(splitIdx);
  if (entriesToSummarize.length === 0 && !previousSummary) {
    return null;
  }

  const estimatedTotal =
    (previousSummary ? Math.ceil(previousSummary.length / 4) : 0) +
    estimateMessagesTokens(activeMessageEntries.map((e) => e.message));

  return {
    ...(previousSummary !== undefined ? { previousSummary } : {}),
    entriesToSummarize,
    keptEntries,
    firstKeptEntryId: keptEntries[0]?.id ?? null,
    tokensBefore: options?.reportedTokensBefore ?? estimatedTotal,
  };
}

function formatMessagesForSummary(
  previousSummary: string | undefined,
  entries: readonly MessageEntry[],
): string {
  const parts: string[] = [];
  if (previousSummary) {
    parts.push('## Earlier Summary\n' + previousSummary.trim());
  }
  if (entries.length > 0) {
    parts.push('## Conversation Turns to Summarize');
    for (const entry of entries) {
      const msg = entry.message;
      if (msg.role === 'user') {
        parts.push(`[user]: ${msg.content}`);
      } else if (msg.role === 'assistant') {
        const calls =
          msg.toolCalls.length > 0
            ? ` (tool calls: ${msg.toolCalls.map((t) => `${t.name}(${JSON.stringify(t.arguments)})`).join(', ')})`
            : '';
        parts.push(`[assistant]${calls}: ${msg.content || '(tool calls only)'}`);
      } else {
        const snippet =
          msg.content.length > 600
            ? msg.content.slice(0, 450) + '\n...[truncated]...\n' + msg.content.slice(-120)
            : msg.content;
        parts.push(`[tool:${msg.toolName}${msg.isError ? ' ERROR' : ''}]: ${snippet}`);
      }
    }
  }
  return parts.join('\n\n');
}

export interface CompactSessionOptions {
  session: SessionManager;
  provider: LLMProvider;
  model?: string;
  signal?: AbortSignal;
  maxTokens?: number;
  keepRecentTokens?: number;
  reportedTokensBefore?: number;
  trigger?: 'auto' | 'manual';
  force?: boolean;
}

export interface CompactSessionResult {
  compacted: boolean;
  entry?: CompactionEntry;
  tokensBefore: number;
  tokensAfter: number;
  keptMessageCount: number;
  usage?: Usage;
}

export async function compactSession(
  options: CompactSessionOptions,
): Promise<CompactSessionResult> {
  const branchEntries = options.session.getBranchPath();
  const split = selectCompactionSplit(branchEntries, {
    ...(options.keepRecentTokens !== undefined ? { keepRecentTokens: options.keepRecentTokens } : {}),
    ...(options.force !== undefined ? { force: options.force } : {}),
    ...(options.reportedTokensBefore !== undefined
      ? { reportedTokensBefore: options.reportedTokensBefore }
      : {}),
  });

  if (!split) {
    return {
      compacted: false,
      tokensBefore: options.reportedTokensBefore ?? 0,
      tokensAfter: options.reportedTokensBefore ?? 0,
      keptMessageCount: 0,
    };
  }

  const transcript = formatMessagesForSummary(split.previousSummary, split.entriesToSummarize);

  let summary = '';
  let usage: Usage | undefined;

  for await (const event of options.provider.stream(
    {
      systemPrompt: [
        'Summarize the conversation accurately and concisely so coding work can continue seamlessly.',
        'Include: (1) user goals and constraints, (2) files read/created/edited and exact symbols/paths, (3) commands run and test results, (4) errors encountered, and (5) current state and next steps.',
      ].join('\n'),
      messages: [
        {
          role: 'user',
          content: `Produce a structured handoff summary of the following context:\n\n${transcript}`,
        },
      ],
    },
    {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    },
  )) {
    if (event.type === 'text_delta') {
      summary += event.delta;
    } else if (event.type === 'done') {
      if (event.message.usage) {
        usage = event.message.usage;
      }
      if (!summary && event.message.content) {
        summary = event.message.content;
      }
    } else if (event.type === 'error') {
      throw event.error;
    }
  }

  const trimmedSummary = summary.trim();
  if (!trimmedSummary) {
    return {
      compacted: false,
      tokensBefore: split.tokensBefore,
      tokensAfter: split.tokensBefore,
      keptMessageCount: split.keptEntries.length,
      ...(usage ? { usage } : {}),
    };
  }

  const tokensAfter =
    estimateMessagesTokens(createCompactionSummaryMessages(trimmedSummary)) +
    estimateMessagesTokens(split.keptEntries.map((e) => e.message));

  const entry = options.session.appendCompaction({
    summary: trimmedSummary,
    firstKeptEntryId: split.firstKeptEntryId,
    tokensBefore: split.tokensBefore,
    tokensAfter,
    trigger: options.trigger ?? 'manual',
  });

  return {
    compacted: true,
    entry,
    tokensBefore: split.tokensBefore,
    tokensAfter,
    keptMessageCount: split.keptEntries.length,
    ...(usage ? { usage } : {}),
  };
}
