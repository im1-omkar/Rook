export interface SlashCommandDef {
  name: string;
  args?: string;
  description: string;
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  { name: 'help', description: 'Show keyboard shortcuts and slash commands' },
  { name: 'new', description: 'Start a fresh conversation (clear history)' },
  { name: 'clear', description: 'Alias for /new' },
  { name: 'tree', args: '[id]', description: 'Browse conversation tree and branch in-place' },
  { name: 'branch', args: '<id|root>', description: 'Branch in-place from a prior turn entry ID' },
  { name: 'resume', args: '[id]', description: 'List or switch to a previous saved session' },
  { name: 'memory', args: '[list|read|save|delete]', description: 'Inspect or save cross-session memories' },
  { name: 'instructions', description: 'Show loaded hierarchical AGENTS.md files' },
  { name: 'steer', args: '<msg>', description: 'Queue a mid-run steering message' },
  { name: 'followup', args: '<msg>', description: 'Queue a post-run follow-up message' },
  { name: 'model', args: '[id]', description: 'Show or switch the active model' },
  { name: 'cwd', args: '[dir]', description: 'Show or change the working directory' },
  { name: 'tools', description: 'List available agent tools' },
  { name: 'usage', description: 'Show session token & context window usage' },
  { name: 'expand', description: 'Toggle compact/expanded tool & thinking output (Ctrl+O)' },
  { name: 'compact', description: 'Summarize older turns and store a compaction entry' },
  { name: 'exit', description: 'Exit rook' },
  { name: 'quit', description: 'Alias for /exit' },
];

export function filterSlashCommands(editorText: string): SlashCommandDef[] {
  if (!editorText.startsWith('/')) return [];
  // Only show popup while typing the command name (before first space or newline)
  if (editorText.includes(' ') || editorText.includes('\n')) return [];
  const prefix = editorText.slice(1).toLowerCase();
  return SLASH_COMMANDS.filter((cmd) => cmd.name.startsWith(prefix));
}

export function parseSlashCommand(
  input: string,
): { name: string; args: string } | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith('/')) return null;
  const firstSpace = trimmed.search(/\s/);
  if (firstSpace === -1) {
    return { name: trimmed.slice(1).toLowerCase(), args: '' };
  }
  return {
    name: trimmed.slice(1, firstSpace).toLowerCase(),
    args: trimmed.slice(firstSpace + 1).trim(),
  };
}
