import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from './debate-retune-cli.js';

const RUN_READY = { name: 'DEBATE_RETUNE_RUN_READY', ticket: '#1750', value: true };
const dirs: string[] = [];

function emptyDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'debate-retune-cli-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

async function run(args: readonly string[], runReady?: typeof RUN_READY) {
  const dir = emptyDir();
  const lines: string[] = [];
  const code = await main(
    args,
    (line) => lines.push(line),
    () => new Date('2026-12-02'),
    {
      storePath: join(dir, 'research.sqlite'),
      paperStorePath: join(dir, 'paper.sqlite'),
      barStoreRoot: join(dir, 'bars'),
      runReady,
    },
  );
  return { code, lines, files: readdirSync(dir) };
}

describe('v2:retune', () => {
  it('refuses before opening any store while DEBATE_RETUNE_RUN_READY is unset', async () => {
    const { code, lines, files } = await run(['2026-12-01']);
    expect(code).toBe(1);
    expect(lines.join('\n')).toMatch(/DEBATE_RETUNE_RUN_READY is unset \(#1750\)/);
    expect(files).toEqual([]);
  });

  it.each([[[]], [['2026-12']], [['2026-12-01', 'extra']]])(
    'prints the usage for %j before opening any store',
    async (args) => {
      const { code, lines, files } = await run(args, RUN_READY);
      expect(code).toBe(1);
      expect(lines.join('\n')).toMatch(/usage: npm run v2:retune -- <as_of YYYY-MM-DD>/);
      expect(files).toEqual([]);
    },
  );
});
