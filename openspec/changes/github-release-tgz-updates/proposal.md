# Proposal

## Why

The updater treats the public GitHub Releases download URL for DSH Design as a Git remote, so checking an installed 0.1.3 reports `unreachable` even though the same URL serves 0.1.4. Users should be able to update without changing the installation source and see whether the new code is active now or only after a restart.

## What Changes

- Recognize public GitHub Releases URLs of the form `https://github.com/<owner>/<repo>/releases/latest/download/<asset>.tgz` as release assets, not Git repositories or registry packages. Compare the package manifest version and validate bundle identity and compatibility.
- Apply the checked artifact only on explicit update, retain the stable `latest` source for future checks, and preserve or restore the previous package on failure or cancellation, including activation failures.
- Use the Host's native activation path for release TGZ, Git, registry and local directory sources. Local reload still does not reinstall anything. Show whether the changed code is active in the same process, waits for a restart, or failed to activate.
- Reuse the current panel. No approved UX design reference, new layout, or breakpoint changes; the existing restart notice and per-row diagnostics remain the surfaces for reporting outcomes.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `plugin-update-detection`: Classify and check public GitHub release TGZs, including retries and ignored versions.
- `plugin-update-application`: Apply and recover release asset updates and use native live activation for every supported source.
- `plugin-updates-panel`: Identify the release asset source and distinguish live activation, pending restart, and failure using the existing row and notice.

## Impact

Source parsing, the check/apply coordinator, profile and lockfile handling, panel state and translations, and corresponding tests. Reuses the DSH Plugin Manager and its native HMR; no changes to DSH core. Pinned release URLs, private releases, other archive hosts and new source formats are out of scope.
