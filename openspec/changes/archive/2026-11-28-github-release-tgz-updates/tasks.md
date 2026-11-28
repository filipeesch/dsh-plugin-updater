# Tasks

## 1. Release asset checks

- [x] 1.1 Classify public GitHub latest-download TGZ specs before Git parsing. Add tests for the reported scoped dependency, genuine Git specs, unsupported archive URLs, and repository-only trust actions.
- [x] 1.2 Resolve and inspect the named public asset with bounded HTTPS requests and bounded manifest reads. Verify redirects, artifact identity, declared bundle, package name, version and DSH compatibility with offline fixtures for both valid and rejected results.
- [x] 1.3 Wire the release check into refresh and candidate retry, with version-based ignore and existing pending/blocked/unchecked states. Test latest-release advancement, current/equal/older assets, and one failing candidate alongside successful checks for other sources.

## 2. Release update and recovery

- [x] 2.1 Resolve and verify the previous asset from installed profile and lockfile facts before mutation. Test both a stable lockfile resolution and a lockfile still pointing to the moving latest URL, and prove missing or unverified recovery prevents replacement.
- [x] 2.2 Apply the verified target through the Plugin Manager on explicit single or batch update, preserving source, bundle selection and approval rules. Test that a changed/unavailable target does not remove the old package, and that a successful install keeps the stable source with an exact resolution that survives a frozen install.
- [x] 2.3 Cover cancellation, refusal, installation failure and post-install activation failure with verified restoration. Test both successful recovery and recovery failure, retaining the Host diagnostics for each and never using the moving latest URL as rollback.

## 3. Activation outcomes and panel

- [x] 3.1 Reuse native activation for TGZ, Git and registry and fix local reload to report the real Host outcome without reinstalling. Test enabled and disabled packages, applied, restart-required and failed outcomes, and no automatic HMR enable or process restart.
- [x] 3.2 Extend existing source chips, row actions, settled messages and restart notice for these outcomes; add model/render coverage for release update and retry, live activation, pending restart and failure, including batch outcome reporting.

## 4. Integration and verification

- [x] 4.1 In an isolated DSH profile, seed DSH Design 0.1.3 with its real TGZ and the reported stable source, update to 0.1.4, and record proof that the new code is active in the same DSH process. Verify the saved URL and lockfile after the update and confirm restart-required reporting in a profile without HMR or an equivalent Host-supported setup.
- [x] 4.2 Exercise representative Git, registry and changed local directory sources on DSH and record live runtime evidence for each. Verify the local path does not reinstall and the fallback reports restart only when the Host requires it.
- [x] 4.3 Update the README and install checklist to describe the supported public URL, native activation, and fallback; verify both against the observed behavior. Capture the changed release and restart/failure states in the existing panel at normal and narrow widths.
- [x] 4.4 Install the documented test peer in the task worktree as needed, run npm test and strict OpenSpec validation, and record the results with the runtime and panel evidence for review.
