# Plugin Updater

One-click updates for the plugins installed in a DeepSeek Harness profile, including plugins installed from a public GitHub release TGZ, from GitHub, from a registry, and from a local directory.

DeepSeek Harness can already update a plugin that is a third-party package installed from a registry under its own name. It offers no update path for a plugin installed from a git spec, a public release TGZ, or a local directory. Plugin Updater covers that gap without changing any DeepSeek Harness package: it adds one entry above Settings in the sidebar and one panel with two tabs, designed to match the application's own plugin manager.

## Install

```
dsh plugin --profile <name> add github:filipeesch/dsh-plugin-updater
```

Or add the dependency to the profile and select the bundle:

```json
{ "dependencies": { "dsh-plugin-updater": "github:filipeesch/dsh-plugin-updater" } }
```

**Install from GitHub only.** The npm name `dsh-plugin-updater` belongs to an unrelated project, so `private` is set in the package manifest and this package is never published. Installing it by name from a registry would fetch that other project. There is no build step, so installing it needs no build-script approval.

## What it does

- Detects available updates for registry plugins, git plugins and plugins installed from a public GitHub release TGZ. A git plugin is current when its installed commit equals the repository HEAD; a release TGZ is compared by the version its own package manifest declares, never by the release tag.
- Inspects a release TGZ without running its code: it downloads the asset with bounded requests and reads only the package manifest, then checks the package name, the manifest version, the declared `dsh.bundle` and the running Harness requirements. A candidate that cannot run here is reported as blocked with the requirement it failed.
- Keeps the digest of exactly the bytes it inspected. An update pins that digest in the lockfile and installs through the package manager, which then downloads and verifies the same bytes; if the moving `latest` link serves something else, the update fails instead of installing an unverified substitute.
- Shows release notes for a git update, read from the commits between the installed commit and HEAD.
- Updates a git plugin by installing the new commit over the running plugin, and removes and reinstalls it only when the host refuses that because it is executing the bundle. The previous commit is restored if an attempt that removed the plugin fails or is cancelled, and a saved spec that follows the branch is left unpinned so later detection keeps following HEAD.
- Updates a release TGZ from a verified backup: before anything is replaced, the installed directory is written out as a tarball and read back, so the previous release can be reinstalled without the moving link. A failed, cancelled or non-activating attempt restores that package and the profile's saved source and lockfile together.
- Offers a reload, rather than an update, for a plugin installed from a local directory, and only while its files are newer than the running application. Nothing is reinstalled; the host's own reload result is what the row reports.
- Uses the host's native activation for release TGZ, git and registry updates, and reports what the host returned: code that is live in this process, a change that only loads after a restart, or an activation failure. It never enables HMR, restarts the Harness, or turns on a plugin you had deselected.
- Approves build scripts automatically only for repositories you mark as trusted; anything else asks first, with the exact entries shown before you decide.
- Shows each update while it runs: the current step, release notes and the package manager output side by side, and a completion notice even when the panel is closed.
- Explains a failure with the host's own code and diagnostic, keeps the package manager output, names the verified backup when a recovery failed, and offers **Copy details** for pasting into an issue or a chat.
- Keeps the settled result on its row until you dismiss it or start another check, so a finished update never disappears silently.
- Checks on start and every 60 minutes, in the background, and offers a manual check. Opening the panel reads the current state instead of starting another detection.

## Release TGZ updates

The supported source is a public GitHub latest-download link:

```
https://github.com/<owner>/<repo>/releases/latest/download/<asset>.tgz
```

That URL stays the saved dependency, so later checks keep following new releases without editing the profile. Checking it does not clone the repository, ask the registry, or use the release tag as the version: the asset's own manifest decides. Private releases, pinned release URLs (`/releases/download/<tag>/...`) and other archive hosts are out of scope.

For an update, the saved latest URL remains the dependency, but the package manager is never asked to fetch it. The checked bytes are downloaded once, verified against the inspected digest, and written to a content-addressed staging archive; the Plugin Manager installs that archive with activation deferred, and a later artifact never overwrites the archive an earlier successful resolution still names. The installed tree digest and version are checked against the staged archive before the Host is asked to enable it, so different bytes never enter the live profile. The lockfile keeps the stable specifier and points its version at the staged file with the inspected integrity; the updater records that exact resolution and re-states it only while the installed tree still matches. A host with live module replacement activates the new code without moving the package directory; a host without it reports `restart-required`. A `pnpm install --frozen-lockfile` with an empty store reproduces exactly the staged release, even after the moving link advances or disappears.

Pre-update backups live under `~/.dsh/plugin-updater/backups/`. They are published under a content-addressed name and never overwritten, so a lockfile or recovery record that names one keeps a readable, digest-matching archive. They are only used for recovery.

## Where it appears

One entry in the sidebar footer, above Settings. It shows how many plugins need attention, including plugins awaiting a reload and plugins whose check failed. A small dot marks a failed check; the refresh control starts a check without opening anything, and the entry indicates when an update is running.

## Configuration

Both lists live in the Settings tab of the panel, stored in the plugin configuration:

- **Trusted repositories**: `host/owner/repo` entries. Trust is per repository, never per account, and a wildcard is refused. Approving a build script writes only the exact key the package manager reported.
- **Ignored updates**: an ignored git update is identified by its commit and an ignored release or registry update by its version, so a later, different update is reported again.

Every git candidate whose repository is not trusted offers **Trust this repository** on its own row. Nothing is trusted until you use that action or confirm the same repository from a build approval request.

## Limitations

- It does not update DeepSeek Harness itself.
- It does not install new plugins; use the application's own installation dialog for that.
- A release source must be a public GitHub `/releases/latest/download/<asset>.tgz` link. Private releases, pinned tag URLs and other archive hosts are not checked.
- The lockfile importer keeps the moving latest URL while its version and package entry name the staged archive with the inspected digest. A frozen install with an empty store reproduces the installed release after a newer one is published. A manual `pnpm` command outside the updater may rewrite that resolution; the updater re-states it only when the installed tree still matches the recorded digest, and never relabels changed bytes.
- A release asset whose package name, manifest version, bundle declaration or Harness requirement is wrong is never offered; the row says why and offers a retry.
- The periodic check advances only while the interface is open. Opening the panel reads the current state; a detection starts at interface start, every 60 minutes, or when you ask for one. A check the host starts on its own is reflected when it finishes; the refresh control shows progress for checks started from the panel.
- A git update installs the new commit over the running plugin. When the host refuses that because it is executing the bundle, the plugin is removed and installed again, so it is briefly absent; the previous commit is restored if an attempt that removed it fails.
- A release update verifies the installed bytes before activation and can undo a removal: the previous package is written to a tarball, proved against the installed tree by path, mode, size and content, and revalidated if used. If that backup cannot be created faithfully, the update is refused before anything is replaced. Recovery edits only the candidate's dependency, selection and lockfile blocks, so an unrelated profile write is kept. If both the update and the recovery fail, both failures are reported and the backup path is included in **Copy details**.
- Code that the host cannot apply without a restart is reported as **Restart required** with the existing banner; the plugin never restarts the Harness or enables HMR to avoid it.
- Release notes need a local clone of the repository, kept in a cache of at most 100 MB. A repository larger than that is fetched again on each check.
- A registry plugin whose newer versions all reject the running DeepSeek Harness is listed with the reason and no update action; there is no override.
- It registers no agent tool; every operation is a user action.

## Requirements

- DeepSeek Harness `>=0.2.2-rc.1 <0.3.0-0`
- Node.js `>=22.19.0`
- `git` on `PATH` for git-installed plugins, and `pnpm` as the profile's package manager

## Development

Install the test-only peer first, then run the suite:

    npm install
    npm test

That install is for the tests alone: the plugin has no runtime dependency and
needs no build step. Without it, the tests that load the browser bundle skip
rather than fail, because zod is supplied by the host profile at runtime.

## License

MIT
