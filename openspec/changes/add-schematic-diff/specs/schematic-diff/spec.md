# schematic-diff — Delta Spec

## ADDED Requirements

### Requirement: The netlist matches KiCad's
The netlist reader SHALL join the same pins as KiCad 10's own netlister, across
hierarchical and repeated sheets, buses, bus aliases, labels, and power symbols.

#### Scenario: Touching is not joining
- **WHEN** two wires cross without a junction dot, or a pin rests on the middle of
  a wire
- **THEN** they are on different nets
- **AND WHEN** a junction dot is on the crossing
- **THEN** they are on one net

#### Scenario: A repeated sheet
- **WHEN** one sheet file is placed twice
- **THEN** each instance has its own references and its own nets

#### Scenario: A mirrored and turned part
- **WHEN** a part is mirrored and turned by 90 or 270 degrees
- **THEN** each of its pins is on the net KiCad gives it

### Requirement: Only electrical changes are shown
The diff SHALL compare parts, their fields, and which pins are joined. How a sheet
is drawn SHALL NOT appear in it.

#### Scenario: A redrawn sheet
- **WHEN** parts are moved, wires rerouted, or a wire replaced by labels, and every
  net keeps its pins and its name
- **THEN** the diff is empty and the text says there is no electrical change

#### Scenario: A renumbered part
- **WHEN** a part's reference changes and its KiCad identifier does not
- **THEN** it is one row naming both references, and its nets are unchanged

#### Scenario: A renamed sheet
- **WHEN** a sheet is renamed
- **THEN** the nets inside it are unchanged

### Requirement: Shorts and opens are called out
Nets that became one SHALL be reported as merged, and a net that came apart as
split, before any other net change.

#### Scenario: A short
- **WHEN** a wire joins nets `A` and `B`
- **THEN** one row says `A` and `B` are now one net

#### Scenario: An ordinary rewire
- **WHEN** one pin moves from net `A` to net `B`
- **THEN** both nets are shown with that pin removed or added, and neither is
  merged or split
