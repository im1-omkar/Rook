import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AgentTool, ToolExecutionContext, ToolExecutionOutput } from './types.ts';
import { formatFsError, resolveToolPath } from './path-utils.ts';

export interface WriteToolArgs {
  path: string;
  content: string;
}

export function createWriteTool(): AgentTool<WriteToolArgs> {
  return {
    name: 'write',
    description:
      'Create a new file or overwrite an existing file with exact UTF-8 content. Creates parent directories automatically.',
    concurrency: 'serial',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path to the file to write (relative to cwd or absolute).',
        },
        content: {
          type: 'string',
          description: 'Full content to write to the file.',
        },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    async execute(args: WriteToolArgs, context: ToolExecutionContext): Promise<ToolExecutionOutput> {
      let absPath: string;
      try {
        absPath = resolveToolPath(context.cwd, args.path);
      } catch (err) {
        return { content: formatFsError(err, args.path), isError: true };
      }

      try {
        await fs.mkdir(path.dirname(absPath), { recursive: true });
        await fs.writeFile(absPath, args.content, 'utf8');
        const bytes = Buffer.byteLength(args.content, 'utf8');
        const lines = args.content.length === 0 ? 0 : args.content.split(/\r?\n/).length;
        return {
          content: `Wrote ${bytes} bytes (${lines} lines) to ${args.path}.`,
        };
      } catch (err) {
        return { content: formatFsError(err, args.path), isError: true };
      }
    },
  };
}
