// Terminal ANSI escape helpers, theme styles, and width-aware text utilities.

export const SYNC_START = '\x1b[?2026h';
export const SYNC_END = '\x1b[?2026l';
export const BRACKETED_PASTE_ON = '\x1b[?2004h';
export const BRACKETED_PASTE_OFF = '\x1b[?2004l';
export const KITTY_KB_PUSH = '\x1b[>1u';
export const KITTY_KB_POP = '\x1b[<u';
export const CURSOR_HIDE = '\x1b[?25l';
export const CURSOR_SHOW = '\x1b[?25h';
export const CLEAR_TO_END = '\x1b[J';
export const CLEAR_LINE = '\x1b[2K';
export const CLEAR_SCREEN = '\x1b[2J\x1b[H';

const ANSI_PATTERN = /\x1b(?:\[[0-9;<=>?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const SGR_PATTERN = /^\x1b\[([0-9;]*)m/;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

export function normalizeTabs(text: string, spaces = 2): string {
  return text.replace(/\r/g, '').replace(/\t/g, ' '.repeat(spaces));
}

export function visibleWidth(text: string): number {
  const clean = normalizeTabs(text);
  if (typeof Bun !== 'undefined' && typeof Bun.stringWidth === 'function') {
    return Bun.stringWidth(clean);
  }
  return stripAnsi(clean).length;
}

function charWidth(ch: string): number {
  if (typeof Bun !== 'undefined' && typeof Bun.stringWidth === 'function') {
    return Bun.stringWidth(ch);
  }
  const cp = ch.codePointAt(0) ?? 0;
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  return 1;
}

interface Token {
  text: string;
  isAnsi: boolean;
  isSgr: boolean;
  sgrReset: boolean;
  width: number;
}

function tokenizeAnsi(line: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < line.length) {
    if (line[i] === '\x1b') {
      const rest = line.slice(i);
      const sgrMatch = SGR_PATTERN.exec(rest);
      if (sgrMatch) {
        const raw = sgrMatch[0];
        const params = sgrMatch[1] ?? '';
        const isReset = params === '' || params === '0';
        tokens.push({ text: raw, isAnsi: true, isSgr: true, sgrReset: isReset, width: 0 });
        i += raw.length;
        continue;
      }

      ANSI_PATTERN.lastIndex = 0;
      const ansiMatch = ANSI_PATTERN.exec(rest);
      if (ansiMatch && ansiMatch.index === 0) {
        tokens.push({
          text: ansiMatch[0],
          isAnsi: true,
          isSgr: false,
          sgrReset: false,
          width: 0,
        });
        i += ansiMatch[0].length;
        continue;
      }
    }

    const cp = line.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = line.slice(i, i + step);
    tokens.push({
      text: ch,
      isAnsi: false,
      isSgr: false,
      sgrReset: false,
      width: charWidth(ch),
    });
    i += step;
  }

  return tokens;
}

/**
 * Wrap a single logical line to at most `maxWidth` terminal columns,
 * preserving active ANSI SGR formatting across wrapped lines.
 */
export function wrapAnsiLine(rawLine: string, maxWidth: number): string[] {
  const width = Math.max(1, maxWidth);
  const line = normalizeTabs(rawLine);
  if (line.length === 0) return [''];

  const tokens = tokenizeAnsi(line);
  const out: string[] = [];

  let current = '';
  let currentWidth = 0;
  let activeSgr: string[] = [];

  // Track last breakable whitespace index inside `current`
  let lastSpaceOutLen = -1;
  let lastSpaceSgrSnapshot: string[] = [];

  const flushLine = (content: string, carrySgr: string[]): void => {
    const suffix = carrySgr.length > 0 ? '\x1b[0m' : '';
    out.push(content + suffix);
    activeSgr = [...carrySgr];
    current = carrySgr.join('');
    currentWidth = 0;
    lastSpaceOutLen = -1;
  };

  for (const tok of tokens) {
    if (tok.isAnsi) {
      current += tok.text;
      if (tok.isSgr) {
        if (tok.sgrReset) {
          activeSgr = [];
        } else {
          activeSgr.push(tok.text);
        }
      }
      continue;
    }

    if (tok.text === ' ' && currentWidth < width) {
      lastSpaceOutLen = current.length;
      lastSpaceSgrSnapshot = [...activeSgr];
    }

    if (currentWidth + tok.width > width) {
      if (lastSpaceOutLen >= 0) {
        const head = current.slice(0, lastSpaceOutLen).trimEnd();
        const tailRaw = current.slice(lastSpaceOutLen + 1);
        out.push(head + (lastSpaceSgrSnapshot.length > 0 ? '\x1b[0m' : ''));
        const tailClean = tailRaw;
        current = lastSpaceSgrSnapshot.join('') + tailClean;
        currentWidth = visibleWidth(tailClean);
        lastSpaceOutLen = -1;

        if (tok.text === ' ' && currentWidth === 0) {
          continue;
        }
        if (currentWidth + tok.width <= width) {
          current += tok.text;
          currentWidth += tok.width;
          continue;
        }
      }

      if (currentWidth > 0) {
        flushLine(current, activeSgr);
        if (tok.text === ' ') {
          continue;
        }
      }
    }

    current += tok.text;
    currentWidth += tok.width;
  }

  if (current.length > 0 || out.length === 0) {
    out.push(current + (activeSgr.length > 0 ? '\x1b[0m' : ''));
  }

  return out;
}

export function wrapAnsiText(text: string, maxWidth: number): string[] {
  const lines = normalizeTabs(text).split('\n');
  const wrapped: string[] = [];
  for (const line of lines) {
    wrapped.push(...wrapAnsiLine(line, maxWidth));
  }
  return wrapped;
}

export function truncateAnsi(rawText: string, maxWidth: number, ellipsis = '…'): string {
  const width = Math.max(1, maxWidth);
  const text = normalizeTabs(rawText);
  if (visibleWidth(text) <= width) return text;

  const ellipsisWidth = visibleWidth(ellipsis);
  const targetWidth = Math.max(0, width - ellipsisWidth);
  const tokens = tokenizeAnsi(text);

  let out = '';
  let currentWidth = 0;
  let hasSgr = false;

  for (const tok of tokens) {
    if (tok.isAnsi) {
      out += tok.text;
      if (tok.isSgr) {
        hasSgr = !tok.sgrReset;
      }
      continue;
    }
    if (currentWidth + tok.width > targetWidth) {
      break;
    }
    out += tok.text;
    currentWidth += tok.width;
  }

  return out + (hasSgr ? '\x1b[0m' : '') + ellipsis;
}

export function padRightAnsi(text: string, targetWidth: number): string {
  const w = visibleWidth(text);
  if (w >= targetWidth) return text;
  return text + ' '.repeat(targetWidth - w);
}

function useColor(): boolean {
  const noColor = process.env.NO_COLOR;
  return noColor === undefined || noColor === '';
}

function wrapSgr(open: string, text: string): string {
  if (!useColor() || text.length === 0) return text;
  return `\x1b[${open}m${text}\x1b[0m`;
}

export const theme = {
  bold: (s: string): string => wrapSgr('1', s),
  dim: (s: string): string => wrapSgr('2', s),
  italic: (s: string): string => wrapSgr('3', s),
  underline: (s: string): string => wrapSgr('4', s),
  accent: (s: string): string => wrapSgr('38;5;75', s),
  accentBold: (s: string): string => wrapSgr('1;38;5;75', s),
  teal: (s: string): string => wrapSgr('38;5;80', s),
  green: (s: string): string => wrapSgr('38;5;114', s),
  red: (s: string): string => wrapSgr('38;5;203', s),
  yellow: (s: string): string => wrapSgr('38;5;221', s),
  magenta: (s: string): string => wrapSgr('38;5;176', s),
  muted: (s: string): string => wrapSgr('38;5;245', s),
  border: (s: string): string => wrapSgr('38;5;240', s),
  code: (s: string): string => wrapSgr('38;5;180', s),
  inverse: (s: string): string => wrapSgr('7', s),
  userSelected: (s: string): string => wrapSgr('48;5;237;38;5;255', s),
};
