# run-observability: Delta for add-schematic-diff

## ADDED Requirements

### Requirement: The run summary shows the electrical change
When a run touched a schematic sheet, its `summary.md` SHALL list the parts and
nets that changed since the run began, in the form `sch diff` prints, with a
bounded number of rows. It SHALL say when those changes were rolled back. A
schematic that cannot be read SHALL be reported there and SHALL NOT change how the
run ends.

#### Scenario: A committed run
- **WHEN** a run changes a part's value and is committed
- **THEN** `summary.md` has a `## Schematic changes` section showing the old and
  the new value

#### Scenario: A rolled-back run
- **WHEN** a run that changed the schematic fails, is refused, or is a dry run
- **THEN** the section lists what it changed and says it was rolled back

#### Scenario: The user's own edits
- **WHEN** the schematic had uncommitted edits before the run
- **THEN** the section does not list them

#### Scenario: A resumed draft
- **WHEN** the caller put an earlier attempt's schematic in place for the run
- **THEN** the section compares with the last commit

#### Scenario: No sheet touched
- **WHEN** a run leaves every sheet as it was
- **THEN** `summary.md` has no such section
