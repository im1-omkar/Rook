export interface SlashCommandDef {
  name: string;
  args?: string;
  description: string;
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  { name: 'help', description: 'Show keyboard shortcuts and slash commands' },
  { name: 'new', description: 'Start a fresh conversation (clear history)' },
  { name: 'clear', description: 'Alias for /new' },
  { name: 'model', args: '[id]', description: 'Show or switch the active model' },
  { name: 'cwd', args: '[dir]', description: 'Show or change the working directory' },
  { name: 'tools', description: 'List available agent tools' },
  { name: 'usage', description: 'Show session token usage summary' },
  { name: 'expand', description: 'Toggle compact/expanded tool & thinking output (Ctrl+O)' },
  { name: 'compact', description: 'Summarize conversation history to save context' },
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
