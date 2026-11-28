# plugin-update-application Specification

## Purpose
Applies an available update to a plugin, whatever its installation source, while guaranteeing that a failed or cancelled attempt leaves the plugin in its previous working state, and reports honestly when the running Host is still executing the previous code.

## Requirements

### Requirement: Updates are user-initiated

The system SHALL start an update only in response to an explicit user action. Detection SHALL never apply an update on its own.

#### Scenario: Detection finds an update
- **WHEN** detection reports an available update
- **THEN** no update is applied until the user activates the update action for it

#### Scenario: Batch update
- **WHEN** the user activates the update action for all pending candidates
- **THEN** every pending candidate is updated without further confirmation per candidate

### Requirement: Registry plugin update

For a registry candidate, the system SHALL delegate the update to the existing plugin manager update path, which validates compatibility with the running DSH version and restores the previous version if the new one fails. The system SHALL pass the registry that answered the candidate's version listing, so the update asks the same registry order that produced the offered version.

#### Scenario: Successful registry update
- **WHEN** the target version is compatible and installs
- **THEN** the candidate reports the new installed version

#### Scenario: Incompatible target version
- **WHEN** the target version requires a DSH version the user does not run
- **THEN** the update is refused, the installed version is unchanged, and the requirements that failed are reported

#### Scenario: Same registry as the listing
- **WHEN** detection found the available version through a registry
- **THEN** the update asks that registry first instead of silently starting from the configured default

### Requirement: Git plugin update

For a git candidate, the system SHALL first attempt to install the repository at HEAD over the installed package, without removing it. The system SHALL remove the installed package and install the repository at HEAD only when the Host refuses that attempt because the package is already installed. On success, the system SHALL leave the profile dependency spec unfixed so later detection still follows HEAD. The system SHALL NOT leave a pinned commit in the profile manifest after a completed attempt.

#### Scenario: Successful git update
- **WHEN** the Host accepts installing the repository at HEAD over the running package
- **THEN** the installed commit becomes the new HEAD and the saved dependency spec refers to the repository without a pinned commit

#### Scenario: Later detection after a git update
- **WHEN** a plugin was updated from git and the repository gains a new commit
- **THEN** detection reports the new commit as an available update

#### Scenario: Host refuses the install-over attempt
- **WHEN** the Host refuses the attempt because the package is already installed
- **THEN** the system removes the package, installs the repository at HEAD, and reports the update

#### Scenario: Install-over attempt fails for another reason
- **WHEN** the install-over attempt fails for any reason other than the package already being installed
- **THEN** the installed package is left untouched and the failure is reported with its diagnosis

### Requirement: Restoration after failure

When a git update fails or is cancelled after the installed package was removed, the system SHALL reinstall the previously installed commit and SHALL restore the profile manifest dependency spec to its original unfixed form.

#### Scenario: Installation of the target fails
- **WHEN** installing the repository at HEAD fails after the installed package was removed
- **THEN** the previously installed commit is reinstalled and the plugin remains available

#### Scenario: Restoration also fails
- **WHEN** reinstalling the previously installed commit fails
- **THEN** the system reports both failures and names the exact spec the user can install to recover

#### Scenario: Cancellation after removal
- **WHEN** the user cancels after the installed package was removed
- **THEN** the previously installed commit is reinstalled before the operation reports completion

#### Scenario: Profile manifest after a failed update
- **WHEN** an update fails and is restored
- **THEN** the saved dependency spec equals what it was before the update began

#### Scenario: Failure before any removal
- **WHEN** the attempt fails before the installed package was removed
- **THEN** nothing is reinstalled, the installed package keeps running, and the outcome states that the previous state was untouched

### Requirement: Cancellation

The system SHALL allow cancelling a running update at any point. Cancelling during a batch SHALL abandon the remaining queue, leaving those candidates untouched.

#### Scenario: Cancel a single update
- **WHEN** the user cancels the update of one candidate
- **THEN** that candidate returns to its previous state and the operation reports cancellation

#### Scenario: Cancel during a batch
- **WHEN** the user cancels while a batch is running
- **THEN** the current candidate is restored and no further candidate in the queue is started

#### Scenario: Restart required after success
- **WHEN** the plugin manager reports that a completed update takes effect only at the next start
- **THEN** the system reports the need to restart and does not attempt to restart the Host itself

### Requirement: Batch update execution

The system SHALL execute a batch sequentially, SHALL continue to the remaining candidates after a candidate fails, and SHALL finish with the candidate installed from a local directory last. The system SHALL report each candidate's outcome as soon as that candidate settles, without waiting for the queue to finish.

#### Scenario: One candidate fails in a batch
- **WHEN** one candidate fails while others remain
- **THEN** the failed candidate is restored and the remaining candidates are still attempted

#### Scenario: Local plugin in the batch
- **WHEN** a batch includes a local plugin needing reload and plugins needing installation
- **THEN** installation candidates are processed first and the local reload is last

#### Scenario: Progress visibility
- **WHEN** a batch is running
- **THEN** each candidate shows its own state and the running candidate exposes its package manager output

#### Scenario: Closing the panel during a batch
- **WHEN** the user closes the panel while a batch is running
- **THEN** the batch continues and the progress and final result are reported outside the panel

#### Scenario: Per-item outcome before the queue ends
- **WHEN** one candidate of a batch settles while later candidates are still queued
- **THEN** the settled candidate's outcome is reported without waiting for the queue

### Requirement: Local plugin reload

For a plugin installed from a local directory, the system SHALL offer a reload rather than an update, and SHALL offer it only while the plugin's files are newer than the running Host. Reloading SHALL NOT reinstall the package.

#### Scenario: Local files changed after Host start
- **WHEN** a file of a local plugin was modified after the Host started
- **THEN** the system offers a reload for that plugin

#### Scenario: Local files unchanged
- **WHEN** no file of a local plugin changed since the Host started
- **THEN** the system offers no reload for that plugin

#### Scenario: Reload applied
- **WHEN** the user reloads a local plugin
- **THEN** the plugin runs the code currently in its directory

### Requirement: Restart reporting

The system SHALL report that a restart is required only when the plugin manager reports that outcome for a completed change, and SHALL keep that notice visible until the user restarts.

#### Scenario: Change applies immediately
- **WHEN** a completed update applies without requiring a restart
- **THEN** the system does not report a restart to the user

#### Scenario: Restart required
- **WHEN** a completed update takes effect only at the next start
- **THEN** the system reports the restart requirement in the panel and in the completion notice

#### Scenario: Notice after the transient message is gone
- **WHEN** the restart requirement was reported and the transient message disappeared
- **THEN** the panel still shows the outstanding restart requirement

### Requirement: Update failure explanation

When an update fails, the system SHALL report the Host's own failure code and diagnostic text, SHALL keep the package manager output the failed attempt produced, and SHALL state whether the previous state was restored. The system SHALL NOT replace the Host's explanation with a generic sentence. When the failed attempt left the previously installed version running, the outcome SHALL state that the installed version was left in place, and when a reinstallation was attempted and failed, the outcome SHALL report both failures and name the spec to reinstall.

#### Scenario: Incompatibility failure
- **WHEN** the target version requires a DSH version the user does not run
- **THEN** the system reports the Host's failure code and the required and running DSH versions

#### Scenario: Blocked build script failure
- **WHEN** a git-installed candidate's target requires an unapproved build script
- **THEN** the system names the exact approval needed and offers to trust that repository

#### Scenario: Blocked build script on a registry candidate
- **WHEN** a registry candidate's target requires an unapproved build script
- **THEN** the system reports the failure code and diagnostic and states that the approval must be granted in the application's own installation dialog

#### Scenario: Network failure
- **WHEN** the target cannot be downloaded
- **THEN** the system reports the failure code and the download diagnostic and states that the previous state was restored

#### Scenario: Failure carries package manager output
- **WHEN** the failed attempt produced package manager output
- **THEN** that output remains available for the failed row

#### Scenario: Host reports no diagnostic text
- **WHEN** the Host reports a failure without diagnostic text
- **THEN** the failure code is stated as the reason and the package manager output is offered instead

#### Scenario: Recovery failed
- **WHEN** the reinstallation after a failed git update fails as well
- **THEN** the outcome is reported as a failure, naming both the target failure and the reinstallation failure and the spec to install to recover

### Requirement: Update completion notice

Every settled update SHALL produce a completion notice, for a single candidate and for a batch, whether the panel is open or closed. The notice SHALL state the outcome, SHALL include a restart requirement when one was reported, and SHALL offer a way to open the panel detail.

#### Scenario: Single update succeeds
- **WHEN** a single candidate is updated successfully
- **THEN** a notice states that it was updated and offers to open the detail

#### Scenario: Single update fails
- **WHEN** a single candidate fails
- **THEN** a notice states that it failed and offers to open the detail

#### Scenario: Batch mixed outcome
- **WHEN** a batch finishes with several outcomes
- **THEN** the notice states the counts by outcome and offers to open the detail

#### Scenario: Notice with the panel open
- **WHEN** an update settles while the panel is open
- **THEN** the notice still appears, and the settled row remains in the list

#### Scenario: Restart required
- **WHEN** a completed update requires a restart
- **THEN** the notice states the restart requirement in addition to the outcome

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
