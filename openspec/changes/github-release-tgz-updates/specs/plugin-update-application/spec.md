# Plugin Update Application Delta

## ADDED Requirements

### Requirement: Public GitHub release asset update and recovery

On explicit update, the system SHALL install only the release artifact verified for that candidate, retain the stable latest-download dependency URL, and retain an exact installed resolution for repeat installs. It SHALL preserve the existing bundle selection and approval rules. Before replacing an installed release artifact, it SHALL establish a verified way to recover the previous package without the moving latest link. If an attempt fails, is cancelled, or fails to activate, the system SHALL leave the prior package intact or restore it; if restoration fails, it SHALL report the original and recovery failures separately and provide any verified recovery reference it has.

#### Scenario: Update succeeds and the source keeps tracking new releases
- **WHEN** the user applies the checked 0.1.4 artifact over 0.1.3
- **THEN** the installed resolution identifies 0.1.4, the saved dependency is still the original latest-download URL, and a later check can offer a subsequently published version

#### Scenario: Checked asset changed before installation
- **WHEN** the inspected artifact is no longer available or its identity or integrity does not match
- **THEN** the system does not install an unverified substitute and asks the user to check again without removing the previous plugin

#### Scenario: Previous artifact cannot be recovered safely
- **WHEN** no verified recovery source is available for the installed package
- **THEN** the system does not replace the previous package and reports why

#### Scenario: Failure or cancellation after replacement starts
- **WHEN** an update changes the package and the attempt then fails or is cancelled
- **THEN** the verified previous package and stable dependency source are restored, or a failed restoration is reported separately

#### Scenario: New package installs but does not load
- **WHEN** the Plugin Manager reports that the newly installed bundle failed to activate
- **THEN** the system reports an activation failure, follows the recovery path, and does not report a successful update awaiting restart

### Requirement: Native live activation by installation source

For release TGZ, Git and registry updates and local directory reloads, the system SHALL use native DSH activation and report the outcome returned by the Host. For an enabled bundle it SHALL distinguish code that became active in the running DSH process from a saved change that requires restart and from an activation failure. Local directory reload SHALL apply the changed files without reinstalling. The system SHALL NOT enable HMR, restart DSH or turn on a previously disabled plugin automatically.

#### Scenario: Native activation succeeds without restarting
- **WHEN** the user updates a release TGZ, Git or registry bundle or reloads a changed local directory and the Host applies the change live
- **THEN** the new code runs in the same DSH process and no restart is requested

#### Scenario: DSH reports that activation waits for restart
- **WHEN** HMR is unavailable or the Host reports that it cannot apply this change live and that a restart is required
- **THEN** the system reports the pending restart without claiming the new code is running or restarting DSH

#### Scenario: Native activation reports failure
- **WHEN** the Host reports an activation error after an installation or local reload
- **THEN** the system reports failure and preserves the Host diagnostic without labeling the operation as live or merely pending restart
