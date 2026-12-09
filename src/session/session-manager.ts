import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Message } from '../ai/types.ts';
import type {
  CompactionEntry,
  MessageEntry,
  ModelChangeEntry,
  SessionContext,
  SessionEntry,
  SessionHeader,
  SessionInfo,
  TurnTreeNode,
} from './types.ts';

export function getDefaultSessionsDir(): string {
  const override = process.env.ROOK_SESSIONS_DIR;
  if (override && override.trim().length > 0) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.rook', 'sessions');
}

export function encodeCwdSlug(cwd: string): string {
  const resolved = path.resolve(cwd);
  const safe = resolved.replace(/^[/\\]+/, '').replace(/[/\\:]+/g, '-');
  return `--${safe || 'root'}--`;
}

export function createCompactionSummaryMessages(summary: string): Message[] {
  return [
    {
      role: 'user',
      content: `<compaction_summary>\n${summary.trim()}\n</compaction_summary>`,
    },
    {
      role: 'assistant',
      content: 'Understood. Continuing from the compacted conversation summary.',
      toolCalls: [],
      stopReason: 'stop',
    },
  ];
}

export interface CreateSessionOptions {
  cwd: string;
  model?: string;
  sessionsDir?: string;
  sessionPath?: string;
  persist?: boolean;
}

export class SessionManager {
  private readonly header: SessionHeader;
  private readonly filePath: string | undefined;
  private readonly persist: boolean;
  private headerFlushed: boolean;

  private entries: SessionEntry[] = [];
  private byId = new Map<string, SessionEntry>();
  private childrenByParent = new Map<string | null, SessionEntry[]>();
  private leafId: string | null = null;

  private constructor(options: {
    header: SessionHeader;
    filePath: string | undefined;
    persist: boolean;
    headerFlushed: boolean;
    entries?: SessionEntry[];
  }) {
    this.header = options.header;
    this.filePath = options.filePath;
    this.persist = options.persist;
    this.headerFlushed = options.headerFlushed;

    if (options.entries) {
      for (const entry of options.entries) {
        this.indexEntry(entry);
      }
      this.leafId = options.entries[options.entries.length - 1]?.id ?? null;
    }
  }

  static create(options: CreateSessionOptions): SessionManager {
    const id = crypto.randomUUID().slice(0, 12);
    const timestamp = new Date().toISOString();
    const cwd = path.resolve(options.cwd);
    const persist = options.persist ?? true;

    let filePath: string | undefined;
    if (persist) {
      if (options.sessionPath) {
        filePath = path.resolve(options.sessionPath);
      } else {
        const baseDir = options.sessionsDir
          ? path.resolve(options.sessionsDir)
          : getDefaultSessionsDir();
        const dir = path.join(baseDir, encodeCwdSlug(cwd));
        const stamp = timestamp.replace(/[:.]/g, '-');
        filePath = path.join(dir, `${stamp}_${id}.jsonl`);
      }
    }

    const header: SessionHeader = {
      type: 'session',
      version: 1,
      id,
      timestamp,
      cwd,
      ...(options.model ? { model: options.model } : {}),
    };

    return new SessionManager({
      header,
      filePath,
      persist,
      headerFlushed: false,
    });
  }

  static inMemory(cwd: string, model?: string): SessionManager {
    return SessionManager.create({
      cwd,
      ...(model ? { model } : {}),
      persist: false,
    });
  }

  static open(filePath: string): SessionManager {
    const resolved = path.resolve(filePath);
    const raw = fs.readFileSync(resolved, 'utf8');
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    if (lines.length === 0) {
      throw new Error(`Session file "${resolved}" is empty.`);
    }

    const headerParsed = JSON.parse(lines[0]!) as Partial<SessionHeader>;
    if (headerParsed.type !== 'session' || typeof headerParsed.id !== 'string') {
      throw new Error(`Invalid session header in "${resolved}".`);
    }

    const header: SessionHeader = {
      type: 'session',
      version: 1,
      id: headerParsed.id,
      timestamp: headerParsed.timestamp ?? new Date(0).toISOString(),
      cwd: headerParsed.cwd ?? path.dirname(resolved),
      ...(headerParsed.model ? { model: headerParsed.model } : {}),
    };

    const entries: SessionEntry[] = [];
    for (let i = 1; i < lines.length; i++) {
      const parsed = JSON.parse(lines[i]!) as SessionEntry;
      if (parsed && typeof parsed.id === 'string' && 'type' in parsed) {
        entries.push(parsed);
      }
    }

    return new SessionManager({
      header,
      filePath: resolved,
      persist: true,
      headerFlushed: true,
      entries,
    });
  }

  static listSessions(cwd?: string, sessionsDir?: string): SessionInfo[] {
    const rootDir = sessionsDir ? path.resolve(sessionsDir) : getDefaultSessionsDir();
    const dirsToScan: string[] = [];

    if (cwd) {
      dirsToScan.push(path.join(rootDir, encodeCwdSlug(cwd)));
    } else {
      try {
        for (const dirent of fs.readdirSync(rootDir, { withFileTypes: true })) {
          if (dirent.isDirectory()) {
            dirsToScan.push(path.join(rootDir, dirent.name));
          }
        }
      } catch {
        return [];
      }
    }

    const sessions: SessionInfo[] = [];
    for (const dir of dirsToScan) {
      let files: string[];
      try {
        files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
      } catch {
        continue;
      }

      for (const file of files) {
        const fullPath = path.join(dir, file);
        try {
          const stat = fs.statSync(fullPath);
          const raw = fs.readFileSync(fullPath, 'utf8');
          const lines = raw
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l.length > 0);
          if (lines.length === 0) continue;

          const header = JSON.parse(lines[0]!) as Partial<SessionHeader>;
          if (header.type !== 'session' || typeof header.id !== 'string') continue;

          let preview = '(empty session)';
          for (let i = 1; i < lines.length; i++) {
            const entry = JSON.parse(lines[i]!) as Partial<SessionEntry>;
            if (entry.type === 'message' && entry.message?.role === 'user') {
              preview = entry.message.content.replace(/\s+/g, ' ').trim().slice(0, 80) || '(empty)';
              break;
            }
          }

          sessions.push({
            id: header.id,
            filePath: fullPath,
            cwd: header.cwd ?? cwd ?? process.cwd(),
            ...(header.model ? { model: header.model } : {}),
            createdAt: header.timestamp ?? new Date(stat.birthtimeMs).toISOString(),
            updatedAt: stat.mtimeMs,
            entryCount: Math.max(0, lines.length - 1),
            preview,
          });
        } catch {
          // Skip unreadable or malformed session file
        }
      }
    }

    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    return sessions;
  }

  static continueRecent(cwd: string, sessionsDir?: string): SessionManager | null {
    const sessions = SessionManager.listSessions(cwd, sessionsDir);
    const latest = sessions[0];
    if (!latest) return null;
    return SessionManager.open(latest.filePath);
  }

  static findByQuery(cwd: string, query: string, sessionsDir?: string): SessionManager | null {
    const trimmed = query.trim();
    if (!trimmed) {
      return SessionManager.continueRecent(cwd, sessionsDir);
    }

    // Direct path check
    const asPath = path.resolve(cwd, trimmed);
    if (fs.existsSync(asPath) && fs.statSync(asPath).isFile()) {
      return SessionManager.open(asPath);
    }
    if (path.isAbsolute(trimmed) && fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()) {
      return SessionManager.open(trimmed);
    }

    const cwdSessions = SessionManager.listSessions(cwd, sessionsDir);
    const allSessions = cwdSessions.length > 0 ? cwdSessions : SessionManager.listSessions(undefined, sessionsDir);

    const exactId = allSessions.find((s) => s.id === trimmed);
    if (exactId) return SessionManager.open(exactId.filePath);

    const prefixId = allSessions.find((s) => s.id.startsWith(trimmed));
    if (prefixId) return SessionManager.open(prefixId.filePath);

    const fileMatch = allSessions.find((s) => path.basename(s.filePath).includes(trimmed));
    if (fileMatch) return SessionManager.open(fileMatch.filePath);

    return null;
  }

  private generateEntryId(): string {
    for (let attempt = 0; attempt < 16; attempt++) {
      const id = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
      if (!this.byId.has(id)) return id;
    }
    return crypto.randomUUID();
  }

  private indexEntry(entry: SessionEntry): void {
    this.entries.push(entry);
    this.byId.set(entry.id, entry);
    const siblings = this.childrenByParent.get(entry.parentId);
    if (siblings) {
      siblings.push(entry);
    } else {
      this.childrenByParent.set(entry.parentId, [entry]);
    }
  }

  private persistEntry(entry: SessionEntry): void {
    if (!this.persist || !this.filePath) return;

    if (!this.headerFlushed) {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.header) + '\n', 'utf8');
      this.headerFlushed = true;
    }

    fs.appendFileSync(this.filePath, JSON.stringify(entry) + '\n', 'utf8');
  }

  private appendEntry<T extends SessionEntry>(entry: T): T {
    this.indexEntry(entry);
    this.leafId = entry.id;
    this.persistEntry(entry);
    return entry;
  }

  getHeader(): SessionHeader {
    return this.header;
  }

  getSessionId(): string {
    return this.header.id;
  }

  getFilePath(): string | undefined {
    return this.filePath;
  }

  getLeafId(): string | null {
    return this.leafId;
  }

  getEntries(): readonly SessionEntry[] {
    return this.entries;
  }

  getEntry(id: string): SessionEntry | undefined {
    return this.byId.get(id);
  }

  resolveEntryId(idOrPrefix: string): string | undefined {
    const trimmed = idOrPrefix.trim();
    if (!trimmed) return undefined;
    if (this.byId.has(trimmed)) return trimmed;
    const matches = this.entries.filter((e) => e.id.startsWith(trimmed));
    if (matches.length === 1) {
      return matches[0]!.id;
    }
    return undefined;
  }

  appendMessage(message: Message): MessageEntry {
    return this.appendEntry({
      type: 'message',
      id: this.generateEntryId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      message,
    });
  }

  appendCompaction(params: {
    summary: string;
    firstKeptEntryId: string | null;
    tokensBefore: number;
    tokensAfter?: number;
    trigger?: 'auto' | 'manual';
  }): CompactionEntry {
    return this.appendEntry({
      type: 'compaction',
      id: this.generateEntryId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      summary: params.summary,
      firstKeptEntryId: params.firstKeptEntryId,
      tokensBefore: params.tokensBefore,
      ...(params.tokensAfter !== undefined ? { tokensAfter: params.tokensAfter } : {}),
      trigger: params.trigger ?? 'manual',
    });
  }

  appendModelChange(model: string): ModelChangeEntry {
    return this.appendEntry({
      type: 'model_change',
      id: this.generateEntryId(),
      parentId: this.leafId,
      timestamp: new Date().toISOString(),
      model,
    });
  }

  /**
   * Move the active branch pointer in-place without modifying the append-only JSONL file.
   * Subsequent appends become children of `entryId` (or new root entries when `null`).
   */
  branch(entryId: string | null): void {
    if (entryId === null) {
      this.leafId = null;
      return;
    }
    const resolved = this.resolveEntryId(entryId);
    if (!resolved) {
      throw new Error(`Entry "${entryId}" not found in session "${this.header.id}".`);
    }
    this.leafId = resolved;
  }

  getBranchPath(fromLeafId: string | null = this.leafId): SessionEntry[] {
    if (!fromLeafId) return [];
    const pathEntries: SessionEntry[] = [];
    const visited = new Set<string>();

    let curId: string | null = fromLeafId;
    while (curId !== null && !visited.has(curId)) {
      visited.add(curId);
      const entry = this.byId.get(curId);
      if (!entry) break;
      pathEntries.push(entry);
      curId = entry.parentId;
    }

    pathEntries.reverse();
    return pathEntries;
  }

  buildContext(fromLeafId: string | null = this.leafId): SessionContext {
    const branch = this.getBranchPath(fromLeafId);
    let model = this.header.model;
    let lastCompactionIdx = -1;
    let compactionCount = 0;

    for (let i = 0; i < branch.length; i++) {
      const entry = branch[i]!;
      if (entry.type === 'model_change') {
        model = entry.model;
      } else if (entry.type === 'compaction') {
        lastCompactionIdx = i;
        compactionCount++;
      }
    }

    const messages: Message[] = [];

    if (lastCompactionIdx >= 0) {
      const comp = branch[lastCompactionIdx] as CompactionEntry;
      messages.push(...createCompactionSummaryMessages(comp.summary));

      if (comp.firstKeptEntryId !== null) {
        const keptIdx = branch.findIndex((e) => e.id === comp.firstKeptEntryId);
        if (keptIdx >= 0 && keptIdx < lastCompactionIdx) {
          for (let i = keptIdx; i < lastCompactionIdx; i++) {
            const entry = branch[i]!;
            if (entry.type === 'message') {
              messages.push(entry.message);
            }
          }
        }
      }

      for (let i = lastCompactionIdx + 1; i < branch.length; i++) {
        const entry = branch[i]!;
        if (entry.type === 'message') {
          messages.push(entry.message);
        }
      }
    } else {
      for (const entry of branch) {
        if (entry.type === 'message') {
          messages.push(entry.message);
        }
      }
    }

    return {
      messages,
      ...(model ? { model } : {}),
      compactionCount,
    };
  }

  /**
   * Build a flattened tree view of user turns and compactions for /tree navigation & branching.
   */
  getTreeTurns(): TurnTreeNode[] {
    const activeSet = new Set(this.getBranchPath(this.leafId).map((e) => e.id));
    const nodes: TurnTreeNode[] = [];

    const visit = (entry: SessionEntry, depth: number): void => {
      if (entry.type === 'message' && entry.message.role === 'user') {
        // Walk linear assistant/tool responses of this single turn until next user/compaction or fork
        let tail: SessionEntry = entry;
        while (true) {
          const children: SessionEntry[] = this.childrenByParent.get(tail.id) ?? [];
          if (children.length !== 1) break;
          const next: SessionEntry = children[0]!;
          if (
            next.type === 'compaction' ||
            (next.type === 'message' && next.message.role === 'user')
          ) {
            break;
          }
          tail = next;
        }

        const preview = entry.message.content.replace(/\s+/g, ' ').trim();
        nodes.push({
          branchTargetId: tail.id,
          entryId: entry.id,
          kind: 'turn',
          label: preview.length > 64 ? preview.slice(0, 63) + '…' : preview || '(empty)',
          depth,
          isActivePath: activeSet.has(entry.id),
          isActiveLeaf: this.leafId === tail.id || this.leafId === entry.id,
          timestamp: entry.timestamp,
        });

        const nextChildren = this.childrenByParent.get(tail.id) ?? [];
        const childDepth = nextChildren.length > 1 ? depth + 1 : depth;
        for (const child of nextChildren) {
          visit(child, childDepth);
        }
        return;
      }

      if (entry.type === 'compaction') {
        const summaryOneLine = entry.summary.replace(/\s+/g, ' ').trim();
        const preview =
          summaryOneLine.length > 48 ? summaryOneLine.slice(0, 47) + '…' : summaryOneLine;
        nodes.push({
          branchTargetId: entry.id,
          entryId: entry.id,
          kind: 'compaction',
          label: `[compaction: ${entry.trigger}] ${preview}`,
          depth,
          isActivePath: activeSet.has(entry.id),
          isActiveLeaf: this.leafId === entry.id,
          timestamp: entry.timestamp,
        });
      }

      const children = this.childrenByParent.get(entry.id) ?? [];
      const childDepth = children.length > 1 ? depth + 1 : depth;
      for (const child of children) {
        visit(child, childDepth);
      }
    };

    const roots = this.childrenByParent.get(null) ?? [];
    for (const root of roots) {
      visit(root, 0);
    }

    return nodes;
  }
}
