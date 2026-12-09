import * as fs from 'node:fs';
import * as path from 'node:path';
import { encodeCwdSlug } from '../session/session-manager.ts';
import {
  formatInstructionsBlock,
  getRookHomeDir,
  loadHierarchicalInstructions,
  type InstructionSource,
} from './instructions.ts';

export type MemoryScope = 'project' | 'global';

export interface MemoryEntry {
  key: string;
  scope: MemoryScope;
  summary: string;
  content: string;
  updatedAt: string;
  filePath: string;
}

export interface MemoryIndexItem {
  key: string;
  scope: MemoryScope;
  summary: string;
  updatedAt: string;
  filePath: string;
}

export interface MemoryStoreOptions {
  cwd: string;
  rookHome?: string;
  memoryDir?: string;
}

export function getDefaultMemoryDir(options?: { rookHome?: string; memoryDir?: string }): string {
  if (options?.memoryDir && options.memoryDir.trim().length > 0) {
    return path.resolve(options.memoryDir);
  }
  const envDir = process.env.ROOK_MEMORY_DIR;
  if (envDir && envDir.trim().length > 0) {
    return path.resolve(envDir);
  }
  return path.join(getRookHomeDir(options?.rookHome), 'memory');
}

export function sanitizeMemoryKey(rawKey: string): string {
  const normalized = rawKey
    .trim()
    .toLowerCase()
    .replace(/\.md$/i, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!normalized || normalized === '.' || normalized === '..') {
    throw new Error('Memory key must contain at least one alphanumeric character.');
  }
  return normalized.slice(0, 64);
}

function getScopeDir(
  scope: MemoryScope,
  options: MemoryStoreOptions,
): string {
  const base = getDefaultMemoryDir(options);
  if (scope === 'global') {
    return path.join(base, 'global');
  }
  return path.join(base, 'projects', encodeCwdSlug(options.cwd));
}

function serializeMemoryFile(entry: Omit<MemoryEntry, 'filePath'>): string {
  const cleanSummary = entry.summary.replace(/\r?\n/g, ' ').trim();
  return [
    '---',
    `key: ${entry.key}`,
    `summary: ${cleanSummary}`,
    `updatedAt: ${entry.updatedAt}`,
    '---',
    '',
    entry.content.trimEnd(),
    '',
  ].join('\n');
}

function parseMemoryFile(
  raw: string,
  fallbackKey: string,
  scope: MemoryScope,
  filePath: string,
  mtimeIso: string,
): MemoryEntry {
  const normalized = raw.replace(/\r\n/g, '\n');
  let key = fallbackKey;
  let summary = '';
  let updatedAt = mtimeIso;
  let body = normalized;

  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---\n', 4);
    if (endIdx !== -1) {
      const frontmatter = normalized.slice(4, endIdx);
      body = normalized.slice(endIdx + 5).replace(/^\n+/, '');
      for (const line of frontmatter.split('\n')) {
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const field = line.slice(0, colon).trim();
        const value = line.slice(colon + 1).trim();
        if (field === 'key' && value) key = value;
        else if (field === 'summary' && value) summary = value;
        else if (field === 'updatedAt' && value) updatedAt = value;
      }
    }
  }

  if (!summary) {
    const firstNonEmpty = body
      .split('\n')
      .map((l) => l.replace(/^#+\s*/, '').trim())
      .find((l) => l.length > 0);
    summary = (firstNonEmpty ?? '(no summary)').slice(0, 120);
  }

  return {
    key,
    scope,
    summary,
    content: body.trimEnd(),
    updatedAt,
    filePath,
  };
}

export class MemoryStore {
  private readonly options: MemoryStoreOptions;

  constructor(options: MemoryStoreOptions) {
    this.options = options;
  }

  list(scopeFilter?: MemoryScope): MemoryIndexItem[] {
    const scopes: MemoryScope[] = scopeFilter ? [scopeFilter] : ['project', 'global'];
    const items: MemoryIndexItem[] = [];

    for (const scope of scopes) {
      const dir = getScopeDir(scope, this.options);
      let files: string[];
      try {
        files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
      } catch {
        continue;
      }

      for (const file of files) {
        const fullPath = path.join(dir, file);
        try {
          const stat = fs.statSync(fullPath);
          if (!stat.isFile()) continue;
          const raw = fs.readFileSync(fullPath, 'utf8');
          const parsed = parseMemoryFile(
            raw,
            file.replace(/\.md$/i, ''),
            scope,
            fullPath,
            new Date(stat.mtimeMs).toISOString(),
          );
          items.push({
            key: parsed.key,
            scope: parsed.scope,
            summary: parsed.summary,
            updatedAt: parsed.updatedAt,
            filePath: parsed.filePath,
          });
        } catch {
          // Ignore malformed memory files
        }
      }
    }

    items.sort((a, b) => {
      if (a.scope !== b.scope) return a.scope === 'project' ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return items;
  }

  read(rawKey: string, scopeFilter?: MemoryScope): MemoryEntry | null {
    const key = sanitizeMemoryKey(rawKey);
    const scopes: MemoryScope[] = scopeFilter ? [scopeFilter] : ['project', 'global'];

    for (const scope of scopes) {
      const filePath = path.join(getScopeDir(scope, this.options), `${key}.md`);
      try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) continue;
        const raw = fs.readFileSync(filePath, 'utf8');
        return parseMemoryFile(raw, key, scope, filePath, new Date(stat.mtimeMs).toISOString());
      } catch {
        continue;
      }
    }
    return null;
  }

  save(params: {
    key: string;
    summary: string;
    content: string;
    scope?: MemoryScope;
  }): MemoryEntry {
    const key = sanitizeMemoryKey(params.key);
    const scope: MemoryScope = params.scope ?? 'project';
    const dir = getScopeDir(scope, this.options);
    const filePath = path.join(dir, `${key}.md`);
    const updatedAt = new Date().toISOString();

    const entryData: Omit<MemoryEntry, 'filePath'> = {
      key,
      scope,
      summary: params.summary.trim() || params.content.split(/\r?\n/)[0]?.slice(0, 100) || key,
      content: params.content,
      updatedAt,
    };

    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, serializeMemoryFile(entryData), 'utf8');

    return {
      ...entryData,
      filePath,
    };
  }

  delete(rawKey: string, scopeFilter?: MemoryScope): boolean {
    const key = sanitizeMemoryKey(rawKey);
    const scopes: MemoryScope[] = scopeFilter ? [scopeFilter] : ['project', 'global'];
    let removed = false;

    for (const scope of scopes) {
      const filePath = path.join(getScopeDir(scope, this.options), `${key}.md`);
      try {
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
          removed = true;
        }
      } catch {
        // Ignore
      }
    }
    return removed;
  }

  buildCompactIndex(options?: { maxEntries?: number; maxBytes?: number }): {
    text: string;
    items: MemoryIndexItem[];
  } {
    const maxEntries = options?.maxEntries ?? 30;
    const maxBytes = options?.maxBytes ?? 2400;
    const all = this.list();
    if (all.length === 0) {
      return { text: '', items: [] };
    }

    const lines: string[] = [];
    const included: MemoryIndexItem[] = [];
    let usedBytes = 0;

    for (const item of all.slice(0, maxEntries)) {
      const cleanSummary = item.summary.replace(/\s+/g, ' ').trim();
      const clipped = cleanSummary.length > 100 ? cleanSummary.slice(0, 99) + '…' : cleanSummary;
      const line = `- [${item.scope}] ${item.key}: ${clipped}`;
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
      if (lines.length > 0 && usedBytes + lineBytes > maxBytes) {
        break;
      }
      lines.push(line);
      included.push(item);
      usedBytes += lineBytes;
    }

    const header =
      '<memory_index>\n' +
      'Cross-session memories available (use the `memory` tool with action="read" to load full details, or action="save" to persist key project/user facts across sessions):\n';
    const footer =
      all.length > included.length
        ? `\n... (+${all.length - included.length} more; use memory action="list")\n</memory_index>`
        : '\n</memory_index>';

    return {
      text: header + lines.join('\n') + footer,
      items: included,
    };
  }
}

export interface SessionPromptContext {
  systemPrompt: string;
  instructions: InstructionSource[];
  memoryIndexItems: MemoryIndexItem[];
}

export function buildSessionSystemPrompt(options: {
  basePrompt: string;
  cwd: string;
  rookHome?: string;
  memoryDir?: string;
}): SessionPromptContext {
  const instructions = loadHierarchicalInstructions({
    cwd: options.cwd,
    ...(options.rookHome ? { rookHome: options.rookHome } : {}),
  });
  const instructionsBlock = formatInstructionsBlock(instructions);

  const memoryStore = new MemoryStore({
    cwd: options.cwd,
    ...(options.rookHome ? { rookHome: options.rookHome } : {}),
    ...(options.memoryDir ? { memoryDir: options.memoryDir } : {}),
  });
  const memoryIndex = memoryStore.buildCompactIndex();

  const sections = [options.basePrompt.trim()];
  if (instructionsBlock) sections.push(instructionsBlock);
  if (memoryIndex.text) sections.push(memoryIndex.text);

  return {
    systemPrompt: sections.join('\n\n'),
    instructions,
    memoryIndexItems: memoryIndex.items,
  };
}
