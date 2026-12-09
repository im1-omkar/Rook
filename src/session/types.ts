import type { Message } from '../ai/types.ts';

export interface SessionHeader {
  type: 'session';
  version: 1;
  id: string;
  timestamp: string;
  cwd: string;
  model?: string;
}

export interface SessionEntryBase {
  id: string;
  parentId: string | null;
  timestamp: string;
}

export interface MessageEntry extends SessionEntryBase {
  type: 'message';
  message: Message;
}

export interface CompactionEntry extends SessionEntryBase {
  type: 'compaction';
  summary: string;
  firstKeptEntryId: string | null;
  tokensBefore: number;
  tokensAfter?: number;
  trigger: 'auto' | 'manual';
}

export interface ModelChangeEntry extends SessionEntryBase {
  type: 'model_change';
  model: string;
}

export type SessionEntry = MessageEntry | CompactionEntry | ModelChangeEntry;

export interface SessionContext {
  messages: Message[];
  model?: string;
  compactionCount: number;
}

export interface SessionInfo {
  id: string;
  filePath: string;
  cwd: string;
  model?: string;
  createdAt: string;
  updatedAt: number;
  entryCount: number;
  preview: string;
}

export interface TurnTreeNode {
  /** Entry ID to branch from to continue after this node. */
  branchTargetId: string;
  /** Entry ID of the representative entry (e.g. user message or compaction). */
  entryId: string;
  kind: 'root' | 'turn' | 'compaction';
  label: string;
  depth: number;
  isActivePath: boolean;
  isActiveLeaf: boolean;
  timestamp: string;
}
