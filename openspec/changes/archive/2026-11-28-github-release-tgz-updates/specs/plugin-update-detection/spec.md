# Plugin Update Detection Delta

## ADDED Requirements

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
