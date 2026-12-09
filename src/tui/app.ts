import * as fs from 'node:fs';
import * as path from 'node:path';
import { runAgent } from '../agent/loop.ts';
import type { AgentEvent, AgentTool } from '../agent/types.ts';
import type { LLMProvider, Message, Usage } from '../ai/types.ts';
import {
  BRACKETED_PASTE_OFF,
  BRACKETED_PASTE_ON,
  CLEAR_SCREEN,
  KITTY_KB_POP,
  KITTY_KB_PUSH,
  theme,
} from './ansi.ts';
import { filterSlashCommands, parseSlashCommand } from './commands.ts';
import { EditorState } from './editor.ts';
import {
  formatAssistantText,
  formatBanner,
  formatFooter,
  formatSlashMenu,
  formatSystemNotice,
  formatThinkingBlock,
  formatToolCard,
  formatUserMessage,
  SPINNER_FRAMES,
  type ToolDisplayEntry,
} from './format.ts';
import { type InputAction, KeyParser } from './keys.ts';
import { TerminalRenderer } from './renderer.ts';

export interface TerminalIO {
  readonly columns: number;
  readonly rows: number;
  readonly isTTY: boolean;
  write(chunk: string): void;
  setRawMode?(raw: boolean): void;
  resume(): void;
  pause(): void;
  onInput(listener: (chunk: Buffer | string) => void): () => void;
  onResize(listener: () => void): () => void;
}

export function createProcessTerminalIO(): TerminalIO {
  return {
    get columns() {
      return process.stdout.columns || 80;
    },
    get rows() {
      return process.stdout.rows || 24;
    },
    get isTTY() {
      return Boolean(process.stdin.isTTY && process.stdout.isTTY);
    },
    write(chunk: string) {
      process.stdout.write(chunk);
    },
    setRawMode(raw: boolean) {
      if (typeof process.stdin.setRawMode === 'function') {
        process.stdin.setRawMode(raw);
      }
    },
    resume() {
      process.stdin.resume();
    },
    pause() {
      process.stdin.pause();
    },
    onInput(listener: (chunk: Buffer | string) => void) {
      process.stdin.on('data', listener);
      return () => {
        process.stdin.off('data', listener);
      };
    },
    onResize(listener: () => void) {
      process.stdout.on('resize', listener);
      return () => {
        process.stdout.off('resize', listener);
      };
    },
  };
}

export function detectGitBranch(startDir: string): string | undefined {
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < 25; depth++) {
    const gitPath = path.join(dir, '.git');
    try {
      const stat = fs.statSync(gitPath);
      const headPath = stat.isDirectory()
        ? path.join(gitPath, 'HEAD')
        : (() => {
            const raw = fs.readFileSync(gitPath, 'utf8').trim();
            const match = /^gitdir:\s*(.+)$/.exec(raw);
            if (!match) return undefined;
            return path.resolve(dir, match[1]!, 'HEAD');
          })();

      if (headPath) {
        const head = fs.readFileSync(headPath, 'utf8').trim();
        if (head.startsWith('ref: refs/heads/')) {
          return head.slice('ref: refs/heads/'.length);
        }
        if (head.startsWith('ref: ')) {
          return head.slice('ref: '.length);
        }
        if (head.length >= 7) {
          return head.slice(0, 7);
        }
      }
    } catch {
      // Keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

export interface TuiOptions {
  provider: LLMProvider;
  tools: readonly AgentTool[];
  cwd: string;
  systemPrompt: string;
  maxTurns: number;
  maxTokens?: number;
  initialPrompt?: string;
  version?: string;
  terminal?: TerminalIO;
  registerProcessSignals?: boolean;
}

interface ActiveTurnState {
  turnNumber: number;
  thinkingText: string;
  thinkingDone: boolean;
  assistantText: string;
  assistantDone: boolean;
  tools: ToolDisplayEntry[];
}

function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0 };
}

function addUsage(acc: Usage, delta: Usage): void {
  acc.inputTokens += delta.inputTokens;
  acc.outputTokens += delta.outputTokens;
  acc.cachedTokens += delta.cachedTokens;
  acc.totalTokens += delta.totalTokens;
}

function emptyActiveTurn(): ActiveTurnState {
  return {
    turnNumber: 0,
    thinkingText: '',
    thinkingDone: false,
    assistantText: '',
    assistantDone: false,
    tools: [],
  };
}

export class RookTui {
  private readonly options: TuiOptions;
  private readonly io: TerminalIO;
  private readonly renderer: TerminalRenderer;
  private readonly editor: EditorState;
  private readonly keyParser: KeyParser;

  private history: Message[] = [];
  private sessionUsage: Usage = emptyUsage();
  private activeModel: string;
  private cwd: string;
  private gitBranch: string | undefined;
  private expanded = false;

  private isRunning = false;
  private activeAbortController: AbortController | undefined;
  private activeTurn: ActiveTurnState = emptyActiveTurn();
  private queuedPrompts: string[] = [];
  private slashMenuIndex = 0;

  private spinnerFrame = 0;
  private spinnerTimer: ReturnType<typeof setInterval> | undefined;
  private pendingCommit: string[] = [];
  private statusFlash: string | undefined;
  private statusFlashTimer: ReturnType<typeof setTimeout> | undefined;
  private lastCtrlCAt = 0;

  private disposed = false;
  private exitCode = 0;
  private exitResolve: ((code: number) => void) | undefined;
  private cleanups: Array<() => void> = [];

  constructor(options: TuiOptions) {
    this.options = options;
    this.io = options.terminal ?? createProcessTerminalIO();
    this.activeModel = options.provider.model;
    this.cwd = path.resolve(options.cwd);
    this.gitBranch = detectGitBranch(this.cwd);

    this.editor = new EditorState(8);
    this.renderer = new TerminalRenderer({
      write: (chunk) => this.io.write(chunk),
      getRows: () => this.io.rows,
    });
    this.keyParser = new KeyParser((action) => this.handleInputAction(action));
  }

  async start(): Promise<number> {
    if (this.io.isTTY) {
      this.io.setRawMode?.(true);
      this.io.write(BRACKETED_PASTE_ON + KITTY_KB_PUSH);
    }
    this.io.resume();

    const offInput = this.io.onInput((chunk) => {
      this.keyParser.feed(chunk);
    });
    const offResize = this.io.onResize(() => {
      this.render();
    });
    this.cleanups.push(offInput, offResize);

    if (this.options.registerProcessSignals !== false) {
      const onSigint = () => {
        if (this.isRunning) {
          this.abortActiveRun();
        } else {
          this.stop(130);
        }
      };
      const onSigterm = () => {
        this.stop(130);
      };
      process.on('SIGINT', onSigint);
      process.on('SIGTERM', onSigterm);
      this.cleanups.push(() => {
        process.off('SIGINT', onSigint);
        process.off('SIGTERM', onSigterm);
      });
    }

    const banner = formatBanner({
      version: this.options.version ?? '0.1.0',
      model: this.activeModel,
      cwd: this.cwd,
      gitBranch: this.gitBranch,
      toolNames: this.options.tools.map((t) => t.name),
      width: this.io.columns,
    });
    this.pendingCommit.push(...banner);
    this.render();

    if (this.options.initialPrompt) {
      void this.submitInput(this.options.initialPrompt);
    }

    return new Promise<number>((resolve) => {
      this.exitResolve = resolve;
    });
  }

  stop(code = 0): void {
    if (this.disposed) return;
    this.disposed = true;
    this.exitCode = code;

    this.activeAbortController?.abort();
    this.stopSpinner();
    if (this.statusFlashTimer) {
      clearTimeout(this.statusFlashTimer);
      this.statusFlashTimer = undefined;
    }
    this.keyParser.dispose();

    // Flush any remaining committed lines, clear the input dock, restore terminal modes
    if (this.pendingCommit.length > 0) {
      this.renderer.renderFrame({
        commitBefore: this.pendingCommit,
        dockLines: [],
        dockCursor: null,
      });
      this.pendingCommit = [];
    }
    this.renderer.clearLiveRegion();

    if (this.io.isTTY) {
      this.io.write(KITTY_KB_POP + BRACKETED_PASTE_OFF);
      this.io.setRawMode?.(false);
    }
    this.io.pause();

    for (const cleanup of this.cleanups) {
      cleanup();
    }
    this.cleanups = [];

    this.exitResolve?.(this.exitCode);
  }

  private flashStatus(msg: string): void {
    this.statusFlash = msg;
    if (this.statusFlashTimer) {
      clearTimeout(this.statusFlashTimer);
    }
    this.statusFlashTimer = setTimeout(() => {
      this.statusFlashTimer = undefined;
      this.statusFlash = undefined;
      if (!this.disposed) this.render();
    }, 2500);
    this.statusFlashTimer.unref();
  }

  private startSpinner(): void {
    if (this.spinnerTimer) return;
    this.spinnerTimer = setInterval(() => {
      this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER_FRAMES.length;
      if (!this.disposed) {
        this.render();
      }
    }, 80);
  }

  private stopSpinner(): void {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = undefined;
    }
  }

  private abortActiveRun(): void {
    if (!this.isRunning) return;
    this.queuedPrompts = [];
    this.activeAbortController?.abort();
    this.flashStatus('aborting...');
    this.render();
  }

  private buildActiveLines(width: number): string[] {
    if (!this.isRunning && this.activeTurn.turnNumber === 0) return [];
    const lines: string[] = [];

    if (this.activeTurn.thinkingText.length > 0) {
      lines.push(
        ...formatThinkingBlock(this.activeTurn.thinkingText, width, {
          streaming: !this.activeTurn.thinkingDone,
          expanded: this.expanded,
        }),
      );
    }

    if (this.activeTurn.assistantText.length > 0) {
      lines.push(...formatAssistantText(this.activeTurn.assistantText, width));
    }

    if (this.activeTurn.tools.length > 0) {
      for (const entry of this.activeTurn.tools) {
        lines.push(
          ...formatToolCard(entry, width, {
            spinnerFrame: this.spinnerFrame,
            expanded: this.expanded,
          }),
        );
      }
      lines.push('');
    }

    return lines;
  }

  private buildDock(width: number): {
    lines: string[];
    cursor: { row: number; col: number } | null;
  } {
    const rule = theme.border('─'.repeat(Math.max(8, width)));
    const maxEditorHeight = Math.max(2, Math.min(this.editor.maxVisibleLines, Math.floor(this.io.rows / 3)));

    const renderedEditor = this.editor.render(width, {
      maxHeight: maxEditorHeight,
      placeholder: this.isRunning
        ? 'Type a follow-up (Enter to queue, Esc/Ctrl+C to abort)...'
        : 'Ask rook anything, or type / for commands...',
      promptPrefix: this.isRunning ? theme.yellow('› ') : theme.accentBold('› '),
    });

    const dockLines: string[] = [rule, ...renderedEditor.lines, rule];
    const cursor = {
      row: 1 + renderedEditor.cursorRow,
      col: renderedEditor.cursorCol,
    };

    const slashMatches = filterSlashCommands(this.editor.text);
    if (slashMatches.length > 0) {
      if (this.slashMenuIndex >= slashMatches.length) {
        this.slashMenuIndex = 0;
      }
      dockLines.push(...formatSlashMenu(slashMatches, this.slashMenuIndex, width));
    } else {
      this.slashMenuIndex = 0;
    }

    let statusText: string;
    if (this.statusFlash) {
      statusText = theme.yellow(this.statusFlash);
    } else if (this.isRunning) {
      const spinner = SPINNER_FRAMES[this.spinnerFrame % SPINNER_FRAMES.length]!;
      const runningTool = this.activeTurn.tools.find((t) => t.status === 'running');
      const detail = runningTool
        ? `running ${runningTool.name}`
        : `turn ${Math.max(1, this.activeTurn.turnNumber)}`;
      statusText = theme.yellow(`${spinner} ${detail}`);
    } else {
      statusText = theme.green('ready');
    }

    dockLines.push(
      formatFooter({
        cwd: this.cwd,
        gitBranch: this.gitBranch,
        model: this.activeModel,
        usage: this.sessionUsage,
        statusText,
        queuedCount: this.queuedPrompts.length,
        width,
      }),
    );

    return { lines: dockLines, cursor };
  }

  private render(commitActive = false): void {
    if (this.disposed) return;
    const width = Math.max(20, this.io.columns);
    const activeLines = this.buildActiveLines(width);
    const dock = this.buildDock(width);
    const commitBefore = this.pendingCommit;
    this.pendingCommit = [];

    this.renderer.renderFrame({
      commitBefore,
      activeLines,
      commitActive,
      dockLines: dock.lines,
      dockCursor: dock.cursor,
    });
  }

  private commitNotice(message: string, kind: 'info' | 'warn' | 'error' = 'info'): void {
    const width = Math.max(20, this.io.columns);
    this.pendingCommit.push(...formatSystemNotice(message, kind, width), '');
    this.render();
  }

  private handleInputAction(action: InputAction): void {
    if (this.disposed) return;

    if (action.type === 'char' || action.type === 'paste') {
      this.editor.insert(action.text);
      this.slashMenuIndex = 0;
      this.render();
      return;
    }

    const width = Math.max(20, this.io.columns);
    const slashMatches = filterSlashCommands(this.editor.text);
    const menuOpen = slashMatches.length > 0;

    switch (action.key) {
      case 'ctrl+c': {
        if (this.isRunning) {
          this.lastCtrlCAt = 0;
          this.abortActiveRun();
          return;
        }
        if (!this.editor.isEmpty()) {
          this.lastCtrlCAt = 0;
          this.editor.clear();
          this.slashMenuIndex = 0;
          this.render();
          return;
        }
        const now = Date.now();
        if (now - this.lastCtrlCAt <= 1500) {
          this.stop(0);
          return;
        }
        this.lastCtrlCAt = now;
        this.flashStatus('press Ctrl+C again or Ctrl+D to exit');
        this.render();
        return;
      }

      case 'ctrl+d': {
        if (!this.isRunning && this.editor.isEmpty()) {
          this.stop(0);
        } else if (!this.editor.isEmpty()) {
          this.editor.deleteForward();
          this.render();
        }
        return;
      }

      case 'escape': {
        if (menuOpen) {
          this.editor.clear();
          this.slashMenuIndex = 0;
          this.render();
          return;
        }
        if (this.isRunning) {
          this.abortActiveRun();
          return;
        }
        if (this.queuedPrompts.length > 0) {
          this.queuedPrompts = [];
          this.flashStatus('cleared queue');
          this.render();
        }
        return;
      }

      case 'ctrl+o': {
        this.expanded = !this.expanded;
        this.flashStatus(this.expanded ? 'expanded output: on' : 'expanded output: off');
        this.render();
        return;
      }

      case 'ctrl+l': {
        this.renderer.clearLiveRegion();
        this.io.write(CLEAR_SCREEN);
        this.render();
        return;
      }

      case 'shift+enter':
      case 'alt+enter':
      case 'ctrl+enter':
      case 'ctrl+j': {
        this.editor.insertNewline();
        this.render();
        return;
      }

      case 'tab': {
        if (menuOpen) {
          const picked = slashMatches[this.slashMenuIndex];
          if (picked) {
            this.editor.setText(`/${picked.name}${picked.args ? ' ' : ''}`);
            this.slashMenuIndex = 0;
            this.render();
          }
        }
        return;
      }

      case 'up': {
        if (menuOpen) {
          this.slashMenuIndex = (this.slashMenuIndex - 1 + slashMatches.length) % slashMatches.length;
          this.render();
          return;
        }
        if (this.editor.moveUp(width)) {
          this.render();
        }
        return;
      }

      case 'down': {
        if (menuOpen) {
          this.slashMenuIndex = (this.slashMenuIndex + 1) % slashMatches.length;
          this.render();
          return;
        }
        if (this.editor.moveDown(width)) {
          this.render();
        }
        return;
      }

      case 'left':
        this.editor.moveLeft();
        this.render();
        return;
      case 'right':
        this.editor.moveRight();
        this.render();
        return;
      case 'ctrl+left':
        this.editor.moveWordLeft();
        this.render();
        return;
      case 'ctrl+right':
        this.editor.moveWordRight();
        this.render();
        return;
      case 'home':
      case 'ctrl+a':
        this.editor.moveLineStart();
        this.render();
        return;
      case 'end':
      case 'ctrl+e':
        this.editor.moveLineEnd();
        this.render();
        return;
      case 'backspace':
        if (this.editor.backspace()) {
          this.slashMenuIndex = 0;
          this.render();
        }
        return;
      case 'alt+backspace':
      case 'ctrl+w':
        if (this.editor.deleteWordBack()) {
          this.slashMenuIndex = 0;
          this.render();
        }
        return;
      case 'delete':
        if (this.editor.deleteForward()) {
          this.render();
        }
        return;
      case 'ctrl+u':
        if (this.editor.killToLineStart()) {
          this.slashMenuIndex = 0;
          this.render();
        }
        return;
      case 'ctrl+k':
        if (this.editor.killToLineEnd()) {
          this.render();
        }
        return;

      case 'enter': {
        // Support trailing backslash + Enter for multiline continuation
        if (this.editor.text.endsWith('\\')) {
          this.editor.backspace();
          this.editor.insertNewline();
          this.render();
          return;
        }

        if (menuOpen) {
          const picked = slashMatches[this.slashMenuIndex];
          const typed = this.editor.text.trim().slice(1).toLowerCase();
          if (picked && picked.name !== typed && !picked.args) {
            this.editor.clear();
            void this.submitInput(`/${picked.name}`);
            return;
          }
          if (picked && picked.args && picked.name !== typed) {
            this.editor.setText(`/${picked.name} `);
            this.slashMenuIndex = 0;
            this.render();
            return;
          }
        }

        const submitted = this.editor.submit();
        this.slashMenuIndex = 0;
        if (!submitted) {
          this.render();
          return;
        }
        void this.submitInput(submitted);
        return;
      }

      case 'shift+tab':
      case 'pageup':
      case 'pagedown':
        return;
    }
  }

  private async submitInput(rawInput: string): Promise<void> {
    const trimmed = rawInput.trim();
    if (!trimmed) return;

    const cmd = parseSlashCommand(trimmed);
    if (cmd) {
      await this.executeSlashCommand(cmd.name, cmd.args);
      return;
    }

    if (this.isRunning) {
      this.queuedPrompts.push(trimmed);
      this.flashStatus(`queued (${this.queuedPrompts.length})`);
      this.render();
      return;
    }

    await this.runPromptLoop(trimmed);
  }

  private async executeSlashCommand(name: string, args: string): Promise<void> {
    switch (name) {
      case 'exit':
      case 'quit':
        this.stop(0);
        return;

      case 'help': {
        const lines = [
          theme.accentBold('Commands:'),
          '  /help            Show this help',
          '  /new, /clear     Start a fresh conversation',
          '  /model [id]      Show or switch the active model',
          '  /cwd [dir]       Show or change the working directory',
          '  /tools           List available tools',
          '  /usage           Show session token usage',
          '  /expand          Toggle compact/expanded tool & thinking output',
          '  /compact         Summarize conversation history to save context',
          '  /exit, /quit     Exit rook',
          '',
          theme.accentBold('Shortcuts:'),
          '  Enter            Send message (or queue while running)',
          '  Shift+Enter      Insert newline (also Alt+Enter, Ctrl+J, or \\ + Enter)',
          '  Up / Down        Move cursor or browse prompt history',
          '  Ctrl+O           Toggle expanded tool/thinking output',
          '  Ctrl+L           Clear screen',
          '  Esc / Ctrl+C     Abort running turn (Ctrl+C twice or Ctrl+D exits)',
          '',
        ];
        this.pendingCommit.push(...lines);
        this.render();
        return;
      }

      case 'new':
      case 'clear': {
        if (this.isRunning) {
          this.commitNotice('Wait for the current turn to finish or abort with Esc/Ctrl+C first.', 'warn');
          return;
        }
        this.history = [];
        this.queuedPrompts = [];
        this.commitNotice('Started a fresh conversation.', 'info');
        return;
      }

      case 'model': {
        if (!args) {
          this.commitNotice(`Current model: ${this.activeModel}`, 'info');
          return;
        }
        this.activeModel = args;
        this.commitNotice(`Switched model to: ${this.activeModel}`, 'info');
        return;
      }

      case 'cwd': {
        if (!args) {
          this.commitNotice(`Working directory: ${this.cwd}`, 'info');
          return;
        }
        const resolved = path.resolve(this.cwd, args);
        try {
          const stat = fs.statSync(resolved);
          if (!stat.isDirectory()) {
            this.commitNotice(`Not a directory: ${resolved}`, 'error');
            return;
          }
          this.cwd = resolved;
          this.gitBranch = detectGitBranch(this.cwd);
          this.commitNotice(`Working directory changed to: ${this.cwd}`, 'info');
        } catch (err) {
          this.commitNotice(
            `Cannot access directory "${resolved}": ${err instanceof Error ? err.message : String(err)}`,
            'error',
          );
        }
        return;
      }

      case 'tools': {
        const lines = [
          theme.accentBold('Available tools:'),
          ...this.options.tools.map(
            (t) => `  ${theme.teal(t.name.padEnd(8))} ${theme.muted(t.description)}`,
          ),
          '',
        ];
        this.pendingCommit.push(...lines);
        this.render();
        return;
      }

      case 'usage': {
        const u = this.sessionUsage;
        this.commitNotice(
          `Session tokens: in=${u.inputTokens}, out=${u.outputTokens}, cached=${u.cachedTokens}, total=${u.totalTokens} (${this.history.length} messages in history)`,
          'info',
        );
        return;
      }

      case 'expand': {
        this.expanded = !this.expanded;
        this.commitNotice(`Expanded tool & thinking output: ${this.expanded ? 'on' : 'off'}`, 'info');
        return;
      }

      case 'compact': {
        if (this.isRunning) {
          this.commitNotice('Cannot compact while a turn is running.', 'warn');
          return;
        }
        await this.compactHistory();
        return;
      }

      default:
        this.commitNotice(`Unknown command "/${name}". Type /help for available commands.`, 'warn');
    }
  }

  private async compactHistory(): Promise<void> {
    if (this.history.length === 0) {
      this.commitNotice('Conversation history is already empty.', 'info');
      return;
    }

    this.isRunning = true;
    this.activeAbortController = new AbortController();
    this.activeTurn = emptyActiveTurn();
    this.activeTurn.turnNumber = 1;
    this.startSpinner();
    this.flashStatus('compacting history...');
    this.render();

    try {
      let summary = '';
      for await (const event of this.options.provider.stream(
        {
          systemPrompt:
            'Summarize the conversation concisely so coding work can continue seamlessly. Include user goals, files read/edited, commands run, errors encountered, and next steps.',
          messages: [
            ...this.history,
            {
              role: 'user',
              content: 'Summarize our conversation so far concisely.',
            },
          ],
        },
        {
          signal: this.activeAbortController.signal,
          model: this.activeModel,
          ...(this.options.maxTokens !== undefined ? { maxTokens: this.options.maxTokens } : {}),
        },
      )) {
        if (event.type === 'text_delta') {
          summary += event.delta;
        } else if (event.type === 'done' && event.message.usage) {
          addUsage(this.sessionUsage, event.message.usage);
        } else if (event.type === 'error') {
          throw event.error;
        }
      }

      const trimmedSummary = summary.trim();
      if (!trimmedSummary) {
        this.commitNotice('Compaction produced an empty summary; history unchanged.', 'warn');
        return;
      }

      this.history = [
        { role: 'user', content: `Context from compacted earlier conversation:\n${trimmedSummary}` },
        {
          role: 'assistant',
          content: 'Got it — I have the context from our previous conversation. How should we proceed?',
          toolCalls: [],
          stopReason: 'stop',
        },
      ];
      this.commitNotice(`Compacted conversation history into summary (${trimmedSummary.length} chars).`, 'info');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.activeAbortController?.signal.aborted) {
        this.commitNotice('Compaction aborted.', 'warn');
      } else {
        this.commitNotice(`Compaction failed: ${msg}`, 'error');
      }
    } finally {
      this.isRunning = false;
      this.activeAbortController = undefined;
      this.stopSpinner();
      this.activeTurn = emptyActiveTurn();
      this.statusFlash = undefined;
      this.render();
    }
  }

  private async runPromptLoop(initialPrompt: string): Promise<void> {
    let nextPrompt: string | undefined = initialPrompt;

    while (nextPrompt !== undefined && !this.disposed) {
      const prompt = nextPrompt;
      nextPrompt = undefined;

      const width = Math.max(20, this.io.columns);
      this.pendingCommit.push(...formatUserMessage(prompt, width));

      this.isRunning = true;
      this.activeAbortController = new AbortController();
      this.activeTurn = emptyActiveTurn();
      this.startSpinner();
      this.render();

      const handleEvent = (event: AgentEvent): void => {
        if (this.disposed) return;

        switch (event.type) {
          case 'turn_start': {
            this.activeTurn = emptyActiveTurn();
            this.activeTurn.turnNumber = event.turn;
            this.render();
            break;
          }

          case 'stream_event': {
            if (event.event.type === 'thinking_delta') {
              this.activeTurn.thinkingText += event.event.delta;
              this.render();
            } else if (event.event.type === 'text_delta') {
              if (!this.activeTurn.thinkingDone && this.activeTurn.thinkingText.length > 0) {
                this.activeTurn.thinkingDone = true;
              }
              this.activeTurn.assistantText += event.event.delta;
              this.render();
            }
            break;
          }

          case 'message_complete': {
            this.activeTurn.thinkingDone = true;
            this.activeTurn.assistantDone = true;
            if (event.message.usage) {
              addUsage(this.sessionUsage, event.message.usage);
            }
            this.render();
            break;
          }

          case 'tool_call_start': {
            this.activeTurn.thinkingDone = true;
            this.activeTurn.tools.push({
              id: event.toolCall.id,
              name: event.toolCall.name,
              args: event.toolCall.arguments,
              status: 'running',
              startedAt: Date.now(),
            });
            this.render();
            break;
          }

          case 'tool_call_end': {
            const entry = this.activeTurn.tools.find((t) => t.id === event.toolResult.toolCallId);
            if (entry) {
              entry.status = event.toolResult.isError ? 'error' : 'done';
              entry.output = event.toolResult.content;
              entry.endedAt = Date.now();
            }
            this.render();
            break;
          }

          case 'turn_end': {
            this.activeTurn.thinkingDone = true;
            this.activeTurn.assistantDone = true;
            this.render(true);
            this.activeTurn = emptyActiveTurn();
            break;
          }

          case 'agent_end': {
            if (event.reason === 'aborted') {
              this.pendingCommit.push(
                ...formatSystemNotice('Interrupted.', 'warn', Math.max(20, this.io.columns)),
                '',
              );
            } else if (event.reason === 'max_turns') {
              this.pendingCommit.push(
                ...formatSystemNotice(
                  `Reached max turns limit (${this.options.maxTurns}).`,
                  'warn',
                  Math.max(20, this.io.columns),
                ),
                '',
              );
            } else if (event.reason === 'error' && event.error) {
              this.pendingCommit.push(
                ...formatSystemNotice(event.error.message, 'error', Math.max(20, this.io.columns)),
                '',
              );
            }
            break;
          }
        }
      };

      let aborted = false;
      try {
        const result = await runAgent(
          prompt,
          {
            provider: this.options.provider,
            tools: this.options.tools,
            cwd: this.cwd,
            model: this.activeModel,
            systemPrompt: this.options.systemPrompt,
            maxTurns: this.options.maxTurns,
            ...(this.options.maxTokens !== undefined ? { maxTokens: this.options.maxTokens } : {}),
          },
          {
            signal: this.activeAbortController.signal,
            initialMessages: this.history,
            onEvent: handleEvent,
          },
        );

        this.history = result.messages;
        aborted = result.reason === 'aborted';
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.pendingCommit.push(
          ...formatSystemNotice(`Unexpected error: ${msg}`, 'error', Math.max(20, this.io.columns)),
          '',
        );
      } finally {
        this.isRunning = false;
        this.activeAbortController = undefined;
        this.stopSpinner();
        this.activeTurn = emptyActiveTurn();
        this.render(true);
      }

      if (!aborted && !this.disposed && this.queuedPrompts.length > 0) {
        nextPrompt = this.queuedPrompts.shift();
      }
    }
  }
}

export async function runTui(options: TuiOptions): Promise<number> {
  const tui = new RookTui(options);
  return tui.start();
}
