# Plugin Updates Panel Delta

## ADDED Requirements

### Requirement: Release asset row and activation status

The panel SHALL distinguish a public GitHub release TGZ source from a Git checkout and use the existing row actions and states to show installed and available versions, retry a failed check, and apply a verified update. For every supported source the settled row and completion notice SHALL distinguish an applied change from one awaiting restart and from a failure; the restart notice SHALL remain visible until restart when one is outstanding. The panel SHALL keep its existing responsive layout.

#### Scenario: An update is available for a release asset
- **WHEN** a public GitHub release TGZ is newer and compatible
- **THEN** its row identifies it as a release asset, shows the installed and offered versions, and offers Update

#### Scenario: The release asset check fails
- **WHEN** the release asset cannot be checked
- **THEN** its row shows the specific reason and offers Retry rather than presenting it as an unreachable Git repository

#### Scenario: A changed plugin is not yet active
- **WHEN** an update or local reload settles with a Host-reported restart requirement
- **THEN** the row and notice identify it as pending restart without presenting it as active or offering an automatic restart

#### Scenario: Activation fails
- **WHEN** the Host reports a failure to activate changed code
- **THEN** the row shows the failure and available diagnosis, not a successful reload or a restart-only outcome
