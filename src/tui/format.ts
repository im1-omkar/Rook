import * as os from 'node:os';
import * as path from 'node:path';
import type { PermissionRequest } from '../agent/safety.ts';
import type { Message, Usage } from '../ai/types.ts';
import {
  padRightAnsi,
  theme,
  truncateAnsi,
  visibleWidth,
  wrapAnsiLine,
} from './ansi.ts';
import type { SlashCommandDef } from './commands.ts';
import { renderMarkdown } from './markdown.ts';

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

export interface ToolDisplayEntry {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: 'running' | 'done' | 'error';
  output?: string;
  startedAt: number;
  endedAt?: number;
}

export function shortenHomePath(dir: string): string {
  const home = os.homedir();
  if (!home) return dir;
  if (dir === home) return '~';
  if (dir.startsWith(home + path.sep)) {
    return '~' + dir.slice(home.length);
  }
  return dir;
}

export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

const ROOK_CREST = [
  '█ █ █',
  '█████',
  ' ███ ',
  '▄███▄',
  '▀▀▀▀▀',
] as const;

const ROOK_WORDMARK = [
  '█▀█ █▀█ █▀█ █ ▄▀',
  '█▀▄ █ █ █ █ █▀▄ ',
  '▀ ▀ ▀▀▀ ▀▀▀ ▀  ▀',
  '                ',
  '                ',
] as const;

export function formatLogo(): string[] {
  return ROOK_CREST.map((crest, i) => {
    const word = ROOK_WORDMARK[i] ?? '                ';
    return `${theme.bold(theme.teal(crest))}  ${theme.accentBold(word)}`;
  });
}

export function formatBanner(options: {
  version: string;
  model: string;
  cwd: string;
  gitBranch?: string | undefined;
  toolNames: readonly string[];
  sessionId?: string | undefined;
  resumedMessages?: number | undefined;
  instructionCount?: number | undefined;
  memoryCount?: number | undefined;
  observabilityPath?: string | undefined;
  width: number;
}): string[] {
  const width = Math.max(24, options.width);
  const cwdLabel = shortenHomePath(options.cwd) + (options.gitBranch ? ` (${options.gitBranch})` : '');
  const sessionInfo = options.sessionId
    ? options.resumedMessages !== undefined && options.resumedMessages > 0
      ? `${options.sessionId} (resumed, ${options.resumedMessages} msgs)`
      : options.sessionId
    : undefined;

  const contextParts: string[] = [];
  if (options.instructionCount && options.instructionCount > 0) {
    contextParts.push(`${options.instructionCount} AGENTS.md`);
  }
  if (options.memoryCount && options.memoryCount > 0) {
    contextParts.push(`${options.memoryCount} memor${options.memoryCount === 1 ? 'y' : 'ies'}`);
  }

  const logoLines = formatLogo();
  const metaLines: string[] = [
    `${theme.accentBold('rook')} ${theme.muted(`v${options.version}`)}  ${theme.border('·')}  ${theme.dim('terminal coding agent')}`,
    `${theme.muted('model  ')}  ${options.model}`,
    `${theme.muted('cwd    ')}  ${cwdLabel}`,
    `${theme.muted('tools  ')}  ${options.toolNames.join(', ')}`,
    ...(sessionInfo ? [`${theme.muted('session')}  ${sessionInfo}`] : []),
    ...(options.observabilityPath
      ? [`${theme.muted('observe')}  ${shortenHomePath(options.observabilityPath)}`]
      : []),
    ...(contextParts.length > 0 ? [`${theme.muted('context')}  ${contextParts.join(' · ')}`] : []),
  ];

  const bodyLines: string[] = [];
  if (width >= 68) {
    const rowCount = Math.max(logoLines.length, metaLines.length);
    const blankLogo = ' '.repeat(23);
    for (let i = 0; i < rowCount; i++) {
      const left = logoLines[i] ?? blankLogo;
      const right = metaLines[i] ?? '';
      const line = right ? `  ${left}   ${right}` : `  ${left}`;
      bodyLines.push(truncateAnsi(line, width));
    }
  } else {
    for (const logoLine of logoLines) {
      if (visibleWidth(logoLine.trim()) > 0) {
        bodyLines.push(truncateAnsi(`  ${logoLine}`, width));
      }
    }
    bodyLines.push('');
    for (const metaLine of metaLines) {
      bodyLines.push(...wrapAnsiLine(metaLine, Math.max(16, width - 2)).map((l) => '  ' + l));
    }
  }

  return [
    '',
    ...bodyLines,
    '',
    ...wrapAnsiLine(
      theme.muted(
        'Enter send · Shift+Enter/Ctrl+J newline · / commands · Ctrl+O expand · Esc/Ctrl+C abort · Ctrl+D exit',
      ),
      Math.max(20, width - 2),
    ).map((l) => '  ' + l),
    '',
  ];
}

export function formatResumedRecap(messages: readonly Message[], width: number): string[] {
  if (messages.length === 0) return [];
  const recent = messages.slice(-4);
  const lines: string[] = [theme.muted(`── resumed (${messages.length} messages in context, showing recent) ──`)];
  const innerWidth = Math.max(12, width - 4);

  for (const msg of recent) {
    const roleTag =
      msg.role === 'user'
        ? theme.accent('user')
        : msg.role === 'assistant'
          ? theme.teal('asst')
          : theme.muted(`tool:${msg.toolName}`);
    const singleLine = msg.content.replace(/\s+/g, ' ').trim() || '(tool calls)';
    const clipped = truncateAnsi(singleLine, innerWidth - 10);
    lines.push(`  ${roleTag}  ${theme.dim(clipped)}`);
  }
  lines.push('');
  return lines;
}

export function formatUserMessage(prompt: string, width: number): string[] {
  const contentWidth = Math.max(10, width - 2);
  const out: string[] = [''];
  const rawLines = prompt.replace(/\r/g, '').split('\n');
  for (const rawLine of rawLines) {
    const wrapped = wrapAnsiLine(rawLine, contentWidth);
    for (const w of wrapped) {
      out.push(theme.accentBold('┃ ') + theme.bold(w));
    }
  }
  out.push('');
  return out;
}

export function formatThinkingBlock(
  thinking: string,
  width: number,
  options: { streaming: boolean; expanded: boolean },
): string[] {
  if (!thinking.trim()) return [];
  const innerWidth = Math.max(10, width - 2);
  const rawLines = thinking.replace(/\r/g, '').trimEnd().split('\n');

  if (!options.streaming && !options.expanded) {
    return [
      theme.muted(`◇ thought (${rawLines.length} line${rawLines.length === 1 ? '' : 's'} — Ctrl+O to expand)`),
      '',
    ];
  }

  const out: string[] = [theme.magenta('◇ thinking')];
  const wrappedAll: string[] = [];
  for (const line of rawLines) {
    for (const w of wrapAnsiLine(line, innerWidth)) {
      wrappedAll.push(theme.border('│ ') + theme.dim(theme.italic(w)));
    }
  }

  // While streaming in compact mode, show just the tail so it stays nimble
  if (options.streaming && !options.expanded && wrappedAll.length > 8) {
    out.push(theme.muted(`│ … (${wrappedAll.length - 8} earlier lines)`));
    out.push(...wrappedAll.slice(-8));
  } else {
    out.push(...wrappedAll);
  }
  out.push('');
  return out;
}

function summarizeToolArgs(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'read': {
      const p = typeof args.path === 'string' ? args.path : '';
      const start = typeof args.startLine === 'number' ? args.startLine : undefined;
      const end = typeof args.endLine === 'number' ? args.endLine : undefined;
      const range =
        start !== undefined || end !== undefined
          ? `:${start ?? 1}-${end ?? 'eof'}`
          : '';
      return `${p}${range}`;
    }
    case 'write': {
      const p = typeof args.path === 'string' ? args.path : '';
      const content = typeof args.content === 'string' ? args.content : '';
      const lineCount = content.length === 0 ? 0 : content.split('\n').length;
      return `${p} (${lineCount} lines)`;
    }
    case 'edit': {
      return typeof args.path === 'string' ? args.path : '';
    }
    case 'bash': {
      const cmd = typeof args.command === 'string' ? args.command : '';
      return `$ ${cmd.replace(/\s+/g, ' ').trim()}`;
    }
    default:
      return JSON.stringify(args);
  }
}

export function formatToolCard(
  entry: ToolDisplayEntry,
  width: number,
  options: { spinnerFrame: number; expanded: boolean },
): string[] {
  const spinner = SPINNER_FRAMES[options.spinnerFrame % SPINNER_FRAMES.length]!;
  const icon =
    entry.status === 'running'
      ? theme.yellow(spinner)
      : entry.status === 'done'
        ? theme.green('✓')
        : theme.red('✗');

  const summary = summarizeToolArgs(entry.name, entry.args);
  const elapsed =
    entry.endedAt !== undefined
      ? theme.muted(` (${formatDuration(entry.endedAt - entry.startedAt)})`)
      : '';

  const headerPrefix = `${icon} ${theme.bold(entry.name)} `;
  const headerAvail = Math.max(8, width - visibleWidth(headerPrefix) - visibleWidth(elapsed));
  const clippedSummary = truncateAnsi(theme.teal(summary), headerAvail);
  const out: string[] = [headerPrefix + clippedSummary + elapsed];

  if (entry.output !== undefined && entry.output.length > 0) {
    const maxLines = options.expanded ? 50 : entry.status === 'error' ? 6 : 4;
    const rawLines = entry.output.replace(/\r/g, '').trimEnd().split('\n');
    const bodyWidth = Math.max(10, width - 4);
    const previewRaw = rawLines.slice(0, maxLines);

    for (const rawLine of previewRaw) {
      const wrapped = wrapAnsiLine(rawLine, bodyWidth);
      for (const w of wrapped) {
        const styled = entry.status === 'error' ? theme.red(w) : theme.muted(w);
        out.push(`  ${theme.border('│')} ${styled}`);
      }
    }

    if (rawLines.length > maxLines) {
      const remaining = rawLines.length - maxLines;
      const hint = options.expanded ? '' : ' (Ctrl+O to expand)';
      out.push(`  ${theme.border('└')} ${theme.muted(`… +${remaining} more lines${hint}`)}`);
    }
  }

  return out;
}

export function formatAssistantText(text: string, width: number): string[] {
  if (!text) return [];
  const rendered = renderMarkdown(text, width);
  rendered.push('');
  return rendered;
}

export function formatSystemNotice(message: string, kind: 'info' | 'warn' | 'error', width: number): string[] {
  const prefix =
    kind === 'error'
      ? theme.red('✗ ')
      : kind === 'warn'
        ? theme.yellow('! ')
        : theme.accent('• ');
  const innerWidth = Math.max(10, width - 2);
  const wrapped = wrapAnsiLine(message, innerWidth);
  return wrapped.map((w, idx) => (idx === 0 ? prefix : '  ') + (kind === 'error' ? theme.red(w) : theme.dim(w)));
}

export function formatSlashMenu(
  matches: readonly SlashCommandDef[],
  selectedIndex: number,
  width: number,
): string[] {
  if (matches.length === 0) return [];
  const visible = matches.slice(0, 8);
  const out: string[] = [];

  for (let i = 0; i < visible.length; i++) {
    const cmd = visible[i]!;
    const isSelected = i === selectedIndex;
    const namePart = `/${cmd.name}${cmd.args ? ` ${cmd.args}` : ''}`;
    const left = padRightAnsi(namePart, 16);
    const lineText = `  ${left}  ${cmd.description}`;
    const clipped = truncateAnsi(lineText, width);
    if (isSelected) {
      out.push(theme.userSelected(padRightAnsi(clipped, Math.min(width, visibleWidth(clipped) + 2))));
    } else {
      out.push(
        `  ${theme.accent(padRightAnsi(namePart, 16))}  ${theme.muted(truncateAnsi(cmd.description, Math.max(8, width - 20)))}`,
      );
    }
  }
  return out;
}

export interface PickerOption {
  id: string;
  label: string;
  meta?: string;
}

export function formatPickerMenu(
  title: string,
  items: readonly PickerOption[],
  selectedIndex: number,
  width: number,
): string[] {
  if (items.length === 0) return [];
  const maxVisible = 8;
  const start = Math.max(
    0,
    Math.min(selectedIndex - Math.floor(maxVisible / 2), items.length - maxVisible),
  );
  const visible = items.slice(start, start + maxVisible);
  const out: string[] = [
    theme.accentBold(`  ${title}`) + theme.muted('  (Up/Down select · Enter confirm · Esc cancel)'),
  ];

  for (let i = 0; i < visible.length; i++) {
    const item = visible[i]!;
    const absIndex = start + i;
    const isSelected = absIndex === selectedIndex;
    const lineRaw = item.meta ? `  ${item.label}  ${item.meta}` : `  ${item.label}`;
    const clipped = truncateAnsi(lineRaw, width);
    if (isSelected) {
      out.push(theme.userSelected(padRightAnsi(clipped, Math.min(width, visibleWidth(clipped) + 2))));
    } else {
      out.push(`  ${item.label}${item.meta ? `  ${theme.muted(item.meta)}` : ''}`);
    }
  }
  return out;
}

export function formatPermissionPrompt(
  request: PermissionRequest,
  selectedIndex: number,
  width: number,
): string[] {
  const choices = [
    'Allow once (y)',
    'Allow for session (a)',
    'Deny (n)',
  ];
  const choiceBar = choices
    .map((label, idx) =>
      idx === selectedIndex ? theme.userSelected(` ${label} `) : theme.muted(` ${label} `),
    )
    .join('  ');

  return [
    truncateAnsi(
      `${theme.yellow('! Permission required:')} ${theme.dim(request.reason)}`,
      width,
    ),
    truncateAnsi(`  ${theme.teal(request.summary)}`, width),
    truncateAnsi(`  ${choiceBar}  ${theme.muted('(←/→ + Enter or y/a/n)')}`, width),
  ];
}

export function formatFooter(options: {
  cwd: string;
  gitBranch?: string | undefined;
  model: string;
  usage: Usage;
  contextTokens?: number;
  contextWindow?: number;
  statusText: string;
  steeringCount?: number;
  followUpCount?: number;
  queuedCount?: number;
  width: number;
}): string {
  const cwdShort = shortenHomePath(options.cwd) + (options.gitBranch ? ` (${options.gitBranch})` : '');
  const tokens = `↑${formatTokens(options.usage.inputTokens)} ↓${formatTokens(options.usage.outputTokens)}${
    options.usage.cachedTokens > 0 ? ` ⚡${formatTokens(options.usage.cachedTokens)}` : ''
  }`;

  let ctxPart = '';
  if (options.contextTokens !== undefined && options.contextWindow && options.contextWindow > 0) {
    const pct = Math.min(100, Math.round((options.contextTokens / options.contextWindow) * 100));
    const pctLabel = `ctx ${pct}%`;
    const colored =
      pct >= 80 ? theme.red(pctLabel) : pct >= 65 ? theme.yellow(pctLabel) : theme.muted(pctLabel);
    ctxPart = ` ${theme.border('·')} ${colored}`;
  }

  const queueParts: string[] = [];
  if (options.steeringCount && options.steeringCount > 0) {
    queueParts.push(`${options.steeringCount} steer`);
  }
  const followUps = options.followUpCount ?? options.queuedCount ?? 0;
  if (followUps > 0) {
    queueParts.push(`${followUps} follow-up`);
  }
  const queued = queueParts.length > 0 ? ` · ${queueParts.join(' · ')}` : '';

  const left = theme.muted(cwdShort);
  const right = `${theme.muted(options.model)} ${theme.border('·')} ${theme.muted(tokens)}${ctxPart} ${theme.border('·')} ${options.statusText}${theme.yellow(queued)}`;

  const leftW = visibleWidth(left);
  const rightW = visibleWidth(right);

  if (leftW + rightW + 2 <= options.width) {
    const gap = ' '.repeat(options.width - leftW - rightW);
    return left + gap + right;
  }

  return truncateAnsi(`${left} ${theme.border('·')} ${right}`, options.width);
}
