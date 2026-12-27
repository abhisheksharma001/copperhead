import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { execa } from 'execa';
import { loadConfig } from '../config.js';
import { readNetlist, SchematicReadError, type Netlist, type SheetReader } from '../kicad/netlist.js';
import { diffSchematics, renderSchematicDiff, type SchematicDiff } from '../kicad/sch-diff.js';
import { fileAtCommit } from '../util/git.js';

/**
 * `copperhead sch diff`: what a change does to a schematic electrically. Reads
 * files and git objects only: no model, network, or kicad-cli call, and it
 * writes nothing.
 */

export class SchCommandError extends Error {}

const posix = (p: string): string => p.split(path.sep).join('/');

interface Side {
  /** How the side is named in the output. */
  label: string;
  netlist: Netlist;
}

async function readSide(label: string, root: string, read: SheetReader): Promise<Side> {
  try {
    return { label, netlist: await readNetlist(root, read) };
  } catch (err) {
    if (err instanceof SchematicReadError) throw new SchCommandError(`${label}: ${err.message}`);
    throw err;
  }
}

async function configuredSchematic(repo: string): Promise<string> {
  const { schematic } = await loadConfig(repo);
  if (!schematic) {
    throw new SchCommandError('no schematic configured in .copperhead/config.json (run copperhead init, or name the files to compare)');
  }
  return posix(schematic);
}

/** The schematic on disk; a missing sheet is an error, not a sheet with no parts. */
async function fromDisk(label: string, file: string): Promise<Side> {
  return readSide(label, posix(file), async (sheet) => {
    try {
      return await readFile(sheet, 'utf8');
    } catch {
      throw new SchematicReadError(`${posix(path.relative(path.dirname(file), sheet))}: no such sheet file`);
    }
  });
}

/** The commit `rev` names, or null. */
async function commitOf(repo: string, rev: string): Promise<string | null> {
  const res = await execa('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`], { cwd: repo, reject: false });
  return res.exitCode === 0 ? res.stdout.trim() : null;
}

/** The schematic at a commit; `file` is relative to the top of the git work tree. */
async function fromCommit(repo: string, label: string, commit: string, file: string): Promise<Side> {
  return readSide(label, file, async (sheet) => {
    const text = await fileAtCommit(repo, commit, sheet);
    if (text === null) throw new SchematicReadError(`${sheet}: not in that revision`);
    return text;
  });
}

/**
 * One side of the diff: a .kicad_sch file, one at a revision written
 * `<rev>:<path>` (from the top of the work tree, as git reads it, or from here
 * with a leading `./`), or a bare revision, meaning the configured schematic.
 */
async function loadSide(repo: string, spec: string): Promise<Side> {
  if (existsSync(path.resolve(repo, spec)) && spec.endsWith('.kicad_sch')) return fromDisk(spec, path.resolve(repo, spec));
  const prefix = async (): Promise<string> => {
    const res = await execa('git', ['rev-parse', '--show-prefix'], { cwd: repo, reject: false });
    if (res.exitCode !== 0) throw new SchCommandError(`${spec}: not a schematic file, and ${repo} is not a git repository`);
    return res.stdout.trim();
  };
  const here = await prefix();
  const at = /^([^:]+):(.+)$/.exec(spec);
  const rev = at ? at[1]! : spec;
  const commit = await commitOf(repo, rev);
  if (!commit) {
    throw new SchCommandError(spec.endsWith('.kicad_sch') && !at ? `${spec}: no such schematic file` : `${rev}: no such git revision`);
  }
  if (!at) return fromCommit(repo, spec, commit, path.posix.join(here, await configuredSchematic(repo)));
  const file = at[2]!;
  return fromCommit(repo, spec, commit, /^\.\.?\//.test(file) ? path.posix.join(here, file) : file);
}

export interface SchDiffResult {
  before: string;
  after: string;
  diff: SchematicDiff;
  text: string;
}

/** With no `after`, the configured schematic as it is on disk; with no `before`, the last commit. */
export async function schDiff(repo: string, before = 'HEAD', after?: string): Promise<SchDiffResult> {
  const b = await loadSide(repo, before);
  let a: Side;
  if (after !== undefined) a = await loadSide(repo, after);
  else {
    const schematic = await configuredSchematic(repo);
    const file = path.resolve(repo, schematic);
    if (!existsSync(file)) throw new SchCommandError(`schematic missing: ${schematic}`);
    a = await fromDisk(schematic, file);
  }
  const diff = diffSchematics(b.netlist, a.netlist);
  return { before: b.label, after: a.label, diff, text: renderSchematicDiff(diff, `${b.label} -> ${a.label}`) };
}
