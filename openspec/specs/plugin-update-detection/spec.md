# plugin-update-detection Specification

## Purpose
Decides which installed packages can be updated, determines whether a newer version exists for registry and git installs alike, obtains the release notes that explain what changed, and states when detection runs.

## Requirements

### Requirement: Update candidates

The system SHALL treat a direct dependency of the profile as an update candidate only when its package manifest declares `dsh.bundle`. Packages the DSH installation itself provides SHALL be excluded.

#### Scenario: Third-party bundle is a candidate
- **WHEN** the profile lists `dsh-kanban` as a direct dependency and its manifest declares `dsh.bundle`
- **THEN** the system lists `dsh-kanban` as a candidate

#### Scenario: Plain dependency is not a candidate
- **WHEN** the profile lists a direct dependency whose manifest declares no `dsh.bundle`
- **THEN** the system does not list it as a candidate

#### Scenario: Transitive dependency is not a candidate
- **WHEN** a package appears in the lockfile but not as a direct dependency of the profile
- **THEN** the system does not list it as a candidate

#### Scenario: Installation-provided bundle is not a candidate
- **WHEN** a candidate name is also provided by the DSH installation
- **THEN** the system does not offer an update for it

### Requirement: Registry update detection

For a candidate installed from a registry spec under its own package name, the system SHALL obtain published versions newer than the installed version and SHALL report the newest one that declares a bundle and is compatible with the running DSH. The system SHALL follow the version list the plugin manager already reports rather than querying the registry itself, and SHALL keep the registry that answered that listing so the update can ask it first. When no newer published version declares a bundle and is compatible, the system SHALL report no available update for that candidate and SHALL state why.

#### Scenario: Newer registry version exists
- **WHEN** a registry candidate is installed at 0.3.2 and 0.3.4 is published
- **THEN** the system reports an available update to 0.3.4 with the installed version it replaces

#### Scenario: Installed version is the newest
- **WHEN** no published version is newer than the installed one
- **THEN** the system reports no update for that candidate

#### Scenario: Name collides with an unrelated registry package
- **WHEN** a candidate is installed from a git spec
- **THEN** the system never resolves it against the registry by name, regardless of whether a same-named registry package exists

#### Scenario: Every newer version is incompatible
- **WHEN** every published version newer than the installed one is incompatible with the running DSH
- **THEN** the system reports no available update for that candidate and states that no published version is compatible

#### Scenario: Newer version declares no bundle
- **WHEN** the newest published version newer than the installed one declares no bundle
- **THEN** the system does not offer it as an update

#### Scenario: Registry remembered for the update
- **WHEN** a later version is selected from a listing answered by a specific registry
- **THEN** that registry is carried with the candidate so the update asks it first

### Requirement: Git update detection

For a candidate installed from a git spec, the system SHALL read the installed commit from the profile lockfile and the repository HEAD from the remote, and SHALL report an update when they differ. The system SHALL report the package version declared by the repository at HEAD alongside the installed version.

#### Scenario: Repository HEAD moved
- **WHEN** the installed commit is `a39fef7` and the repository HEAD is `7bfa1f9`
- **THEN** the system reports an update, showing the version at HEAD against the installed version

#### Scenario: Installed commit is HEAD
- **WHEN** the installed commit equals the repository HEAD
- **THEN** the system reports no update for that candidate

#### Scenario: Version unchanged while commit moved
- **WHEN** the repository HEAD differs from the installed commit but the version at HEAD equals the installed version
- **THEN** the system reports the update as a commit count rather than as a version change

#### Scenario: Repository is unreachable
- **WHEN** the repository cannot be read, does not exist, or has become private
- **THEN** the system reports that candidate as not checked, without reporting an update or a failure for other candidates

### Requirement: Release notes

The system SHALL obtain the commit messages between the installed commit and the repository HEAD for a git candidate, using a locally cached partial clone, and SHALL present them in full with scrolling. The cache SHALL be bounded in size and SHALL evict the least recently used repository when the bound is reached.

#### Scenario: Notes for a git update
- **WHEN** a git candidate has commits between the installed commit and HEAD
- **THEN** the system shows those commit messages with their short commit identifier

#### Scenario: Notes for a registry update
- **WHEN** a candidate is installed from the registry and the release notes are unavailable
- **THEN** the system states that no notes were found without failing the update check

#### Scenario: Cache bound reached
- **WHEN** adding a repository would exceed the configured cache size
- **THEN** the system removes the least recently used repository before fetching

#### Scenario: Notes unavailable without network
- **WHEN** the clone cannot be fetched
- **THEN** the system reports the update without notes and states why the notes are missing

### Requirement: Detection schedule

The system SHALL run detection asynchronously at user-interface start and then at a fixed interval of 60 minutes, and SHALL support a manual check that starts a detection immediately. Detection SHALL NOT block rendering of the interface. A profile change caused by this plugin's own update SHALL NOT start a detection.

#### Scenario: Check at interface start
- **WHEN** the interface starts
- **THEN** a detection begins without delaying the render

#### Scenario: Periodic check
- **WHEN** 60 minutes have passed since the last successful detection while the interface remains open
- **THEN** a new detection begins

#### Scenario: Manual check
- **WHEN** the user activates the refresh control
- **THEN** a detection begins immediately regardless of the interval

#### Scenario: Concurrent activation
- **WHEN** a detection is already running and another is requested
- **THEN** the system does not start a second concurrent detection

#### Scenario: Profile change after an update
- **WHEN** an update started from the panel changes the profile
- **THEN** the panel refreshes its snapshot without starting a new detection

### Requirement: Detection failure reporting

When detection fails, the system SHALL retain the previously detected counts, SHALL mark them as not current, and SHALL distinguish a failure to check from a state of no pending updates.

#### Scenario: Network failure after a successful check
- **WHEN** a detection fails after a previous successful detection
- **THEN** the system keeps the previous counts and marks them as not current

#### Scenario: Failure before any successful check
- **WHEN** detection fails and no successful detection has occurred
- **THEN** the system reports that the state is unknown rather than reporting zero updates

#### Scenario: Recovery
- **WHEN** a detection succeeds after failures
- **THEN** the system clears the not-current marking and reports the new counts

### Requirement: Ignored updates

The system SHALL let the user ignore a specific update. For a git candidate the ignored identity SHALL be the commit, and for a registry candidate it SHALL be the version. An ignored update SHALL NOT count toward the pending total, SHALL remain visible in a collapsed section, and SHALL become pending again when a different commit or version appears.

#### Scenario: Ignoring a version
- **WHEN** the user ignores version 0.35.0 of a candidate
- **THEN** that update stops counting toward the pending total

#### Scenario: A newer version appears after ignoring
- **WHEN** a candidate has an ignored version and a newer version later appears
- **THEN** the newer version counts toward the pending total

#### Scenario: A new commit with the ignored version
- **WHEN** a git candidate has an ignored commit and the repository gains another commit still declaring the same version
- **THEN** the new commit counts toward the pending total

### Requirement: Per-candidate re-check

The system SHALL let the user re-check one candidate whose check failed, without running detection for the other candidates. A successful re-check SHALL clear that candidate's failure and record its new result. A failed re-check SHALL keep that candidate reported as not checked with the new reason. A per-candidate re-check SHALL NOT run concurrently with a running detection.

#### Scenario: Re-check one candidate
- **WHEN** the user activates the retry action on a failed candidate
- **THEN** only that candidate is checked again

#### Scenario: Other candidates unchanged
- **WHEN** a single candidate is re-checked
- **THEN** the other candidates keep their previous results and their displayed state

#### Scenario: Successful re-check
- **WHEN** the re-check reaches the candidate
- **THEN** its failure is cleared and its current result is shown

#### Scenario: Failed re-check
- **WHEN** the re-check fails again
- **THEN** the candidate remains reported as not checked with the new reason

#### Scenario: Detection already running
- **WHEN** a full detection is running and the user asks to re-check one candidate
- **THEN** a second detection is not started, and the candidate is re-checked when the running detection is not using the same check

### Requirement: Public GitHub release asset detection

The system SHALL treat an installed bundle dependency whose saved URL is a public GitHub Releases latest-download link to a TGZ as a release asset, not as a Git or registry candidate. It SHALL locate the named published asset, inspect the package manifest without running package code, and offer only a strictly newer version of the same package with a declared DSH bundle and compatible with the running DSH. It SHALL retain the exact inspected artifact identity for use by the update and use the manifest version as the ignored-update identity. Full checks and individual re-checks SHALL use the same rules.

#### Scenario: DSH Design has a newer release asset
- **WHEN** @filipeesch/dsh-design-bundle is installed at 0.1.3 from its public latest-download TGZ and that link serves a compatible bundle at 0.1.4
- **THEN** the system offers 0.1.4 without checking the repository HEAD or resolving a registry package

#### Scenario: The release tag does not match the package version
- **WHEN** the release tag represents one version and the asset package manifest declares another
- **THEN** the system compares and displays the manifest version

#### Scenario: No newer package is published
- **WHEN** the valid asset's manifest version equals or precedes the installed version
- **THEN** the system offers no update or downgrade

#### Scenario: Newer asset cannot be installed on this Host
- **WHEN** the named asset contains a newer bundle of the right package but its DSH requirements do not match the running DSH
- **THEN** the system states why the candidate is blocked and does not offer an update

#### Scenario: Release asset cannot be checked
- **WHEN** the download is unavailable, cannot be inspected, or contains the wrong package, an invalid version or no DSH bundle
- **THEN** the system reports a candidate-specific reason and supports retry without failing other checks or offering the asset

#### Scenario: A newer release replaces an ignored release
- **WHEN** the user ignores an offered manifest version and the source later serves a different, newer eligible version
- **THEN** the new version is offered and counted as pending
