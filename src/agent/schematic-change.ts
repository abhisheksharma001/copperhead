import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { readNetlist, SchematicReadError, type Netlist, type SheetReader } from '../kicad/netlist.js';
import { diffSchematics, renderSchematicDiff } from '../kicad/sch-diff.js';
import { fileAtCommit } from '../util/git.js';

/**
 * What a run did to the schematic electrically, for its summary.md. It only
 * reports: nothing here may throw into the loop or change how a run ends.
 */

/** The schematic at one moment. A schematic that does not exist is empty, not an error. */
export interface SchematicState {
  file: string | null;
  exists: boolean;
  /** The text of each sheet read, by repo-relative path. */
  sheets: Map<string, string>;
  /** Null when it could not be read; `error` then says why. */
  netlist: Netlist | null;
  error?: string;
}

const EMPTY: Netlist = { parts: [], nets: [] };
/** A summary is read by a person; `copperhead sch diff` has no limits. */
const LIMITS = { rows: 40, width: 240 };

const isSchematic = (f: string): boolean => f.endsWith('.kicad_sch');

async function readState(file: string | null, read: (sheet: string) => Promise<string | null>): Promise<SchematicState> {
  const sheets = new Map<string, string>();
  const state = { file, exists: false, sheets };
  if (!file) return { ...state, netlist: EMPTY };
  const root = path.posix.normalize(file.replace(/\\/g, '/'));
  try {
    const top = await read(root);
    if (top === null) return { ...state, netlist: EMPTY };
    state.exists = true;
    const sheet: SheetReader = async (f) => {
      const text = f === root ? top : await read(f);
      if (text === null) throw new SchematicReadError(`${f}: no such sheet file`);
      sheets.set(f, text);
      return text;
    };
    return { ...state, netlist: await readNetlist(root, sheet) };
  } catch (err) {
    return { ...state, exists: true, netlist: null, error: (err as Error).message };
  }
}

function onDisk(repo: string, file: string | null): Promise<SchematicState> {
  return readState(file, async (sheet) => {
    try {
      return await readFile(path.resolve(repo, sheet), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  });
}

/**
 * The schematic a run starts from: what is on disk, so uncommitted edits the
 * user made are not credited to the run. Where the caller edited a schematic on
 * the run's behalf (a retry resuming its draft), it is the last commit instead.
 */
export function schematicAtStart(repo: string, file: string | null, preTouched: string[] = []): Promise<SchematicState> {
  if (!preTouched.some(isSchematic)) return onDisk(repo, file);
  return readState(file, (sheet) => fileAtCommit(repo, 'HEAD', `./${sheet}`));
}

const sameText = (a: SchematicState, b: SchematicState): boolean =>
  a.exists === b.exists && a.sheets.size === b.sheets.size && [...a.sheets].every(([f, text]) => b.sheets.get(f) === text);

/** The change since `before` as text, or null when no sheet was touched. */
export async function schematicChange(repo: string, before: SchematicState): Promise<string | null> {
  try {
    // A run may be the one that configures the schematic.
    const file = await loadConfig(repo).then((c) => c.schematic, () => before.file);
    const after = await onDisk(repo, file);
    if (sameText(before, after)) return null;
    const name = after.file ?? before.file ?? 'schematic';
    if (!before.netlist) return `${name}: changed, but the earlier version could not be read (${before.error})`;
    if (!after.netlist) return `${name}: changed, but it could not be read (${after.error})`;
    const diff = diffSchematics(before.netlist, after.netlist);
    if (!before.exists) return `${name}: new schematic, ${diff.parts.length} part(s) and ${diff.nets.length} net(s)`;
    if (!after.exists) return `${name}: schematic removed`;
    return renderSchematicDiff(diff, name, LIMITS).trimEnd();
  } catch (err) {
    return `the schematic change could not be worked out (${(err as Error).message})`;
  }
}
