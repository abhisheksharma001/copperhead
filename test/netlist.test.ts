import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exportNetlist, kicadCliVersion } from '../src/kicad/cli.js';
import { busMembers, readNetlist, type Netlist } from '../src/kicad/netlist.js';
import { atomAt, child, children, parseSexp, pinAbsolute, type SexpNode } from '../src/kicad/sexp.js';
import { bus, entry, flag, glabel, hlabel, junction, label, part, power, schematic, sheet, wire } from './support/mini-sch.js';

type Files = Record<string, string>;

const S1 = '33333333-0000-0000-0000-000000000001';
const S2 = '33333333-0000-0000-0000-000000000002';
const SUB = '44444444-4444-4444-4444-444444444444';

const read = (files: Files): Promise<Netlist> =>
  readNetlist('root.kicad_sch', async (f) => {
    if (files[f] === undefined) throw new Error(`no ${f}`);
    return files[f];
  });

/** Each net as `name: pins`, sorted; unnamed nets are named `-`. */
const flat = (n: Netlist): string[] => n.nets.map((net) => `${net.name ?? '-'}: ${net.pins.map((p) => `${p.ref}.${p.number}`).join(' ')}`).sort();

const root = (...items: string[]): Files => ({ 'root.kicad_sch': schematic(items) });

/** A crossing pair of wires, with a part on each of the four ends. */
const crossing = [part('P1', 10, 10), part('P2', 20, 10), part('P3', 15, 5), part('P4', 15, 15), wire(10, 10, 20, 10), wire(15, 5, 15, 15)];

/**
 * Each case's nets were confirmed against KiCad 10.0.9's netlister; the last
 * test below repeats that comparison wherever KiCad 10 is installed.
 */
const CASES: Record<string, { files: Files; nets: string[] }> = {
  'a wire joins the pins at its ends': {
    files: root(part('P1', 10, 10), part('P2', 20, 10), wire(10, 10, 20, 10)),
    nets: ['-: P1.1 P2.1'],
  },
  'two pins on one point are joined': { files: root(part('P1', 10, 10), part('P2', 10, 10)), nets: ['-: P1.1 P2.1'] },
  'wires that only cross are not joined': { files: root(...crossing), nets: ['-: P1.1 P2.1', '-: P3.1 P4.1'] },
  'a junction dot joins wires that cross': { files: root(...crossing, junction(15, 10)), nets: ['-: P1.1 P2.1 P3.1 P4.1'] },
  'a pin on the middle of a wire is not joined to it': {
    files: root(part('P1', 10, 10), part('P2', 20, 10), part('P3', 15, 10), wire(10, 10, 20, 10)),
    nets: ['-: P1.1 P2.1'],
  },
  'a label names a wire from its middle': {
    files: root(part('P1', 10, 10), part('P2', 20, 10), wire(10, 10, 20, 10), label('SDA', 15, 10)),
    nets: ['SDA: P1.1 P2.1'],
  },
  'labels of one name join, and case matters': {
    files: root(part('P1', 10, 10), label('SDA', 10, 10), part('P2', 20, 10), label('SDA', 20, 10), part('P3', 30, 10), label('sda', 30, 10)),
    nets: ['SDA: P1.1 P2.1', 'sda: P3.1'],
  },
  'a power symbol and a global label name the same net': {
    files: root(part('P1', 10, 10), power('+3V3', 10, 10), part('P2', 20, 10), glabel('+3V3', 20, 10)),
    nets: ['+3V3: P1.1 P2.1'],
  },
  'a local label joins a global net of its name on the same sheet': {
    files: root(part('P1', 10, 10), label('VBAT', 10, 10), part('P2', 20, 10), power('VBAT', 20, 10)),
    nets: ['VBAT: P1.1 P2.1'],
  },
  'PWR_FLAG names nothing, so flagged rails stay apart': {
    files: root(part('P1', 10, 10), power('GND', 10, 10), flag(10, 10), part('P2', 20, 10), power('+5V', 20, 10), flag(20, 10)),
    nets: ['+5V: P2.1', 'GND: P1.1'],
  },
  'a hidden power input joins the rail of its name': {
    files: root(part('U1', 10, 10, { lib: 'T:HID' }), part('P2', 20, 10), power('VCC', 20, 10)),
    nets: ['VCC: P2.1 U1.1'],
  },
  'a repeated sheet is read once per instance, with its own references and nets': {
    files: {
      'root.kicad_sch': schematic([
        part('P1', 10, 10), wire(10, 10, 20, 10), sheet('left', 'sub.kicad_sch', S1, [['IN', 20, 10]]),
        part('P2', 10, 40), wire(10, 40, 20, 40), sheet('right', 'sub.kicad_sch', S2, [['IN', 20, 40]], '3'),
      ]),
      'sub.kicad_sch': schematic(
        [
          part('R1', 10, 10, { refs: { [`/${S1}`]: 'R1', [`/${S2}`]: 'R2' } }), hlabel('IN', 10, 10),
          part('C1', 20, 10, { refs: { [`/${S1}`]: 'C1', [`/${S2}`]: 'C2' } }), label('OUT', 20, 10),
        ],
        SUB,
      ),
    },
    nets: ['/left/IN: P1.1 R1.1', '/left/OUT: C1.1', '/right/IN: P2.1 R2.1', '/right/OUT: C2.1'],
  },
  'a vector bus reaches a sheet whose bus has another name, member by member': {
    files: {
      'root.kicad_sch': schematic([
        part('P1', 21, 11), label('D8', 21, 11), part('P2', 21, 13), label('D9', 21, 13),
        bus(20, 5, 20, 20), label('D[8..9]', 20, 6), entry(20, 10), entry(20, 12), bus(20, 20, 40, 20),
        sheet('sub', 'sub.kicad_sch', S1, [['Q[0..1]', 40, 20]]),
      ]),
      'sub.kicad_sch': schematic(
        [
          bus(10, 5, 10, 20), hlabel('Q[0..1]', 10, 5), entry(10, 10), entry(10, 12),
          part('R1', 11, 11, { refs: { [`/${S1}`]: 'R1' } }), label('Q0', 11, 11),
          part('R2', 11, 13, { refs: { [`/${S1}`]: 'R2' } }), label('Q1', 11, 13),
        ],
        SUB,
      ),
    },
    nets: ['D8: P1.1 R1.1', 'D9: P2.1 R2.1'],
  },
};

describe('readNetlist', () => {
  for (const [name, { files, nets }] of Object.entries(CASES)) {
    it(name, async () => {
      expect(flat(await read(files))).toEqual([...nets].sort());
    });
  }

  it('reads every bus notation', () => {
    const of = (s: string, aliases?: Map<string, string[]>): string[] | undefined => busMembers(s, aliases)?.map((m) => m.net);
    expect(of('D[3..1]')).toEqual(['D1', 'D2', 'D3']);
    expect(of('{SCL, SDA}')).toEqual(['SCL', 'SDA']);
    expect(of('USB{D+ D- A[0..1]}')).toEqual(['USB.D+', 'USB.D-', 'USB.A0', 'USB.A1']);
    expect(of('J1{I2C}', new Map([['I2C', ['SCL', 'SDA']]]))).toEqual(['J1.SCL', 'J1.SDA']);
    expect(of('I2C_{SYS}{SCL}')).toEqual(['I2C_{SYS}.SCL']);
    // overbars and subscripts are not groups
    for (const plain of ['~{RESET}', 'V_{ADJ}', 'SDA', 'D[0]']) expect(of(plain)).toBeUndefined();
  });

  it('refuses a file that is cut off, in conflict, not a schematic, or that contains itself', async () => {
    const whole = schematic([part('P1', 10, 10)]);
    await expect(read({ 'root.kicad_sch': whole.slice(0, -20) })).rejects.toThrow(/cut off or malformed/);
    await expect(read({ 'root.kicad_sch': `${whole}\n<<<<<<< HEAD\n` })).rejects.toThrow(/merge conflicts/);
    await expect(read({ 'root.kicad_sch': 'EESchema Schematic File Version 4' })).rejects.toThrow(/not a KiCad 6 or later schematic/);
    await expect(read(root(sheet('me', 'root.kicad_sch', S1, [])))).rejects.toThrow(/contains itself/);
  });
});

describe('pinAbsolute', () => {
  // KiCad turns a symbol, then mirrors it. Recorded from KiCad 10.0.9 with a
  // pin 2 right of and 1 above the anchor (schematic y grows downward).
  const expected: Array<['x' | 'y' | null, number, number, number]> = [
    [null, 0, 2, -1], [null, 90, -1, -2], [null, 180, -2, 1], [null, 270, 1, 2],
    ['x', 0, 2, 1], ['x', 90, -1, 2], ['x', 180, -2, -1], ['x', 270, 1, -2],
    ['y', 0, -2, -1], ['y', 90, 1, -2], ['y', 180, 2, 1], ['y', 270, -1, 2],
  ];
  it.each(expected)('mirror %s at %i degrees', (mirror, rot, x, y) => {
    const p = pinAbsolute({ x: 0, y: 0, rot }, mirror, { x: 2, y: 1 });
    expect([p.x + 0, p.y + 0]).toEqual([x, y]);
  });
});

/** KiCad's own netlist of the files, in the form `flat` gives, less the names it invents. */
async function kicadNets(files: Files): Promise<string[]> {
  const dir = await mkdtemp(path.join(tmpdir(), 'copperhead-netlist-'));
  try {
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text);
    const tree = parseSexp(await exportNetlist(path.join(dir, 'root.kicad_sch')))[0] as SexpNode[];
    return children(child(tree, 'nets')!, 'net')
      .flatMap((net) => {
        const name = atomAt(child(net, 'name'), 1)!;
        const invented = /^(Net|unconnected)-\(/.test(name);
        const pins = children(net, 'node').map((n) => `${atomAt(child(n, 'ref'), 1)}.${atomAt(child(n, 'pin'), 1)}`).sort();
        if (invented && pins.length < 2) return [];
        // KiCad writes a root sheet's own label as `/NAME`
        return [`${invented ? '-' : name.replace(/^\/(?=[^/]*$)/, '')}: ${pins.join(' ')}`];
      })
      .sort();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const kicadMajor = await kicadCliVersion().then((v) => Number.parseInt(v, 10), () => 0);

describe.skipIf(kicadMajor < 10)('against KiCad itself', () => {
  for (const [name, { files }] of Object.entries(CASES)) {
    it(name, async () => {
      expect(flat(await read(files))).toEqual(await kicadNets(files));
    });
  }
  it('every orientation of a part', async () => {
    const files = root(
      ...([null, 'x', 'y'] as const).flatMap((mirror, row) =>
        [0, 90, 180, 270].flatMap((rot, col) => {
          const [x, y] = [20 + col * 10, 20 + row * 10];
          const marks = [[2, -1], [2, 1], [-2, -1], [-2, 1], [1, -2], [1, 2], [-1, -2], [-1, 2]];
          return [
            part(`U${row * 4 + col + 1}`, x, y, { lib: 'T:L', rot, ...(mirror && { mirror }) }),
            ...marks.map(([dx, dy], i) => label(`M${row}_${col}_${i}`, x + dx!, y + dy!)),
          ];
        }),
      ),
    );
    const mine = flat(await read(files));
    expect(mine).toHaveLength(24);
    expect(mine).toEqual(await kicadNets(files));
  });
});
