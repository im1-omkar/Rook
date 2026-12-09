import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ToolCall } from '../ai/types.ts';
import { resolveToolPath } from '../tools/path-utils.ts';

export type SafetyDecision = 'allow' | 'prompt' | 'deny';

export interface SafetyEvaluation {
  decision: SafetyDecision;
  reason: string;
  summary: string;
  patternKey?: string;
}

export interface PermissionRequest {
  toolCall: ToolCall;
  reason: string;
  summary: string;
  patternKey: string;
}

export type PermissionResponse = 'allow_once' | 'allow_session' | 'deny';

export type PermissionHandler = (
  request: PermissionRequest,
) => Promise<PermissionResponse> | PermissionResponse;

export interface SafetyGateOptions {
  workspaceRoot?: string;
  extraSecretPatterns?: readonly RegExp[];
}

const SAFE_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);

const SECRET_BASENAMES = new Set([
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'id_xmss',
  '.netrc',
  '_netrc',
  '.npmrc',
  '.pypirc',
  '.pgpass',
  '.my.cnf',
  'credentials.json',
  'secrets.json',
  'authorized_keys',
]);

const SECRET_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.kdbx', '.pkcs12']);

const SAFE_READ_ONLY_CMDS = new Set([
  'ls',
  'pwd',
  'echo',
  'which',
  'head',
  'tail',
  'wc',
  'cat',
  'rg',
  'grep',
  'stat',
  'file',
  'basename',
  'dirname',
  'realpath',
  'date',
  'uname',
]);

const SAFE_GIT_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'branch',
  'rev-parse',
  'ls-files',
  'describe',
]);

const EXTERNAL_OR_RISKY_CMD_RE =
  /\b(curl|wget|ssh|scp|sftp|rsync|nc|ncat|nmap|telnet|ftp|sudo|su|doas|chmod|chown|mkfs|dd|kill|pkill|killall|systemctl|service|docker|podman|kubectl|apt|apt-get|yum|dnf|brew|pip|pip3|npm|pnpm|yarn|bun\s+(?:add|install|remove|x)|git\s+(?:push|reset|clean|rebase|force))\b/;

function tryRealPath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * Resolve a target path through any existing ancestor symlinks so symlinks
 * cannot be used to escape the repository or reach secret files.
 */
export function resolveRealPathForCheck(cwd: string, targetPath: string): string {
  const abs = resolveToolPath(cwd, targetPath);
  if (fs.existsSync(abs)) {
    return tryRealPath(abs);
  }

  const missingSegments: string[] = [];
  let probe = abs;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    missingSegments.unshift(path.basename(probe));
    probe = parent;
  }

  const realBase = tryRealPath(probe);
  return missingSegments.length > 0 ? path.join(realBase, ...missingSegments) : realBase;
}

export function resolveWorkspaceRoot(cwd: string): string {
  let cursor = path.resolve(cwd);
  for (let i = 0; i < 32; i++) {
    if (fs.existsSync(path.join(cursor, '.git'))) {
      return tryRealPath(cursor);
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return tryRealPath(cwd);
}

export function isPathWithin(targetRealPath: string, rootRealPath: string): boolean {
  const rel = path.relative(rootRealPath, targetRealPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isSecretPath(
  targetPath: string,
  extraPatterns?: readonly RegExp[],
): boolean {
  const normalized = targetPath.replace(/\\/g, '/');
  const base = path.basename(normalized).toLowerCase();

  if (base === '.env' || (base.startsWith('.env.') && !SAFE_ENV_TEMPLATES.has(base))) {
    return true;
  }
  if (SECRET_BASENAMES.has(base)) {
    return true;
  }
  if (base.startsWith('service-account') && base.endsWith('.json')) {
    return true;
  }
  const ext = path.extname(base);
  if (SECRET_EXTENSIONS.has(ext)) {
    return true;
  }

  // Anything inside .ssh, .aws/credentials, .gnupg, .kube/config, .docker/config.json
  if (
    /(?:^|\/)\.ssh(?:\/|$)/i.test(normalized) ||
    /(?:^|\/)\.gnupg(?:\/|$)/i.test(normalized) ||
    /(?:^|\/)\.aws\/(?:credentials|config)$/i.test(normalized) ||
    /(?:^|\/)\.kube\/config$/i.test(normalized) ||
    /(?:^|\/)\.docker\/config\.json$/i.test(normalized)
  ) {
    return true;
  }

  if (extraPatterns) {
    for (const re of extraPatterns) {
      if (re.test(normalized)) return true;
    }
  }

  return false;
}

function expandShellHome(token: string): string {
  const home = os.homedir();
  if (token === '~') return home;
  if (token.startsWith('~/')) return path.join(home, token.slice(2));
  if (token.startsWith('$HOME/')) return path.join(home, token.slice('$HOME/'.length));
  if (token.startsWith('${HOME}/')) return path.join(home, token.slice('${HOME}/'.length));
  return token;
}

function tokenizeSimpleShell(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escape = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function bashReferencesSecret(command: string): boolean {
  // Check raw tokens and path-like substrings for secret targets
  const tokens = tokenizeSimpleShell(command);
  for (const tok of tokens) {
    const stripped = tok.replace(/^[<>0-9&]+=*/, '');
    if (!stripped) continue;
    const expanded = expandShellHome(stripped);
    if (isSecretPath(expanded)) {
      return true;
    }
  }

  if (
    /(?:^|[\s"'=/:])\.ssh(?:\/|$|[\s"'])/.test(command) ||
    /(?:^|[\s"'=/:])id_(?:rsa|ed25519|ecdsa|dsa|xmss)\b/.test(command) ||
    /(?:^|[\s"'=/:])\.env(?:\.(?!example\b|sample\b|template\b)[a-zA-Z0-9_-]+)?(?=$|[\s"';|&>])/.test(
      command,
    )
  ) {
    return true;
  }

  return false;
}

function findOutOfRepoBashWrite(
  command: string,
  cwd: string,
  workspaceRoot: string,
): string | null {
  const tokens = tokenizeSimpleShell(command);

  const checkTarget = (raw: string): string | null => {
    const cleaned = raw.trim();
    if (!cleaned || cleaned === '/dev/null' || cleaned.startsWith('/dev/fd/')) return null;
    if (cleaned.startsWith('-')) return null;
    const expanded = expandShellHome(cleaned);
    if (
      !expanded.startsWith('/') &&
      !expanded.startsWith('../') &&
      expanded !== '..'
    ) {
      return null;
    }
    const real = resolveRealPathForCheck(cwd, expanded);
    if (!isPathWithin(real, workspaceRoot)) {
      return cleaned;
    }
    return null;
  };

  // Check shell redirections (`> file`, `>> file`, `>file`)
  const redirectRe = /(?:^|[\s;(&|])(?:\d*>>?|&>>?)\s*([^\s;|&<>]+)/g;
  for (const match of command.matchAll(redirectRe)) {
    const target = match[1]?.replace(/^['"]|['"]$/g, '');
    if (target) {
      const bad = checkTarget(target);
      if (bad) return bad;
    }
  }

  // Check mutating file commands (`rm`, `mv`, `cp`, `touch`, `mkdir`, `tee`, `chmod`, `chown`)
  const mutatingCmds = new Set(['rm', 'rmdir', 'mv', 'cp', 'touch', 'mkdir', 'tee', 'chmod', 'chown', 'ln']);
  for (let i = 0; i < tokens.length; i++) {
    const cmd = tokens[i]!;
    if (!mutatingCmds.has(cmd)) continue;
    // Scan following args until next shell operator
    for (let j = i + 1; j < tokens.length; j++) {
      const arg = tokens[j]!;
      if (/^(?:;|&&|\|\||\|)$/.test(arg)) break;
      if (arg.startsWith('-')) continue;
      if (cmd === 'cp' || cmd === 'mv' || cmd === 'ln') {
        // Check destination (last non-flag arg before next operator)
        const nextTok = tokens[j + 1];
        const isLastArg =
          nextTok === undefined || /^(?:;|&&|\|\||\|)$/.test(nextTok);
        if (!isLastArg) continue;
      }
      const bad = checkTarget(arg);
      if (bad) return bad;
    }
  }

  return null;
}

function evaluateBashSafety(
  command: string,
  cwd: string,
  workspaceRoot: string,
): SafetyEvaluation {
  const trimmed = command.trim();
  const summary = `$ ${trimmed.replace(/\s+/g, ' ')}`;

  if (bashReferencesSecret(trimmed)) {
    return {
      decision: 'deny',
      reason: 'Hard-blocked: command references a secret file (.env, SSH key, or credential file).',
      summary,
    };
  }

  const outOfRepoTarget = findOutOfRepoBashWrite(trimmed, cwd, workspaceRoot);
  if (outOfRepoTarget !== null) {
    return {
      decision: 'deny',
      reason: `Hard-blocked: out-of-repo write target "${outOfRepoTarget}" is outside "${workspaceRoot}".`,
      summary,
    };
  }

  // Shell operators, subshells, or redirections require user confirmation
  if (/[;&|><`\n]|\$\(/.test(trimmed)) {
    return {
      decision: 'prompt',
      reason: 'Shell command uses pipes, chaining, redirection, or subshells.',
      summary,
      patternKey: `bash:${trimmed}`,
    };
  }

  const tokens = tokenizeSimpleShell(trimmed);
  const baseCmd = tokens[0] ?? '';

  if (EXTERNAL_OR_RISKY_CMD_RE.test(trimmed)) {
    return {
      decision: 'prompt',
      reason: `Risky or external command "${baseCmd}".`,
      summary,
      patternKey: `bash:${baseCmd}`,
    };
  }

  const isSafeReadCmd =
    SAFE_READ_ONLY_CMDS.has(baseCmd) ||
    (baseCmd === 'git' && SAFE_GIT_SUBCOMMANDS.has(tokens[1] ?? ''));

  if (isSafeReadCmd) {
    // Check whether any path-like argument points outside workspaceRoot
    for (let i = 1; i < tokens.length; i++) {
      const arg = tokens[i]!;
      if (arg.startsWith('-')) continue;
      const expanded = expandShellHome(arg);
      if (expanded.startsWith('/') || expanded.startsWith('..')) {
        const real = resolveRealPathForCheck(cwd, expanded);
        if (!isPathWithin(real, workspaceRoot)) {
          return {
            decision: 'prompt',
            reason: `Command accesses path outside workspace: "${arg}".`,
            summary,
            patternKey: `bash:${baseCmd}:${arg}`,
          };
        }
      }
    }

    return {
      decision: 'allow',
      reason: 'Safe read-only command within workspace.',
      summary,
    };
  }

  return {
    decision: 'prompt',
    reason: `Command "${baseCmd || trimmed}" may modify files or run external programs.`,
    summary,
    patternKey: `bash:${baseCmd || trimmed}`,
  };
}

export function evaluateToolSafety(
  toolCall: ToolCall,
  cwd: string,
  options?: SafetyGateOptions,
): SafetyEvaluation {
  const workspaceRoot = options?.workspaceRoot
    ? tryRealPath(options.workspaceRoot)
    : resolveWorkspaceRoot(cwd);

  if (toolCall.name === 'read') {
    const rawPath = typeof toolCall.arguments.path === 'string' ? toolCall.arguments.path : '';
    if (!rawPath.trim()) {
      return { decision: 'allow', reason: 'Read tool validation handles empty path.', summary: 'read' };
    }
    const realPath = resolveRealPathForCheck(cwd, rawPath);
    if (isSecretPath(rawPath, options?.extraSecretPatterns) || isSecretPath(realPath, options?.extraSecretPatterns)) {
      return {
        decision: 'deny',
        reason: `Hard-blocked: reading secret file "${rawPath}" is prohibited.`,
        summary: `read ${rawPath}`,
      };
    }
    return {
      decision: 'allow',
      reason: 'Read operations on non-secret files are auto-allowed.',
      summary: `read ${rawPath}`,
    };
  }

  if (toolCall.name === 'write' || toolCall.name === 'edit') {
    const rawPath = typeof toolCall.arguments.path === 'string' ? toolCall.arguments.path : '';
    if (!rawPath.trim()) {
      return {
        decision: 'allow',
        reason: 'Tool validation handles empty path.',
        summary: toolCall.name,
      };
    }
    const realPath = resolveRealPathForCheck(cwd, rawPath);
    if (isSecretPath(rawPath, options?.extraSecretPatterns) || isSecretPath(realPath, options?.extraSecretPatterns)) {
      return {
        decision: 'deny',
        reason: `Hard-blocked: writing secret file "${rawPath}" is prohibited.`,
        summary: `${toolCall.name} ${rawPath}`,
      };
    }
    if (!isPathWithin(realPath, workspaceRoot)) {
      return {
        decision: 'deny',
        reason: `Hard-blocked: out-of-repo ${toolCall.name} to "${rawPath}" (outside "${workspaceRoot}").`,
        summary: `${toolCall.name} ${rawPath}`,
      };
    }

    const relFromRoot = path.relative(workspaceRoot, realPath).replace(/\\/g, '/');
    if (relFromRoot.startsWith('.git/hooks/') || relFromRoot === '.git/config') {
      return {
        decision: 'prompt',
        reason: `Modifying sensitive git file "${relFromRoot}".`,
        summary: `${toolCall.name} ${rawPath}`,
        patternKey: `${toolCall.name}:${relFromRoot}`,
      };
    }

    return {
      decision: 'allow',
      reason: 'Write/edit inside repository workspace.',
      summary: `${toolCall.name} ${rawPath}`,
    };
  }

  if (toolCall.name === 'memory') {
    return {
      decision: 'allow',
      reason: 'Managed memory store operation.',
      summary: `memory ${String(toolCall.arguments.action ?? '')}`,
    };
  }

  if (toolCall.name === 'bash') {
    const cmd = typeof toolCall.arguments.command === 'string' ? toolCall.arguments.command : '';
    return evaluateBashSafety(cmd, cwd, workspaceRoot);
  }

  // Unknown or custom external tool -> prompt user
  return {
    decision: 'prompt',
    reason: `External/custom tool "${toolCall.name}" requires confirmation.`,
    summary: `${toolCall.name} ${JSON.stringify(toolCall.arguments)}`,
    patternKey: `tool:${toolCall.name}`,
  };
}
