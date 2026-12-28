import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { schDiff } from '../src/commands/sch.js';
import { readNetlist } from '../src/kicad/netlist.js';
import { diffSchematics, renderSchematicDiff, type SchematicDiff } from '../src/kicad/sch-diff.js';
import { hlabel, label, part, power, schematic, sheet, wire, type PartOptions } from './support/mini-sch.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const net = (text: string) => readNetlist('root.kicad_sch', async () => text);
const diff = async (before: string[], after: string[]): Promise<SchematicDiff> =>
  diffSchematics(await net(schematic(before)), await net(schematic(after)));

/** A part whose uuid follows its first reference, so it stays the same part however it is redrawn. */
const p = (id: string, x: number, y: number, o: PartOptions & { ref?: string } = {}): string =>
  part(o.ref ?? id, x, y, { id: `id-${id}`, ...o });

/** Two rails with two parts each. */
const rails = (dx = 0, mid = [label('A', 10 + dx, 10), label('B', 10 + dx, 30)]): string[] => [
  p('R1', 10 + dx, 10), p('R2', 20 + dx, 10), wire(10 + dx, 10, 20 + dx, 10),
  p('R3', 10 + dx, 30), p('R4', 20 + dx, 30), wire(10 + dx, 30, 20 + dx, 30),
  ...mid,
];

describe('diffSchematics', () => {
  it('sees no change when the sheet is only redrawn', async () => {
    const redrawn = [
      // shifted, one net rerouted through a corner, the other joined by labels instead of a wire
      p('R4', 40, 50), label('B', 40, 50), p('R3', 10, 50), label('B', 10, 50),
      p('R2', 30, 20), p('R1', 15, 12), wire(15, 12, 15, 20), wire(15, 20, 30, 20), label('A', 22, 20),
    ];
    expect(await diff(rails(), redrawn)).toEqual({ parts: [], nets: [] });
  });

  it('reports changed fields, and a renumbered part as one row with its nets untouched', async () => {
    const before = [p('R1', 10, 10, { value: '10k' }), p('R2', 20, 10), wire(10, 10, 20, 10)];
    const after = [
      p('R1', 10, 10, { value: '4.7k', fields: { MPN: 'RC0402' }, dnp: true }),
      p('R2', 20, 10, { ref: 'R9' }), wire(10, 10, 20, 10),
    ];
    const d = await diff(before, after);
    expect(d.nets).toEqual([]);
    expect(d.parts).toEqual([
      {
        change: 'changed', ref: 'R1', symbol: 'T:P', value: '4.7k', footprint: '',
        fields: [
          { field: 'Value', before: '10k', after: '4.7k' },
          { field: 'MPN', before: null, after: 'RC0402' },
          { field: 'dnp', before: 'no', after: 'yes' },
        ],
      },
      { change: 'changed', ref: 'R9', was: 'R2', symbol: 'T:P', value: 'P', footprint: '', fields: [] },
    ]);
  });

  it('matches a part that was deleted and drawn again by its reference', async () => {
    const d = await diff([p('R1', 10, 10)], [part('R1', 10, 10, { id: 'another' })]);
    expect(d).toEqual({ parts: [], nets: [] });
  });

  it('follows two parts that swapped references by identity', async () => {
    const d = await diff([p('R1', 10, 10), p('R2', 20, 10)], [p('R1', 10, 10, { ref: 'R2' }), p('R2', 20, 10, { ref: 'R1' })]);
    expect(d.parts.map((r) => [r.was, r.ref])).toEqual([['R2', 'R1'], ['R1', 'R2']]);
  });

  it('calls out two nets shorted together, and the reverse as a split', async () => {
    const short = [...rails(), wire(10, 10, 10, 30)];
    const joined = await diff(rails(), short);
    expect(joined.nets).toEqual([{ change: 'merged', before: ['A', 'B'], after: ['A'], pinsAdded: [], pinsRemoved: [] }]);
    const cut = await diff(short, rails());
    expect(cut.nets).toEqual([{ change: 'split', before: ['A'], after: ['A', 'B'], pinsAdded: [], pinsRemoved: [] }]);
  });

  it('calls out a short even when a pin left at the same time', async () => {
    const before = [...rails(), p('R5', 30, 10), wire(20, 10, 30, 10)];
    const after = [...rails(), wire(10, 10, 10, 30), p('R5', 30, 12)];
    expect((await diff(before, after)).nets).toEqual([
      { change: 'merged', before: ['A', 'B'], after: ['A'], pinsAdded: [], pinsRemoved: ['R5.1 (A)'] },
    ]);
  });

  it('shows one pin moved to another net as a rewire of both, not a merge', async () => {
    const moved = [...rails().slice(0, 1), p('R2', 5, 30), wire(5, 30, 10, 30), ...rails().slice(3)];
    expect((await diff(rails(), moved)).nets).toEqual([
      { change: 'changed', before: ['A'], after: ['A'], pinsAdded: [], pinsRemoved: ['R2.1 (A)'] },
      { change: 'changed', before: ['B'], after: ['B'], pinsAdded: ['R2.1 (A)'], pinsRemoved: [] },
    ]);
  });

  it('reports a renamed net as one row, and a net gaining its first name', async () => {
    const renamed = await diff(rails(), rails(0, [label('SDA', 10, 10), label('B', 10, 30)]));
    expect(renamed.nets).toEqual([{ change: 'changed', before: ['A'], after: ['SDA'], pinsAdded: [], pinsRemoved: [] }]);
    const named = await diff(rails(0, [label('B', 10, 30)]), rails());
    expect(named.nets.map((n) => [n.before, n.after])).toEqual([[['unnamed(R1.1, R2.1)'], ['A']]]);
  });

  it('reports added and removed parts with their nets', async () => {
    const more = [...rails(), p('C1', 40, 10, { value: '100n' }), power('GND', 40, 10)];
    const added = await diff(rails(), more);
    expect(added.parts).toMatchObject([{ change: 'added', ref: 'C1', value: '100n' }]);
    expect(added.nets).toEqual([{ change: 'added', before: [], after: ['GND'], pinsAdded: ['C1.1 (A)'], pinsRemoved: [] }]);
    const removed = await diff(more, rails());
    expect(removed.parts).toMatchObject([{ change: 'removed', ref: 'C1' }]);
    expect(removed.nets).toEqual([{ change: 'removed', before: ['GND'], after: [], pinsAdded: [], pinsRemoved: ['C1.1 (A)'] }]);
  });

  it('prints shorts first, one line per change', async () => {
    const after = [...rails(), wire(10, 10, 10, 30), p('C1', 40, 10, { value: '100n' }), power('GND', 40, 10)];
    expect(renderSchematicDiff(await diff(rails(), after), 'a -> b')).toBe(
      [
        'a -> b: 1 part and 2 nets changed',
        '',
        'Parts',
        '  + C1  100n  T:P',
        '',
        'Nets',
        '  ! A    MERGED A and B are now one net',
        '  + GND  +C1.1 (A)',
        '',
      ].join('\n'),
    );
    expect(renderSchematicDiff({ parts: [], nets: [] }, 'a -> b')).toBe('a -> b: no electrical change\n');
  });
});

describe('copperhead sch diff', () => {
  const S1 = '33333333-0000-0000-0000-000000000001';
  let repo: string;
  const git = (...args: string[]) => execa('git', args, { cwd: repo });
  const write = (rel: string, text: string) => writeFile(path.join(repo, rel), text, 'utf8');
  const cli = (...args: string[]) =>
    execa('npx', ['tsx', 'src/cli.ts', '--repo', repo, 'sch', 'diff', ...args], { cwd: ROOT, reject: false, env: { NO_COLOR: '1' } });
  const top = (sheetName = 'amp'): string =>
    schematic([p('P1', 10, 10), wire(10, 10, 20, 10), sheet(sheetName, 'sub.kicad_sch', S1, [['IN', 20, 10]])]);
  const sub = (value: string): string =>
    schematic([part('R1', 10, 10, { id: 'id-R1', value, refs: { [`/${S1}`]: 'R1' } }), hlabel('IN', 10, 10)], '44444444-4444-4444-4444-444444444444');

  beforeEach(async () => {
    repo = await mkdtemp(path.join(tmpdir(), 'copperhead-sch-diff-'));
    await mkdir(path.join(repo, 'hw'));
    await mkdir(path.join(repo, '.copperhead'));
    await write('.copperhead/config.json', JSON.stringify({ schematic: 'hw/top.kicad_sch', docs: 'docs/' }));
    await write('hw/top.kicad_sch', top());
    await write('hw/sub.kicad_sch', sub('10k'));
    await git('init', '-q');
    await git('config', 'user.email', 'test@copperhead.local');
    await git('config', 'user.name', 'copperhead-test');
    await git('add', '-A');
    await git('commit', '-q', '-m', 'one');
  });
  afterEach(() => rm(repo, { recursive: true, force: true }));

  it('compares the last commit with the files on disk by default, sub-sheets included', async () => {
    expect((await schDiff(repo)).text).toBe('HEAD -> hw/top.kicad_sch: no electrical change\n');
    await write('hw/sub.kicad_sch', sub('22k'));
    const res = await schDiff(repo);
    expect(res.diff.parts).toMatchObject([{ ref: 'R1', fields: [{ field: 'Value', before: '10k', after: '22k' }] }]);
    expect(res.diff.nets).toEqual([]);
  });

  it('takes revisions, revision paths, and files on either side', async () => {
    await write('hw/sub.kicad_sch', sub('22k'));
    await git('commit', '-qam', 'two');
    const values = async (before?: string, after?: string) =>
      (await schDiff(repo, before, after)).diff.parts.flatMap((r) => r.fields.map((f) => [f.before, f.after]));
    expect(await values('HEAD~1')).toEqual([['10k', '22k']]);
    expect(await values('HEAD~1', 'HEAD')).toEqual([['10k', '22k']]);
    expect(await values('HEAD', 'HEAD~1:hw/top.kicad_sch')).toEqual([['22k', '10k']]);
    expect(await values('HEAD~1:./hw/top.kicad_sch', 'hw/top.kicad_sch')).toEqual([['10k', '22k']]);
  });

  it('reads the project from a directory below the top of the git work tree', async () => {
    await mkdir(path.join(repo, 'hw', '.copperhead'));
    await write('hw/.copperhead/config.json', JSON.stringify({ schematic: 'top.kicad_sch', docs: 'docs/' }));
    await write('hw/sub.kicad_sch', sub('22k'));
    expect((await schDiff(path.join(repo, 'hw'))).diff.parts).toHaveLength(1);
  });

  it('does not take a renamed sheet for a change to its nets', async () => {
    await write('hw/top.kicad_sch', top('preamp'));
    expect((await schDiff(repo)).diff).toEqual({ parts: [], nets: [] });
  });

  it('prints text or --json, exits 0 on a difference, and writes nothing', async () => {
    await write('hw/sub.kicad_sch', sub('22k'));
    const before = (await git('status', '--porcelain')).stdout;
    const text = await cli();
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain('~ R1  value 10k -> 22k');
    const json = await cli('--json');
    expect(json.exitCode).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({ before: 'HEAD', after: 'hw/top.kicad_sch', parts: [{ ref: 'R1' }], nets: [] });
    expect((await git('status', '--porcelain')).stdout).toBe(before);
  });

  it('refuses what it cannot read, rather than showing it as removed', async () => {
    await expect(schDiff(repo, 'nope')).rejects.toThrow('nope: no such git revision');
    await expect(schDiff(repo, 'nope.kicad_sch')).rejects.toThrow('nope.kicad_sch: no such schematic file');
    await expect(schDiff(repo, 'HEAD:nope.kicad_sch')).rejects.toThrow(/nope\.kicad_sch: not in that revision/);
    const whole = await readFile(path.join(repo, 'hw/sub.kicad_sch'), 'utf8');
    await write('hw/sub.kicad_sch', whole.slice(0, -40));
    await expect(schDiff(repo)).rejects.toThrow(/sub\.kicad_sch: is cut off or malformed/);
    await rm(path.join(repo, 'hw/sub.kicad_sch'));
    await expect(schDiff(repo)).rejects.toThrow(/sub\.kicad_sch: no such sheet file/);
    const res = await cli();
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain('no such sheet file');
  });
});
