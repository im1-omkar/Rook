#!/usr/bin/env bun
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_MODEL, OpenAIProvider } from '../ai/openai-provider.ts';
import type { LLMProvider } from '../ai/types.ts';
import { DEFAULT_MAX_TURNS, runAgent } from '../agent/loop.ts';
import type { AgentEvent } from '../agent/types.ts';
import { buildSessionSystemPrompt } from '../memory/memory-store.ts';
import {
  isObservabilityEnabled,
  ObservabilityLogger,
} from '../observability/logger.ts';
import { createDefaultTools } from '../tools/index.ts';
import {
  compactSession,
  estimateContextTokens,
  resolveContextWindow,
  SessionManager,
  shouldAutoCompact,
} from '../session/index.ts';
import { runTui } from '../tui/app.ts';

const ROOK_VERSION = '0.1.0';

const DEFAULT_SYSTEM_PROMPT = [
  'You are rook, a concise terminal-based AI coding agent.',
  'Use the provided tools (read, write, edit, bash) to inspect files, make exact edits, and verify changes.',
  'Prefer reading files before editing them. Keep responses accurate and grounded in observed tool output.',
].join('\n');

export interface CliOptions {
  prompt: string;
  model?: string;
  baseURL?: string;
  maxTurns: number;
  maxTokens?: number;
  contextWindow?: number;
  cwd: string;
  resume?: boolean | string;
  session?: string;
  noSession: boolean;
  noObservability: boolean;
  print: boolean;
  help: boolean;
}

function loadDotEnvIfPresent(cwd: string): void {
  const envPath = path.join(cwd, '.env');
  let raw: string;
  try {
    raw = fs.readFileSync(envPath, 'utf8');
  } catch {
    return;
  }

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function parsePositiveInt(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flagName} must be a positive integer, got "${raw}".`);
  }
  return parsed;
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  // Pre-extract optional-value --resume / -r before node:util parseArgs
  let resume: boolean | string | undefined;
  const filteredArgv: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      filteredArgv.push(...argv.slice(i));
      break;
    }
    if (arg.startsWith('--resume=')) {
      const val = arg.slice('--resume='.length).trim();
      resume = val.length > 0 ? val : true;
      continue;
    }
    if (arg === '--resume' || arg === '-r') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        resume = next;
        i++;
      } else {
        resume = true;
      }
      continue;
    }
    filteredArgv.push(arg);
  }

  const { values, positionals } = parseArgs({
    args: filteredArgv,
    allowPositionals: true,
    options: {
      model: { type: 'string', short: 'm' },
      'base-url': { type: 'string' },
      'max-turns': { type: 'string' },
      'max-tokens': { type: 'string' },
      'context-window': { type: 'string' },
      cwd: { type: 'string' },
      session: { type: 'string' },
      'no-session': { type: 'boolean', default: false },
      'no-observability': { type: 'boolean', default: false },
      print: { type: 'boolean', short: 'p', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  const maxTurns = parsePositiveInt(values['max-turns'], '--max-turns') ?? DEFAULT_MAX_TURNS;
  const maxTokens = parsePositiveInt(values['max-tokens'], '--max-tokens');
  const contextWindow = parsePositiveInt(values['context-window'], '--context-window');
  const cwd = path.resolve(values.cwd ?? process.cwd());

  return {
    prompt: positionals.join(' ').trim(),
    ...(values.model ? { model: values.model } : {}),
    ...(values['base-url'] ? { baseURL: values['base-url'] } : {}),
    maxTurns,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    cwd,
    ...(resume !== undefined ? { resume } : {}),
    ...(values.session ? { session: values.session } : {}),
    noSession: Boolean(values['no-session']),
    noObservability: Boolean(values['no-observability']),
    print: Boolean(values.print),
    help: Boolean(values.help),
  };
}

async function readStdinIfPiped(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

function printHelp(): void {
  process.stdout.write(
    [
      'Usage: rook [options] [prompt]',
      '',
      'Starts an interactive pi-style TUI when run in a terminal.',
      'Pass -p/--print (or pipe stdin/stdout) for single-shot non-interactive output.',
      '',
      'Options:',
      `  -m, --model <id>          Model ID (default: ROOK_MODEL or ${DEFAULT_MODEL})`,
      '      --base-url <url>      OpenAI-compatible base URL (default: NVIDIA NIM or OpenAI)',
      `      --max-turns <n>       Maximum agent turns per prompt (default: ${DEFAULT_MAX_TURNS})`,
      '      --max-tokens <n>      Optional max completion tokens per turn',
      '      --context-window <n>  Override model context window tokens (auto-compact at 80%)',
      '      --cwd <dir>           Working directory for file/bash tools (default: cwd)',
      '  -r, --resume [id|path]    Resume the most recent session or a matching session ID/path',
      '      --session <path>      Use or create a specific JSONL session file',
      '      --no-session          Disable JSONL session persistence',
      '      --no-observability    Disable observability JSONL tracing for this run',
      '  -p, --print               Print response non-interactively and exit',
      '  -h, --help                Show this help message',
      '',
      'Environment:',
      '  NVIDIA_API_KEY            API key for NVIDIA NIM (https://integrate.api.nvidia.com/v1)',
      '  OPENAI_API_KEY            API key for OpenAI or custom OpenAI-compatible endpoint',
      '  OPENAI_BASE_URL           Override base URL',
      '  ROOK_MODEL                Override default model',
      '  ROOK_CONTEXT_WINDOW       Override model context window size',
      '  ROOK_SESSIONS_DIR         Override directory for JSONL session files',
      '  OBSERVABILITY             Set to true to log full LLM & tool JSONL traces per session',
      '  ROOK_OBSERVABILITY_DIR    Override directory for observability JSONL files',
      '',
    ].join('\n'),
  );
}

export async function runCli(
  argv: readonly string[],
  providerOverride?: LLMProvider,
): Promise<number> {
  let opts: CliOptions;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (opts.help) {
    printHelp();
    return 0;
  }

  const packageRoot = path.resolve(import.meta.dir, '../..');
  const envDirs = [...new Set([opts.cwd, path.join(os.homedir(), '.rook'), packageRoot])];
  for (const dir of envDirs) {
    loadDotEnvIfPresent(dir);
  }

  const isInteractive = !opts.print && Boolean(process.stdin.isTTY && process.stdout.isTTY);

  let prompt = opts.prompt;
  if (!isInteractive && !prompt) {
    prompt = await readStdinIfPiped();
  }
  if (!isInteractive && !prompt) {
    printHelp();
    return 1;
  }

  let provider: LLMProvider;
  try {
    provider =
      providerOverride ??
      new OpenAIProvider({
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      });
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  let session: SessionManager | undefined;
  try {
    if (opts.resume !== undefined && opts.resume !== false) {
      session =
        opts.resume === true
          ? SessionManager.continueRecent(opts.cwd) ?? undefined
          : SessionManager.findByQuery(opts.cwd, opts.resume) ?? undefined;
      if (!session) {
        const target = opts.resume === true ? `for ${opts.cwd}` : `matching "${opts.resume}"`;
        process.stderr.write(`Error: No saved session found ${target}.\n`);
        return 1;
      }
    } else if (opts.session) {
      const resolvedSessionPath = path.resolve(opts.cwd, opts.session);
      session = fs.existsSync(resolvedSessionPath)
        ? SessionManager.open(resolvedSessionPath)
        : SessionManager.create({
            cwd: opts.cwd,
            model: provider.model,
            sessionPath: resolvedSessionPath,
          });
    } else if (isInteractive && !opts.noSession) {
      session = SessionManager.create({
        cwd: opts.cwd,
        model: provider.model,
      });
    } else if (opts.noSession) {
      session = SessionManager.inMemory(opts.cwd, provider.model);
    }
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (isInteractive) {
    return runTui({
      provider,
      tools: createDefaultTools(),
      cwd: opts.cwd,
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      maxTurns: opts.maxTurns,
      ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      ...(opts.contextWindow !== undefined ? { contextWindow: opts.contextWindow } : {}),
      ...(prompt ? { initialPrompt: prompt } : {}),
      ...(session ? { session } : {}),
      ...(opts.noObservability ? { observability: false } : {}),
      version: ROOK_VERSION,
    });
  }

  const tools = createDefaultTools();
  const initialContext = session ? session.buildContext() : undefined;
  const activeModel = opts.model ?? initialContext?.model ?? provider.model;
  const promptContext = buildSessionSystemPrompt({
    basePrompt: DEFAULT_SYSTEM_PROMPT,
    cwd: opts.cwd,
  });
  const resolvedSystemPrompt = promptContext.systemPrompt;
  const sessionFilePath = session?.getFilePath();
  const observability =
    !opts.noObservability && isObservabilityEnabled()
      ? ObservabilityLogger.create({
          sessionId: session?.getSessionId() ?? crypto.randomUUID().slice(0, 12),
          ...(sessionFilePath ? { sessionFilePath } : {}),
          cwd: opts.cwd,
          model: activeModel,
          systemPrompt: resolvedSystemPrompt,
          instructions: promptContext.instructions,
          memoryIndex: promptContext.memoryIndexItems,
          tools,
          resumed: Boolean(initialContext && initialContext.messages.length > 0),
        })
      : undefined;
  const activeProvider = observability ? observability.wrapProvider(provider) : provider;

  if (session) {
    session.appendMessage({ role: 'user', content: prompt });
  }

  const abortController = new AbortController();
  let sigintCount = 0;

  const onSigint = () => {
    sigintCount++;
    if (sigintCount === 1) {
      process.stderr.write('\n[rook] Interrupting... (press Ctrl+C again to force exit)\n');
      abortController.abort();
    } else {
      process.stderr.write('\n[rook] Force exiting.\n');
      process.exit(130);
    }
  };

  const onSigterm = () => {
    abortController.abort();
  };

  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  let streamedTextOnLine = false;

  const handleEvent = (event: AgentEvent): void => {
    observability?.handleAgentEvent(event);
    switch (event.type) {
      case 'stream_event':
        if (event.event.type === 'text_delta') {
          process.stdout.write(event.event.delta);
          streamedTextOnLine = !event.event.delta.endsWith('\n');
        }
        break;
      case 'message_complete':
        session?.appendMessage(event.message);
        if (streamedTextOnLine) {
          process.stdout.write('\n');
          streamedTextOnLine = false;
        }
        break;
      case 'tool_call_start': {
        if (streamedTextOnLine) {
          process.stdout.write('\n');
          streamedTextOnLine = false;
        }
        process.stderr.write(`[tool] ${event.toolCall.name} ...\n`);
        break;
      }
      case 'tool_call_end': {
        session?.appendMessage({
          role: 'tool',
          toolCallId: event.toolResult.toolCallId,
          toolName: event.toolResult.toolName,
          content: event.toolResult.content,
          isError: event.toolResult.isError,
        });
        const status = event.toolResult.isError ? 'error' : 'ok';
        process.stderr.write(`[tool] ${event.toolResult.toolName} -> ${status}\n`);
        break;
      }
      case 'steering_injected': {
        session?.appendMessage({ role: 'user', content: event.content });
        break;
      }
      case 'agent_end': {
        if (streamedTextOnLine) {
          process.stdout.write('\n');
          streamedTextOnLine = false;
        }
        const { inputTokens, outputTokens, cachedTokens } = event.usage;
        process.stderr.write(
          `[done] status=${event.reason} turns=${event.turns} tokens(in=${inputTokens}, out=${outputTokens}, cached=${cachedTokens})\n`,
        );
        if (event.error) {
          process.stderr.write(`[error] ${event.error.message}\n`);
        }
        break;
      }
    }
  };

  let exitCode = 1;
  try {
    const result = await runAgent(
      prompt,
      {
        provider: activeProvider,
        tools,
        cwd: opts.cwd,
        model: activeModel,
        systemPrompt: resolvedSystemPrompt,
        maxTurns: opts.maxTurns,
        ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      },
      {
        signal: abortController.signal,
        ...(initialContext ? { initialMessages: initialContext.messages } : {}),
        onEvent: handleEvent,
      },
    );

    if (session && result.reason !== 'aborted' && result.reason !== 'error') {
      const updatedMsgs = session.buildContext().messages;
      const contextTokens = estimateContextTokens(updatedMsgs, result.lastUsage);
      const contextWindow = resolveContextWindow(activeModel, opts.contextWindow);
      if (shouldAutoCompact({ contextTokens, contextWindow })) {
        const compRes = await compactSession({
          session,
          provider: activeProvider,
          model: activeModel,
          signal: abortController.signal,
          ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
          reportedTokensBefore: contextTokens,
          trigger: 'auto',
        });
        if (compRes.compacted && compRes.entry) {
          observability?.logCompaction({
            trigger: 'auto',
            tokensBefore: compRes.tokensBefore,
            tokensAfter: compRes.tokensAfter,
            firstKeptEntryId: compRes.entry.firstKeptEntryId,
            summary: compRes.entry.summary,
          });
        }
      }
    }

    switch (result.reason) {
      case 'completed':
        exitCode = 0;
        break;
      case 'aborted':
        exitCode = 130;
        break;
      case 'max_turns':
        exitCode = 2;
        break;
      case 'error':
        exitCode = 1;
        break;
    }
    return exitCode;
  } finally {
    observability?.logSessionEnd(exitCode);
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
