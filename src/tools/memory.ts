import { MemoryStore, type MemoryScope } from '../memory/memory-store.ts';
import type { AgentTool, ToolExecutionContext, ToolExecutionOutput } from './types.ts';

export interface MemoryToolArgs {
  action: 'list' | 'read' | 'save' | 'delete';
  key?: string;
  summary?: string;
  content?: string;
  scope?: MemoryScope;
}

export function createMemoryTool(options?: {
  rookHome?: string;
  memoryDir?: string;
}): AgentTool<MemoryToolArgs> {
  return {
    name: 'memory',
    description:
      'Read, save, list, or delete persistent cross-session memories stored under ~/.rook/memory.',
    concurrency: 'serial',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'read', 'save', 'delete'],
          description: 'Memory operation to perform.',
        },
        key: {
          type: 'string',
          description: 'Short identifier for the memory note (required for read, save, delete).',
        },
        summary: {
          type: 'string',
          description: 'One-line summary shown in the compact session-start index (for save).',
        },
        content: {
          type: 'string',
          description: 'Full markdown body of the memory note (for save).',
        },
        scope: {
          type: 'string',
          enum: ['project', 'global'],
          description: 'Scope: "project" (default, per-cwd) or "global" (across all repos).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(args: MemoryToolArgs, context: ToolExecutionContext): Promise<ToolExecutionOutput> {
      const store = new MemoryStore({
        cwd: context.cwd,
        ...(options?.rookHome ? { rookHome: options.rookHome } : {}),
        ...(options?.memoryDir ? { memoryDir: options.memoryDir } : {}),
      });

      try {
        switch (args.action) {
          case 'list': {
            const items = store.list(args.scope);
            if (items.length === 0) {
              return { content: 'No saved cross-session memories.' };
            }
            const lines = items.map(
              (m) => `- [${m.scope}] ${m.key}: ${m.summary} (${m.updatedAt})`,
            );
            return { content: lines.join('\n') };
          }

          case 'read': {
            if (!args.key) {
              return { content: 'Argument "key" is required for action="read".', isError: true };
            }
            const found = store.read(args.key, args.scope);
            if (!found) {
              return { content: `Memory "${args.key}" not found.`, isError: true };
            }
            return {
              content: `[${found.scope}] ${found.key} — ${found.summary}\n\n${found.content}`,
            };
          }

          case 'save': {
            if (!args.key) {
              return { content: 'Argument "key" is required for action="save".', isError: true };
            }
            if (!args.content || args.content.trim().length === 0) {
              return { content: 'Argument "content" is required for action="save".', isError: true };
            }
            const saved = store.save({
              key: args.key,
              summary: args.summary ?? '',
              content: args.content,
              ...(args.scope ? { scope: args.scope } : {}),
            });
            return {
              content: `Saved [${saved.scope}] memory "${saved.key}" (${saved.filePath}).`,
            };
          }

          case 'delete': {
            if (!args.key) {
              return { content: 'Argument "key" is required for action="delete".', isError: true };
            }
            const removed = store.delete(args.key, args.scope);
            return removed
              ? { content: `Deleted memory "${args.key}".` }
              : { content: `Memory "${args.key}" not found.`, isError: true };
          }
        }
      } catch (err) {
        return {
          content: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
    },
  };
}
