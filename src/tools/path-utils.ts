import * as path from 'node:path';

export function resolveToolPath(cwd: string, targetPath: string): string {
  const trimmed = targetPath.trim();
  if (!trimmed) {
    throw new Error('Path must not be empty.');
  }
  return path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(cwd, trimmed);
}

export function formatFsError(err: unknown, displayPath: string): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = String((err as { code?: unknown }).code);
    switch (code) {
      case 'ENOENT':
        return `File or directory not found: ${displayPath}`;
      case 'EISDIR':
        return `Path is a directory, not a file: ${displayPath}`;
      case 'ENOTDIR':
        return `Parent path is not a directory: ${displayPath}`;
      case 'EACCES':
      case 'EPERM':
        return `Permission denied: ${displayPath}`;
    }
  }
  return err instanceof Error ? err.message : String(err);
}
