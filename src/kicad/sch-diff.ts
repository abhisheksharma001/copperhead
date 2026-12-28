import { compareNames, type Netlist, type NetlistNet, type NetlistPart, type NetlistPin } from './netlist.js';

/**
 * The electrical difference between two schematics: which parts and which
 * connections changed. Moving, rerouting, or restyling a sheet changes neither,
 * so it does not show up here.
 *
 * Parts are matched by their KiCad identifier, then by reference, so a
 * renumbered part is one row and its nets are untouched. Nets are matched by
 * name, then by the pins they share, so a renamed net is one row too.
 */

export interface FieldChange {
  field: string;
  /** null where that side has no such field. */
  before: string | null;
  after: string | null;
}

export interface PartChange {
  change: 'added' | 'removed' | 'changed';
  /** The reference after the change, or before it for a removed part. */
  ref: string;
  /** The earlier reference of a renumbered part. */
  was?: string;
  symbol: string;
  value: string;
  footprint: string;
  /** Changed fields; `Symbol` is the library symbol. Empty for an added or removed part. */
  fields: FieldChange[];
}

export type NetChangeKind = 'merged' | 'split' | 'added' | 'removed' | 'changed';

export interface NetChange {
  change: NetChangeKind;
  /** Net names on each side; an unnamed net is written by its pins. More than one where nets merged or split. */
  before: string[];
  after: string[];
  /** Pins joined to, and taken off, the net, as `U1.14 (GPIO14)`. */
  pinsAdded: string[];
  pinsRemoved: string[];
}

export interface SchematicDiff {
  parts: PartChange[];
  nets: NetChange[];
}

/** A net with its pins keyed by part identity, comparable across the two sides. */
interface Net {
  name: string | null;
  /** Scoped names; the first is the one the net goes by. */
  keys: Set<string>;
  pins: Map<string, NetlistPin>;
  /** How many of its pins belong to parts that are on both sides. */
  shared: number;
}

const FLAGS = new Set(['dnp', 'in_bom', 'on_board']);
const MAX_UNNAMED_PINS = 3;

/** Pairs the parts of two sides: by a shared unit identifier, then by reference. */
function pairParts(before: NetlistPart[], after: NetlistPart[]): Map<NetlistPart, NetlistPart> {
  const pairs = new Map<NetlistPart, NetlistPart>();
  const taken = new Set<NetlistPart>();
  const pair = (b: NetlistPart, a: NetlistPart | undefined): void => {
    if (!a || pairs.has(b) || taken.has(a)) return;
    pairs.set(b, a);
    taken.add(a);
  };
  const byId = new Map(after.flatMap((a) => a.ids.map((id) => [id, a] as const)));
  const byKey = new Map(after.map((a) => [a.key, a]));
  // A part that kept both is certain. Settle those before the ones that kept only one.
  for (const b of before) {
    const a = byKey.get(b.key);
    if (a && b.ids.some((id) => a.ids.includes(id))) pair(b, a);
  }
  for (const b of before) for (const id of b.ids) pair(b, byId.get(id));
  for (const b of before) pair(b, byKey.get(b.key));
  return pairs;
}

function changedFields(b: NetlistPart, a: NetlistPart): FieldChange[] {
  const out: FieldChange[] = [];
  if (b.libId !== a.libId) out.push({ field: 'Symbol', before: b.libId, after: a.libId });
  const names = [...new Set([...Object.keys(b.fields), ...Object.keys(a.fields)])];
  const rank = (f: string): number => (f === 'Value' ? 0 : f === 'Footprint' ? 1 : FLAGS.has(f) ? 3 : 2);
  names.sort((x, y) => rank(x) - rank(y) || compareNames(x, y));
  for (const field of names) {
    const [was, now] = [b.fields[field] ?? null, a.fields[field] ?? null];
    if (was !== now) out.push({ field, before: was, after: now });
  }
  return out;
}

const pinLabel = (p: NetlistPin): string =>
  `${p.ref}.${p.number}${p.name && p.name !== p.number ? ` (${p.name})` : ''}`;

const comparePins = (a: NetlistPin, b: NetlistPin): number =>
  compareNames(a.ref, b.ref) || compareNames(a.number, b.number);

function nameOf(net: Net): string {
  if (net.name !== null) return net.name;
  const pins = [...net.pins.values()].sort(comparePins).map((p) => `${p.ref}.${p.number}`);
  const more = pins.length - MAX_UNNAMED_PINS;
  return `unnamed(${pins.slice(0, MAX_UNNAMED_PINS).join(', ')}${more > 0 ? `, +${more} more` : ''})`;
}

const minus = (a: Map<string, NetlistPin>, b: Map<string, NetlistPin>): string[] =>
  [...a].filter(([k]) => !b.has(k)).map(([, p]) => p).sort(comparePins).map(pinLabel);

const sharesName = (x: Net, y: Net): boolean => [...x.keys].some((k) => y.keys.has(k));

/**
 * Whether the name a net goes by changed. Scoped names are compared, not shown
 * ones: renaming a sheet changes the shown name of every net in it, but no label.
 */
function isRenamed(b: Net, a: Net): boolean {
  if (b.name === a.name) return false;
  const [was] = b.keys;
  const [now] = a.keys;
  return was === undefined || now === undefined || !a.keys.has(was) || !b.keys.has(now);
}

/** The pins two nets share, counted for every pair that shares any. */
function overlaps(from: Net[], to: Net[]): Map<Net, Map<Net, number>> {
  const netOfPin = new Map(to.flatMap((n) => [...n.pins.keys()].map((k) => [k, n] as const)));
  const out = new Map<Net, Map<Net, number>>();
  for (const net of from) {
    const counts = new Map<Net, number>();
    for (const k of net.pins.keys()) {
      const other = netOfPin.get(k);
      if (other) counts.set(other, (counts.get(other) ?? 0) + 1);
    }
    out.set(net, counts);
  }
  return out;
}

/**
 * Nets of `from` that became one net of `to`. A net joined another when most
 * of its surviving pins are there and nothing on the other side still goes by
 * its name; a single pin counts only if the name came with it, since moving
 * one pin to another net is an ordinary rewire. Run backwards, it finds splits.
 */
function joined(from: Net[], to: Net[]): Map<Net, Net[]> {
  const out = new Map<Net, Net[]>();
  for (const [net, counts] of overlaps(from, to)) {
    for (const [target, count] of counts) {
      if (count * 2 <= net.shared) continue;
      if (count < 2 && !sharesName(net, target)) continue;
      if (to.some((other) => other !== target && sharesName(net, other))) continue;
      out.set(target, [...(out.get(target) ?? []), net]);
    }
  }
  for (const [target, nets] of out) if (nets.length < 2) out.delete(target);
  return out;
}

const union = (nets: Net[]): Map<string, NetlistPin> => new Map(nets.flatMap((n) => [...n.pins]));

function diffNets(before: Net[], after: Net[]): NetChange[] {
  const rows: NetChange[] = [];
  const doneBefore = new Set<Net>();
  const doneAfter = new Set<Net>();
  const row = (change: NetChangeKind, b: Net[], a: Net[]): void => {
    for (const n of b) doneBefore.add(n);
    for (const n of a) doneAfter.add(n);
    const [was, now] = [union(b), union(a)];
    const change_: NetChange = {
      change,
      before: b.map(nameOf).sort(compareNames),
      after: a.map(nameOf).sort(compareNames),
      pinsAdded: minus(now, was),
      pinsRemoved: minus(was, now),
    };
    const renamed = change === 'changed' && isRenamed(b[0]!, a[0]!);
    const same = change === 'changed' && !renamed && !change_.pinsAdded.length && !change_.pinsRemoved.length;
    if (change === 'changed' && !renamed) change_.before = change_.after;
    if (!same) rows.push(change_);
  };

  for (const [target, nets] of joined(before, after)) row('merged', nets, [target]);
  const openBefore = (): Net[] => before.filter((n) => !doneBefore.has(n));
  const openAfter = (): Net[] => after.filter((n) => !doneAfter.has(n));
  for (const [source, nets] of joined(openAfter(), openBefore())) row('split', [source], nets);

  const byKey = new Map(openAfter().flatMap((n) => [...n.keys].map((k) => [k, n] as const)));
  for (const b of openBefore()) {
    const a = [...b.keys].map((k) => byKey.get(k)).find((n) => n && !doneAfter.has(n));
    if (a) row('changed', [b], [a]);
  }
  const candidates = [...overlaps(openBefore(), openAfter())]
    .flatMap(([b, counts]) => [...counts].map(([a, count]) => ({ b, a, count })))
    .filter(({ b, a, count }) => count * 2 >= Math.max(b.shared, a.shared))
    .sort((x, y) => y.count - x.count || compareNames(nameOf(x.b), nameOf(y.b)) || compareNames(nameOf(x.a), nameOf(y.a)));
  for (const { b, a } of candidates) if (!doneBefore.has(b) && !doneAfter.has(a)) row('changed', [b], [a]);
  for (const b of openBefore()) row('removed', [b], []);
  for (const a of openAfter()) row('added', [], [a]);

  const rank: NetChangeKind[] = ['merged', 'split', 'added', 'removed', 'changed'];
  const nameFor = (r: NetChange): string => (r.after[0] ?? r.before[0])!;
  return rows.sort((x, y) => rank.indexOf(x.change) - rank.indexOf(y.change) || compareNames(nameFor(x), nameFor(y)));
}

export function diffSchematics(before: Netlist, after: Netlist): SchematicDiff {
  const pairs = pairParts(before.parts, after.parts);
  const paired = new Set(pairs.values());

  const parts: PartChange[] = [];
  const describe = (p: NetlistPart): Pick<PartChange, 'ref' | 'symbol' | 'value' | 'footprint'> => ({
    ref: p.ref,
    symbol: p.libId,
    value: p.fields.Value ?? '',
    footprint: p.fields.Footprint ?? '',
  });
  for (const b of before.parts) {
    const a = pairs.get(b);
    if (!a) {
      parts.push({ change: 'removed', ...describe(b), fields: [] });
      continue;
    }
    const fields = changedFields(b, a);
    if (fields.length || a.ref !== b.ref) {
      parts.push({ change: 'changed', ...describe(a), ...(a.ref !== b.ref && { was: b.ref }), fields });
    }
  }
  for (const a of after.parts) if (!paired.has(a)) parts.push({ change: 'added', ...describe(a), fields: [] });
  const order = ['added', 'removed', 'changed'];
  parts.sort((x, y) => order.indexOf(x.change) - order.indexOf(y.change) || compareNames(x.ref, y.ref));

  // Key each pin by the part it is on, whatever that part is called on its side.
  const identity = new Map<string, string>();
  const survivors = new Set<string>();
  let n = 0;
  for (const [b, a] of pairs) {
    const id = `#${n++}`;
    identity.set(`b:${b.key}`, id).set(`a:${a.key}`, id);
    survivors.add(id);
  }
  const netsOf = (side: 'a' | 'b', nets: NetlistNet[]): Net[] =>
    nets.map((net) => {
      const own = (p: NetlistPin): string => identity.get(`${side}:${p.part}`) ?? `${side}:${p.part}`;
      return {
        name: net.name,
        keys: new Set(net.keys),
        pins: new Map(net.pins.map((p) => [`${own(p)}.${p.number}`, p])),
        shared: net.pins.filter((p) => survivors.has(own(p))).length,
      };
    });
  return { parts, nets: diffNets(netsOf('b', before.nets), netsOf('a', after.nets)) };
}

const MARK: Record<PartChange['change'] | NetChangeKind, string> = {
  merged: '!',
  split: '!',
  added: '+',
  removed: '-',
  changed: '~',
};

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;

function describePart(p: PartChange): string {
  if (p.change !== 'changed') return [p.value, p.symbol, p.footprint].filter(Boolean).join('  ');
  const fields = p.fields.map((f) => `${f.field.toLowerCase()} ${f.before ?? '(none)'} -> ${f.after ?? '(none)'}`);
  return [...(p.was ? [`renumbered from ${p.was}`] : []), ...fields].join('; ');
}

function describeNet(n: NetChange): { name: string; detail: string } {
  const pins = [...n.pinsAdded.map((p) => `+${p}`), ...n.pinsRemoved.map((p) => `-${p}`)].join('  ');
  const say = (what: string): string => (pins ? `${what}  ${pins}` : what);
  switch (n.change) {
    case 'merged':
      return { name: n.after[0]!, detail: say(`MERGED ${n.before.join(' and ')} are now one net`) };
    case 'split':
      return { name: n.before[0]!, detail: say(`SPLIT into ${n.after.join(' and ')}`) };
    case 'changed': {
      const renamed = n.before[0] !== n.after[0];
      return { name: n.after[0]!, detail: renamed ? say(`renamed from ${n.before[0]}`) : pins };
    }
    default:
      return { name: (n.after[0] ?? n.before[0])!, detail: pins };
  }
}

/**
 * One line per change; merged and split nets first, since those are the shorts
 * and the opens. `limits` caps the rows of each section and the length of a
 * row's detail, and says what it left out.
 */
export function renderSchematicDiff(diff: SchematicDiff, title: string, limits?: { rows: number; width: number }): string {
  const { parts, nets } = diff;
  if (!parts.length && !nets.length) return `${title}: no electrical change\n`;
  const lines = [`${title}: ${plural(parts.length, 'part')} and ${plural(nets.length, 'net')} changed`];
  const section = (heading: string, rows: Array<{ mark: string; name: string; detail: string }>): void => {
    if (!rows.length) return;
    const shown = rows.slice(0, limits?.rows ?? rows.length);
    const width = Math.min(24, Math.max(...shown.map((r) => r.name.length)));
    const cut = (s: string): string => (limits && s.length > limits.width ? `${s.slice(0, limits.width)}...` : s);
    lines.push('', heading, ...shown.map((r) => `  ${r.mark} ${r.name.padEnd(width)}  ${cut(r.detail)}`.replace(/\s*[\r\n]+\s*/g, ' ').trimEnd()));
    if (shown.length < rows.length) lines.push(`  ... and ${rows.length - shown.length} more`);
  };
  section('Parts', parts.map((p) => ({ mark: MARK[p.change], name: p.ref, detail: describePart(p) })));
  section('Nets', nets.map((n) => ({ mark: MARK[n.change], ...describeNet(n) })));
  return `${lines.join('\n')}\n`;
}
