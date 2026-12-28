import path from 'node:path';
import { atomAt, child, children, isList, parseSexp, pinAbsolute, property, type SexpNode } from './sexp.js';

/**
 * A hierarchical netlist read straight from .kicad_sch text: which pins are on
 * which net, across sheets, repeated sheets, and buses. No subprocess, and the
 * caller supplies the reader, so a schematic at a git revision reads the same
 * way as one on disk.
 *
 * Connection rules follow KiCad's own netlister (`kicad-cli sch export
 * netlist`), which test/netlist.test.ts compares against: pins and wires meet
 * only at end points or a junction dot, while a label takes effect anywhere
 * along a wire. Unlike
 * `pinNets` in sexp.ts, which works sheet by sheet for docs scaffolding, this
 * is what a reader can trust to say whether two nets are joined.
 */

/** Reads a sheet file, named as a `/`-separated path. */
export type SheetReader = (file: string) => Promise<string>;

export class SchematicReadError extends Error {}

export interface NetlistPart {
  /** What gathers a part's units: its reference, or for an unannotated part its own id. */
  key: string;
  /** Identity of each placed unit: the sheet instance's path and the symbol's uuid. */
  ids: string[];
  ref: string;
  libId: string;
  /** Every property but the reference, plus the `dnp`, `in_bom`, `on_board` flags. */
  fields: Record<string, string>;
}

export interface NetlistPin {
  /** The part's `key`. */
  part: string;
  ref: string;
  number: string;
  /** The pin's name, or '' where the symbol gives none. */
  name: string;
}

export interface NetlistNet {
  /** The name people know the net by; null when nothing names it. */
  name: string | null;
  /** Scoped names, best first: `G:GND`, or `L:<sheet instance>:SDA`. */
  keys: string[];
  pins: NetlistPin[];
}

export interface Netlist {
  parts: NetlistPart[];
  /** Named nets, and unnamed ones of two or more pins; a lone unnamed pin is unconnected. */
  nets: NetlistNet[];
}

class UnionFind {
  private readonly parent = new Map<string, string>();
  find(k: string): string {
    let root = k;
    for (let p = this.parent.get(root); p !== undefined && p !== root; p = this.parent.get(root)) root = p;
    this.parent.set(root, root);
    for (let at = k; at !== root; ) {
      const next = this.parent.get(at) ?? root;
      this.parent.set(at, root);
      at = next;
    }
    return root;
  }
  union(a: string, b: string): void {
    this.parent.set(this.find(a), this.find(b));
  }
}

interface Point {
  x: number;
  y: number;
}
interface Segment {
  a: Point;
  b: Point;
}

const LABEL_KINDS = ['label', 'global_label', 'hierarchical_label'] as const;
const EPS = 1e-4;

function pointOf(node: SexpNode[] | undefined): Point {
  return { x: parseFloat(atomAt(node, 1) ?? '0'), y: parseFloat(atomAt(node, 2) ?? '0') };
}

const at = (p: Point): string => `${Math.round(p.x * 1e4)},${Math.round(p.y * 1e4)}`;

function onSegment(p: Point, { a, b }: Segment): boolean {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy);
  if (length < EPS) return Math.hypot(p.x - a.x, p.y - a.y) < EPS;
  if (Math.abs(dx * (p.y - a.y) - dy * (p.x - a.x)) / length > EPS) return false;
  const along = (dx * (p.x - a.x) + dy * (p.y - a.y)) / length;
  return along > -EPS && along < length + EPS;
}

function segmentsOf(root: SexpNode[], kind: 'wire' | 'bus'): Segment[] {
  const out: Segment[] = [];
  for (const line of children(root, kind)) {
    const pts = children(child(line, 'pts') ?? [], 'xy').map(pointOf);
    for (let i = 1; i < pts.length; i++) out.push({ a: pts[i - 1]!, b: pts[i]! });
  }
  return out;
}

/** The parser forgives a missing `)`, so a cut-off file would read as one with its tail deleted. */
function assertWhole(text: string, file: string): void {
  if (/^(<{7}|>{7}) /m.test(text)) throw new SchematicReadError(`${file}: has unresolved merge conflicts`);
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '\\') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '(') depth++;
    else if (c === ')' && --depth < 0) break;
  }
  if (depth !== 0 || quoted) throw new SchematicReadError(`${file}: is cut off or malformed (unbalanced parentheses)`);
}

/** A bus group, `PREFIX{A B}`. Braces after `~`, `_` or `^` mark an overbar,
 * subscript or superscript instead, and a prefix may hold those. */
const BUS_GROUP = /^((?:[~_^]\{[^{}]*\}|[^\s{}])*?)(?<![~_^])\{(.*)\}$/;
const BUS_VECTOR = /^([^\s[\]]*)\[(\d+)\.\.(\d+)\]([^\s[\]]*)$/;

const ESCAPES: Record<string, string> = {
  slash: '/',
  backslash: '\\',
  space: ' ',
  lt: '<',
  gt: '>',
  colon: ':',
  dblquote: '"',
};

/** KiCad stores a few characters of a net name as `{slash}` and the like. */
const unescapeName = (s: string): string => s.replace(/\{(\w+)\}/g, (all, key: string) => ESCAPES[key] ?? all);

interface BusMember {
  /** The net name the member has on its sheet. */
  net: string;
  /** What it is called inside its group, which pairs it with another group's member. */
  within: string;
}

/** The nets a bus label carries, in order; null when the text does not name a bus. */
export function busMembers(text: string, aliases: ReadonlyMap<string, string[]> = new Map()): BusMember[] | null {
  const group = BUS_GROUP.exec(text);
  if (group) {
    const prefix = group[1] ? `${group[1]}.` : '';
    const items = group[2]!.split(/[\s,]+/).filter(Boolean);
    return items
      .flatMap((item) => aliases.get(item) ?? [item])
      .flatMap((item) => busMembers(item)?.map((m) => m.net) ?? [item])
      .map((name) => ({ net: prefix + name, within: name }));
  }
  const vector = BUS_VECTOR.exec(text);
  if (!vector) return null;
  const [low, high] = [Number(vector[2]), Number(vector[3])].sort((a, b) => a - b) as [number, number];
  // A bus is at most a few hundred wide; a typo should not allocate millions.
  if (high - low > 4096) return null;
  return Array.from({ length: high - low + 1 }, (_, i) => {
    const name = `${vector[1]}${low + i}${vector[4]}`;
    return { net: name, within: name };
  });
}

interface LibPin {
  number: string;
  name: string;
  x: number;
  y: number;
  unit: number;
  style: number;
  powerInput: boolean;
  hidden: boolean;
}

interface LibSymbol {
  pins: LibPin[];
  power: 'global' | 'local' | null;
}

function libSymbols(root: SexpNode[]): Map<string, LibSymbol> {
  const out = new Map<string, LibSymbol>();
  for (const sym of children(child(root, 'lib_symbols') ?? [], 'symbol')) {
    const pins: LibPin[] = [];
    for (const body of [sym, ...children(sym, 'symbol')]) {
      const m = body === sym ? null : /_(\d+)_(\d+)$/.exec(atomAt(body, 1) ?? '');
      for (const pin of children(body, 'pin')) {
        const number = atomAt(child(pin, 'number'), 1);
        if (number === undefined) continue;
        const name = atomAt(child(pin, 'name'), 1) ?? '';
        const hide = child(pin, 'hide');
        const hidden = pin.includes('hide') || (hide !== undefined && atomAt(hide, 1) !== 'no');
        pins.push({
          number,
          name: name === '~' ? '' : unescapeName(name),
          ...pointOf(child(pin, 'at')),
          unit: Number(m?.[1] ?? 0),
          style: Number(m?.[2] ?? 0),
          powerInput: pin[1] === 'power_in',
          hidden,
        });
      }
    }
    const power = child(sym, 'power');
    out.set(atomAt(sym, 1) ?? '', {
      pins,
      power: !power || atomAt(power, 1) === 'no' ? null : atomAt(power, 1) === 'local' ? 'local' : 'global',
    });
  }
  return out;
}

interface SheetFile {
  root: SexpNode[];
  lib: Map<string, LibSymbol>;
}

/** The reference and unit a symbol has in one instance of its sheet. */
function instanceOf(sym: SexpNode[], rootUuid: string, sheetPath: string, legacy: SexpNode[]): { ref: string; unit: number } {
  const paths = children(child(sym, 'instances') ?? [], 'project').flatMap((p) => children(p, 'path'));
  const below = (p: string): string => p.replace(/^\/[^/]*/, '');
  const hit =
    paths.find((p) => atomAt(p, 1) === `/${rootUuid}${sheetPath}`) ??
    paths.find((p) => below(atomAt(p, 1) ?? '') === sheetPath) ??
    // KiCad 6 kept every instance in the root sheet
    legacy.filter(isList).find((p) => atomAt(p, 1) === `${sheetPath}/${atomAt(child(sym, 'uuid'), 1)}`);
  return {
    ref: atomAt(child(hit ?? [], 'reference'), 1) ?? property(sym, 'Reference') ?? '?',
    unit: Number(atomAt(child(hit ?? [], 'unit'), 1) ?? atomAt(child(sym, 'unit'), 1) ?? 1) || 1,
  };
}

function fieldsOf(sym: SexpNode[]): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const p of children(sym, 'property')) {
    const name = atomAt(p, 1) ?? '';
    const value = atomAt(p, 2) ?? '';
    // KiCad writes an empty field as "" or "~" depending on its version
    if (name !== 'Reference' && !name.startsWith('ki_') && value !== '' && value !== '~') fields[name] = value;
  }
  for (const [flag, usual] of [['dnp', 'no'], ['in_bom', 'yes'], ['on_board', 'yes']] as const) {
    fields[flag] = atomAt(child(sym, flag), 1) ?? usual;
  }
  return fields;
}

/** Names compared as people read them: R2 before R10. */
export function compareNames(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true, sensitivity: 'variant' }) || (a < b ? -1 : a > b ? 1 : 0);
}

export async function readNetlist(rootFile: string, read: SheetReader): Promise<Netlist> {
  const files = new Map<string, SheetFile>();
  const load = async (file: string): Promise<SheetFile> => {
    const known = files.get(file);
    if (known) return known;
    const text = await read(file);
    if (!/^\s*\(kicad_sch\b/.test(text)) throw new SchematicReadError(`${file}: not a KiCad 6 or later schematic`);
    assertWhole(text, file);
    const root = parseSexp(text)[0] as SexpNode[];
    const sheet = { root, lib: libSymbols(root) };
    files.set(file, sheet);
    return sheet;
  };

  const uf = new UnionFind();
  const names = new Map<string, string>(); // scoped key -> the name shown
  const pins: Array<{ node: string; pin: NetlistPin }> = [];
  const parts = new Map<string, NetlistPart>();
  const globalNet = (name: string): string => {
    names.set(`G:${name}`, name);
    return `G:${name}`;
  };

  const rootSheet = await load(rootFile);
  const rootUuid = atomAt(child(rootSheet.root, 'uuid'), 1) ?? '';
  const legacy = child(rootSheet.root, 'symbol_instances') ?? [];

  // Any sheet may define a bus alias for them all, so read every sheet first.
  const aliases = new Map<string, string[]>();
  const subFileOf = (file: string, sheet: SexpNode[]): string | null => {
    const sub = (property(sheet, 'Sheetfile') ?? property(sheet, 'Sheet file'))?.replace(/\\/g, '/');
    if (!sub) return null;
    return path.posix.isAbsolute(sub) ? sub : path.posix.join(path.posix.dirname(file), sub);
  };
  const loadAll = async (file: string, above: string[]): Promise<void> => {
    if (above.includes(file)) throw new SchematicReadError(`${file}: the sheet contains itself`);
    const seen = files.has(file) && file !== rootFile;
    const { root } = await load(file);
    if (seen) return;
    for (const alias of children(root, 'bus_alias')) {
      const members = (child(alias, 'members') ?? []).slice(1).filter((m) => typeof m === 'string');
      aliases.set(atomAt(alias, 1) ?? '', members);
    }
    for (const sheet of children(root, 'sheet')) {
      const sub = subFileOf(file, sheet);
      if (sub) await loadAll(sub, [...above, file]);
    }
  };
  await loadAll(rootFile, []);

  /** `id` is the instance's uuid path below the root; `shown` its path in sheet names. */
  const visit = (file: string, id: string, shown: string): void => {
    const { root, lib } = files.get(file)!;
    // Before KiCad 8 a power symbol's net was its pin's name, not its value.
    const powerNamedByPin = Number(atomAt(child(root, 'version'), 1) ?? 0) < 20230221;
    // A hierarchical label is the same net as a local label of its name, and
    // the sheet pin above it reaches it under that name too.
    const localNet = (name: string, sheet = id, sheetShown = shown): string => {
      const key = `L:${sheet}:${name}`;
      names.set(key, sheetShown ? `${sheetShown}/${name}` : name);
      return key;
    };
    const wireAt = (p: Point): string => `W:${id}:${at(p)}`;
    const busAt = (p: Point): string => `B:${id}:${at(p)}`;

    const wires = segmentsOf(root, 'wire');
    const buses = segmentsOf(root, 'bus');
    for (const w of wires) uf.union(wireAt(w.a), wireAt(w.b));
    for (const b of buses) uf.union(busAt(b.a), busAt(b.b));
    for (const junction of children(root, 'junction')) {
      const p = pointOf(child(junction, 'at'));
      for (const w of wires) if (onSegment(p, w)) uf.union(wireAt(p), wireAt(w.a));
      for (const b of buses) if (onSegment(p, b)) uf.union(busAt(p), busAt(b.a));
    }

    // What names each bus on this sheet: its labels, and the sheet pins on it.
    const busNames: Array<{ node: string; members: Array<{ key: string; net: string; within: string }>; group: boolean; sheetPin: boolean }> = [];
    const wireNames: Array<{ node: string; text: string }> = [];
    const name = (raw: string, p: Point, keyOf: (net: string) => string, sheetPin = false): void => {
      const text = unescapeName(raw);
      const members = busMembers(text, aliases);
      if (members) {
        for (const b of buses) if (onSegment(p, b)) uf.union(busAt(p), busAt(b.a));
        const keyed = members.map((m) => ({ key: keyOf(m.net), ...m }));
        busNames.push({ node: busAt(p), members: keyed, group: BUS_GROUP.test(text), sheetPin });
        return;
      }
      for (const w of wires) if (onSegment(p, w)) uf.union(wireAt(p), wireAt(w.a));
      uf.union(wireAt(p), keyOf(text));
      if (!sheetPin) wireNames.push({ node: wireAt(p), text });
    };

    const locals = new Set<string>();
    const globals = new Set<string>();
    for (const kind of LABEL_KINDS) {
      for (const label of children(root, kind)) {
        const text = atomAt(label, 1);
        if (!text) continue;
        name(text, pointOf(child(label, 'at')), (net) => {
          (kind === 'global_label' ? globals : locals).add(net);
          return kind === 'global_label' ? globalNet(net) : localNet(net);
        });
      }
    }

    for (const sym of children(root, 'symbol')) {
      const libId = atomAt(child(sym, 'lib_id'), 1);
      if (!libId) continue;
      const def = lib.get(atomAt(child(sym, 'lib_name'), 1) ?? libId) ?? { pins: [], power: null };
      const { ref, unit } = instanceOf(sym, rootUuid, id, legacy);
      const style = Number(atomAt(child(sym, 'body_style'), 1) ?? atomAt(child(sym, 'convert'), 1) ?? 1);
      const symAt = child(sym, 'at');
      const place = { ...pointOf(symAt), rot: parseFloat(atomAt(symAt, 3) ?? '0') };
      const mirrorAtom = atomAt(child(sym, 'mirror'), 1);
      const mirror = mirrorAtom === 'x' || mirrorAtom === 'y' ? mirrorAtom : null;
      const placed = def.pins
        .filter((p) => (p.unit === 0 || p.unit === unit) && (p.style === 0 || p.style === style))
        .map((p) => ({ ...p, node: wireAt(pinAbsolute(place, mirror, p)) }));

      if (def.power) {
        const value = unescapeName(property(sym, 'Value') ?? '');
        // PWR_FLAG is a power symbol too, but its output pin names no net.
        for (const p of placed) {
          if (!p.powerInput) continue;
          const net = (powerNamedByPin && p.name) || value;
          if (def.power === 'local') uf.union(p.node, localNet(net));
          else {
            globals.add(net);
            uf.union(p.node, globalNet(net));
          }
        }
        continue;
      }
      // A hidden power input joins the global net of its name without a wire.
      for (const p of placed) {
        if (!p.powerInput || !p.hidden || !p.name) continue;
        globals.add(p.name);
        uf.union(p.node, globalNet(p.name));
      }
      if (ref.startsWith('#')) continue; // flags and graphics, never parts
      const fields = fieldsOf(sym);
      const uid = `${id}/${atomAt(child(sym, 'uuid'), 1) ?? ''}`;
      // An unannotated part has no reference of its own to gather units under.
      const partKey = ref.endsWith('?') ? uid : ref;
      const part = parts.get(partKey);
      if (part) {
        part.ids.push(uid);
        part.fields = { ...fields, ...part.fields };
      } else parts.set(partKey, { key: partKey, ids: [uid], ref, libId, fields });
      for (const p of placed) pins.push({ node: p.node, pin: { part: partKey, ref, number: p.number, name: p.name } });
    }

    for (const sheet of children(root, 'sheet')) {
      const subFile = subFileOf(file, sheet);
      if (!subFile) continue;
      const childId = `${id}/${atomAt(child(sheet, 'uuid'), 1) ?? ''}`;
      const childShown = `${shown}/${property(sheet, 'Sheetname') ?? property(sheet, 'Sheet name') ?? 'sheet'}`;
      for (const pin of children(sheet, 'pin')) {
        name(atomAt(pin, 1) ?? '', pointOf(child(pin, 'at')), (net) => localNet(net, childId, childShown), true);
      }
      visit(subFile, childId, childShown);
    }

    // KiCad joins a local and a global net of one name on one sheet.
    for (const net of globals) if (locals.has(net)) uf.union(globalNet(net), localNet(net));

    // A wire leaving a bus through an entry is the bus's member of that name.
    // The bus's labels say what its members are called on this sheet; a sheet
    // pin, which may call them something else, says so only where none does.
    for (const entry of children(root, 'bus_entry')) {
      const start = pointOf(child(entry, 'at'));
      const size = pointOf(child(entry, 'size'));
      const end = { x: start.x + size.x, y: start.y + size.y };
      for (const [busEnd, wireEnd] of [[start, end], [end, start]] as const) {
        const bus = buses.find((b) => onSegment(busEnd, b));
        if (!bus) continue;
        const texts = wireNames.filter((n) => uf.find(n.node) === uf.find(wireAt(wireEnd))).map((n) => n.text);
        const naming = busNames.filter((b) => uf.find(b.node) === uf.find(busAt(bus.a)));
        const labels = naming.filter((b) => !b.sheetPin);
        for (const b of labels.length ? labels : naming) {
          for (const m of b.members) if (texts.includes(m.net)) uf.union(m.key, wireAt(wireEnd));
        }
      }
    }

    // Everything naming one bus carries the same nets: groups pair their
    // members by name, vectors by position.
    const byBus = new Map<string, typeof busNames>();
    for (const b of busNames) byBus.set(uf.find(b.node), [...(byBus.get(uf.find(b.node)) ?? []), b]);
    for (const [first, ...rest] of byBus.values()) {
      for (const other of rest) {
        first!.members.forEach((m, i) => {
          const peer = first!.group && other.group ? other.members.find((o) => o.within === m.within) : other.members[i];
          if (peer) uf.union(m.key, peer.key);
        });
      }
    }
  };
  visit(rootFile, '', '');

  const groups = new Map<string, { keys: string[]; pins: Map<string, NetlistPin> }>();
  const groupOf = (node: string): { keys: string[]; pins: Map<string, NetlistPin> } => {
    const root = uf.find(node);
    if (!groups.has(root)) groups.set(root, { keys: [], pins: new Map() });
    return groups.get(root)!;
  };
  for (const key of names.keys()) groupOf(key).keys.push(key);
  for (const { node, pin } of pins) groupOf(node).pins.set(`${pin.part}.${pin.number}`, pin);

  // As KiCad picks a net's name: a global one first, then the one nearest the root sheet.
  const depth = (key: string): number => (key.startsWith('G:') ? -1 : key.slice(2, key.indexOf(':', 2)).split('/').length);
  const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const nets: NetlistNet[] = [];
  for (const group of groups.values()) {
    // A name with no pins is an unused bus member or a stray label.
    if (group.pins.size === 0 || (group.keys.length === 0 && group.pins.size < 2)) continue;
    const keys = group.keys.sort((a, b) => depth(a) - depth(b) || order(names.get(a)!, names.get(b)!) || order(a, b));
    nets.push({
      name: keys.length ? names.get(keys[0]!)! : null,
      keys,
      pins: [...group.pins.values()].sort((a, b) => compareNames(a.ref, b.ref) || compareNames(a.number, b.number)),
    });
  }
  return { parts: [...parts.values()].sort((a, b) => compareNames(a.ref, b.ref)), nets };
}
