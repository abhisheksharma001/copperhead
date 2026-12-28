# add-schematic-diff: Design

## D1: Read the netlist from the file, not from `kicad-cli`

`kicad-cli sch export netlist` would give KiCad's own answer, but it needs KiCad
installed, needs every sheet of both revisions checked out to a scratch
directory, and invents names (`Net-(R1-Pad1)`) that change when an unrelated part
does. `pcb diff` already set the precedent of reading files only. The cost is
that our connection rules have to match KiCad's, so they are tested against it
(D2).

## D2: KiCad 10 is the reference for what is connected

The rules were taken from what KiCad's netlister does, not from what the drawing
suggests. The ones that are easy to get wrong:

- Pins and wires meet only at end points or at a junction dot. A pin or wire end
  resting on the middle of another wire is not joined. A label is.
- `PWR_FLAG` is a power symbol but names no net: its pin is an output.
- A local label joins a global net of the same name on the same sheet.
- Before file version 20230221 a power symbol's net was its pin's name, not its
  value.
- A bus's own labels say what its members are called on that sheet. A sheet pin on
  the bus may call them something else, and counts only where no label does.

KiCad 7 ignores a junction dot on wires that were not split there. KiCad 10 does
not, and copperhead supports KiCad 8 and later, so the dot joins them.

## D3: Match parts by identifier, then by reference

A renumbered part keeps its KiCad identifier, so it is one row, and its nets do
not change. A part deleted and placed again keeps only its reference.

## D4: Match nets by name, then by shared pins

Scoped names are compared (`L:<sheet instance>:SDA`), not displayed ones, so
renaming a sheet is not a change to every net in it. Nets left over are paired
when they share at least half their pins, which finds renames and follows unnamed
nets.

## D5: Merged and split nets are found before anything else

A short is the change a reviewer most needs to see, and name matching alone would
show it as pins added to one net and another net removed. A net counts as merged
into another when most of its surviving pins are there and nothing on the other
side still uses its name. One pin moving to another net does not count. A split is
the same test run backwards.

## D6: Refuse a file that cannot be read whole

The s-expression parser forgives a missing `)`, and a missing sheet could be read
as an empty one. Either would show parts as removed that were not. A cut-off file,
a file with conflict markers, a missing sheet, and a sheet that contains itself
are errors that name the file.

## D7: The run summary compares with what the run found, not with `HEAD`

With `--allow-dirty` the tree already holds the user's edits, and listing them as
the agent's would be wrong, so the sheets are read when the run starts. A `create`
retry that resumes its earlier draft is the exception: the draft is the run's own
work, already on disk, so there the last commit is the baseline.

The end state is read before the commit or the rollback. A failed run is where the
section helps most, since the work it describes is gone from disk.

The section only reports. A schematic the agent left broken gives a line with the
reason and does not change the run's outcome. The rows are capped, because a run
can redraw a whole board, and a schematic that did not exist before is given as
counts, not as a list of everything on it.
