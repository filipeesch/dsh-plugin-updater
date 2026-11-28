# Install checklist

Run these steps in order. Report what you see; anything that differs from the expected result is a defect worth fixing before this plugin is trusted with updates.

## 1. Install

```
dsh plugin --profile web add github:filipeesch/dsh-plugin-updater
```

**Expect:** the command succeeds and prints no build-script approval request. This package has no build script, so its own installation must never need one. If it asks, stop and report it — that is the circularity this design avoids.

**Verify the dependency** in `~/.dsh/profiles/web/package.json`:

```json
"dsh-plugin-updater": "github:filipeesch/dsh-plugin-updater"
```

## 2. Restart and check the entry

Restart DeepSeek Harness fully, then look at the sidebar.

**Expect, expanded sidebar:** an entry reading **Plugin Updater**, directly above **Settings**, with an upward-arrow icon, the label on the left, and on the right the count and a refresh button. A failed check is a small amber dot beside the count, not a sentence.

**Expect, collapsed rail (56px):** the upward-arrow icon with a small count badge in its bottom-right corner; the amber dot when a check failed; a progress ring while work runs.

**Expect, panel list:** `Plugin Updater` does **not** appear among Plugins and Tasks, and it is **not** in the overflow menu. This is intentional: it lives in the footer.

## 3. First check

Wait a few seconds after start, or click the refresh button.

**Expect:** the count settles on the number of plugins needing attention. The refresh icon spins while the check runs and the previous count stays visible.

If the count is 0 and nothing is pending, that is a valid result — the profile may have been updated since.

## 4. Open the panel

Click the icon or the label.

**Expect:** a panel opens in the main column, centered, with the title **Plugin Updater**, a one-line summary of pending work, the last check, and two equal-width tabs: **Updates** and **Settings**. The Updates tab is selected and is operable with the arrow keys.

**Expect a toolbar above the list** with **Check now** and **Update all**. The toolbar stays visible while the list scrolls.

**Expect one flat row per pending plugin**, separated by hairlines, showing the name, a source chip (`GitHub` / `Release` / `npm` / `Local`), the version change (`0.34.0 → 0.35.0`) or a commit count when the version did not move, a status badge and the row action.

**Expect a plugin installed from a public GitHub release TGZ** to be labelled **Release** and compared by the version inside the asset, not by the release tag. A newer, compatible asset shows `0.1.3 → 0.1.4` and **Update**; an asset that cannot be read shows its own reason and **Try again**, never "unreachable Git repository".

**Expect "Show changes" and "Show output"** on a git row. Open both in a wide panel column: they sit side by side; narrow the panel and they stack, each still scrolling inside the row.

**Expect a candidate whose every newer version rejects this Harness to show "No compatible version"** with the reason and no Update action.

## 5. Trust a repository from its row

On a git row, look for **Trust this repository**.

**Expect:** the action appears only for a git candidate whose repository is not trusted. Activate it and confirm the repository appears under **Settings → Trusted repositories**.

**Expect:** no first-use confirmation dialog appears. Trust is offered per row now, and nothing is trusted until you use that action or choose **Always allow** on an approval request.

## 6. Update one plugin

Back on **Updates**, click **Update** on a row and watch closely.

**Expect the row to show the current step**: Checking, Installing, Removing or Restoring. **Show output** reveals the package manager lines and keeps appending while the step runs.

**Expect the plugin to stay installed while the new commit installs.** On a host with hot module replacement the first attempt is refused and the plugin is removed before the retry; on a host without it, the new commit installs over the running one and the result asks for a restart.

**Expect a completion notice** at the top of the window even if you close the panel, and a **View details** action that opens the panel.

**Expect the finished row to stay** with an **Updated** (or **Failed**) badge and a dismiss control. The next manual check clears it; an automatic check does not.

**Critical check — run this after a git update:**

```
grep dsh-kanban ~/.dsh/profiles/web/package.json
```

**Expect** exactly `"dsh-kanban": "github:filipeesch/deepseek-harness-kanban"` — **with no `#<sha>` at the end** when the profile saved a branch. A pinned commit here is a serious defect: it would silently stop this plugin from ever detecting a future update.

Then let a check run again and confirm the row does **not** come back as pending for the same commit.

**For a release TGZ update**, run:

```
grep dsh-design ~/.dsh/profiles/web/package.json
grep -A3 'dsh-design' ~/.dsh/profiles/web/pnpm-lock.yaml
```

**Expect** the dependency to still be the original `https://github.com/.../releases/latest/download/dsh-design-bundle.tgz` link, and the lockfile entry to name the new version and the release's integrity while keeping that same latest URL. A pinned tag URL there is a defect: the next check would no longer follow new releases.

## 7. Build approval path

Optional but valuable. Use a git plugin whose installation needs a build script, from a repository that is not trusted.

**Expect:** the candidate is restored, its row shows **Needs approval** with a card naming the exact entries, and the card offers **Allow and install**, **Always allow <repository>** and **Not now**. The other candidates in a batch continue.

**Expect:** **Allow and install** completes the update with exactly those entries; **Always allow** also adds the repository under Settings; **Not now** leaves the previous version installed.

## 8. Restart behaviour

**Expect one of two outcomes, both driven by the Host:**

- **Updated** (or **Reloaded** for a local directory) with no banner: the new code is running in this process. Open the browser panel after the update and confirm the row keeps that label until you dismiss it.
- **Restart required** with the amber banner and the toast sentence: the Host saved the change but cannot apply it live. The row also carries **The Host applies the updated code after a restart.** Restart DSH and confirm the banner is gone.

If no notice appeared, that is also correct: it is shown only when the host actually reports that a restart is required. A release TGZ, git or registry update must never enable HMR or restart DSH to avoid the notice.

## 9. Failure path

Optional but valuable. Pick a git plugin and temporarily point it at a commit that cannot install, or disconnect the network mid-update.

**Expect:** the row reports **Failed** (nothing was replaced, the installed version is left in place) or **Restored** (the previous version was reinstalled), with the host's code and diagnostic instead of a generic sentence, the output opens by itself, **Copy details** puts that diagnosis on the clipboard, and the plugin still works afterwards. The `package.json` value must again end with no pinned commit for a branch-tracking git source.

For a release TGZ, the same failure path restores the previous release from `~/.dsh/plugin-updater/backups/`. **Copy details** names that backup when the recovery itself failed. An update that replaces the package and then fails to activate must report **Failed**, never a successful update awaiting restart.

## What I could not verify

The component tests cover the panel's model, store, and host contract, but these need the running interface:

- the live step and streamed output against a real package manager run
- the completion notice while the panel is closed
- the approval card against a genuinely blocked build script
- both themes at the real window width

Steps 2 through 9 above cover them. If any fails, report the step and what you saw.
