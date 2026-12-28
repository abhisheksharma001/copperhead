import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAgentLoop, type RunOptions } from '../src/agent/loop.js';
import { schematicAtStart, schematicChange } from '../src/agent/schematic-change.js';
import { Transcript } from '../src/agent/transcript.js';
import type { Provider, Turn } from '../src/agent/types.js';
import { loadConfig } from '../src/config.js';
import { runInit } from '../src/memory/scaffold.js';
import { tempFixtureRepo } from './helpers.js';
import { label, part, schematic, wire } from './support/mini-sch.js';

/** The electrical diff in a run's summary.md (AC-25.9, AC-25.10). */

const r = (ref: string, x: number, y: number, value = '10k'): string => part(ref, x, y, { id: `id-${ref}`, value });
const sheet = (o: { r1?: string; r3?: string; short?: boolean } = {}): string =>
  schematic([
    r('R1', 10, 10, o.r1), r('R2', 20, 10), wire(10, 10, 20, 10), label('A', 10, 10),
    r('R3', 10, 30, o.r3), r('R4', 20, 30), wire(10, 30, 20, 30), label('B', 10, 30),
    ...(o.short ? [wire(20, 10, 20, 30)] : []),
  ]);

let repo: string;
let sch: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ repo, cleanup } = await tempFixtureRepo());
  await runInit({ repoRoot: repo, installHooks: false });
  sch = (await loadConfig(repo)).schematic!;
  await put(sheet());
  await execa('git', ['add', '-A'], { cwd: repo });
  await execa('git', ['commit', '-q', '-m', 'base'], { cwd: repo });
});
afterEach(() => cleanup());

const put = (text: string): Promise<void> => writeFile(path.join(repo, sch), text, 'utf8');

/** Writes the schematic as the agent would mid-run, then ends the run the given way. */
async function run(text: string | null, end: 'done' | 'refuse' | 'spin', extra: Partial<RunOptions> = {}) {
  const provider: Provider = {
    name: 'scripted',
    async chat(): Promise<Turn> {
      if (text !== null) await put(text);
      const call = end === 'spin' ? { name: 'bogus_tool', args: {} } : { name: 'finish', args: { outcome: end, summary: 'x' } };
      return { text: null, toolCalls: [{ id: 'c', ...call }], usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const res = await runAgentLoop({ repoRoot: repo, request: 'edit', model: 'gpt-5', provider, maxTurns: 2, log: () => {}, ...extra });
  return { res, summary: await readFile(path.join(res.transcriptDir, 'summary.md'), 'utf8') };
}

const ROLLED_BACK = 'Rolled back when the run ended';

describe('the schematic change in summary.md', () => {
  it('is listed for a committed run', async () => {
    const { res, summary } = await run(sheet({ r1: '4k7' }), 'done');
    expect(res.exitPath).toBe('done');
    expect(res.commit).toBeTruthy();
    expect(summary).toContain('## Schematic changes');
    expect(summary).toMatch(/~ R1 +value 10k -> 4k7/);
    expect(summary).not.toContain(ROLLED_BACK);
  });

  it('is kept for a failed run after its rollback', async () => {
    const { res, summary } = await run(sheet({ short: true }), 'spin');
    expect(res.exitPath).toBe('turn-budget-exhausted');
    expect(summary).toContain(ROLLED_BACK);
    expect(summary).toContain('MERGED A and B are now one net');
    expect((await execa('git', ['status', '--porcelain'], { cwd: repo })).stdout).toBe('');
  });

  it('is marked as rolled back for a refused run and a dry run', async () => {
    for (const [end, extra] of [['refuse', {}], ['done', { dryRun: true }]] as const) {
      const { summary } = await run(sheet({ r1: '4k7' }), end, extra);
      expect(summary).toContain(ROLLED_BACK);
      expect(summary).toMatch(/~ R1 +value 10k -> 4k7/);
    }
  });

  it('is absent when no sheet was touched', async () => {
    expect((await run(null, 'done')).summary).not.toContain('## Schematic changes');
  });

  it('leaves out edits the user had not committed', async () => {
    await put(sheet({ r3: '1M' }));
    const { summary } = await run(sheet({ r3: '1M', r1: '4k7' }), 'done', { allowDirty: true });
    expect(summary).toMatch(/~ R1 +value 10k -> 4k7/);
    expect(summary).not.toContain('1M');
  });

  it('reports a schematic left broken without changing how the run ends', async () => {
    const { res, summary } = await run(sheet().slice(0, -40), 'spin');
    expect(res.exitPath).toBe('turn-budget-exhausted');
    expect(summary).toContain(`${sch}: changed, but it could not be read (`);
  });
});

describe('schematicChange', () => {
  it('counts a resumed draft as the run’s own work', async () => {
    await put(sheet({ r1: '4k7' }));
    expect(await schematicChange(repo, await schematicAtStart(repo, sch))).toBeNull();
    expect(await schematicChange(repo, await schematicAtStart(repo, sch, [sch]))).toMatch(/value 10k -> 4k7/);
  });

  it('gives a new schematic as counts', async () => {
    await rm(path.join(repo, sch));
    const before = await schematicAtStart(repo, sch);
    await put(sheet());
    expect(await schematicChange(repo, before)).toBe(`${sch}: new schematic, 4 part(s) and 2 net(s)`);
  });

  it('cuts a long list and says so', async () => {
    const many = (value: string): string => schematic(Array.from({ length: 50 }, (_, i) => r(`R${i + 1}`, 10 + i, 10, value)));
    await put(many('1k'));
    const before = await schematicAtStart(repo, sch);
    await put(many('2k'));
    const text = (await schematicChange(repo, before))!;
    expect(text).toContain('50 parts and 0 nets changed');
    expect(text.match(/value 1k -> 2k/g)).toHaveLength(40);
    expect(text).toContain('... and 10 more');
  });

  it('cannot break out of its code block', async () => {
    const t = new Transcript(repo);
    const file = await t.writeSummary({
      request: 'x', changeId: null, plan: null, filesTouched: [], schematicChange: 'value ``` -> y', ercResult: null,
      drcResult: null, decisions: [], tokensIn: 0, tokensOut: 0, outcome: 'success', openObligations: null,
    });
    expect(await readFile(file, 'utf8')).toContain('````text\nvalue ``` -> y\n````\n');
  });
});
