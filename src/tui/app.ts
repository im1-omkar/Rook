import * as fs from 'node:fs';
import * as path from 'node:path';
import { runAgent } from '../agent/loop.ts';
import { AgentRunQueue } from '../agent/queues.ts';
import type {
  PermissionHandler,
  PermissionRequest,
  PermissionResponse,
  SafetyGateOptions,
} from '../agent/safety.ts';
import type { AgentEvent, AgentTool } from '../agent/types.ts';
import type { LLMProvider, Message, Usage } from '../ai/types.ts';
import type { InstructionSource } from '../memory/instructions.ts';
import {
  buildSessionSystemPrompt,
  MemoryStore,
  type MemoryIndexItem,
} from '../memory/memory-store.ts';
import {
  isObservabilityEnabled,
  ObservabilityLogger,
} from '../observability/logger.ts';
import {
  compactSession,
  DEFAULT_COMPACTION_THRESHOLD,
  estimateContextTokens,
  estimateMessagesTokens,
  resolveContextWindow,
  shouldAutoCompact,
} from '../session/compaction.ts';
import { SessionManager } from '../session/session-manager.ts';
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
  formatPermissionPrompt,
  formatPickerMenu,
  formatResumedRecap,
  formatSlashMenu,
  formatSystemNotice,
  formatThinkingBlock,
  formatTokens,
  formatToolCard,
  formatUserMessage,
  type PickerOption,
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
  session?: SessionManager;
  sessionsDir?: string;
  persistSession?: boolean;
  contextWindow?: number;
  compactionThreshold?: number;
  keepRecentTokens?: number;
  rookHome?: string;
  memoryDir?: string;
  safety?: SafetyGateOptions | false;
  onPermissionRequest?: PermissionHandler;
  observability?: boolean;
  observabilityDir?: string;
  observabilityPath?: string;
}

interface ActiveTurnState {
  turnNumber: number;
  thinkingText: string;
  thinkingDone: boolean;
  assistantText: string;
  assistantDone: boolean;
  tools: ToolDisplayEntry[];
}

type ActivePicker =
  | {
      kind: 'tree';
      items: Array<PickerOption & { targetId: string | null }>;
    }
  | {
      kind: 'resume';
      items: Array<PickerOption & { filePath: string }>;
    };

interface PendingPermissionState {
  request: PermissionRequest;
  selectedIdx: number;
  resolve: (decision: PermissionResponse) => void;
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
  private readonly compactionThreshold: number;
  private readonly runQueue = new AgentRunQueue();
  private readonly approvedPatterns = new Set<string>();

  private session: SessionManager;
  private observability: ObservabilityLogger | undefined;
  private history: Message[] = [];
  private sessionUsage: Usage = emptyUsage();
  private contextTokens = 0;
  private contextWindow: number;
  private activeModel: string;
  private cwd: string;
  private gitBranch: string | undefined;
  private expanded = false;

  private effectiveSystemPrompt: string;
  private loadedInstructions: InstructionSource[] = [];
  private loadedMemoryItems: MemoryIndexItem[] = [];

  private isRunning = false;
  private activeAbortController: AbortController | undefined;
  private activeTurn: ActiveTurnState = emptyActiveTurn();
  private slashMenuIndex = 0;
  private activePicker: ActivePicker | undefined;
  private pickerIndex = 0;
  private pendingPermission: PendingPermissionState | undefined;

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
    this.compactionThreshold = options.compactionThreshold ?? DEFAULT_COMPACTION_THRESHOLD;
    this.effectiveSystemPrompt = options.systemPrompt;

    this.session =
      options.session ??
      SessionManager.create({
        cwd: this.cwd,
        model: this.activeModel,
        ...(options.sessionsDir ? { sessionsDir: options.sessionsDir } : {}),
        ...(options.persistSession !== undefined ? { persist: options.persistSession } : {}),
      });

    const ctx = this.session.buildContext();
    this.history = ctx.messages;
    if (ctx.model) {
      this.activeModel = ctx.model;
    }
    this.contextTokens = estimateMessagesTokens(this.history);
    this.contextWindow = resolveContextWindow(this.activeModel, options.contextWindow);

    this.refreshSystemContext();

    this.editor = new EditorState(8);
    this.renderer = new TerminalRenderer({
      write: (chunk) => this.io.write(chunk),
      getRows: () => this.io.rows,
    });
    this.keyParser = new KeyParser((action) => this.handleInputAction(action));
  }

  getSessionManager(): SessionManager {
    return this.session;
  }

  getObservabilityLogger(): ObservabilityLogger | undefined {
    return this.observability;
  }

  private initObservability(resumed: boolean): void {
    const enabled = this.options.observability ?? isObservabilityEnabled();
    if (!enabled) {
      this.observability = undefined;
      return;
    }

    const sessionFilePath = this.session.getFilePath();
    this.observability = ObservabilityLogger.create({
      sessionId: this.session.getSessionId(),
      ...(sessionFilePath ? { sessionFilePath } : {}),
      cwd: this.cwd,
      model: this.activeModel,
      systemPrompt: this.effectiveSystemPrompt,
      instructions: this.loadedInstructions,
      memoryIndex: this.loadedMemoryItems,
      tools: this.options.tools,
      resumed,
      ...(this.options.rookHome ? { rookHome: this.options.rookHome } : {}),
      ...(this.options.observabilityDir ? { observabilityDir: this.options.observabilityDir } : {}),
      ...(this.options.observabilityPath ? { filePath: this.options.observabilityPath } : {}),
    });
  }

  private getTrackedProvider(): LLMProvider {
    return this.observability
      ? this.observability.wrapProvider(this.options.provider)
      : this.options.provider;
  }

  getLoadedInstructions(): readonly InstructionSource[] {
    return this.loadedInstructions;
  }

  getLoadedMemories(): readonly MemoryIndexItem[] {
    return this.loadedMemoryItems;
  }

  getEffectiveSystemPrompt(): string {
    return this.effectiveSystemPrompt;
  }

  private refreshSystemContext(): void {
    const built = buildSessionSystemPrompt({
      basePrompt: this.options.systemPrompt,
      cwd: this.cwd,
      ...(this.options.rookHome ? { rookHome: this.options.rookHome } : {}),
      ...(this.options.memoryDir ? { memoryDir: this.options.memoryDir } : {}),
    });
    this.effectiveSystemPrompt = built.systemPrompt;
    this.loadedInstructions = built.instructions;
    this.loadedMemoryItems = built.memoryIndexItems;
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

    this.initObservability(this.history.length > 0);

    const width = this.io.columns;
    const banner = formatBanner({
      version: this.options.version ?? '0.1.0',
      model: this.activeModel,
      cwd: this.cwd,
      gitBranch: this.gitBranch,
      toolNames: this.options.tools.map((t) => t.name),
      sessionId: this.session.getSessionId(),
      resumedMessages: this.history.length > 0 ? this.history.length : undefined,
      instructionCount: this.loadedInstructions.length,
      memoryCount: this.loadedMemoryItems.length,
      observabilityPath: this.observability?.getFilePath(),
      width,
    });
    this.pendingCommit.push(...banner);
    if (this.history.length > 0) {
      this.pendingCommit.push(...formatResumedRecap(this.history, width));
    }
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
    this.observability?.logSessionEnd(code);

    if (this.pendingPermission) {
      const pending = this.pendingPermission;
      this.pendingPermission = undefined;
      pending.resolve('deny');
    }

    this.runQueue.clearAll();
    this.activeAbortController?.abort();
    this.stopSpinner();
    if (this.statusFlashTimer) {
      clearTimeout(this.statusFlashTimer);
      this.statusFlashTimer = undefined;
    }
    this.keyParser.dispose();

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
    if (this.pendingPermission) {
      const pending = this.pendingPermission;
      this.pendingPermission = undefined;
      pending.resolve('deny');
    }
    this.runQueue.clearAll();
    this.activeAbortController?.abort();
    this.flashStatus('aborting...');
    this.render();
  }

  private promptPermissionInTui(request: PermissionRequest): Promise<PermissionResponse> {
    if (this.disposed) {
      return Promise.resolve('deny');
    }
    return new Promise<PermissionResponse>((resolve) => {
      this.pendingPermission = {
        request,
        selectedIdx: 0,
        resolve,
      };
      this.render();
    });
  }

  private resolvePermissionPrompt(decision: PermissionResponse): void {
    const pending = this.pendingPermission;
    if (!pending) return;
    this.pendingPermission = undefined;
    const width = Math.max(20, this.io.columns);
    const label =
      decision === 'allow_once'
        ? 'Allowed once'
        : decision === 'allow_session'
          ? 'Allowed for session'
          : 'Denied';
    this.pendingCommit.push(
      ...formatSystemNotice(
        `${label}: ${pending.request.summary}`,
        decision === 'deny' ? 'warn' : 'info',
        width,
      ),
    );
    pending.resolve(decision);
    this.render();
  }

  private handlePermissionAction(action: InputAction): boolean {
    const pending = this.pendingPermission;
    if (!pending) return false;

    if (action.type === 'char') {
      const ch = action.text.toLowerCase();
      if (ch === 'y') {
        this.resolvePermissionPrompt('allow_once');
        return true;
      }
      if (ch === 'a') {
        this.resolvePermissionPrompt('allow_session');
        return true;
      }
      if (ch === 'n') {
        this.resolvePermissionPrompt('deny');
        return true;
      }
      return true;
    }

    if (action.type === 'key') {
      switch (action.key) {
        case 'ctrl+c':
          this.abortActiveRun();
          return true;
        case 'escape':
          this.resolvePermissionPrompt('deny');
          return true;
        case 'left':
          pending.selectedIdx = (pending.selectedIdx + 2) % 3;
          this.render();
          return true;
        case 'right':
        case 'tab':
          pending.selectedIdx = (pending.selectedIdx + 1) % 3;
          this.render();
          return true;
        case 'enter': {
          const choices: readonly PermissionResponse[] = ['allow_once', 'allow_session', 'deny'];
          this.resolvePermissionPrompt(choices[pending.selectedIdx] ?? 'deny');
          return true;
        }
        default:
          return true;
      }
    }

    return true;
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
    const maxEditorHeight = Math.max(
      2,
      Math.min(this.editor.maxVisibleLines, Math.floor(this.io.rows / 3)),
    );

    const renderedEditor = this.editor.render(width, {
      maxHeight: maxEditorHeight,
      placeholder: this.isRunning
        ? 'Enter to steer mid-run · Alt+Enter for follow-up · Esc/Ctrl+C to abort...'
        : 'Ask rook anything, or type / for commands...',
      promptPrefix: this.isRunning ? theme.yellow('› ') : theme.accentBold('› '),
    });

    const dockLines: string[] = [rule, ...renderedEditor.lines, rule];
    let cursor: { row: number; col: number } | null = {
      row: 1 + renderedEditor.cursorRow,
      col: renderedEditor.cursorCol,
    };

    if (this.pendingPermission) {
      dockLines.push(
        ...formatPermissionPrompt(
          this.pendingPermission.request,
          this.pendingPermission.selectedIdx,
          width,
        ),
      );
      cursor = null;
    } else if (this.activePicker) {
      const title =
        this.activePicker.kind === 'tree'
          ? 'Session Tree (branch in-place)'
          : 'Resume Session';
      dockLines.push(
        ...formatPickerMenu(title, this.activePicker.items, this.pickerIndex, width),
      );
    } else {
      const slashMatches = filterSlashCommands(this.editor.text);
      if (slashMatches.length > 0) {
        if (this.slashMenuIndex >= slashMatches.length) {
          this.slashMenuIndex = 0;
        }
        dockLines.push(...formatSlashMenu(slashMatches, this.slashMenuIndex, width));
      } else {
        this.slashMenuIndex = 0;
      }
    }

    let statusText: string;
    if (this.pendingPermission) {
      statusText = theme.yellow('awaiting permission');
    } else if (this.statusFlash) {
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
        contextTokens: this.contextTokens,
        contextWindow: this.contextWindow,
        statusText,
        steeringCount: this.runQueue.steeringCount,
        followUpCount: this.runQueue.followUpCount,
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

  private handlePickerAction(action: InputAction): boolean {
    if (!this.activePicker) return false;
    const picker = this.activePicker;
    const count = picker.items.length;

    if (action.type === 'key') {
      if (action.key === 'escape') {
        this.activePicker = undefined;
        this.pickerIndex = 0;
        this.render();
        return true;
      }
      if (action.key === 'up') {
        if (count > 0) {
          this.pickerIndex = (this.pickerIndex - 1 + count) % count;
          this.render();
        }
        return true;
      }
      if (action.key === 'down') {
        if (count > 0) {
          this.pickerIndex = (this.pickerIndex + 1) % count;
          this.render();
        }
        return true;
      }
      if (action.key === 'enter') {
        const chosen = picker.items[this.pickerIndex];
        this.activePicker = undefined;
        this.pickerIndex = 0;
        if (!chosen) {
          this.render();
          return true;
        }
        if (picker.kind === 'tree') {
          const item = chosen as PickerOption & { targetId: string | null };
          this.applyBranchSelection(item.targetId);
        } else {
          const item = chosen as PickerOption & { filePath: string };
          this.applyResumeSession(SessionManager.open(item.filePath));
        }
        return true;
      }
    }

    this.activePicker = undefined;
    this.pickerIndex = 0;
    return false;
  }

  private handleInputAction(action: InputAction): void {
    if (this.disposed) return;

    if (this.pendingPermission) {
      this.handlePermissionAction(action);
      return;
    }

    if (this.activePicker && action.type === 'key' && action.key !== 'ctrl+c') {
      if (this.handlePickerAction(action)) return;
    } else if (this.activePicker && action.type !== 'key') {
      this.activePicker = undefined;
      this.pickerIndex = 0;
    }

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
        if (this.activePicker) {
          this.activePicker = undefined;
          this.pickerIndex = 0;
          this.render();
          return;
        }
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
        if (this.runQueue.hasSteering() || this.runQueue.hasFollowUps()) {
          this.runQueue.clearAll();
          this.flashStatus('cleared queues');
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

      case 'alt+enter':
      case 'ctrl+enter': {
        if (this.isRunning && !this.editor.isEmpty()) {
          const queued = this.editor.submit();
          this.slashMenuIndex = 0;
          if (queued) {
            this.enqueueFollowUp(queued);
          } else {
            this.render();
          }
          return;
        }
        this.editor.insertNewline();
        this.render();
        return;
      }

      case 'shift+enter':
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

  private enqueueSteering(text: string): void {
    this.runQueue.steer(text);
    this.flashStatus(`steering queued (${this.runQueue.steeringCount})`);
    this.render();
  }

  private enqueueFollowUp(text: string): void {
    this.runQueue.followUp(text);
    this.flashStatus(`follow-up queued (${this.runQueue.followUpCount})`);
    this.render();
  }

  private applyBranchSelection(targetId: string | null): void {
    try {
      this.session.branch(targetId);
      const ctx = this.session.buildContext();
      this.history = ctx.messages;
      if (ctx.model) {
        this.activeModel = ctx.model;
        this.contextWindow = resolveContextWindow(this.activeModel, this.options.contextWindow);
      }
      this.contextTokens = estimateMessagesTokens(this.history);
      const label = targetId ? `entry ${targetId}` : 'session root (empty branch)';
      const width = Math.max(20, this.io.columns);
      this.pendingCommit.push(
        ...formatSystemNotice(
          `Branched in-place to ${label} (${this.history.length} messages active).`,
          'info',
          width,
        ),
      );
      if (this.history.length > 0) {
        this.pendingCommit.push(...formatResumedRecap(this.history, width));
      } else {
        this.pendingCommit.push('');
      }
      this.render();
    } catch (err) {
      this.commitNotice(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  private applyResumeSession(nextSession: SessionManager): void {
    this.observability?.logSessionEnd(0);
    this.session = nextSession;
    const ctx = this.session.buildContext();
    this.history = ctx.messages;
    if (ctx.model) {
      this.activeModel = ctx.model;
    } else {
      this.activeModel = this.options.provider.model;
    }
    this.contextWindow = resolveContextWindow(this.activeModel, this.options.contextWindow);
    this.contextTokens = estimateMessagesTokens(this.history);
    this.initObservability(true);
    const width = Math.max(20, this.io.columns);
    this.pendingCommit.push(
      ...formatSystemNotice(
        `Resumed session ${this.session.getSessionId()} (${this.history.length} messages active).`,
        'info',
        width,
      ),
    );
    if (this.history.length > 0) {
      this.pendingCommit.push(...formatResumedRecap(this.history, width));
    } else {
      this.pendingCommit.push('');
    }
    this.render();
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
      this.enqueueSteering(trimmed);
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
          '  /help                 Show this help',
          '  /new, /clear          Start a fresh session (new JSONL file)',
          '  /tree [id]            Browse session tree & branch in-place',
          '  /branch <id|root>     Branch in-place from a prior turn ID',
          '  /resume [id]          List or switch to a previous session',
          '  /memory [subcmd]      List, read, save, or delete cross-session memories',
          '  /instructions         Show loaded hierarchical AGENTS.md files',
          '  /steer <msg>          Inject a steering message after the current tool batch',
          '  /followup <msg>       Queue a follow-up prompt after the agent settles',
          '  /model [id]           Show or switch the active model',
          '  /cwd [dir]            Show or change the working directory',
          '  /tools                List available tools',
          '  /usage                Show session token & context window usage',
          '  /expand               Toggle compact/expanded tool & thinking output',
          '  /compact              Summarize older turns and store a compaction entry',
          '  /exit, /quit          Exit rook',
          '',
          theme.accentBold('Shortcuts:'),
          '  Enter                 Send message (or steer mid-run while agent is busy)',
          '  Alt+Enter             Queue post-run follow-up while busy (newline when idle)',
          '  Shift+Enter / Ctrl+J  Insert newline (also \\ + Enter)',
          '  Up / Down             Move cursor or browse prompt history',
          '  Ctrl+O                Toggle expanded tool/thinking output',
          '  Ctrl+L                Clear screen',
          '  Esc / Ctrl+C          Abort running turn (Ctrl+C twice or Ctrl+D exits)',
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
        this.observability?.logSessionEnd(0);
        this.session = SessionManager.create({
          cwd: this.cwd,
          model: this.activeModel,
          ...(this.options.sessionsDir ? { sessionsDir: this.options.sessionsDir } : {}),
          ...(this.options.persistSession !== undefined
            ? { persist: this.options.persistSession }
            : {}),
        });
        this.history = [];
        this.contextTokens = 0;
        this.runQueue.clearAll();
        this.refreshSystemContext();
        this.initObservability(false);
        this.commitNotice(`Started a fresh session (${this.session.getSessionId()}).`, 'info');
        return;
      }

      case 'steer': {
        if (!args) {
          this.commitNotice('Usage: /steer <message>', 'warn');
          return;
        }
        if (this.isRunning) {
          this.enqueueSteering(args);
        } else {
          await this.runPromptLoop(args);
        }
        return;
      }

      case 'followup': {
        if (!args) {
          this.commitNotice('Usage: /followup <message>', 'warn');
          return;
        }
        if (this.isRunning) {
          this.enqueueFollowUp(args);
        } else {
          await this.runPromptLoop(args);
        }
        return;
      }

      case 'instructions': {
        if (this.loadedInstructions.length === 0) {
          this.commitNotice('No AGENTS.md instruction files loaded.', 'info');
          return;
        }
        const lines = [
          theme.accentBold('Loaded AGENTS.md hierarchy (global -> parent -> current):'),
          ...this.loadedInstructions.map(
            (src) => `  ${theme.teal(`[${src.scope}]`.padEnd(9))} ${src.path}`,
          ),
          '',
        ];
        this.pendingCommit.push(...lines);
        this.render();
        return;
      }

      case 'memory': {
        const store = new MemoryStore({
          cwd: this.cwd,
          ...(this.options.rookHome ? { rookHome: this.options.rookHome } : {}),
          ...(this.options.memoryDir ? { memoryDir: this.options.memoryDir } : {}),
        });
        const tokens = args ? args.split(/\s+/) : [];
        const sub = (tokens[0] ?? 'list').toLowerCase();

        if (sub === 'list') {
          const items = store.list();
          if (items.length === 0) {
            this.commitNotice('No saved cross-session memories. Use /memory save <key> <text>.', 'info');
            return;
          }
          const lines = [
            theme.accentBold('Cross-session memories:'),
            ...items.map(
              (m) => `  ${theme.teal(`[${m.scope}] ${m.key}`)}  ${theme.muted(m.summary)}`,
            ),
            '',
          ];
          this.pendingCommit.push(...lines);
          this.render();
          return;
        }

        if (sub === 'read' && tokens[1]) {
          const found = store.read(tokens[1]);
          if (!found) {
            this.commitNotice(`Memory "${tokens[1]}" not found.`, 'error');
            return;
          }
          this.pendingCommit.push(
            theme.accentBold(`[${found.scope}] ${found.key}: ${found.summary}`),
            ...found.content.split('\n').map((l) => `  ${l}`),
            '',
          );
          this.render();
          return;
        }

        if (sub === 'save' && tokens[1]) {
          const key = tokens[1];
          const body = args.slice(args.indexOf(key) + key.length).trim();
          if (!body) {
            this.commitNotice('Usage: /memory save <key> <content>', 'warn');
            return;
          }
          const saved = store.save({
            key,
            summary: body.slice(0, 100),
            content: body,
            scope: 'project',
          });
          this.refreshSystemContext();
          this.commitNotice(`Saved [${saved.scope}] memory "${saved.key}".`, 'info');
          return;
        }

        if (sub === 'delete' && tokens[1]) {
          const deleted = store.delete(tokens[1]);
          this.refreshSystemContext();
          this.commitNotice(
            deleted ? `Deleted memory "${tokens[1]}".` : `Memory "${tokens[1]}" not found.`,
            deleted ? 'info' : 'error',
          );
          return;
        }

        this.commitNotice('Usage: /memory [list | read <key> | save <key> <content> | delete <key>]', 'warn');
        return;
      }

      case 'tree':
      case 'branch': {
        if (this.isRunning) {
          this.commitNotice('Wait for the current turn to finish or abort before branching.', 'warn');
          return;
        }
        if (args) {
          if (args.toLowerCase() === 'root') {
            this.applyBranchSelection(null);
            return;
          }
          const treeNodes = this.session.getTreeTurns();
          const byEntry = treeNodes.find(
            (n) => n.entryId === args || n.entryId.startsWith(args),
          );
          if (byEntry) {
            this.applyBranchSelection(byEntry.branchTargetId);
            return;
          }
          this.applyBranchSelection(args);
          return;
        }

        const treeNodes = this.session.getTreeTurns();
        if (treeNodes.length === 0) {
          this.commitNotice('Session tree is empty.', 'info');
          return;
        }

        const items: Array<PickerOption & { targetId: string | null }> = [
          {
            id: 'root',
            targetId: null,
            label: 'root  (new empty branch from start)',
            meta: '',
          },
          ...treeNodes.map((n) => {
            const indent = '  '.repeat(n.depth);
            const marker = n.isActiveLeaf ? ' ◀ active' : n.isActivePath ? ' •' : '';
            return {
              id: n.branchTargetId,
              targetId: n.branchTargetId,
              label: `${indent}${n.entryId}  ${n.label}`,
              meta: `${n.branchTargetId}${marker}`,
            };
          }),
        ];

        const activeIdx = items.findIndex((item) => item.meta?.includes('◀ active') ?? false);
        this.activePicker = { kind: 'tree', items };
        this.pickerIndex = activeIdx >= 0 ? activeIdx : items.length - 1;
        this.render();
        return;
      }

      case 'resume': {
        if (this.isRunning) {
          this.commitNotice('Wait for the current turn to finish or abort before switching sessions.', 'warn');
          return;
        }
        if (args) {
          const found = SessionManager.findByQuery(this.cwd, args, this.options.sessionsDir);
          if (!found) {
            this.commitNotice(`No saved session matching "${args}".`, 'error');
            return;
          }
          this.applyResumeSession(found);
          return;
        }

        const sessions = SessionManager.listSessions(this.cwd, this.options.sessionsDir);
        if (sessions.length === 0) {
          this.commitNotice('No saved sessions found for this directory.', 'info');
          return;
        }

        const items = sessions.map((s) => ({
          id: s.id,
          filePath: s.filePath,
          label: `${s.id}  ${s.preview}`,
          meta: `${s.entryCount} entries${s.id === this.session.getSessionId() ? ' (current)' : ''}`,
        }));
        this.activePicker = { kind: 'resume', items };
        this.pickerIndex = 0;
        this.render();
        return;
      }

      case 'model': {
        if (!args) {
          this.commitNotice(`Current model: ${this.activeModel}`, 'info');
          return;
        }
        this.activeModel = args;
        this.contextWindow = resolveContextWindow(this.activeModel, this.options.contextWindow);
        this.session.appendModelChange(this.activeModel);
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
          this.refreshSystemContext();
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
        const pct =
          this.contextWindow > 0
            ? Math.min(100, Math.round((this.contextTokens / this.contextWindow) * 100))
            : 0;
        const obsNote = this.observability ? ` | observe: ${this.observability.getFilePath()}` : '';
        this.commitNotice(
          `Session ${this.session.getSessionId()} | tokens: in=${u.inputTokens}, out=${u.outputTokens}, cached=${u.cachedTokens} | context: ${formatTokens(this.contextTokens)}/${formatTokens(this.contextWindow)} (${pct}%) | ${this.history.length} active msgs${obsNote}`,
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
        await this.runCompaction('manual', true);
        return;
      }

      default:
        this.commitNotice(`Unknown command "/${name}". Type /help for available commands.`, 'warn');
    }
  }

  private async runCompaction(
    trigger: 'auto' | 'manual',
    force: boolean,
  ): Promise<void> {
    if (this.history.length === 0) {
      if (trigger === 'manual') {
        this.commitNotice('Conversation history is already empty.', 'info');
      }
      return;
    }

    this.isRunning = true;
    this.activeAbortController = new AbortController();
    this.activeTurn = emptyActiveTurn();
    this.activeTurn.turnNumber = 1;
    this.startSpinner();
    this.flashStatus(trigger === 'auto' ? 'auto-compacting context...' : 'compacting history...');
    this.render();

    try {
      const result = await compactSession({
        session: this.session,
        provider: this.getTrackedProvider(),
        model: this.activeModel,
        signal: this.activeAbortController.signal,
        ...(this.options.maxTokens !== undefined ? { maxTokens: this.options.maxTokens } : {}),
        ...(this.options.keepRecentTokens !== undefined
          ? { keepRecentTokens: this.options.keepRecentTokens }
          : {}),
        reportedTokensBefore: this.contextTokens,
        trigger,
        force,
      });

      if (result.usage) {
        addUsage(this.sessionUsage, result.usage);
      }

      if (!result.compacted) {
        if (trigger === 'manual') {
          this.commitNotice('Not enough history to compact yet.', 'info');
        }
        return;
      }

      if (result.entry) {
        this.observability?.logCompaction({
          trigger,
          tokensBefore: result.tokensBefore,
          tokensAfter: result.tokensAfter,
          firstKeptEntryId: result.entry.firstKeptEntryId,
          summary: result.entry.summary,
        });
      }

      const ctx = this.session.buildContext();
      this.history = ctx.messages;
      this.contextTokens = result.tokensAfter;

      const beforePct =
        this.contextWindow > 0 ? Math.round((result.tokensBefore / this.contextWindow) * 100) : 0;
      const afterPct =
        this.contextWindow > 0 ? Math.round((result.tokensAfter / this.contextWindow) * 100) : 0;
      const prefix = trigger === 'auto' ? 'Auto-compacted context' : 'Compacted context';
      this.commitNotice(
        `${prefix}: ${formatTokens(result.tokensBefore)} (${beforePct}%) → ${formatTokens(result.tokensAfter)} (${afterPct}%), kept ${result.keptMessageCount} recent message(s).`,
        'info',
      );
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

      const priorMessages = this.history;
      this.session.appendMessage({ role: 'user', content: prompt });

      this.isRunning = true;
      this.activeAbortController = new AbortController();
      this.activeTurn = emptyActiveTurn();
      this.startSpinner();
      this.render();

      const handleEvent = (event: AgentEvent): void => {
        if (this.disposed) return;
        this.observability?.handleAgentEvent(event);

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
            if (!this.activeTurn.thinkingText && event.message.reasoning) {
              this.activeTurn.thinkingText = event.message.reasoning;
            }
            if (!this.activeTurn.assistantText && event.message.content) {
              this.activeTurn.assistantText = event.message.content;
            }
            this.session.appendMessage(event.message);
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
            this.session.appendMessage({
              role: 'tool',
              toolCallId: event.toolResult.toolCallId,
              toolName: event.toolResult.toolName,
              content: event.toolResult.content,
              isError: event.toolResult.isError,
            });
            const entry = this.activeTurn.tools.find((t) => t.id === event.toolResult.toolCallId);
            if (entry) {
              entry.status = event.toolResult.isError ? 'error' : 'done';
              entry.output = event.toolResult.content;
              entry.endedAt = Date.now();
            }
            this.render();
            break;
          }

          case 'steering_injected': {
            this.session.appendMessage({ role: 'user', content: event.content });
            this.pendingCommit.push(
              ...formatUserMessage(`[steer] ${event.content}`, Math.max(20, this.io.columns)),
            );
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
      let shouldCompactAfterRun = false;
      const permissionHandler: PermissionHandler =
        this.options.onPermissionRequest ?? ((req) => this.promptPermissionInTui(req));

      try {
        const result = await runAgent(
          prompt,
          {
            provider: this.getTrackedProvider(),
            tools: this.options.tools,
            cwd: this.cwd,
            model: this.activeModel,
            systemPrompt: this.effectiveSystemPrompt,
            maxTurns: this.options.maxTurns,
            ...(this.options.maxTokens !== undefined ? { maxTokens: this.options.maxTokens } : {}),
            ...(this.options.safety !== undefined ? { safety: this.options.safety } : {}),
            onPermissionRequest: permissionHandler,
            approvedPatterns: this.approvedPatterns,
          },
          {
            signal: this.activeAbortController.signal,
            initialMessages: priorMessages,
            onEvent: handleEvent,
            consumeSteeringMessages: () => this.runQueue.consumeSteering(),
          },
        );

        this.history = this.session.buildContext().messages;
        this.contextTokens = estimateContextTokens(this.history, result.lastUsage);
        aborted = result.reason === 'aborted';

        if (
          !aborted &&
          result.reason !== 'error' &&
          shouldAutoCompact({
            contextTokens: this.contextTokens,
            contextWindow: this.contextWindow,
            threshold: this.compactionThreshold,
          })
        ) {
          shouldCompactAfterRun = true;
        }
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

      if (shouldCompactAfterRun && !this.disposed) {
        await this.runCompaction('auto', false);
      }

      // Hold follow-up messages until the agent completely settles (post-run + post-compaction)
      if (!aborted && !this.disposed) {
        nextPrompt = this.runQueue.consumeNextFollowUp();
      }
    }
  }
}

export async function runTui(options: TuiOptions): Promise<number> {
  const tui = new RookTui(options);
  return tui.start();
}
