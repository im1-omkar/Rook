import * as fs from 'node:fs/promises';
import type { AgentTool, ToolExecutionContext, ToolExecutionOutput } from './types.ts';
import { formatFsError, resolveToolPath } from './path-utils.ts';

export interface EditToolArgs {
  path: string;
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

function findClosestLineHint(fileText: string, oldText: string): string | undefined {
  const firstSearchLine = oldText.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim();
  if (!firstSearchLine) return undefined;

  const fileLines = fileText.split(/\r?\n/);
  for (let i = 0; i < fileLines.length; i++) {
    if ((fileLines[i] ?? '').trim() === firstSearchLine) {
      return `Hint: a trimmed line matching "${firstSearchLine.slice(0, 80)}" appears at line ${i + 1} (check exact indentation or surrounding lines).`;
    }
  }
  return undefined;
}

export function createEditTool(): AgentTool<EditToolArgs> {
  return {
    name: 'edit',
    description:
      'Perform an exact-match text replacement in an existing file. Fails clearly if oldText is missing or ambiguous.',
    concurrency: 'serial',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path to the file to edit (relative to cwd or absolute).',
        },
        oldText: {
          type: 'string',
          description: 'Exact text to locate in the file.',
        },
        newText: {
          type: 'string',
          description: 'Exact replacement text.',
        },
        replaceAll: {
          type: 'boolean',
          description: 'Replace all occurrences instead of requiring a unique match (default: false).',
        },
      },
      required: ['path', 'oldText', 'newText'],
      additionalProperties: false,
    },
    async execute(args: EditToolArgs, context: ToolExecutionContext): Promise<ToolExecutionOutput> {
      if (args.oldText.length === 0) {
        return {
          content: 'oldText must not be empty. Use the write tool to create or overwrite a file.',
          isError: true,
        };
      }
      if (args.oldText === args.newText) {
        return {
          content: 'oldText and newText are identical; no edit needed.',
          isError: true,
        };
      }

      let absPath: string;
      try {
        absPath = resolveToolPath(context.cwd, args.path);
      } catch (err) {
        return { content: formatFsError(err, args.path), isError: true };
      }

      let original: string;
      try {
        const stat = await fs.stat(absPath);
        if (stat.isDirectory()) {
          return { content: `Path is a directory, not a file: ${args.path}`, isError: true };
        }
        original = await fs.readFile(absPath, 'utf8');
      } catch (err) {
        return { content: formatFsError(err, args.path), isError: true };
      }

      const matches = countOccurrences(original, args.oldText);
      if (matches === 0) {
        const hints: string[] = [];
        const normalizedFile = original.replace(/\r\n/g, '\n');
        const normalizedOld = args.oldText.replace(/\r\n/g, '\n');
        if (normalizedFile !== original && normalizedFile.includes(normalizedOld)) {
          hints.push('Hint: the file uses CRLF (\\r\\n) line endings while oldText uses LF (\\n).');
        } else {
          const lineHint = findClosestLineHint(original, args.oldText);
          if (lineHint) hints.push(lineHint);
        }
        const hintText = hints.length > 0 ? `\n${hints.join('\n')}` : '';
        return {
          content: `Exact match failed: oldText was not found in ${args.path}. Re-read the file to verify exact text and whitespace.${hintText}`,
          isError: true,
        };
      }

      if (matches > 1 && !args.replaceAll) {
        return {
          content: `Ambiguous edit: found ${matches} occurrences of oldText in ${args.path}. Include more surrounding context to match uniquely, or set replaceAll: true.`,
          isError: true,
        };
      }

      let updated: string;
      let replacedCount: number;
      if (args.replaceAll) {
        updated = original.split(args.oldText).join(args.newText);
        replacedCount = matches;
      } else {
        const idx = original.indexOf(args.oldText);
        updated =
          original.slice(0, idx) + args.newText + original.slice(idx + args.oldText.length);
        replacedCount = 1;
      }

      try {
        await fs.writeFile(absPath, updated, 'utf8');
      } catch (err) {
        return { content: formatFsError(err, args.path), isError: true };
      }

      const firstMatchLine =
        original.slice(0, original.indexOf(args.oldText)).split(/\r?\n/).length;
      return {
        content: `Edited ${args.path}: replaced ${replacedCount} occurrence${replacedCount === 1 ? '' : 's'} starting at line ${firstMatchLine}.`,
      };
    },
  };
}
