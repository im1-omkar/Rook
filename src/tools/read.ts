import * as fs from 'node:fs/promises';
import type { AgentTool, ToolExecutionContext, ToolExecutionOutput } from './types.ts';
import { formatFsError, resolveToolPath } from './path-utils.ts';

export const DEFAULT_READ_LIMIT = 200;
export const MAX_READ_LINES = 500;
export const MAX_READ_BYTES = 32 * 1024;
export const MAX_LINE_CHARS = 2000;

export interface ReadToolArgs {
  path: string;
  offset?: number;
  limit?: number;
}

export function createReadTool(options?: {
  defaultLimit?: number;
  maxLines?: number;
  maxBytes?: number;
  maxLineChars?: number;
}): AgentTool<ReadToolArgs> {
  const defaultLimit = options?.defaultLimit ?? DEFAULT_READ_LIMIT;
  const maxLines = options?.maxLines ?? MAX_READ_LINES;
  const maxBytes = options?.maxBytes ?? MAX_READ_BYTES;
  const maxLineChars = options?.maxLineChars ?? MAX_LINE_CHARS;

  return {
    name: 'read',
    description:
      'Read lines from a file with 1-based offset and limit. Large outputs are strictly capped by line count and byte size.',
    concurrency: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path to the file to read (relative to cwd or absolute).',
        },
        offset: {
          type: 'integer',
          description: '1-based starting line number (default: 1).',
          minimum: 1,
        },
        limit: {
          type: 'integer',
          description: `Maximum number of lines to read (default: ${defaultLimit}, max: ${maxLines}).`,
          minimum: 1,
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    async execute(args: ReadToolArgs, context: ToolExecutionContext): Promise<ToolExecutionOutput> {
      let absPath: string;
      try {
        absPath = resolveToolPath(context.cwd, args.path);
      } catch (err) {
        return { content: formatFsError(err, args.path), isError: true };
      }

      try {
        const stat = await fs.stat(absPath);
        if (stat.isDirectory()) {
          return { content: `Path is a directory, not a file: ${args.path}`, isError: true };
        }

        const raw = await fs.readFile(absPath, 'utf8');
        if (raw.length === 0) {
          return { content: `[File ${args.path} is empty (0 lines)]` };
        }

        const lines = raw.split(/\r?\n/);
        // Trailing newline produces a final empty string; exclude it from line count if non-empty file
        if (lines.length > 1 && lines[lines.length - 1] === '') {
          lines.pop();
        }
        const totalLines = lines.length;

        const offset = args.offset ?? 1;
        if (offset > totalLines) {
          return {
            content: `Offset ${offset} exceeds total line count (${totalLines}) in ${args.path}.`,
            isError: true,
          };
        }

        const requestedLimit = args.limit ?? defaultLimit;
        const effectiveLimit = Math.min(Math.max(1, requestedLimit), maxLines);
        const startIndex = offset - 1;
        const endBound = Math.min(totalLines, startIndex + effectiveLimit);

        const outLines: string[] = [];
        let bytesUsed = 0;
        let hitByteCap = false;
        let lastLineIncluded = startIndex;

        for (let i = startIndex; i < endBound; i++) {
          let lineText = lines[i] ?? '';
          if (lineText.length > maxLineChars) {
            lineText = `${lineText.slice(0, maxLineChars)}... [line truncated at ${maxLineChars} chars]`;
          }
          const formatted = `${i + 1} | ${lineText}`;
          const lineBytes = Buffer.byteLength(formatted, 'utf8') + 1;

          if (outLines.length > 0 && bytesUsed + lineBytes > maxBytes) {
            hitByteCap = true;
            break;
          }

          if (outLines.length === 0 && lineBytes > maxBytes) {
            const clipped = formatted.slice(0, Math.max(128, maxBytes - 64));
            outLines.push(`${clipped}... [truncated at ${maxBytes} bytes]`);
            bytesUsed = maxBytes;
            hitByteCap = true;
            lastLineIncluded = i + 1;
            break;
          }

          outLines.push(formatted);
          bytesUsed += lineBytes;
          lastLineIncluded = i + 1;
        }

        const header = `[${args.path}: lines ${offset}-${lastLineIncluded} of ${totalLines}]`;
        const hasMore = lastLineIncluded < totalLines;
        const reasonParts: string[] = [];
        if (requestedLimit > maxLines) {
          reasonParts.push(`capped at ${maxLines} lines`);
        }
        if (hitByteCap) {
          reasonParts.push(`capped at ${maxBytes} bytes`);
        }
        if (hasMore) {
          const reasonNote = reasonParts.length > 0 ? ` (${reasonParts.join(', ')})` : '';
          const footer = `[Truncated${reasonNote}: use offset=${lastLineIncluded + 1} to read remaining ${totalLines - lastLineIncluded} lines]`;
          return { content: `${header}\n${outLines.join('\n')}\n${footer}` };
        }

        return { content: `${header}\n${outLines.join('\n')}` };
      } catch (err) {
        return { content: formatFsError(err, args.path), isError: true };
      }
    },
  };
}
