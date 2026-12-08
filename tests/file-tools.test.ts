import { test } from 'bun:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { createReadTool } from '../src/tools/read.ts';
import { createWriteTool } from '../src/tools/write.ts';
import { createEditTool } from '../src/tools/edit.ts';

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rook-file-tools-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('read tool truncates a 5,000-line file cleanly by line limit and byte cap', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'big.txt');
    const lines = Array.from({ length: 5000 }, (_, i) => `line-${i + 1}: payload`);
    await fs.writeFile(filePath, lines.join('\n') + '\n', 'utf8');

    const read = createReadTool();
    const ctx = { cwd: dir, signal: new AbortController().signal, toolCallId: 'tc_1' };

    const res1 = await read.execute({ path: 'big.txt' }, ctx);
    assert.equal(res1.isError, undefined);
    assert.match(res1.content, /\[big\.txt: lines 1-200 of 5000\]/);
    assert.match(res1.content, /\[Truncated: use offset=201 to read remaining 4800 lines\]/);

    // Requesting limit above MAX_READ_LINES (500) caps cleanly at 500
    const res2 = await read.execute({ path: 'big.txt', offset: 4001, limit: 2000 }, ctx);
    assert.match(res2.content, /\[big\.txt: lines 4001-4500 of 5000\]/);
    assert.match(res2.content, /capped at 500 lines/);
    assert.match(res2.content, /use offset=4501 to read remaining 500 lines/);

    // Byte cap test: long lines force early byte truncation
    const wideLines = Array.from({ length: 100 }, (_, i) => `${i + 1}:${'x'.repeat(1000)}`);
    await fs.writeFile(path.join(dir, 'wide.txt'), wideLines.join('\n'), 'utf8');
    const resWide = await read.execute({ path: 'wide.txt', limit: 100 }, ctx);
    assert.match(resWide.content, /capped at 32768 bytes/);
    assert.ok(Buffer.byteLength(resWide.content, 'utf8') < 40 * 1024);
  });
});

test('write and edit tools create, edit uniquely, and return helpful errors on failures', async () => {
  await withTempDir(async (dir) => {
    const write = createWriteTool();
    const edit = createEditTool();
    const read = createReadTool();
    const ctx = { cwd: dir, signal: new AbortController().signal, toolCallId: 'tc_2' };

    const writeRes = await write.execute(
      { path: 'nested/sample.ts', content: 'const a = 1;\nconst b = 2;\nconst b = 2;\n' },
      ctx,
    );
    assert.equal(writeRes.isError, undefined);
    assert.match(writeRes.content, /Wrote/);

    // Missing match returns helpful hint
    const failNoMatch = await edit.execute(
      { path: 'nested/sample.ts', oldText: '  const a = 1;', newText: 'const a = 10;' },
      ctx,
    );
    assert.equal(failNoMatch.isError, true);
    assert.match(failNoMatch.content, /Exact match failed/);
    assert.match(failNoMatch.content, /line 1/);

    // Ambiguous match fails clearly when replaceAll is omitted
    const failAmbiguous = await edit.execute(
      { path: 'nested/sample.ts', oldText: 'const b = 2;', newText: 'const b = 3;' },
      ctx,
    );
    assert.equal(failAmbiguous.isError, true);
    assert.match(failAmbiguous.content, /found 2 occurrences/);

    // Unique match succeeds
    const okEdit = await edit.execute(
      { path: 'nested/sample.ts', oldText: 'const a = 1;', newText: 'const a = 10;' },
      ctx,
    );
    assert.equal(okEdit.isError, undefined);
    assert.match(okEdit.content, /starting at line 1/);

    const after = await read.execute({ path: 'nested/sample.ts' }, ctx);
    assert.match(after.content, /1 \| const a = 10;/);
  });
});
