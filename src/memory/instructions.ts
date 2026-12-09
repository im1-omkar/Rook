import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const DEFAULT_MAX_INSTRUCTION_FILE_BYTES = 16 * 1024;
export const DEFAULT_MAX_INSTRUCTIONS_TOTAL_BYTES = 32 * 1024;

export type InstructionScope = 'global' | 'parent' | 'current';

export interface InstructionSource {
  scope: InstructionScope;
  path: string;
  content: string;
  truncated: boolean;
}

export interface LoadInstructionsOptions {
  cwd: string;
  rookHome?: string;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export function getRookHomeDir(override?: string): string {
  if (override && override.trim().length > 0) {
    return path.resolve(override);
  }
  const envHome = process.env.ROOK_HOME;
  if (envHome && envHome.trim().length > 0) {
    return path.resolve(envHome);
  }
  return path.join(os.homedir(), '.rook');
}

function tryRealPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function readInstructionFile(
  filePath: string,
  maxBytes: number,
): { content: string; truncated: boolean } | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    if (Buffer.byteLength(raw, 'utf8') <= maxBytes) {
      return { content: raw, truncated: false };
    }
    const clipped = Buffer.from(raw, 'utf8').subarray(0, maxBytes).toString('utf8').trimEnd();
    return {
      content: `${clipped}\n... [truncated at ${maxBytes} bytes]`,
      truncated: true,
    };
  } catch {
    return null;
  }
}

/**
 * Load hierarchical AGENTS.md instructions in order:
 * global (~/.rook/AGENTS.md) -> ancestor parent directories -> current directory.
 */
export function loadHierarchicalInstructions(
  options: LoadInstructionsOptions,
): InstructionSource[] {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_INSTRUCTION_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_INSTRUCTIONS_TOTAL_BYTES;
  const resolvedCwd = path.resolve(options.cwd);
  const rookHome = getRookHomeDir(options.rookHome);

  const candidates: Array<{ scope: InstructionScope; filePath: string }> = [
    { scope: 'global', filePath: path.join(rookHome, 'AGENTS.md') },
  ];

  // Collect directories from filesystem root down to resolvedCwd
  const chain: string[] = [];
  let cursor = resolvedCwd;
  while (true) {
    chain.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  chain.reverse();

  for (const dir of chain) {
    const scope: InstructionScope = dir === resolvedCwd ? 'current' : 'parent';
    candidates.push({ scope, filePath: path.join(dir, 'AGENTS.md') });
  }

  const seenRealPaths = new Set<string>();
  const sources: InstructionSource[] = [];
  let totalBytes = 0;

  for (const candidate of candidates) {
    const realFile = tryRealPath(candidate.filePath);
    if (seenRealPaths.has(realFile)) continue;

    const remaining = maxTotalBytes - totalBytes;
    if (remaining <= 64) break;

    const readRes = readInstructionFile(candidate.filePath, Math.min(maxFileBytes, remaining));
    if (!readRes) continue;

    seenRealPaths.add(realFile);
    totalBytes += Buffer.byteLength(readRes.content, 'utf8');
    sources.push({
      scope: candidate.scope,
      path: candidate.filePath,
      content: readRes.content,
      truncated: readRes.truncated,
    });
  }

  return sources;
}

export function formatInstructionsBlock(sources: readonly InstructionSource[]): string {
  if (sources.length === 0) return '';
  const sections = sources.map(
    (s) => `## [${s.scope}] ${s.path}\n${s.content}`,
  );
  return `<instructions>\n${sections.join('\n\n')}\n</instructions>`;
}
