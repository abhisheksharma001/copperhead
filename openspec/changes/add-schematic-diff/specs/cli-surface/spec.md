# cli-surface — Delta Spec

## ADDED Requirements

### Requirement: `sch diff` compares schematics
`copperhead sch diff [before] [after]` SHALL print what the after side changes
electrically relative to the before side, or the same changes as one object with
`--json`. Each side SHALL be a `.kicad_sch` file, one written `<rev>:<path>`, or a
git revision of the configured schematic, by default `HEAD` against the file on
disk. It SHALL exit 0 with or without changes.

#### Scenario: Default sides
- **WHEN** `copperhead sch diff` runs after a value was edited in a sub-sheet
- **THEN** it shows that part's field with its old and new value, and exits 0

#### Scenario: Between revisions
- **WHEN** `copperhead sch diff HEAD~1 HEAD` runs
- **THEN** both sides, with their sub-sheets, are read from git, not from disk

#### Scenario: A side that cannot be read
- **WHEN** a side names an unknown revision or file, or one of its sheets is
  missing, cut off, or has conflict markers
- **THEN** the command names what it could not read and exits 1
- **AND** it prints no diff

### Requirement: `sch diff` is read-only and offline
`copperhead sch diff` SHALL make no LLM, network, or `kicad-cli` call and SHALL
write nothing.

#### Scenario: No KiCad installed
- **WHEN** `copperhead sch diff` runs where `kicad-cli` is absent
- **THEN** it prints the diff, and the work tree is unchanged
