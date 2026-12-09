export type KeyName =
  | 'enter'
  | 'shift+enter'
  | 'alt+enter'
  | 'ctrl+enter'
  | 'backspace'
  | 'alt+backspace'
  | 'delete'
  | 'tab'
  | 'shift+tab'
  | 'escape'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'ctrl+left'
  | 'ctrl+right'
  | 'home'
  | 'end'
  | 'pageup'
  | 'pagedown'
  | 'ctrl+a'
  | 'ctrl+c'
  | 'ctrl+d'
  | 'ctrl+e'
  | 'ctrl+j'
  | 'ctrl+k'
  | 'ctrl+l'
  | 'ctrl+o'
  | 'ctrl+u'
  | 'ctrl+w';

export type InputAction =
  | { type: 'key'; key: KeyName }
  | { type: 'char'; text: string }
  | { type: 'paste'; text: string };

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

const CTRL_BYTE_MAP: Record<number, KeyName> = {
  0x01: 'ctrl+a',
  0x03: 'ctrl+c',
  0x04: 'ctrl+d',
  0x05: 'ctrl+e',
  0x08: 'backspace',
  0x09: 'tab',
  0x0a: 'ctrl+j',
  0x0b: 'ctrl+k',
  0x0c: 'ctrl+l',
  0x0d: 'enter',
  0x0f: 'ctrl+o',
  0x15: 'ctrl+u',
  0x17: 'ctrl+w',
};

const CTRL_CHAR_MAP: Record<string, KeyName> = {
  a: 'ctrl+a',
  c: 'ctrl+c',
  d: 'ctrl+d',
  e: 'ctrl+e',
  j: 'ctrl+j',
  k: 'ctrl+k',
  l: 'ctrl+l',
  o: 'ctrl+o',
  u: 'ctrl+u',
  w: 'ctrl+w',
};

function mapModifiedKey(codepoint: number, mods: number): InputAction | null {
  const mask = Math.max(0, mods - 1);
  const shift = (mask & 1) !== 0;
  const alt = (mask & 2) !== 0;
  const ctrl = (mask & 4) !== 0;

  if (codepoint === 13) {
    if (shift) return { type: 'key', key: 'shift+enter' };
    if (alt) return { type: 'key', key: 'alt+enter' };
    if (ctrl) return { type: 'key', key: 'ctrl+enter' };
    return { type: 'key', key: 'enter' };
  }
  if (codepoint === 27) return { type: 'key', key: 'escape' };
  if (codepoint === 9) return { type: 'key', key: shift ? 'shift+tab' : 'tab' };
  if (codepoint === 127 || codepoint === 8) {
    return { type: 'key', key: alt || ctrl ? 'alt+backspace' : 'backspace' };
  }

  if (ctrl && !alt) {
    const ch = String.fromCodePoint(codepoint).toLowerCase();
    const mapped = CTRL_CHAR_MAP[ch];
    if (mapped) return { type: 'key', key: mapped };
    return null;
  }

  if (!ctrl && !alt && codepoint >= 32) {
    return { type: 'char', text: String.fromCodePoint(codepoint) };
  }

  return null;
}

function parseCsiBody(body: string, finalChar: string): InputAction | null {
  // Kitty keyboard protocol: CSI <codepoint> [;<mods>] u
  if (finalChar === 'u') {
    const parts = body.split(';');
    const cp = Number.parseInt((parts[0] ?? '').split(':')[0] ?? '', 10);
    const mods = Number.parseInt((parts[1] ?? '1').split(':')[0] ?? '1', 10);
    if (Number.isFinite(cp)) {
      return mapModifiedKey(cp, Number.isFinite(mods) ? mods : 1);
    }
    return null;
  }

  // xterm modifyOtherKeys: CSI 27 ; <mods> ; <codepoint> ~
  if (finalChar === '~') {
    const parts = body.split(';');
    if (parts[0] === '27' && parts.length >= 3) {
      const mods = Number.parseInt(parts[1] ?? '1', 10);
      const cp = Number.parseInt(parts[2] ?? '', 10);
      if (Number.isFinite(cp)) {
        return mapModifiedKey(cp, Number.isFinite(mods) ? mods : 1);
      }
      return null;
    }
    switch (parts[0]) {
      case '1':
      case '7':
        return { type: 'key', key: 'home' };
      case '3':
        return { type: 'key', key: 'delete' };
      case '4':
      case '8':
        return { type: 'key', key: 'end' };
      case '5':
        return { type: 'key', key: 'pageup' };
      case '6':
        return { type: 'key', key: 'pagedown' };
      default:
        return null;
    }
  }

  const modParts = body.split(';');
  const mod = modParts.length >= 2 ? Number.parseInt(modParts[1] ?? '1', 10) : 1;
  const ctrl = ((mod - 1) & 4) !== 0 || body === '5';

  switch (finalChar) {
    case 'A':
      return { type: 'key', key: 'up' };
    case 'B':
      return { type: 'key', key: 'down' };
    case 'C':
      return { type: 'key', key: ctrl ? 'ctrl+right' : 'right' };
    case 'D':
      return { type: 'key', key: ctrl ? 'ctrl+left' : 'left' };
    case 'H':
      return { type: 'key', key: 'home' };
    case 'F':
      return { type: 'key', key: 'end' };
    case 'Z':
      return { type: 'key', key: 'shift+tab' };
    default:
      return null;
  }
}

export class KeyParser {
  private readonly onAction: (action: InputAction) => void;
  private pending = '';
  private inPaste = false;
  private pasteBuffer = '';
  private escTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(onAction: (action: InputAction) => void) {
    this.onAction = onAction;
  }

  feed(chunk: string | Buffer): void {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (this.escTimer) {
      clearTimeout(this.escTimer);
      this.escTimer = undefined;
    }

    let input = this.pending + text;
    this.pending = '';

    let i = 0;
    while (i < input.length) {
      if (this.inPaste) {
        const endIdx = input.indexOf(PASTE_END, i);
        if (endIdx === -1) {
          // Keep tail that might be a partial PASTE_END sequence
          const keepTail = Math.min(PASTE_END.length - 1, input.length - i);
          const safeEnd = input.length - keepTail;
          if (safeEnd > i) {
            this.pasteBuffer += input.slice(i, safeEnd);
            this.pending = input.slice(safeEnd);
          } else {
            this.pending = input.slice(i);
          }
          break;
        }
        this.pasteBuffer += input.slice(i, endIdx);
        this.inPaste = false;
        const normalized = this.pasteBuffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        this.pasteBuffer = '';
        if (normalized.length > 0) {
          this.onAction({ type: 'paste', text: normalized });
        }
        i = endIdx + PASTE_END.length;
        continue;
      }

      const ch = input[i]!;

      if (ch === '\x1b') {
        if (input.startsWith(PASTE_START, i)) {
          this.inPaste = true;
          this.pasteBuffer = '';
          i += PASTE_START.length;
          continue;
        }
        if (
          input.length - i >= 2 &&
          input.length - i < PASTE_START.length &&
          PASTE_START.startsWith(input.slice(i))
        ) {
          this.pending = input.slice(i);
          break;
        }

        // Bare ESC at end of chunk: wait briefly to disambiguate arrow/CSI keys
        if (i + 1 >= input.length) {
          this.pending = '\x1b';
          this.escTimer = setTimeout(() => {
            this.escTimer = undefined;
            if (this.pending === '\x1b') {
              this.pending = '';
              this.onAction({ type: 'key', key: 'escape' });
            }
          }, 25);
          this.escTimer.unref();
          break;
        }

        const next = input[i + 1]!;

        // CSI sequence: ESC [ ... <final>
        if (next === '[') {
          let j = i + 2;
          while (j < input.length) {
            const code = input.charCodeAt(j);
            if (code >= 0x40 && code <= 0x7e) {
              break;
            }
            j++;
          }
          if (j >= input.length) {
            // Incomplete CSI sequence; wait for next chunk
            this.pending = input.slice(i);
            break;
          }
          const body = input.slice(i + 2, j);
          const finalChar = input[j]!;
          const action = parseCsiBody(body, finalChar);
          if (action) {
            this.onAction(action);
          }
          i = j + 1;
          continue;
        }

        // SS3 sequence: ESC O <char>
        if (next === 'O') {
          if (i + 2 >= input.length) {
            this.pending = input.slice(i);
            break;
          }
          const action = parseCsiBody('', input[i + 2]!);
          if (action) {
            this.onAction(action);
          }
          i += 3;
          continue;
        }

        // Alt+key combinations
        if (next === '\r' || next === '\n') {
          this.onAction({ type: 'key', key: 'alt+enter' });
          i += 2;
          continue;
        }
        if (next === '\x7f' || next === '\x08') {
          this.onAction({ type: 'key', key: 'alt+backspace' });
          i += 2;
          continue;
        }
        if (next === 'b' || next === 'B') {
          this.onAction({ type: 'key', key: 'ctrl+left' });
          i += 2;
          continue;
        }
        if (next === 'f' || next === 'F') {
          this.onAction({ type: 'key', key: 'ctrl+right' });
          i += 2;
          continue;
        }
        if (next === '\x1b') {
          this.onAction({ type: 'key', key: 'escape' });
          i += 1;
          continue;
        }

        // Unrecognized ESC + char -> treat ESC as escape and reprocess char
        this.onAction({ type: 'key', key: 'escape' });
        i += 1;
        continue;
      }

      const code = input.charCodeAt(i);

      if (code === 0x7f) {
        this.onAction({ type: 'key', key: 'backspace' });
        i += 1;
        continue;
      }

      const ctrlMapped = CTRL_BYTE_MAP[code];
      if (ctrlMapped) {
        this.onAction({ type: 'key', key: ctrlMapped });
        i += 1;
        continue;
      }

      // Ignore other raw C0 control chars
      if (code < 0x20) {
        i += 1;
        continue;
      }

      // Collect contiguous printable characters as one 'char' action when possible
      const cp = input.codePointAt(i)!;
      const step = cp > 0xffff ? 2 : 1;
      this.onAction({ type: 'char', text: input.slice(i, i + step) });
      i += step;
    }
  }

  flush(): void {
    if (this.escTimer) {
      clearTimeout(this.escTimer);
      this.escTimer = undefined;
    }
    if (this.pending === '\x1b') {
      this.pending = '';
      this.onAction({ type: 'key', key: 'escape' });
    } else {
      this.pending = '';
    }
    this.inPaste = false;
    this.pasteBuffer = '';
  }

  dispose(): void {
    if (this.escTimer) {
      clearTimeout(this.escTimer);
      this.escTimer = undefined;
    }
    this.pending = '';
    this.inPaste = false;
    this.pasteBuffer = '';
  }
}

export function parseKeysSync(input: string): InputAction[] {
  const actions: InputAction[] = [];
  const parser = new KeyParser((a) => actions.push(a));
  parser.feed(input);
  parser.flush();
  parser.dispose();
  return actions;
}
