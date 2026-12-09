import { theme, visibleWidth } from './ansi.ts';

export interface VisualLine {
  text: string;
  start: number;
  end: number;
  isFirstLine: boolean;
}

export interface RenderedEditor {
  lines: string[];
  cursorRow: number;
  cursorCol: number;
}

function charDisplayWidth(ch: string): number {
  return visibleWidth(ch);
}

function segmentStringByWidth(
  lineText: string,
  lineOffset: number,
  maxWidth: number,
  isFirstLogicalLine: boolean,
): VisualLine[] {
  const width = Math.max(4, maxWidth);
  if (lineText.length === 0) {
    return [{ text: '', start: lineOffset, end: lineOffset, isFirstLine: isFirstLogicalLine }];
  }

  const segments: VisualLine[] = [];
  let segStart = 0;
  let curWidth = 0;
  let lastBreakAfterSpace = -1;
  let i = 0;

  while (i < lineText.length) {
    const cp = lineText.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const ch = lineText.slice(i, i + step);
    const w = charDisplayWidth(ch);

    if (curWidth + w > width && i > segStart) {
      const splitAt = lastBreakAfterSpace > segStart ? lastBreakAfterSpace : i;
      segments.push({
        text: lineText.slice(segStart, splitAt),
        start: lineOffset + segStart,
        end: lineOffset + splitAt,
        isFirstLine: isFirstLogicalLine && segments.length === 0,
      });
      segStart = splitAt;
      lastBreakAfterSpace = -1;
      curWidth = visibleWidth(lineText.slice(segStart, i));
    }

    curWidth += w;
    if (ch === ' ') {
      lastBreakAfterSpace = i + step;
    }
    i += step;
  }

  segments.push({
    text: lineText.slice(segStart),
    start: lineOffset + segStart,
    end: lineOffset + lineText.length,
    isFirstLine: isFirstLogicalLine && segments.length === 0,
  });

  return segments;
}

export class EditorState {
  text = '';
  cursor = 0;
  history: string[] = [];
  private historyIndex = -1;
  private savedDraft = '';
  private scrollTop = 0;
  readonly maxVisibleLines: number;

  constructor(maxVisibleLines = 8) {
    this.maxVisibleLines = maxVisibleLines;
  }

  isEmpty(): boolean {
    return this.text.length === 0;
  }

  setText(next: string, cursorPos?: number): void {
    this.text = next;
    this.cursor = Math.max(0, Math.min(next.length, cursorPos ?? next.length));
  }

  clear(): void {
    this.text = '';
    this.cursor = 0;
    this.historyIndex = -1;
    this.savedDraft = '';
    this.scrollTop = 0;
  }

  insert(str: string): void {
    if (str.length === 0) return;
    const normalized = str.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    this.text = this.text.slice(0, this.cursor) + normalized + this.text.slice(this.cursor);
    this.cursor += normalized.length;
    this.historyIndex = -1;
  }

  insertNewline(): void {
    this.insert('\n');
  }

  backspace(): boolean {
    if (this.cursor === 0) return false;
    // Step back across surrogate pairs cleanly
    let prev = this.cursor - 1;
    const code = this.text.charCodeAt(prev);
    if (code >= 0xdc00 && code <= 0xdfff && prev > 0) {
      const hi = this.text.charCodeAt(prev - 1);
      if (hi >= 0xd800 && hi <= 0xdbff) {
        prev--;
      }
    }
    this.text = this.text.slice(0, prev) + this.text.slice(this.cursor);
    this.cursor = prev;
    this.historyIndex = -1;
    return true;
  }

  deleteForward(): boolean {
    if (this.cursor >= this.text.length) return false;
    const cp = this.text.codePointAt(this.cursor)!;
    const step = cp > 0xffff ? 2 : 1;
    this.text = this.text.slice(0, this.cursor) + this.text.slice(this.cursor + step);
    this.historyIndex = -1;
    return true;
  }

  deleteWordBack(): boolean {
    if (this.cursor === 0) return false;
    let pos = this.cursor;
    while (pos > 0 && /\s/.test(this.text[pos - 1]!)) {
      pos--;
    }
    while (pos > 0 && !/\s/.test(this.text[pos - 1]!)) {
      pos--;
    }
    this.text = this.text.slice(0, pos) + this.text.slice(this.cursor);
    this.cursor = pos;
    this.historyIndex = -1;
    return true;
  }

  killToLineStart(): boolean {
    const lineStart = this.text.lastIndexOf('\n', Math.max(0, this.cursor - 1)) + 1;
    if (this.cursor === lineStart) {
      if (lineStart > 0) {
        this.text = this.text.slice(0, lineStart - 1) + this.text.slice(this.cursor);
        this.cursor = lineStart - 1;
        this.historyIndex = -1;
        return true;
      }
      return false;
    }
    this.text = this.text.slice(0, lineStart) + this.text.slice(this.cursor);
    this.cursor = lineStart;
    this.historyIndex = -1;
    return true;
  }

  killToLineEnd(): boolean {
    const nextNl = this.text.indexOf('\n', this.cursor);
    const lineEnd = nextNl === -1 ? this.text.length : nextNl;
    if (this.cursor === lineEnd) {
      if (lineEnd < this.text.length) {
        this.text = this.text.slice(0, lineEnd) + this.text.slice(lineEnd + 1);
        this.historyIndex = -1;
        return true;
      }
      return false;
    }
    this.text = this.text.slice(0, this.cursor) + this.text.slice(lineEnd);
    this.historyIndex = -1;
    return true;
  }

  moveLeft(): void {
    if (this.cursor === 0) return;
    let prev = this.cursor - 1;
    const code = this.text.charCodeAt(prev);
    if (code >= 0xdc00 && code <= 0xdfff && prev > 0) {
      const hi = this.text.charCodeAt(prev - 1);
      if (hi >= 0xd800 && hi <= 0xdbff) {
        prev--;
      }
    }
    this.cursor = prev;
  }

  moveRight(): void {
    if (this.cursor >= this.text.length) return;
    const cp = this.text.codePointAt(this.cursor)!;
    this.cursor += cp > 0xffff ? 2 : 1;
  }

  moveWordLeft(): void {
    let pos = this.cursor;
    while (pos > 0 && /\s/.test(this.text[pos - 1]!)) {
      pos--;
    }
    while (pos > 0 && !/\s/.test(this.text[pos - 1]!)) {
      pos--;
    }
    this.cursor = pos;
  }

  moveWordRight(): void {
    let pos = this.cursor;
    while (pos < this.text.length && /\s/.test(this.text[pos]!)) {
      pos++;
    }
    while (pos < this.text.length && !/\s/.test(this.text[pos]!)) {
      pos++;
    }
    this.cursor = pos;
  }

  moveLineStart(): void {
    const prevNl = this.text.lastIndexOf('\n', Math.max(0, this.cursor - 1));
    this.cursor = prevNl === -1 ? 0 : prevNl + 1;
  }

  moveLineEnd(): void {
    const nextNl = this.text.indexOf('\n', this.cursor);
    this.cursor = nextNl === -1 ? this.text.length : nextNl;
  }

  moveUp(width: number): boolean {
    const layout = this.layout(width);
    const { row, col } = this.locateCursor(layout);
    if (row > 0) {
      this.cursor = this.offsetAtVisualPos(layout[row - 1]!, col);
      return true;
    }
    return this.historyPrev();
  }

  moveDown(width: number): boolean {
    const layout = this.layout(width);
    const { row, col } = this.locateCursor(layout);
    if (row < layout.length - 1) {
      this.cursor = this.offsetAtVisualPos(layout[row + 1]!, col);
      return true;
    }
    return this.historyNext();
  }

  historyPrev(): boolean {
    if (this.history.length === 0) return false;
    if (this.historyIndex === -1) {
      this.savedDraft = this.text;
      this.historyIndex = this.history.length - 1;
    } else if (this.historyIndex > 0) {
      this.historyIndex--;
    } else {
      return false;
    }
    const entry = this.history[this.historyIndex]!;
    this.text = entry;
    this.cursor = entry.length;
    return true;
  }

  historyNext(): boolean {
    if (this.historyIndex === -1) return false;
    if (this.historyIndex < this.history.length - 1) {
      this.historyIndex++;
      const entry = this.history[this.historyIndex]!;
      this.text = entry;
      this.cursor = entry.length;
    } else {
      this.historyIndex = -1;
      this.text = this.savedDraft;
      this.cursor = this.savedDraft.length;
      this.savedDraft = '';
    }
    return true;
  }

  submit(): string | null {
    const trimmed = this.text.trim();
    if (!trimmed) return null;
    const value = this.text.trim();
    if (this.history[this.history.length - 1] !== value) {
      this.history.push(value);
    }
    this.clear();
    return value;
  }

  layout(totalWidth: number): VisualLine[] {
    const prefixWidth = 2; // '› ' or '  '
    const contentWidth = Math.max(8, totalWidth - prefixWidth);
    const logicalLines = this.text.split('\n');
    const out: VisualLine[] = [];
    let offset = 0;

    for (let i = 0; i < logicalLines.length; i++) {
      const line = logicalLines[i]!;
      out.push(...segmentStringByWidth(line, offset, contentWidth, i === 0));
      offset += line.length + 1; // +1 for '\n'
    }

    return out;
  }

  private locateCursor(layout: VisualLine[]): { row: number; col: number } {
    for (let r = 0; r < layout.length; r++) {
      const seg = layout[r]!;
      const nextSeg = layout[r + 1];
      const isSameLogicalLineNext = nextSeg !== undefined && nextSeg.start === seg.end;

      const inRange = isSameLogicalLineNext
        ? this.cursor >= seg.start && this.cursor < seg.end
        : this.cursor >= seg.start && this.cursor <= seg.end;

      if (inRange) {
        const prefixSlice = this.text.slice(seg.start, this.cursor);
        return { row: r, col: visibleWidth(prefixSlice) };
      }
    }

    const lastRow = Math.max(0, layout.length - 1);
    const lastSeg = layout[lastRow];
    return { row: lastRow, col: lastSeg ? visibleWidth(lastSeg.text) : 0 };
  }

  private offsetAtVisualPos(seg: VisualLine, targetCol: number): number {
    let col = 0;
    let i = 0;
    while (i < seg.text.length) {
      if (col >= targetCol) break;
      const cp = seg.text.codePointAt(i)!;
      const step = cp > 0xffff ? 2 : 1;
      col += charDisplayWidth(seg.text.slice(i, i + step));
      i += step;
    }
    return seg.start + i;
  }

  render(
    totalWidth: number,
    options?: {
      placeholder?: string;
      promptPrefix?: string;
      maxHeight?: number;
    },
  ): RenderedEditor {
    const promptPrefix = options?.promptPrefix ?? theme.accentBold('› ');
    const contPrefix = '  ';
    const maxHeight = Math.max(1, Math.min(this.maxVisibleLines, options?.maxHeight ?? this.maxVisibleLines));

    if (this.text.length === 0) {
      const placeholder = options?.placeholder ?? 'Ask rook anything, or type / for commands...';
      const maxPlaceholder = Math.max(4, totalWidth - 2);
      const clipped =
        placeholder.length > maxPlaceholder
          ? placeholder.slice(0, maxPlaceholder - 1) + '…'
          : placeholder;
      return {
        lines: [promptPrefix + theme.muted(clipped)],
        cursorRow: 0,
        cursorCol: 2,
      };
    }

    const allVisual = this.layout(totalWidth);
    const cursorPos = this.locateCursor(allVisual);

    if (cursorPos.row < this.scrollTop) {
      this.scrollTop = cursorPos.row;
    } else if (cursorPos.row >= this.scrollTop + maxHeight) {
      this.scrollTop = cursorPos.row - maxHeight + 1;
    }
    const maxScroll = Math.max(0, allVisual.length - maxHeight);
    if (this.scrollTop > maxScroll) {
      this.scrollTop = maxScroll;
    }

    const visible = allVisual.slice(this.scrollTop, this.scrollTop + maxHeight);
    const lines = visible.map((seg) => (seg.isFirstLine ? promptPrefix : contPrefix) + seg.text);

    return {
      lines,
      cursorRow: cursorPos.row - this.scrollTop,
      cursorCol: 2 + cursorPos.col,
    };
  }
}
