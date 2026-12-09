import { theme, wrapAnsiLine } from './ansi.ts';

function renderInlineMarkdown(line: string): string {
  // Process inline code spans first so markdown markers inside `...` are preserved literally.
  let out = '';
  let i = 0;

  while (i < line.length) {
    if (line[i] === '`') {
      const end = line.indexOf('`', i + 1);
      if (end !== -1) {
        const code = line.slice(i + 1, end);
        out += theme.code(code);
        i = end + 1;
        continue;
      }
    }

    // Markdown links: [text](url)
    if (line[i] === '[') {
      const closeBracket = line.indexOf(']', i + 1);
      if (closeBracket !== -1 && line[closeBracket + 1] === '(') {
        const closeParen = line.indexOf(')', closeBracket + 2);
        if (closeParen !== -1) {
          const label = line.slice(i + 1, closeBracket);
          const url = line.slice(closeBracket + 2, closeParen);
          out += theme.accent(theme.underline(label));
          if (url && url !== label) {
            out += theme.muted(` (${url})`);
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Bold: **text** or __text__
    if (
      (line[i] === '*' && line[i + 1] === '*') ||
      (line[i] === '_' && line[i + 1] === '_')
    ) {
      const delim = line.slice(i, i + 2);
      const end = line.indexOf(delim, i + 2);
      if (end !== -1 && end > i + 2) {
        const inner = line.slice(i + 2, end);
        out += theme.bold(renderInlineMarkdown(inner));
        i = end + 2;
        continue;
      }
    }

    // Italic: *text*
    if (line[i] === '*' && line[i + 1] !== '*' && line[i + 1] !== ' ') {
      const end = line.indexOf('*', i + 1);
      if (end !== -1 && end > i + 1 && line[end - 1] !== ' ') {
        const inner = line.slice(i + 1, end);
        out += theme.italic(inner);
        i = end + 1;
        continue;
      }
    }

    out += line[i]!;
    i++;
  }

  return out;
}

function wrapWithPrefix(
  firstPrefix: string,
  contPrefix: string,
  styledContent: string,
  firstPrefixWidth: number,
  maxWidth: number,
): string[] {
  const innerWidth = Math.max(8, maxWidth - firstPrefixWidth);
  const wrapped = wrapAnsiLine(styledContent, innerWidth);
  return wrapped.map((wLine, idx) => (idx === 0 ? firstPrefix : contPrefix) + wLine);
}

/**
 * Render markdown text (including partial/streaming markdown) into width-wrapped ANSI lines.
 */
export function renderMarkdown(markdown: string, maxWidth: number): string[] {
  const width = Math.max(12, maxWidth);
  const rawLines = markdown.replace(/\r/g, '').split('\n');
  const out: string[] = [];

  let inCodeBlock = false;
  let codeLang = '';

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();

    // Fenced code block open / close
    if (trimmed.startsWith('```')) {
      if (!inCodeBlock) {
        inCodeBlock = true;
        codeLang = trimmed.slice(3).trim();
        const label = codeLang ? ` ${codeLang} ` : '';
        const ruleLen = Math.max(4, Math.min(width - 2, 36 - label.length));
        out.push(theme.border('┌─') + theme.muted(label) + theme.border('─'.repeat(ruleLen)));
      } else {
        inCodeBlock = false;
        codeLang = '';
        out.push(theme.border('└' + '─'.repeat(Math.max(4, Math.min(width - 1, 36)))));
      }
      continue;
    }

    if (inCodeBlock) {
      const codeWidth = Math.max(8, width - 2);
      const wrapped = wrapAnsiLine(theme.code(rawLine), codeWidth);
      for (const wLine of wrapped) {
        out.push(theme.border('│ ') + wLine);
      }
      continue;
    }

    if (trimmed === '') {
      out.push('');
      continue;
    }

    // Horizontal rule
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push(theme.border('─'.repeat(Math.min(width, 48))));
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(rawLine);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const text = renderInlineMarkdown(headingMatch[2]!.trim());
      const styled = level === 1 ? theme.accentBold(theme.underline(text)) : theme.accentBold(text);
      out.push(...wrapAnsiLine(styled, width));
      continue;
    }

    // Blockquote
    const quoteMatch = /^(\s*)>\s?(.*)$/.exec(rawLine);
    if (quoteMatch) {
      const text = renderInlineMarkdown(quoteMatch[2] ?? '');
      out.push(...wrapWithPrefix(theme.border('│ ') + theme.dim(''), theme.border('│ '), theme.dim(text), 2, width));
      continue;
    }

    // Unordered list
    const ulMatch = /^(\s*)[-*+]\s+(.+)$/.exec(rawLine);
    if (ulMatch) {
      const indentLen = Math.min(8, ulMatch[1]!.length);
      const indent = ' '.repeat(indentLen);
      const bullet = indent + theme.accent('•') + ' ';
      const cont = indent + '  ';
      const styled = renderInlineMarkdown(ulMatch[2]!);
      out.push(...wrapWithPrefix(bullet, cont, styled, indentLen + 2, width));
      continue;
    }

    // Ordered list
    const olMatch = /^(\s*)(\d+)\.\s+(.+)$/.exec(rawLine);
    if (olMatch) {
      const indentLen = Math.min(8, olMatch[1]!.length);
      const indent = ' '.repeat(indentLen);
      const numStr = `${olMatch[2]!}. `;
      const prefix = indent + theme.accent(numStr);
      const cont = ' '.repeat(indentLen + numStr.length);
      const styled = renderInlineMarkdown(olMatch[3]!);
      out.push(...wrapWithPrefix(prefix, cont, styled, indentLen + numStr.length, width));
      continue;
    }

    // Regular paragraph line
    out.push(...wrapAnsiLine(renderInlineMarkdown(rawLine), width));
  }

  return out;
}
