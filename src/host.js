/**
 * The Host service behind the panel.
 *
 * One object owns the whole feature on the Host side: reading the profile,
 * running checks, applying updates, and persisting the two lists. Client and any
 * future caller go through it, so the operations exist once.
 * @module dsh-plugin-updater/host
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { reloadLocal, updateGit, updateRelease, updateRegistry } from './apply.js'
import { decideBuildApproval } from './approve.js'
import { runBatch } from './batch.js'
import { runCheck } from './check.js'
import { CloneCache } from './clone-cache.js'
import { readConfig, mergeConfig } from './config.js'
import { describeFailure } from './diagnosis.js'
import { newestModification, readBundles, readInstalledCommits, readInstalledManifest, readSelection } from './profile.js'
import { readManifest, restoreLockBlocks, writeExactResolution, writeFileResolution } from './profile-files.js'
import { treeDigestOfDirectory } from './archive.js'
import { readReleaseRecord } from './release-record.js'
import { inspectReleaseAsset } from './release.js'
import { CheckScheduler } from './schedule.js'
import { parseDependency } from './spec.js'
import { addTrusted, isTrusted, parseTrustedRepository } from './trust.js'

/** How a check is asked for. */
const TRIGGERS = new Set(['startup', 'interval', 'manual'])

/**
 * The updater service.
 */
export class UpdaterService {
  /**
   * @param {{
   *   profileDir: string,
   *   cacheDir?: string,
   *   backupDir?: string,
   *   releaseInspector?: Function,
   *   pluginManager: object,
   *   config: () => object,
   *   writeConfig: (patch: object) => Promise<void>,
   *   emit: (event: string, payload: object) => void,
   *   log?: {warn?: (...args: unknown[]) => void, info?: (...args: unknown[]) => void}
   * }} options Host wiring.
   */
  constructor(options) {
    this.profileDir = options.profileDir
    this.pluginManager = options.pluginManager
    this.configOf = options.config
    this.writeConfig = options.writeConfig
    this.emit = options.emit
    this.log = options.log ?? {}
    this.cache = new CloneCache({ directory: options.cacheDir ?? join(homedir(), '.dsh', 'plugin-updater', 'clones') })
    this.backupDir = options.backupDir ?? join(homedir(), '.dsh', 'plugin-updater', 'backups')
    // The release inspector is a seam for tests: it is the only part of a
    // release check that reaches the network.
    this.releaseInspector = options.releaseInspector ?? inspectReleaseAsset
    this.releaseStage = options.releaseStage
    // The running Harness version is a host fact read once: every release check
    // needs it to judge compatibility, and it cannot change in this process.
    this.hostVersion = undefined
    this.hostStart = Date.now()
    this.lastCheck = undefined
    this.restartRequired = []
    // A saved spec that could not be reset leaves detection comparing a commit
    // with itself, so the warning must survive the reload that follows an
    // update. Keyed by candidate name; cleared when a later update of the same
    // candidate resets the spec successfully.
    this.specRestoreFailures = new Map()
    this.cancellation = undefined
    this.checkFailure = undefined
    // One queue or single update at a time, exposed to the panel while it runs:
    // the client cannot see the host's own progress events, so the records here
    // are what the snapshot polls.
    this.run = undefined
    this.runSequence = 0
    // A re-check must not overlap a detection started elsewhere; this holds the
    // in-flight re-check so a detection can wait for it.
    this.rechecking = undefined
    // A build approval the user still has to decide. The keys and the target
    // stay on the host; the client only names the candidate and the decision.
    this.pendingApprovals = new Map()
    // Operations that write the profile are serialized across the service.
    this.operationQueue = Promise.resolve()
    // The installation inventory is read once per host start: it cannot change
    // while the process runs.
    this.shipped = undefined
    this.scheduler = new CheckScheduler({
      check: () => this.check(),
      onStateChange: (state) => {
        // A cycle that threw keeps the last result but must not present it as
        // current; the snapshot reads this to mark the entry.
        this.checkFailure = state.running === true || state.current !== false
          ? undefined
          : (state.failure ?? 'the check failed')
        this.emit('plugin-updater/check-state', state)
      },
    })
  }

  /**
   * Read the configuration into its normalised form.
   * @returns {object} Trusted repositories and ignored updates.
   */
  config() {
    return readConfig(this.configOf())
  }

  /**
   * The packages the Harness installation itself supplies.
   *
   * A bundle that ships with the application is not the profile's to replace, so
   * it is never offered as a candidate. The Host reports this as
   * `BundleInfo.availability === 'installation'`. Reading the inventory is
   * best-effort: a Host without `listBundles` simply supplies no exclusion.
   * @returns {Promise<(name: string) => boolean>} A predicate over bundle names.
   */
  async installedByHarness() {
    if (this.shipped !== undefined) return this.shipped
    const names = new Set()
    try {
      const listed = await this.pluginManager.listBundles?.()
      const bundles = Array.isArray(listed) ? listed : []
      for (const bundle of bundles) {
        if (bundle?.availability === 'installation' && typeof bundle.name === 'string') names.add(bundle.name)
      }
      // The same inventory answers the running version: an official bundle the
      // installation supplies follows the Harness release, so one read is enough
      // and a check never asks the Host twice.
      const installed = bundles.filter((bundle) => bundle?.availability === 'installation'
        && typeof bundle.version === 'string')
      const base = installed.find((bundle) => bundle.name === '@deepseek-ai/dsh-base')
      const official = installed.find((bundle) => bundle.official === true)
      const version = (base ?? official)?.version
      if (typeof version === 'string' && version !== '') this.hostVersion = version
    } catch (error) {
      // A failure is NOT cached. The inventory is stable once read, but a read can
      // fail transiently — at startup, under a file lock, across an HMR restart —
      // and caching that would leave a bundle the Harness ships updatable for the
      // rest of the process. Retrying next cycle costs one call.
      this.log.warn?.('Plugin Updater: could not read the installation inventory', error)
      return providesNothing
    }
    this.shipped = (name) => names.has(name)
    return this.shipped
  }

  /**
   * The running DeepSeek Harness version, for judging a release asset.
   *
   * The Host exposes no version service to a third-party plugin; the installation
   * does report the bundles it supplies, and an official bundle's version is the
   * runtime's. The base bundle decides when it is listed, and any other official
   * installation bundle is a fallback. An unreadable inventory yields no version,
   * and a candidate is then judged only by the Host at installation time.
   * @returns {Promise<string|undefined>} The version, when it is known.
   */
  async runtimeVersionOf() {
    // Reading the inventory is what establishes the version, and a successful
    // read is cached with the shipped-bundle predicate; a failed one is retried
    // by the next check instead of leaving the feature blind for the process.
    await this.installedByHarness()
    return this.hostVersion
  }

  /**
   * Re-state the exact resolutions this updater has recorded.
   *
   * A later package operation lets pnpm re-resolve a tarball dependency's URL
   * back to the moving link. The record this updater keeps is the durable copy
   * of the verified artifact, so the lockfile is repaired after every operation
   * the updater runs, not only after the release update itself.
   * @returns {Promise<void>}
   */
  async reassertReleaseResolutions() {
    const record = await readReleaseRecord(this.profileDir)
    for (const [name, entry] of Object.entries(record)) {
      try {
        const installed = await readInstalledManifest(this.profileDir, name)
        if (installed.name !== name || installed.version !== entry.version) continue
        const manifest = await readManifest(this.profileDir)
        if (manifest?.dependencies?.[name] !== entry.spec) continue
        if (typeof entry.treeDigest === 'string') {
          const tree = await treeDigestOfDirectory(join(this.profileDir, 'node_modules', ...name.split('/')))
          if (tree.ok !== true || tree.digest !== entry.treeDigest) {
            // The installed bytes changed under the same version/spec. Relabelling
            // the lockfile with the old provenance would be a false record.
            this.log.warn?.('Plugin Updater: ' + name + ' no longer matches its recorded artifact; not re-stating the exact resolution')
            continue
          }
        }
        if (entry.lock !== undefined) {
          const block = await restoreLockBlocks(this.profileDir, name, entry.lock)
          if (block.ok !== true) {
            this.log.warn?.('Plugin Updater: could not restore the recorded lockfile blocks of ' + name + ': ' + block.reason)
            continue
          }
        }
        const result = typeof entry.file === 'string'
          ? await writeFileResolution(this.profileDir, name, entry.spec)
          : await writeExactResolution(this.profileDir, name, entry)
        if (result.ok !== true) this.log.warn?.('Plugin Updater: re-state refused: ' + result.reason)
      } catch (error) {
        this.log.warn?.('Plugin Updater: could not re-state the exact resolution of ' + name, error)
      }
    }
  }

  /**
   * Run one check.
   * @returns {Promise<object>} The check outcome.
   */
  async check() {
    // The interval scheduler does not go through refresh(), so it needs the
    // same wait as a manual check.
    if (this.rechecking !== undefined) await this.rechecking.catch(() => {})
    const shipped = await this.installedByHarness()
    const bundles = await readBundles(this.profileDir, parseDependency, { installationProvides: shipped })
    const commits = await readInstalledCommits(this.profileDir)
    // Record the installed commit on each candidate: it is what a failed update
    // restores to, and the lockfile is the only place it appears.
    attachInstalledCommits(bundles, commits)
    const { ignoredUpdates } = this.config()
    const runtimeVersion = await this.runtimeVersionOf()
    const result = await runCheck({
      candidates: bundles,
      commits,
      cache: this.cache,
      ignored: ignoredUpdates,
      listVersions: (name) => this.pluginManager.listVersions(name),
      inspectRelease: (request) => this.releaseInspector({
        name: request.name,
        url: request.url,
        ...runtimeVersion === undefined ? {} : { runtimeVersion },
      }),
    })
    const reloads = await this.findReloads(bundles)
    this.lastCheck = {
      ...result,
      candidates: bundles,
      reloads,
      total: result.updates.length + reloads.length + result.unchecked.length,
    }
    this.pruneApprovals()
    return this.lastCheck
  }

  /**
   * Local plugins whose files are newer than this Host's start.
   * @param {readonly {name: string, parsed: object}[]} bundles Installed bundles.
   * @returns {Promise<object[]>} Candidates needing a reload.
   */
  async findReloads(bundles) {
    const { newestModification } = await import('./profile.js')
    // A local bundle that is not selected is not running, so there is no stale
    // code to reload and offering one would switch a deselected plugin on.
    const selected = new Set(await readSelection(this.profileDir).catch(() => []))
    const reloads = []
    for (const bundle of bundles) {
      if (!selected.has(bundle.name)) continue
      const parsed = /** @type {{kind: string, path?: string}} */ (bundle.parsed)
      if (parsed.kind !== 'local' || parsed.path === undefined) continue
      const newest = await newestModification(parsed.path, ['package.json', 'index.js', 'client.js', 'cordis.patch.yml'])
      if (newest === undefined || newest <= this.hostStart) continue
      reloads.push({ name: bundle.name, kind: 'local', state: 'update', installed: bundle.version, path: parsed.path })
    }
    return reloads
  }

  /**
   * The most recent check, asking for one when none has run.
   * @returns {Promise<object>} The check outcome.
   */
  async snapshot() {
    if (this.lastCheck === undefined) {
      // A first check can fail — a new profile has no manifest to read. The
      // scheduler already recorded that as `checkFailure`; letting the rejection
      // escape would show a generic error instead of the "state is unknown"
      // answer the spec asks for on a first run.
      await this.scheduler.run('startup').catch(() => {})
    }
    const current = this.lastCheck ?? { updates: [], reloads: [], unchecked: [], ignored: [], total: 0 }
    const usage = await this.cache.usage()
    return {
      ...current,
      restartRequired: this.currentRestartRequired(),
      specRestoreFailed: this.currentSpecRestoreFailures(),
      cache: usage,
      running: this.scheduler.isRunning(),
      run: this.currentRun(),
      approvals: this.currentApprovals(),
      // A cycle that threw leaves the previous counts in place; reporting them as
      // current would read as "all good" on a failure.
      current: this.checkFailure === undefined,
      ...this.checkFailure === undefined ? {} : { lastFailure: this.checkFailure },
      ...this.config(),
    }
  }

  /**
   * Run a check on demand.
   * @returns {Promise<object>} The check outcome.
   */
  async refresh() {
    // A re-check updates the same result set; starting a detection while it
    // reads the profile would let the two merge from different starts.
    if (this.rechecking !== undefined) await this.rechecking.catch(() => {})
    await this.scheduler.run('manual')
    return this.snapshot()
  }

  /**
   * Refresh after an update without letting a failed check discard the result.
   *
   * The update already applied; if the following check cannot read the profile
   * or the network, the settled outcome is still the answer, and the next check
   * reports the state.
   * @returns {Promise<void>}
   */
  async refreshQuietly() {
    try {
      await this.refresh()
    } catch (error) {
      this.log.warn?.('Plugin Updater: the check after an update failed', error)
    }
  }

  /**
   * Check one failed candidate without running detection for the others.
   *
   * The full check waits for a running cycle first: starting a second detection
   * is what the scheduler refuses, and a retry that silently did nothing would
   * read as a dead control.
   * @param {{name?: string}} [request] Candidate name.
   * @returns {Promise<object>} The snapshot after the candidate's result was merged.
   */
  async recheck(request = {}) {
    const name = typeof request.name === 'string' ? request.name : ''
    if (name === '') throw new Error('recheck needs the name of an installed plugin')
    if (this.rechecking !== undefined) await this.rechecking.catch(() => {})
    const work = this.performRecheck(name)
    this.rechecking = work
    try {
      return await work
    } finally {
      if (this.rechecking === work) this.rechecking = undefined
    }
  }

  /**
   * Check one named candidate and merge its result into the last check.
   * @param {string} name Candidate name.
   * @returns {Promise<object>} The snapshot afterwards.
   */
  async performRecheck(name) {
    await this.scheduler.whenIdle()
    const shipped = await this.installedByHarness()
    const bundles = await readBundles(this.profileDir, parseDependency, { installationProvides: shipped })
    const commits = await readInstalledCommits(this.profileDir)
    // Every candidate keeps its installed commit: a later failed update of a
    // neighbour must restore the commit it was installed at, not the moving
    // spec.
    attachInstalledCommits(bundles, commits)
    const candidate = bundles.find((entry) => entry.name === name)
    if (candidate === undefined) throw new Error(`${name} is not an installed plugin candidate`)
    const { ignoredUpdates } = this.config()
    const runtimeVersion = await this.runtimeVersionOf()
    const result = await runCheck({
      candidates: [candidate],
      commits,
      cache: this.cache,
      ignored: ignoredUpdates,
      listVersions: (bundleName) => this.pluginManager.listVersions(bundleName),
      inspectRelease: (request) => this.releaseInspector({
        name: request.name,
        url: request.url,
        ...runtimeVersion === undefined ? {} : { runtimeVersion },
      }),
    })
    if (this.lastCheck === undefined) {
      this.lastCheck = {
        ...result,
        candidates: bundles,
        reloads: [],
        total: result.updates.length + result.unchecked.length,
      }
    } else {
      const updates = this.lastCheck.updates.filter((entry) => entry.name !== name)
      const blocked = (this.lastCheck.blocked ?? []).filter((entry) => entry.name !== name)
      const ignored = this.lastCheck.ignored.filter((entry) => entry.name !== name)
      const unchecked = this.lastCheck.unchecked.filter((entry) => entry.name !== name)
      updates.push(...result.updates)
      blocked.push(...result.blocked)
      ignored.push(...result.ignored)
      unchecked.push(...result.unchecked)
      this.lastCheck = {
        ...this.lastCheck,
        candidates: bundles,
        updates,
        blocked,
        ignored,
        unchecked,
        total: updates.length + this.lastCheck.reloads.length + unchecked.length,
      }
    }
    this.pruneApprovals()
    return this.snapshot()
  }

  /**
   * Update one candidate.
   *
   * The gateway passes named wire arguments as one object per declared
   * parameter, and the `updateOne` descriptor declares a single `request`, so
   * this method takes that object rather than a bare name.
   * @param {{name?: string, signal?: AbortSignal}} [request] Candidate name and cancellation.
   * @returns {Promise<object>} The outcome for that candidate.
   */
  /**
   * Serialize the operations that write the profile.
   *
   * The Host's package operations are serialized against each other, but the
   * updater's own recovery writes happen around them. Running two updater
   * operations at once would let one recovery race another install, so they are
   * queued here rather than relying on the package manager's lock alone.
   * @param {() => Promise<object>} operation The operation.
   * @returns {Promise<object>} Its result.
   */
  serialized(operation) {
    const run = this.operationQueue.then(operation, operation)
    this.operationQueue = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Update one installed bundle.
   * @param {{name?: string, signal?: AbortSignal}} request The candidate.
   * @returns {Promise<object>} The outcome.
   */
  async updateOne(request = {}) {
    return this.serialized(() => this.performUpdateOne(request))
  }

  /**
   * Update one installed bundle, already inside the serialized queue.
   * @param {{name?: string, signal?: AbortSignal}} request The candidate.
   * @returns {Promise<object>} The outcome.
   */
  async performUpdateOne(request = {}) {
    const name = typeof request.name === 'string' ? request.name : ''
    if (name === '') throw new Error('updateOne needs the name of an installed plugin')
    const state = this.candidateState(name)
    const item = { name, kind: state.kind }
    // A single update is cancellable too, so it needs the same owned controller
    // the queue has.
    const own = new AbortController()
    this.cancellation = own
    const signal = request.signal === undefined ? own.signal : AbortSignal.any([request.signal, own.signal])
    const requestId = this.newRequestId(name)
    this.beginRun()
    this.setRunCurrent(name, this.initialStep(state.kind), requestId)
    try {
      const result = await this.runItem(item, state, { signal, requestId })
      this.noteRunResult(name, result)
      if (result?.outcome === 'updated' || result?.outcome === 'reloaded') await this.refreshQuietly()
      return result
    } finally {
      this.finishRun()
      if (this.cancellation === own) this.cancellation = undefined
    }
  }

  /**
   * Update every pending candidate in one queue.
   * @param {{signal?: AbortSignal}} [request] Cancellation.
   * @returns {Promise<{results: object[], cancelled: boolean, skippedIgnored?: number}>} One result per candidate attempted.
   */
  /**
   * Update every pending candidate.
   * @param {{signal?: AbortSignal}} request The queue request.
   * @returns {Promise<object>} The batch outcome.
   */
  async updateAll(request = {}) {
    return this.serialized(() => this.performUpdateAll(request))
  }

  /**
   * Update every pending candidate, already inside the serialized queue.
   * @param {{signal?: AbortSignal}} request The queue request.
   * @returns {Promise<object>} The batch outcome.
   */
  async performUpdateAll(request = {}) {
    if (this.lastCheck === undefined) await this.scheduler.run('startup')
    const pending = [
      ...(this.lastCheck?.updates ?? []),
      ...(this.lastCheck?.reloads ?? []),
    ]
    const items = pending.map((entry) => ({ name: entry.name, kind: entry.kind }))
    // Ignored updates are deliberately not queued; the count travels so the
    // summary can say how many were left alone rather than silently omitting them.
    const skippedIgnored = (this.lastCheck?.ignored ?? []).length
    // One controller per queue, so `cancel` has something to abort. The caller's
    // own signal still cancels independently.
    const own = new AbortController()
    this.cancellation = own
    const signal = request.signal === undefined
      ? own.signal
      : AbortSignal.any([request.signal, own.signal])
    this.beginRun()
    try {
      const outcome = await runBatch({
        items,
        signal,
        // A precondition failure is one candidate's outcome, not the queue's.
        // `runItem` throws for a missing repository, a missing target commit, a
        // missing target version, and `updateGit` can throw while restoring the
        // saved spec. Left uncontained, any of those abandons every candidate
        // still queued and discards the results already produced, which is the
        // opposite of the "remaining candidates are still attempted" rule.
        run: async (item) => {
          const requestId = this.newRequestId(item.name)
          this.setRunCurrent(item.name, this.initialStep(item.kind), requestId)
          try {
            return await this.runItem(item, this.candidateState(item.name), { signal, requestId })
          } catch (error) {
            return {
              outcome: 'failed',
              step: 'prepare',
              reason: error instanceof Error ? error.message : String(error),
            }
          }
        },
        onResult: (name, result) => {
          this.noteRunResult(name, result)
          this.emit('plugin-updater/row-state', { name, result })
        },
      })
      if (outcome.results.some((entry) => entry.outcome === 'updated' || entry.outcome === 'reloaded')) {
        await this.refreshQuietly()
      }
      return { ...outcome, skippedIgnored }
    } finally {
      this.finishRun()
      if (this.cancellation === own) this.cancellation = undefined
    }
  }

  /**
   * The pending state of one candidate.
   * @param {string} name Candidate name.
   * @returns {object} The state, or a synthetic entry for an unknown name.
   */
  candidateState(name) {
    const all = [...(this.lastCheck?.updates ?? []), ...(this.lastCheck?.reloads ?? [])]
    const found = all.find((entry) => entry.name === name)
    if (found !== undefined) return found
    const bundle = this.lastCheck?.candidates?.find((entry) => entry.name === name)
    if (bundle === undefined) throw new Error(`${name} is not an installed plugin candidate`)
    const kind = /** @type {{kind: string}} */ (bundle.parsed).kind
    const normalized = kind === 'git' || kind === 'release' || kind === 'local' ? kind : 'registry'
    return { name, kind: normalized, state: 'update', installed: bundle.version }
  }

  /**
   * Run one candidate's update.
   * @param {{name: string, kind: string}} item The queue item.
   * @param {object} state Its checked state.
   * @param {{signal?: AbortSignal, requestId?: string, approvedBuilds?: string[]}} options
   *   Cancellation, the plugin manager request the steps are reported under, and
   *   approval keys already decided on the host.
   * @returns {Promise<object>} The outcome.
   */
  async runItem(item, state, options) {
    const announce = (phase) => {
      this.noteRunStep(item.name, phase)
      this.emit('plugin-updater/row-phase', { name: item.name, phase })
    }
    const bundle = this.lastCheck?.candidates?.find((entry) => entry.name === item.name)
    // The profile's own selection decides whether the bundle stays on: an update
    // never switches on a plugin the user had turned off.
    let selected = true
    try {
      selected = (await readSelection(this.profileDir)).includes(item.name)
    } catch {
      // A profile whose selection cannot be read keeps the Host's default.
    }
    let result
    if (item.kind === 'local') {
      // A local row can go stale between the check and the click: the bundle
      // may have been deselected, or its files may no longer be newer than this
      // process. Touching a deselected bundle would switch it on, so both are
      // checked and the action fails closed.
      const selected = (await readSelection(this.profileDir)).includes(item.name)
      if (!selected) {
        result = {
          outcome: 'failed',
          step: 'reload',
          failure: { code: 'not-selected', diagnostic: 'the local plugin is no longer enabled', restored: true },
          reason: 'the local plugin is no longer enabled',
        }
      } else {
        const parsed = /** @type {{path?: string}} */ (bundle?.parsed ?? {})
        const newest = typeof parsed.path === 'string'
          ? await newestModification(parsed.path, ['package.json', 'index.js', 'client.js', 'cordis.patch.yml'])
          : undefined
        result = newest === undefined || newest <= this.hostStart
          ? {
            outcome: 'failed',
            step: 'reload',
            failure: { code: 'no-changes', diagnostic: 'no newer files were found for this local plugin', restored: true },
            reason: 'no newer files were found for this local plugin',
          }
          : await reloadLocal({ name: item.name, host: this.pluginManager, onPhase: announce })
      }
    } else if (item.kind === 'release') {
      const parsed = /** @type {{url?: string}} */ (bundle?.parsed ?? {})
      if (typeof parsed.url !== 'string') throw new Error(item.name + ' has no release asset URL to update from')
      const identity = /** @type {{available?: string, digest?: string, downloadUrl?: string}} */ (state.identity ?? {})
      if (typeof identity.available !== 'string' || typeof identity.digest !== 'string') {
        throw new Error(item.name + ' has no verified release target; check again before updating')
      }
      const runtimeVersion = await this.runtimeVersionOf()
      result = await updateRelease({
        name: item.name,
        url: parsed.url,
        saved: bundle?.saved ?? parsed.url,
        target: {
          version: identity.available,
          digest: identity.digest,
          ...identity.downloadUrl === undefined ? {} : { downloadUrl: identity.downloadUrl },
        },
        profileDir: this.profileDir,
        backupDir: this.backupDir,
        host: this.pluginManager,
        ...options.requestId === undefined ? {} : { requestId: options.requestId },
        ...options.signal === undefined ? {} : { signal: options.signal },
        onPhase: announce,
        stage: this.releaseStage,
        inspect: (request) => this.releaseInspector({
          ...request,
          ...runtimeVersion === undefined ? {} : { runtimeVersion },
          ...options.signal === undefined ? {} : { signal: options.signal },
        }),
      })
    } else if (item.kind === 'git') {
      const parsed = /** @type {{repository?: string}} */ (bundle?.parsed ?? {})
      if (parsed.repository === undefined) throw new Error(`${item.name} has no repository to install from`)
      const identity = /** @type {{commit?: string}} */ (state.identity ?? {})
      if (identity.commit === undefined) throw new Error(`${item.name} has no target commit`)
      result = await updateGit({
        name: item.name,
        repository: parsed.repository,
        saved: bundle?.saved ?? `github:${parsed.repository.split('/').slice(1).join('/')}`,
        previousCommit: this.installedCommitOf(item.name),
        targetCommit: identity.commit,
        profileDir: this.profileDir,
        host: this.pluginManager,
        signal: options.signal,
        requestId: options.requestId,
        // A decision already made reaches the first attempt, so an authorised
        // replay never starts with the install the user rejected.
        initialApproval: options.approvedBuilds,
        enabled: selected,
        onPhase: announce,
        // Approval is decided against the repositories the user trusted, from
        // the keys the failed run itself reported. A decision already made on
        // the host replays those keys instead of asking again.
        decideApproval: options.approvedBuilds === undefined
          ? async (failure) => decideBuildApproval({
            pendingBuilds: /** @type {{pendingBuilds?: string[]}} */ (failure.value ?? {}).pendingBuilds,
            // A git failure reports the package result on the change itself; a
          // registry one nests it under the Host's update result.
          output: /** @type {{result?: {packageResult?: {output?: string}}, packageResult?: {output?: string}}} */ (failure.value ?? {}).result?.packageResult?.output
            ?? /** @type {{packageResult?: {output?: string}}} */ (failure.value ?? {}).packageResult?.output,
            repository: parsed.repository,
            trustedRepositories: this.config().trustedRepositories,
          })
          : async () => ({ decision: 'approve', keys: options.approvedBuilds }),
        approveBuilds: (keys, spec) => this.pluginManager.installBundle(spec, {
          approvedBuilds: keys,
          saveExact: true,
          enabled: selected,
          ...options.requestId === undefined ? {} : { requestId: options.requestId },
        }),
      })
    } else {
      const identity = /** @type {{available?: string}} */ (state.identity ?? {})
      if (identity.available === undefined) throw new Error(`${item.name} has no target version`)
      result = await updateRegistry({
        name: item.name,
        version: identity.available,
        // The registry that answered the version listing travels with the
        // candidate, so the update asks the same registry order the user saw.
        registry: /** @type {{registry?: string}} */ (identity).registry,
        host: this.pluginManager,
        requestId: options.requestId,
        onPhase: announce,
      })
    }
    this.noteSpecRestore(item.name, result)
    // Any package operation can let pnpm re-resolve a release tarball back to
    // the moving link; repairing the recorded exact resolutions here keeps them
    // durable across the updater's own git, registry and local operations.
    await this.reassertReleaseResolutions().catch(() => {})
    this.noteRestart(item.name, result)
    this.noteApproval(item, state, result)
    this.noteApprovedBuilds(item, result)
    // One diagnosis shape for both paths: the host's code and diagnostic, the
    // package manager output the failure produced, and whether the previous
    // version is back in place. The browser renders this instead of inspecting
    // plugin manager payloads.
    const failure = result?.failure ?? describeFailure(result)
    const output = failure.output
    // The outcome's own reason travels with the diagnosis: it is where the
    // recovery names the spec to reinstall, which no other field carries.
    const described = {
      ...failure,
      ...typeof result?.reason === 'string' && result.reason !== '' ? { reason: result.reason } : {},
    }
    // The outcome the browser receives is projected onto the fields the panel
    // reads. The approved entries, raw package results, and Host errors stay on
    // this side: the diagnosis and the output already carry what a row shows.
    return {
      ...wireOutcome(result),
      ...failure.code === undefined && failure.diagnostic === undefined && output === undefined ? {} : { failure: described },
      ...output === undefined ? {} : { output },
    }
  }

  /**
   * The commit a candidate is installed at, when known.
   * @param {string} name Candidate name.
   * @returns {string|undefined} The commit.
   */
  installedCommitOf(name) {
    const state = this.lastCheck?.candidates?.find((entry) => entry.name === name)
    return /** @type {{installedCommit?: string}} */ (state ?? {}).installedCommit
  }

  /**
   * A request id the plugin manager carries into its progress and log events.
   * @param {string} name Candidate name.
   * @returns {string} A fresh id for one attempt.
   */
  newRequestId(name) {
    this.runSequence += 1
    return `updater:${name}:${this.runSequence}`
  }

  /**
   * Start recording one queue or single attempt.
   * @returns {void}
   */
  beginRun() {
    this.run = { startedAt: Date.now(), current: undefined, results: [] }
  }

  /** @returns {void} Stop exposing the run record once the call settles. */
  finishRun() {
    this.run = undefined
  }

  /**
   * Name the candidate whose attempt is currently executing.
   * @param {string} name Candidate name.
   * @param {string} step Initial step.
   * @param {string} requestId The plugin manager request.
   * @returns {void}
   */
  setRunCurrent(name, step, requestId) {
    if (this.run === undefined) return
    this.run.current = { name, step, requestId }
  }

  /**
   * Advance the current step when the running candidate reports one.
   * @param {string} name Candidate name.
   * @param {string} step New step.
   * @returns {void}
   */
  noteRunStep(name, step) {
    if (this.run?.current?.name !== name) return
    this.run.current.step = step
  }

  /**
   * Record one settled candidate without waiting for the queue to finish.
   * @param {string} name Candidate name.
   * @param {object} result Outcome.
   * @returns {void}
   */
  noteRunResult(name, result) {
    if (this.run === undefined) return
    this.run.results.push({
      name,
      outcome: typeof result?.outcome === 'string' ? result.outcome : 'failed',
      ...typeof result?.reason === 'string' ? { reason: result.reason } : {},
      ...typeof result?.failure === 'object' && result.failure !== null
        ? { failure: /** @type {object} */ (result.failure) }
        : {},
    })
  }

  /**
   * The step a candidate starts on, by source.
   * @param {unknown} kind Candidate kind.
   * @returns {string} The step name.
   */
  initialStep(kind) {
    if (kind === 'local') return 'reloading'
    if (kind === 'git' || kind === 'release') return 'installing'
    return 'checking'
  }


  /**
   * The plugins whose update still needs a restart, restricted to installed ones.
   *
   * A plugin the user removed needs no restart, and listing it would ask for one
   * that changes nothing.
   * @returns {string[]} Candidate names awaiting a restart.
   */
  currentRestartRequired() {
    const installed = new Set((this.lastCheck?.candidates ?? []).map((entry) => entry.name))
    return this.restartRequired.filter((name) => installed.has(name))
  }

  /**
   * The pinned-spec warnings that still describe an installed plugin.
   *
   * A warning for a plugin the user has since removed would point at nothing, so
   * it is dropped rather than carried in every snapshot.
   * @returns {{name: string, reason: string}[]} One entry per affected candidate.
   */
  currentSpecRestoreFailures() {
    const installed = new Set((this.lastCheck?.candidates ?? []).map((entry) => entry.name))
    // Forget entries for plugins that are gone rather than only hiding them: a
    // filter bounds what the client sees but not what the process holds, and
    // nothing else ever removes an entry for a candidate the user uninstalled.
    for (const name of [...this.specRestoreFailures.keys()]) {
      if (!installed.has(name)) this.specRestoreFailures.delete(name)
    }
    return [...this.specRestoreFailures].map(([name, reason]) => ({ name, reason }))
  }

  /**
   * Record whether a candidate's saved spec was reset successfully.
   *
   * A spec left pinned to the commit just installed makes later detection
   * compare that commit with itself, so the update is reported as "current"
   * forever and the user never learns why. The failure is therefore kept until a
   * later update of the same candidate resets its spec, and it travels in the
   * snapshot so the panel still shows it after the reload that follows an
   * update.
   * @param {string} name Candidate name.
   * @param {object} result Outcome, possibly carrying `specRestoreFailed`.
   * @returns {void}
   */
  noteSpecRestore(name, result) {
    const reason = /** @type {{specRestoreFailed?: unknown}} */ (result).specRestoreFailed
    if (typeof reason === 'string' && reason !== '') {
      this.specRestoreFailures.set(name, reason)
      this.emit('plugin-updater/spec-restore-failed', { name, reason })
      return
    }
    this.specRestoreFailures.delete(name)
  }

  /**
   * Record a restart requirement reported by the host.
   *
   * The registry path nests the change under `result`, the git path returns it
   * directly, so both shapes are read. This is the only producer of the notice,
   * so missing one shape means the user is never told a restart is needed.
   * @param {string} name Candidate name.
   * @param {object} result Outcome carrying an application somewhere.
   * @returns {void}
   */
  noteRestart(name, result) {
    const nested = /** @type {{
     *   result?: {result?: {application?: string}, application?: string},
     *   application?: string,
     *   restore?: {result?: {application?: string}, application?: string}
     * }} */ (result)
    // A registry result nests the plugin manager's change under result.result.
    // A recovery can itself require a restart, which must be kept even when the
    // original attempt is reported as failed or cancelled.
    const applications = [
      nested.result?.result?.application,
      nested.result?.application,
      nested.application,
      nested.restore?.result?.application,
      nested.restore?.application,
      /** @type {{restoreActivation?: {application?: string}}} */ (nested).restoreActivation?.application,
    ]
    if (!applications.includes('restart-required')) return
    if (this.restartRequired.includes(name)) return
    this.restartRequired.push(name)
    this.emit('plugin-updater/restart-required', { name })
  }

  /**
   * Keep or drop the approval request a settled attempt produced.
   *
   * The keys and the target commit stay here, never in the client: approving
   * later replays exactly what the package manager reported for this attempt.
   * @param {{name: string, kind: string}} item The attempted candidate.
   * @param {object} state Its checked state.
   * @param {object} result The settled outcome.
   * @returns {void}
   */
  noteApproval(item, state, result) {
    if (item.kind !== 'git' || result?.outcome !== 'needsApproval') {
      this.pendingApprovals.delete(item.name)
      return
    }
    const bundle = this.lastCheck?.candidates?.find((entry) => entry.name === item.name)
    const parsed = /** @type {{repository?: string}} */ (bundle?.parsed ?? {})
    const identity = /** @type {{commit?: string}} */ (state?.identity ?? {})
    const keys = Array.isArray(result.needsApproval)
      ? result.needsApproval.filter((key) => typeof key === 'string' && key !== '')
      : []
    if (typeof parsed.repository !== 'string' || typeof identity.commit !== 'string' || keys.length === 0) {
      this.pendingApprovals.delete(item.name)
      return
    }
    this.pendingApprovals.set(item.name, {
      name: item.name,
      repository: parsed.repository,
      targetCommit: identity.commit,
      keys,
    })
  }

  /**
   * Record an approval in the Host log.
   *
   * The approved entries used to be row content, which made every update that
   * needed one noisier than the update itself. They stay here, where support can
   * find them, and never travel to the browser.
   * @param {{name: string, kind: string}} item The attempted candidate.
   * @param {object} result The settled outcome.
   * @returns {void}
   */
  noteApprovedBuilds(item, result) {
    // The apply layer keeps the entries on the outcome, because a replay that
    // failed may have persisted them before its installation failed; a plain
    // success echoes them on the change.
    const keys = Array.isArray(result?.approvedBuilds)
      ? result.approvedBuilds
      : /** @type {{result?: {approvedBuilds?: unknown}}} */ (result).result?.approvedBuilds
    if (!Array.isArray(keys) || keys.length === 0) return
    const bundle = this.lastCheck?.candidates?.find((entry) => entry.name === item.name)
    const repository = /** @type {{repository?: string}} */ (bundle?.parsed ?? {}).repository ?? 'an unknown repository'
    const message = `Plugin Updater: approved build scripts for ${repository} (${item.name}): ${keys.join(', ')}`
    // A Host logger without `info` still has `warn`, and an approval must never
    // disappear because of the level it was recorded at.
    if (typeof this.log.info === 'function') this.log.info(message)
    else this.log.warn?.(message)
  }

  /**
   * A detached copy of the run record.
   *
   * The snapshot is read repeatedly while a run executes; handing out the live
   * record would let a consumer hold a reference that keeps changing after it
   * read it, and would expose host state to mutation.
   * @returns {object|undefined} The run, or undefined when none is active.
   */
  currentRun() {
    if (this.run === undefined) return undefined
    return {
      startedAt: this.run.startedAt,
      ...this.run.current === undefined ? {} : { current: { ...this.run.current } },
      results: this.run.results.map((entry) => ({ ...entry })),
    }
  }

  /**
   * The pending approvals that still describe an installed plugin.
   * @returns {{name: string, repository: string, keys: string[], targetCommit: string}[]}
   *   One entry per undecided candidate.
   */
  currentApprovals() {
    const installed = new Set((this.lastCheck?.candidates ?? []).map((entry) => entry.name))
    return [...this.pendingApprovals.values()]
      .filter((pending) => installed.has(pending.name))
      .map((pending) => ({
        name: pending.name,
        repository: pending.repository,
        keys: pending.keys,
        targetCommit: pending.targetCommit,
      }))
  }

  /**
   * Drop approvals for plugins that are no longer installed.
   *
   * The request stays decidable after HEAD moves: the retained target is the
   * commit the user was asked about, and installing it is still a valid
   * decision. Only losing the plugin makes the request meaningless.
   * @returns {void}
   */
  pruneApprovals() {
    const candidates = new Set((this.lastCheck?.candidates ?? []).map((entry) => entry.name))
    for (const name of [...this.pendingApprovals.keys()]) {
      if (!candidates.has(name)) this.pendingApprovals.delete(name)
    }
  }


  /**
   * The commits the lockfile resolved, so a subsequent update knows what to
   * restore to.
   * @returns {Promise<void>}
   */
  async primeCommits() {
    const commits = await readInstalledCommits(this.profileDir)
    for (const [name, commit] of commits) {
      const bundle = this.lastCheck?.candidates?.find((entry) => entry.name === name)
      if (bundle !== undefined) /** @type {Record<string, unknown>} */ (bundle).installedCommit = commit
    }
  }

  /**
   * Replace the two persisted lists.
   *
   * Takes the gateway's single `request` object, which carries a partial write.
   * @param {{trustedRepositories?: unknown, ignoredUpdates?: unknown}} [request] Replacement values.
   * @returns {Promise<object>} The full snapshot afterwards, so a caller that
   *   replaces its state does not lose the pending list.
   */
  async saveConfig(request = {}) {
    const next = mergeConfig(this.configOf(), request)
    await this.writeConfig(next)
    this.emit('plugin-updater/config-changed', next)
    return this.snapshot()
  }

  /**
   * Trust the repository a candidate was installed from.
   *
   * The repository is read from the saved dependency spec on the host; a name
   * from the client never becomes a trust entry. Only a git candidate can be
   * trusted, and only for the exact host and path it names.
   * @param {{name?: string}} [request] Candidate name.
   * @returns {Promise<object>} The snapshot afterwards.
   */
  async trustRepository(request = {}) {
    const name = typeof request.name === 'string' ? request.name : ''
    if (name === '') throw new Error('trustRepository needs the name of an installed plugin')
    const candidate = this.lastCheck?.candidates?.find((entry) => entry.name === name)
    if (candidate === undefined) throw new Error(`${name} is not an installed plugin candidate`)
    const parsed = /** @type {{kind?: string, repository?: string}} */ (candidate.parsed ?? {})
    if (parsed.kind !== 'git' || typeof parsed.repository !== 'string') {
      throw new Error(`${name} is not installed from a git repository`)
    }
    const identity = parseTrustedRepository(parsed.repository)
    if (!identity.ok) throw new Error(`the repository of ${name} could not be read: ${identity.reason}`)
    const config = this.config()
    if (isTrusted(identity.repository, config.trustedRepositories)) return this.snapshot()
    const next = mergeConfig(this.configOf(), {
      trustedRepositories: addTrusted(config.trustedRepositories, identity.repository),
    })
    await this.writeConfig(next)
    this.emit('plugin-updater/config-changed', next)
    return this.snapshot()
  }

  /**
   * Decide a pending build-script approval.
   *
   * Allow replays the retained keys and target commit; always-allow trusts the
   * repository first; decline withdraws the request. The client supplies only
   * the candidate and the decision, never the keys.
   * @param {{name?: string, decision?: string}} [request] Candidate and decision.
   * @returns {Promise<{snapshot: object, result?: object}>} The snapshot and, for
   *   an applied decision, the outcome of the installation.
   */
  /**
   * Decide a pending build approval.
   * @param {{name?: string, decision?: string}} request The decision.
   * @returns {Promise<object>} The resulting snapshot.
   */
  async decideBuild(request = {}) {
    return this.serialized(() => this.performDecideBuild(request))
  }

  /**
   * Decide a pending build approval, already inside the serialized queue.
   * @param {{name?: string, decision?: string}} request The decision.
   * @returns {Promise<object>} The resulting snapshot.
   */
  async performDecideBuild(request = {}) {
    const name = typeof request.name === 'string' ? request.name : ''
    const decision = request.decision
    if (name === '') throw new Error('decideBuild needs the name of an installed plugin')
    if (decision !== 'allow' && decision !== 'always-allow' && decision !== 'decline') {
      throw new Error('decideBuild needs a decision of allow, always-allow, or decline')
    }
    const pending = this.pendingApprovals.get(name)
    if (pending === undefined) throw new Error(`${name} has no pending build approval`)
    if (decision === 'decline') {
      this.pendingApprovals.delete(name)
      return { snapshot: await this.snapshot() }
    }
    if (decision === 'always-allow') {
      const config = this.config()
      if (!isTrusted(pending.repository, config.trustedRepositories)) {
        const next = mergeConfig(this.configOf(), {
          trustedRepositories: addTrusted(config.trustedRepositories, pending.repository),
        })
        await this.writeConfig(next)
        this.emit('plugin-updater/config-changed', next)
      }
    }
    const state = this.candidateState(name)
    const target = {
      ...state,
      identity: { .../** @type {{identity?: object}} */ (state).identity, commit: pending.targetCommit },
    }
    const own = new AbortController()
    this.cancellation = own
    const requestId = this.newRequestId(name)
    this.beginRun()
    this.setRunCurrent(name, 'installing', requestId)
    try {
      const result = await this.runItem({ name, kind: 'git' }, target, {
        signal: own.signal,
        requestId,
        approvedBuilds: pending.keys,
      })
      this.noteRunResult(name, result)
      if (result?.outcome === 'updated' || result?.outcome === 'reloaded') await this.refreshQuietly()
      if (result?.outcome !== 'needsApproval') this.pendingApprovals.delete(name)
      return { snapshot: await this.snapshot(), result }
    } finally {
      this.finishRun()
      if (this.cancellation === own) this.cancellation = undefined
    }
  }

  /**
   * Attach the binding the gateway requires on a Remote service.
   *
   * The gateway refuses to dispatch a method when the receiver exposes no
   * `typertRemote` whose `service` is the receiver itself and whose `serviceKey`
   * and `namespace` match the descriptor's service. `TypertRemoteService` sets
   * this in its constructor; this service is a plain class because the host
   * entry is a function plugin, so it is attached explicitly.
   * @param {string} serviceKey The Cordis service key and wire namespace.
   * @returns {void}
   */
  bindRemote(serviceKey) {
    Object.defineProperty(this, 'typertRemote', {
      value: Object.freeze({ service: this, serviceKey, namespace: serviceKey }),
      enumerable: false,
      configurable: false,
      writable: false,
    })
  }

  /**
   * Abandon a running queue.
   *
   * Cancellation has to be owned here rather than delegated: the host's own
   * cancel reports `too-late` once it is applying, and the removal step accepts
   * no signal at all, so the queue itself is what decides not to start the next
   * candidate.
   * @returns {{cancelled: boolean}} Whether a queue was running.
   */
  cancel() {
    if (this.cancellation === undefined) return { cancelled: false }
    const requestId = this.run?.current?.requestId
    this.cancellation.abort()
    // The Host owns the package manager run; its cancellation is bounded and
    // reports `too-late` once the change is applying. Asking it to stop is what
    // keeps "cancelled" from being a local label on a running installation.
    if (typeof requestId === 'string' && typeof this.pluginManager.cancelInstall === 'function') {
      try {
        const answer = this.pluginManager.cancelInstall(requestId)
        if (typeof answer?.catch === 'function') answer.catch(() => undefined)
      } catch {
        // A Host without a cancellation window still stops at the next step.
      }
    }
    return { cancelled: true }
  }

  /**
   * Clear the clone cache.
   * @returns {Promise<object>} The full snapshot afterwards, so a caller that
   *   replaces its state does not lose the pending list.
   */
  async clearCache() {
    await this.cache.clear()
    return this.snapshot()
  }

  /**
   * Start the periodic check and run the first one.
   * @returns {void}
   */
  start() {
    this.scheduler.start()
    void this.primeCommits()
      .then(() => this.scheduler.run('startup'))
      .catch((error) => { this.log.warn('Plugin Updater: first check failed', error) })
  }

  /**
   * Stop the periodic check.
   * @returns {void}
   */
  stop() {
    this.scheduler.stop()
  }
}

/**
 * The harness home directory.
 *
 * A user can relocate it with `DSH_HOME`, and the host exposes the resolved path
 * as `dshHomePath`. Reading `~/.dsh` directly would write outside their harness
 * and is the one path that would bypass the profile this entry was handed.
 * @param {object} ctx Host context.
 * @returns {string} Absolute path to the harness home.
 */
function resolveHome(ctx) {
  const resolved = ctx.dshHomePath?.()
  if (typeof resolved === 'string' && resolved !== '') return resolved
  return join(homedir(), '.dsh')
}

/** A predicate that excludes nothing, for a Host without a readable inventory. */
const providesNothing = () => false

/**
 * Whether a value is a known check trigger.
 * @param {unknown} value Candidate trigger.
 * @returns {boolean} True when it is one.
 */
export function isTrigger(value) {
  return typeof value === 'string' && TRIGGERS.has(value)
}

/** The fields of a plugin manager change the browser is allowed to see. */
const WIRE_CHANGE_FIELDS = ['changed', 'application', 'stage', 'target', 'version', 'enabled', 'restartReason', 'bundle', 'failedAt']

/** The fields of a registry update result the browser is allowed to see. */
const WIRE_UPDATE_FIELDS = ['from', 'to', 'step']

/**
 * Project a settled outcome onto the fields the panel reads.
 *
 * The browser gets an allowlist, not the Host's raw payload: package results,
 * Host errors, and the approved build entries stay on this side. The diagnosis
 * and the output already carry what a row shows.
 * @param {unknown} result A settled outcome.
 * @returns {unknown} The outcome the browser may see.
 */
function wireOutcome(result) {
  if (typeof result !== 'object' || result === null) return result
  const out = /** @type {Record<string, unknown>} */ ({ ...result })
  delete out.approvedBuilds
  if (Object.hasOwn(out, 'result')) out.result = wireChangeOrUpdate(out.result)
  if (Object.hasOwn(out, 'restore')) out.restore = wireChangeOrUpdate(out.restore)
  return out
}

/**
 * Project either a plugin manager change or a registry update result.
 * @param {unknown} value The value.
 * @returns {unknown} Its projection.
 */
function wireChangeOrUpdate(value) {
  if (typeof value !== 'object' || value === null) return value
  if (!Object.hasOwn(value, 'application') && (Object.hasOwn(value, 'result') || Object.hasOwn(value, 'restore'))) {
    return wireUpdate(value)
  }
  return wireChange(value)
}

/**
 * Project a registry update result, keeping its nested attempts.
 * @param {object} value The update result.
 * @returns {object} Its projection.
 */
function wireUpdate(value) {
  const out = {}
  for (const field of WIRE_UPDATE_FIELDS) {
    if (Object.hasOwn(value, field)) out[field] = /** @type {Record<string, unknown>} */ (value)[field]
  }
  if (Object.hasOwn(value, 'result')) out.result = wireChange(/** @type {{result: unknown}} */ (value).result)
  if (Object.hasOwn(value, 'restore')) out.restore = wireChange(/** @type {{restore: unknown}} */ (value).restore)
  return out
}

/**
 * Project one plugin manager change onto the fields the panel reads.
 * @param {unknown} change The change.
 * @returns {unknown} Its projection.
 */
function wireChange(change) {
  if (typeof change !== 'object' || change === null) return change
  const out = {}
  for (const field of WIRE_CHANGE_FIELDS) {
    if (Object.hasOwn(change, field)) out[field] = /** @type {Record<string, unknown>} */ (change)[field]
  }
  return out
}

/**
 * Record the lockfile commit on every candidate.
 *
 * The lockfile is the only place an installed git commit appears, and an update
 * restores to it. Missing one candidate silently downgrades its restore path to
 * the moving spec.
 * @param {object[]} bundles Installed bundles.
 * @param {Map<string, string>} commits Package name to installed commit.
 * @returns {void}
 */
function attachInstalledCommits(bundles, commits) {
  for (const bundle of bundles) {
    const commit = commits.get(bundle.name)
    if (commit !== undefined) /** @type {Record<string, unknown>} */ (bundle).installedCommit = commit
  }
}

/**
 * Mount the plugin.
 * @param {object} ctx Host context.
 * @param {object} rawConfig Row configuration.
 * @returns {void}
 */
export function apply(ctx, rawConfig, bindOptions = { serviceKey: 'pluginUpdater' }) {
  const profileDir = ctx.profileContext?.dir ?? ctx.profileContext?.profileDir
  if (typeof profileDir !== 'string' || profileDir === '') {
    ctx.logger?.warn?.('Plugin Updater needs a profile directory; the entry stays inactive.')
    return
  }
  // The row's own configuration, read fresh on every access: the config editor
  // restarts the plugin after an edit, so a captured object would go stale.
  let rowConfig = rawConfig
  const service = new UpdaterService({
    profileDir,
    cacheDir: join(resolveHome(ctx), 'plugin-updater', 'clones'),
    backupDir: join(resolveHome(ctx), 'plugin-updater', 'backups'),
    pluginManager: ctx.pluginManager,
    config: () => rowConfig,
    writeConfig: async (next) => {
      // Written through the host's config editor so the profile patch file stays
      // the user's file: the plugin never reads or rewrites it itself.
      const entry = ctx.fiber?.entry
      const editor = ctx.get?.('configEditor')
      if (entry === undefined || editor === undefined) {
        throw new Error('configuration cannot be saved in this profile')
      }
      await editor.edit(entry, (current) => ({ ...current, ...next }))
      rowConfig = { ...rowConfig, ...next }
    },
    emit: (event, payload) => { ctx.emit(event, payload) },
    log: ctx.logger,
  })
  // Exposed as a Cordis service so the remote descriptors, whose `service` field
  // names this key, resolve to a live object rather than to nothing.
  ctx.provide?.('pluginUpdater', service)
  // The binding the gateway validates before it dispatches any endpoint.
  service.bindRemote(bindOptions.serviceKey)
  // Registering the descriptor set is what claims the endpoints at the gateway;
  // a Cordis service alone leaves every call unanswered.
  if (bindOptions.hostFace !== undefined) {
    ctx.effect(() => ctx.typert.register(bindOptions.hostFace), 'plugin-updater: typert')
  }
  ctx.effect(() => {
    service.start()
    return () => { service.stop() }
  }, 'plugin-updater: schedule')
}
