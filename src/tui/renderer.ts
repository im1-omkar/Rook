import {
  CLEAR_TO_END,
  CURSOR_HIDE,
  CURSOR_SHOW,
  SYNC_END,
  SYNC_START,
} from './ansi.ts';

export interface RenderFrameOptions {
  /** Finished lines to write permanently to terminal scrollback before activeLines. */
  commitBefore?: readonly string[];
  /** Currently streaming/active turn lines rendered above the bottom dock. */
  activeLines?: readonly string[];
  /** If true, commit all remaining uncommitted activeLines permanently and reset offset. */
  commitActive?: boolean;
  /** Bottom input/status dock lines. */
  dockLines: readonly string[];
  /** Cursor position relative to dockLines (0-indexed), or null to hide cursor. */
  dockCursor: { row: number; col: number } | null;
}

export class TerminalRenderer {
  private readonly write: (chunk: string) => void;
  private readonly getRows: () => number;

  private prevLiveLineCount = 0;
  private prevCursorRowFromTop = 0;
  private committedActiveCount = 0;

  constructor(options: {
    write: (chunk: string) => void;
    getRows: () => number;
  }) {
    this.write = options.write;
    this.getRows = options.getRows;
  }

  resetActiveOffset(): void {
    this.committedActiveCount = 0;
  }

  renderFrame(opts: RenderFrameOptions): void {
    const rows = Math.max(4, this.getRows());
    const maxLive = Math.max(1, rows - 1);

    const active = opts.activeLines ?? [];
    const dock = opts.dockLines;

    let visibleDock: readonly string[] = dock;
    let dockSliceOffset = 0;
    if (dock.length > maxLive) {
      dockSliceOffset = dock.length - maxLive;
      visibleDock = dock.slice(dockSliceOffset);
    }

    const toCommit: string[] = [...(opts.commitBefore ?? [])];
    let remainingActive: readonly string[];

    if (opts.commitActive) {
      if (active.length > this.committedActiveCount) {
        toCommit.push(...active.slice(this.committedActiveCount));
      }
      this.committedActiveCount = 0;
      remainingActive = [];
    } else {
      const safeOffset = Math.min(this.committedActiveCount, active.length);
      this.committedActiveCount = safeOffset;
      const uncommitted = active.slice(safeOffset);
      const maxActive = Math.max(0, maxLive - visibleDock.length);

      if (uncommitted.length > maxActive) {
        const overflow = uncommitted.length - maxActive;
        toCommit.push(...uncommitted.slice(0, overflow));
        this.committedActiveCount += overflow;
        remainingActive = uncommitted.slice(overflow);
      } else {
        remainingActive = uncommitted;
      }
    }

    const parts: string[] = [SYNC_START];

    if (this.prevLiveLineCount > 0) {
      if (this.prevCursorRowFromTop > 0) {
        parts.push(`\x1b[${this.prevCursorRowFromTop}A`);
      }
      parts.push('\r', CLEAR_TO_END);
    }

    for (const line of toCommit) {
      parts.push(line, '\r\n');
    }

    const liveLines = [...remainingActive, ...visibleDock];
    for (let i = 0; i < liveLines.length; i++) {
      if (i > 0) parts.push('\r\n');
      parts.push(liveLines[i]!);
    }

    if (liveLines.length > 0 && opts.dockCursor !== null) {
      const adjustedDockRow = Math.max(
        0,
        Math.min(visibleDock.length - 1, opts.dockCursor.row - dockSliceOffset),
      );
      const targetRow = remainingActive.length + adjustedDockRow;
      const up = liveLines.length - 1 - targetRow;
      if (up > 0) {
        parts.push(`\x1b[${up}A`);
      }
      parts.push(`\x1b[${Math.max(1, opts.dockCursor.col + 1)}G`);
      parts.push(CURSOR_SHOW);
      this.prevCursorRowFromTop = targetRow;
    } else {
      if (liveLines.length > 0) {
        parts.push(CURSOR_HIDE);
      } else {
        parts.push(CURSOR_SHOW);
      }
      this.prevCursorRowFromTop = Math.max(0, liveLines.length - 1);
    }

    this.prevLiveLineCount = liveLines.length;
    parts.push(SYNC_END);
    this.write(parts.join(''));
  }

  clearLiveRegion(): void {
    const parts: string[] = [SYNC_START];
    if (this.prevLiveLineCount > 0) {
      if (this.prevCursorRowFromTop > 0) {
        parts.push(`\x1b[${this.prevCursorRowFromTop}A`);
      }
      parts.push('\r', CLEAR_TO_END);
    }
    parts.push(CURSOR_SHOW, SYNC_END);
    this.prevLiveLineCount = 0;
    this.prevCursorRowFromTop = 0;
    this.committedActiveCount = 0;
    this.write(parts.join(''));
  }
}
