import type { AgentTool } from './types.ts';
import { createBashTool } from './bash.ts';
import { createEditTool } from './edit.ts';
import { createMemoryTool } from './memory.ts';
import { createReadTool } from './read.ts';
import { createWriteTool } from './write.ts';

export * from './types.ts';
export * from './read.ts';
export * from './write.ts';
export * from './edit.ts';
export * from './bash.ts';
export * from './memory.ts';

export function createDefaultTools(): AgentTool[] {
  return [
    createReadTool(),
    createWriteTool(),
    createEditTool(),
    createBashTool(),
    createMemoryTool(),
  ];
}
