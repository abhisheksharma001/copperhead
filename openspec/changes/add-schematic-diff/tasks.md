# Tasks: add-schematic-diff

## 1. Netlist

- [x] 1.1 `src/kicad/netlist.ts`: sheets per instance, wires, junctions, labels,
      power symbols, hidden power pins.
- [x] 1.2 Buses: vectors, groups, aliases, entries, and sheet pins.
- [x] 1.3 `pinAbsolute` turns a symbol before it mirrors it.
- [x] 1.4 Refuse files that are cut off, in conflict, missing, or recursive.

## 2. Diff and command

- [x] 2.1 `src/kicad/sch-diff.ts`: parts, nets, merges and splits, text view.
- [x] 2.2 `src/commands/sch.ts` and `copperhead sch diff`: files, `<rev>:<path>`,
      bare revisions, and the defaults.

- [x] 2.3 `src/agent/schematic-change.ts`: the diff in the run's `summary.md`, for
      every way a run ends.

## 3. Tests and docs

- [x] 3.1 `test/netlist.test.ts`, with the same cases against `kicad-cli` where
      KiCad 10 or later is installed.
- [x] 3.2 `test/sch-diff.test.ts`.
- [x] 3.3 By hand: the netlist of every demo and template project shipped with
      KiCad 10.0.9 (54 designs) and KiCad 7.0.11 (19 designs) has the same nets as
      `kicad-cli sch export netlist`.
- [x] 3.4 `test/run-schematic-change.test.ts`.
- [x] 3.5 SPEC.md §3 and AC-25; README; the CLI reference.

## 4. Next

- [ ] 4.1 Move `init`, `check` and `explain` onto the new reader.
