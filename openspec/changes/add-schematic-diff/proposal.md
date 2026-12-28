# add-schematic-diff: Proposal

## Why

`copperhead pcb diff` shows what a change does to a board. Nothing does that for
a schematic. `git diff` on a `.kicad_sch` is coordinates and UUIDs: moving one
sheet's contents by a grid step rewrites over 800 lines and changes nothing,
while a two-line wire that shorts a rail to ground reads like any other wire.
Whoever reviews a schematic change, made by a person or by `copperhead do`, needs
to know which parts and which connections changed.

## What Changes

- **New command: `copperhead sch diff [before] [after]`**, LLM-free, network-free,
  and without `kicad-cli`. It prints added, removed, renumbered, and edited parts,
  and added, removed, renamed, and rewired nets. Nets that became one, or came
  apart, are called out first. With no arguments it compares the last commit with
  the schematic on disk.
- **New hierarchical netlist reader** (`src/kicad/netlist.ts`), checked against
  KiCad's own netlister: repeated sheets, buses and bus aliases, power symbols,
  and labels, across sheets.
- **The agent's run summary shows the same diff.** `summary.md` gains a
  `## Schematic changes` section whenever a run touched a sheet, whether the run
  was committed or rolled back.
- **Fix: pins of a part both mirrored and turned by 90 or 270 degrees** were
  placed on the wrong side by `pinAbsolute`. KiCad turns a symbol and then mirrors
  it; the function did the reverse. `init`, `check`, `explain`, and `score` read
  the wrong net for such a part.

## Not in This Change

- **Moving `init`, `check` and `explain` onto the new reader.** They keep
  `pinNets`, which works sheet by sheet. Their output is recorded in users' docs,
  so changing it needs its own change.
- **A drawing of the difference.** This is the electrical view only.

## Capabilities

### New Capabilities

- `schematic-diff`: the netlist reader's connection rules, how parts and nets are
  matched, and what counts as a change.

### Modified Capabilities

- `cli-surface`: the CLI gains `sch diff`.
- `run-observability`: `summary.md` says what the run changed electrically.

## Impact

- **Code**: new `src/kicad/netlist.ts`, `src/kicad/sch-diff.ts`, and
  `src/commands/sch.ts`; `src/agent/schematic-change.ts`, called from the agent
  loop; CLI wiring; the `pinAbsolute` fix in `src/kicad/sexp.ts`.
- **Specs**: SPEC.md §3 and AC-25.
- **Tests**: offline; the netlist cases also run against `kicad-cli` where KiCad
  10 or later is installed.
- **Unchanged contracts**: `sch diff` writes nothing, and no KiCad file is serialized.
