#!/usr/bin/env bun
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_MODEL, OpenAIProvider } from '../ai/openai-provider.ts';
import type { LLMProvider } from '../ai/types.ts';
import { DEFAULT_MAX_TURNS, runAgent } from '../agent/loop.ts';
import type { AgentEvent } from '../agent/types.ts';
import { createDefaultTools } from '../tools/index.ts';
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
  cwd: string;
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
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      model: { type: 'string', short: 'm' },
      'base-url': { type: 'string' },
      'max-turns': { type: 'string' },
      'max-tokens': { type: 'string' },
      cwd: { type: 'string' },
      print: { type: 'boolean', short: 'p', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  const maxTurns = parsePositiveInt(values['max-turns'], '--max-turns') ?? DEFAULT_MAX_TURNS;
  const maxTokens = parsePositiveInt(values['max-tokens'], '--max-tokens');
  const cwd = path.resolve(values.cwd ?? process.cwd());

  return {
    prompt: positionals.join(' ').trim(),
    ...(values.model ? { model: values.model } : {}),
    ...(values['base-url'] ? { baseURL: values['base-url'] } : {}),
    maxTurns,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    cwd,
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
      `  -m, --model <id>       Model ID (default: ROOK_MODEL or ${DEFAULT_MODEL})`,
      '      --base-url <url>   OpenAI-compatible base URL (default: NVIDIA NIM or OpenAI)',
      `      --max-turns <n>    Maximum agent turns per prompt (default: ${DEFAULT_MAX_TURNS})`,
      '      --max-tokens <n>   Optional max completion tokens per turn',
      '      --cwd <dir>        Working directory for file/bash tools (default: cwd)',
      '  -p, --print            Print response non-interactively and exit',
      '  -h, --help             Show this help message',
      '',
      'Environment:',
      '  NVIDIA_API_KEY         API key for NVIDIA NIM (https://integrate.api.nvidia.com/v1)',
      '  OPENAI_API_KEY         API key for OpenAI or custom OpenAI-compatible endpoint',
      '  OPENAI_BASE_URL        Override base URL',
      '  ROOK_MODEL             Override default model',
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

  loadDotEnvIfPresent(opts.cwd);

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

  if (isInteractive) {
    return runTui({
      provider,
      tools: createDefaultTools(),
      cwd: opts.cwd,
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      maxTurns: opts.maxTurns,
      ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      ...(prompt ? { initialPrompt: prompt } : {}),
      version: ROOK_VERSION,
    });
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
    switch (event.type) {
      case 'stream_event':
        if (event.event.type === 'text_delta') {
          process.stdout.write(event.event.delta);
          streamedTextOnLine = !event.event.delta.endsWith('\n');
        }
        break;
      case 'message_complete':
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
        const status = event.toolResult.isError ? 'error' : 'ok';
        process.stderr.write(`[tool] ${event.toolResult.toolName} -> ${status}\n`);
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

  try {
    const result = await runAgent(
      prompt,
      {
        provider,
        tools: createDefaultTools(),
        cwd: opts.cwd,
        systemPrompt: DEFAULT_SYSTEM_PROMPT,
        maxTurns: opts.maxTurns,
        ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
      },
      {
        signal: abortController.signal,
        onEvent: handleEvent,
      },
    );

    switch (result.reason) {
      case 'completed':
        return 0;
      case 'aborted':
        return 130;
      case 'max_turns':
        return 2;
      case 'error':
        return 1;
    }
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
