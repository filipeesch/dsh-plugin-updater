/**
 * Applying an update.
 *
 * A registry update delegates to the host, which already validates
 * compatibility and restores the previous version on failure. A git update tries
 * to install the new commit over the running package first and only removes it
 * when the host refuses that — the refusal is how a host that is executing a
 * bundle protects it. The interesting part is not installing but coming back:
 * a failed reinstallation must never be reported as a successful restoration,
 * and the saved dependency spec must end exactly as it began, because a spec
 * left pinned to a commit makes later detection compare that commit with itself
 * and report "current" forever.
 * @module dsh-plugin-updater/apply
 */

import { createHash } from 'node:crypto'
import { link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  downloadArchive, integrityOf, packPackageDirectory, readPackageManifestFromFile, treeDigestOfDirectory,
  treeDigestOfTgz,
} from './archive.js'
import { describeFailure, describeReason } from './diagnosis.js'
import { readInstalledManifest, readInstalledResolution } from './profile.js'
import {
  captureLockBlocks, readManifest, restoreClosure, restoreLockBlocks, writeDependency, writeFileResolution,
  writeSelection,
} from './profile-files.js'
import { readReleaseRecord, removeReleaseRecord, writeReleaseRecord } from './release-record.js'
import { inspectReleaseAsset } from './release.js'
import { movingSpec, pinnedSpec } from './spec.js'

/**
 * Save a dependency value back to its original form.
 *
 * The host writes the profile manifest during installation, always with the
 * spec it was given, so the original value is restored explicitly afterwards.
 * @param {{
 *   profileDir: string,
 *   name: string,
 *   saved: string
 * }} input What to restore.
 * @returns {Promise<{ok: true} | {ok: false, reason: string}>} Whether the restore succeeded.
 */
export async function restoreSavedSpec(input) {
  // The signature promises a result, and this runs inside the recovery path: a
  // rejection here would replace the report of what went wrong with a parse
  // error, and leave a pinned spec behind without saying so.
  try {
    const { readFile, writeFile } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const path = join(input.profileDir, 'package.json')
    const manifest = JSON.parse(await readFile(path, 'utf8'))
    const dependencies = manifest.dependencies ?? {}
    if (dependencies[input.name] === input.saved) return { ok: true }
    dependencies[input.name] = input.saved
    manifest.dependencies = dependencies
    await writeFile(path, `${JSON.stringify(manifest, undefined, 2)}\n`, { mode: 0o600 })
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Update a git-installed plugin.
 *
 * The pinned commit is installed over the running package first. A host that is
 * executing the bundle refuses that attempt before the package manager runs, and
 * only that refusal removes the package and retries. Any other failure stops
 * with the diagnosis and leaves the running package untouched. An explicit
 * approval decision arrives as `initialApproval`, so an already-authorised
 * replay does not start with an install the user already rejected.
 * @param {{
 *   name: string,
 *   repository: string,
 *   saved: string,
 *   previousCommit?: string,
 *   targetCommit: string,
 *   profileDir: string,
 *   host: {
 *     removeBundle: (name: string) => Promise<object>,
 *     installBundle: (spec: string, options?: object) => Promise<object>
 *   },
 *   decideApproval?: (failure: object) => Promise<{decision: 'none'|'approve'|'ask', keys: string[]}>,
 *   approveBuilds?: (keys: string[], spec: string) => Promise<object>,
 *   initialApproval?: string[],
 *   signal?: AbortSignal,
 *   requestId?: string,
 *   enabled?: boolean,
 *   onPhase?: (phase: string) => void
 * }} input Candidate facts and host capabilities. `enabled` preserves the
 *   profile's current bundle selection, so an update never switches on a plugin
 *   the user had turned off.
 * @returns {Promise<{
 *   outcome: 'updated'|'restored'|'failed'|'cancelled'|'needsApproval',
 *   step: 'remove'|'install'|'restore',
 *   result?: object,
 *   restore?: object,
 *   approvedBuilds?: string[],
 *   needsApproval?: string[],
 *   reason?: string
 * }>} The outcome, naming the last step that ran.
 */
export async function updateGit(input) {
  const announce = (phase) => input.onPhase?.(phase)
  const aborted = () => input.signal?.aborted === true
  const approved = Array.isArray(input.initialApproval) ? input.initialApproval : []

  if (aborted()) return cancelled('cancelled before installing')

  announce('installing')
  const first = await install(input, input.targetCommit, approved)
  if (succeeded(first)) return finished(input, first, approved)
  if (cancelledByHost(first) || aborted()) return cancelled()
  // Only the host's refusal to install over an installed package leads to a
  // removal. A network, package manager, or compatibility failure means the
  // target is not installable, and removing the working package would turn that
  // into an absence.
  if (!refusedAsInstalled(first)) return resolveFailure(input, first, false, approved)

  return removeAndInstall(input, first, approved)
}

/**
 * Remove the installed package and install the target again.
 *
 * Reachable in two cases only: the host refused the install-over attempt, or an
 * approved replay was refused the same way. Every path returns the saved spec
 * to its original form.
 * @param {object} input Candidate facts and host capabilities.
 * @param {{ok: boolean, value?: object, reason?: string}} cause The refusal.
 * @param {string[]} approved Approved entries to install with, unreachable without a decision.
 * @returns {Promise<object>} The outcome.
 */
async function removeAndInstall(input, cause, approved) {
  const aborted = () => input.signal?.aborted === true
  const announce = (phase) => input.onPhase?.(phase)
  if (aborted()) return cancelled('cancelled before installing')

  announce('removing')
  const removal = await settle(() => input.host.removeBundle(input.name))
  if (!succeeded(removal)) {
    const reverted = await restoreSavedSpec({ profileDir: input.profileDir, name: input.name, saved: input.saved })
    return {
      outcome: 'failed',
      step: 'remove',
      result: removal.value,
      reason: describeReason(removal.value) ?? reasonOf(removal),
      ...reverted.ok ? {} : { specRestoreFailed: reverted.reason },
    }
  }

  if (aborted()) return cancelled(undefined, await restore(input, cause))

  announce('installing')
  const retry = await install(input, input.targetCommit, approved)
  if (succeeded(retry)) return finished(input, retry, approved)
  if (cancelledByHost(retry) || aborted()) return cancelled(undefined, await restore(input, retry))
  // The approval was already granted for this install, so another decision would
  // be the same answer; the failure is final for this attempt.
  if (approved.length > 0) return recoveryOutcome(input, await restore(input, retry), retry, approved)
  return resolveFailure(input, retry, true, approved)
}

/**
 * Decide what a failed attempt becomes: an approval request, an approval
 * replay, a restoration, or a reported failure.
 *
 * An approval replay happens before any removal, so a blocked build script never
 * costs the running package; only an attempt that removed it is restored.
 * @param {object} input Candidate facts and host capabilities.
 * @param {{ok: boolean, value?: object, reason?: string}} cause The failed attempt.
 * @param {boolean} afterRemoval Whether the package is currently absent.
 * @param {string[]} approved Entries already authorised by the user.
 * @returns {Promise<object>} The outcome.
 */
async function resolveFailure(input, cause, afterRemoval, approved) {
  if (input.signal?.aborted === true) return cancelled(undefined, afterRemoval ? await restore(input, cause) : undefined)
  const approval = approved.length > 0
    ? { decision: 'approve', keys: approved }
    : input.decideApproval === undefined
      ? { decision: 'none', keys: [] }
      : await input.decideApproval(cause)
  if (approval.decision === 'approve' && approval.keys.length > 0 && input.approveBuilds !== undefined) {
    if (input.signal?.aborted === true) return cancelled(undefined, afterRemoval ? await restore(input, cause) : undefined)
    input.onPhase?.('approving')
    // Approving through the host both records the key and performs the install,
    // so its result is the installation attempt rather than a separate retry.
    const replay = await settle(() => input.approveBuilds(approval.keys, pinnedSpec(input.repository, input.targetCommit)))
    if (succeeded(replay)) return finished(input, replay, approval.keys)
    if (cancelledByHost(replay) || input.signal?.aborted === true) {
      return cancelled(undefined, afterRemoval ? await restore(input, replay) : undefined)
    }
    // The host can refuse the replay because the package is still installed;
    // that is the one refusal a removal may answer, even after a user decision.
    if (!afterRemoval && refusedAsInstalled(replay)) return removeAndInstall(input, replay, approval.keys)
    if (afterRemoval) return recoveryOutcome(input, await restore(input, replay), replay, approval.keys)
    return failedAttempt(input, replay, approval.keys)
  }

  if (approval.decision === 'ask') {
    const reason = approval.keys.length === 0 ? undefined : `build approval needed for ${approval.keys.join(', ')}`
    if (!afterRemoval) {
      // Nothing was removed, so the running package needs no restoration: the
      // question is asked over a package that still works.
      const unfixed = await restoreSavedSpec({ profileDir: input.profileDir, name: input.name, saved: input.saved })
      return {
        outcome: 'needsApproval', step: 'install',
        needsApproval: approval.keys,
        ...reason === undefined ? {} : { reason },
        ...unfixed.ok ? {} : { specRestoreFailed: unfixed.reason },
      }
    }
    // The plugin is currently absent, so it is restored before the user is asked:
    // a pending question must not leave an installed plugin missing.
    input.onPhase?.('restoring')
    const recovery = await restore(input, cause)
    return {
      outcome: 'needsApproval', step: 'restore', ...recoveryFields(recovery),
      needsApproval: approval.keys,
      ...reason === undefined ? {} : { reason },
    }
  }

  if (!afterRemoval) return failedAttempt(input, cause, approved)
  return recoveryOutcome(input, await restore(input, cause), cause, approved)
}

/**
 * Report a failed attempt that never removed the installed package.
 * @param {object} input Candidate facts and host capabilities.
 * @param {{ok: boolean, value?: object, reason?: string}} cause The failed attempt.
 * @param {string[]} [approved] Entries the host may have recorded before failing.
 * @returns {Promise<object>} The outcome.
 */
async function failedAttempt(input, cause, approved = []) {
  const unfixed = await restoreSavedSpec({ profileDir: input.profileDir, name: input.name, saved: input.saved })
  return {
    outcome: 'failed',
    step: 'install',
    result: cause.value,
    ...approvedSuffix(cause.value, approved),
    reason: describeReason(cause.value) ?? reasonOf(cause),
    ...unfixed.ok ? {} : { specRestoreFailed: unfixed.reason },
  }
}

/**
 * Report a successful installation and leave the dependency following HEAD.
 * @param {object} input Candidate facts and host capabilities.
 * @param {{ok: boolean, value?: object}} cause The applied attempt.
 * @param {string[]} [approved] Entries the host recorded for this installation.
 * @returns {Promise<object>} The outcome.
 */
async function finished(input, cause, approved = []) {
  const unfixed = await restoreSavedSpec({ profileDir: input.profileDir, name: input.name, saved: input.saved })
  return {
    outcome: 'updated',
    step: 'install',
    result: cause.value,
    ...approvedSuffix(cause.value, approved),
    ...unfixed.ok ? {} : { specRestoreFailed: unfixed.reason },
  }
}

/**
 * Report the outcome of a failed attempt together with its recovery.
 *
 * A recovery that failed is reported as a failure, never as a restoration: the
 * user must learn both that the update did not apply and that the previous
 * version could not be brought back.
 * @param {object} input Candidate facts and host capabilities.
 * @param {{restore?: object, restored: boolean, reason?: string, specRestoreFailed?: string}} recovery
 *   The reinstallation outcome.
 * @param {{ok: boolean, value?: object, reason?: string}} cause The failed attempt.
 * @param {string[]} [approved] Entries the host recorded before failing.
 * @returns {object} The outcome.
 */
function recoveryOutcome(input, recovery, cause, approved = []) {
  const fields = {
    ...recoveryFields(recovery),
    ...approvedSuffix(cause.value, approved),
  }
  if (recovery.restored) {
    return {
      outcome: 'restored',
      step: 'restore',
      ...fields,
      ...cause?.reason === undefined ? {} : { reason: cause.reason },
    }
  }
  return {
    outcome: 'failed',
    step: 'restore',
    result: cause.value,
    ...fields,
    reason: recovery.reason ?? describeReason(cause.value) ?? reasonOf(cause),
  }
}

/**
 * Build an outcome for a cancelled attempt.
 * @param {string} [reason] Why it was cancelled.
 * @param {{restore?: object, restored: boolean, reason?: string, specRestoreFailed?: string}} [recovery]
 *   The reinstallation outcome, when the package had been removed.
 * @returns {object} The outcome.
 */
function cancelled(reason, recovery) {
  return {
    outcome: 'cancelled',
    step: recovery === undefined ? 'install' : 'restore',
    ...recovery === undefined ? {} : recoveryFields(recovery),
    ...reason === undefined ? {} : { reason },
  }
}

/**
 * The fields a recovery contributes to an outcome.
 * @param {{restore?: object, restored?: boolean, reason?: string, specRestoreFailed?: string}} recovery
 *   The reinstallation outcome.
 * @returns {object} Its fields.
 */
function recoveryFields(recovery) {
  return {
    ...recovery.restore === undefined ? {} : { restore: recovery.restore },
    ...recovery.reason === undefined ? {} : { reason: recovery.reason },
    ...recovery.specRestoreFailed === undefined ? {} : { specRestoreFailed: recovery.specRestoreFailed },
  }
}

/**
 * The approved entries the host recorded for one attempt, for the audit log.
 * @param {unknown} change The plugin manager change.
 * @param {string[]} approved Entries this attempt asked to approve.
 * @returns {{approvedBuilds?: string[]}} The field, when the host confirmed any.
 */
function approvedSuffix(change, approved) {
  const recorded = /** @type {{approvedBuilds?: unknown}} */ (change ?? {})
  const keys = Array.isArray(recorded.approvedBuilds)
    ? recorded.approvedBuilds.filter((key) => typeof key === 'string')
    : approved
  return keys.length === 0 ? {} : { approvedBuilds: [...keys] }
}

/**
 * Install one exact commit over whatever is installed.
 * @param {{host: object, name: string, repository: string}} input Host and target.
 * @param {string} commit Commit to install.
 * @param {string[]} [approved] Build entries the user already allowed.
 * @returns {Promise<{ok: boolean, value?: object, reason?: string}>} The outcome.
 */
async function install(input, commit, approved = []) {
  return settle(() => input.host.installBundle(pinnedSpec(input.repository, commit), {
    saveExact: true, enabled: input.enabled !== false,
    ...input.requestId === undefined ? {} : { requestId: input.requestId },
    ...approved.length === 0 ? {} : { approvedBuilds: approved },
  }))
}

/**
 * Whether the host refused an attempt because the package is already installed.
 *
 * That refusal is the only signal that this host cannot install over the running
 * package; a thrown failure carries the same code on the error itself.
 * @param {{ok: boolean, value?: object}} result A settled attempt.
 * @returns {boolean} True when it was that refusal.
 */
function refusedAsInstalled(result) {
  const value = /** @type {{error?: {code?: string}, code?: string}} */ (result.value ?? {})
  return value.error?.code === 'already-installed' || value.code === 'already-installed'
}

/**
 * Whether the host reported that the attempt itself was cancelled.
 * @param {{ok: boolean, value?: object}} result A settled attempt.
 * @returns {boolean} True when the host cancelled it.
 */
function cancelledByHost(result) {
  return /** @type {{application?: string}} */ (result.value ?? {}).application === 'cancelled'
}

/**
 * Reinstall the previously installed commit and return the saved spec to its
 * original value.
 *
 * The reinstallation deliberately carries no request id: cancelling the update
 * must not be able to stop the recovery, which would leave the plugin absent.
 * @param {{
 *   name: string,
 *   repository: string,
 *   saved: string,
 *   previousCommit?: string,
 *   profileDir: string,
 *   host: object
 * }} input Candidate facts and host capabilities.
 * @param {{ok: boolean, value?: object, reason?: string}} [cause] The failure being recovered from.
 * @returns {Promise<{
 *   restore?: object, restored: boolean, reason?: string, specRestoreFailed?: string
 * }>} The reinstallation outcome.
 */
async function restore(input, cause) {
  // With no recorded previous commit there is nothing to pin, so the moving
  // spec is the best available attempt to come back to a working state.
  const spec = input.previousCommit === undefined
    ? movingSpec(input.repository)
    : pinnedSpec(input.repository, input.previousCommit)
  const outcome = await settle(() => input.host.installBundle(spec, {
    saveExact: true, enabled: input.enabled !== false,
  }))
  const unfixed = await restoreSavedSpec({ profileDir: input.profileDir, name: input.name, saved: input.saved })
  const restored = succeeded(outcome)
  const recovery = `reinstall ${spec} to recover`
  const caused = cause?.reason === undefined ? '' : ` (${cause.reason})`
  // A spec that could not be restored is part of what went wrong, not a detail:
  // while it is pinned, detection compares that commit with itself.
  const pinned = unfixed.ok ? '' : `; the saved spec also could not be restored (${unfixed.reason}) while it may be pinned`
  if (restored) {
    return {
      restore: outcome.value,
      restored: true,
      ...cause?.reason === undefined ? {} : { reason: cause.reason },
      ...unfixed.ok ? {} : { specRestoreFailed: unfixed.reason },
    }
  }
  return {
    restore: outcome.value,
    restored: false,
    reason: `could not restore ${input.name}${caused}; ${recovery}${pinned}`,
  }
}

/**
 * Update a registry-installed plugin through the host's own update path.
 * @param {{
 *   name: string,
 *   version: string,
 *   registry?: string|null,
 *   host: {updateBundle: (name: string, version: string, options?: object) => Promise<object>},
 *   requestId?: string,
 *   onPhase?: (phase: string) => void
 * }} input Candidate facts and host capability.
 * @returns {Promise<{outcome: 'updated'|'restored'|'failed', step: 'install', result?: object, reason?: string}>}
 *   The outcome.
 */
export async function updateRegistry(input) {
  input.onPhase?.('installing')
  const options = {
    ...input.requestId === undefined ? {} : { requestId: input.requestId },
    // `null` is meaningful to the Host — it asks pnpm's own registry — while an
    // absent value asks the remembered or configured one, so both are passed on.
    ...input.registry === undefined ? {} : { registry: input.registry },
  }
  const result = await settle(() => input.host.updateBundle(
    input.name,
    input.version,
    Object.keys(options).length === 0 ? undefined : options,
  ))
  if (!result.ok) {
    return {
      outcome: 'failed',
      step: 'install',
      ...result.value === undefined ? {} : { result: result.value },
      reason: describeReason(result.value) ?? result.reason,
    }
  }
  // The host nests this outcome one level deeper on the registry path.
  const application = /** @type {{result?: {application?: string}, restore?: {application?: string}}} */ (result.value)?.result?.application
  if (application === 'cancelled') {
    return { outcome: 'cancelled', step: 'install', result: result.value }
  }
  if (application === 'failed') {
    const rollback = /** @type {{application?: string}|undefined} */ (
      /** @type {{restore?: {application?: string}}} */ (result.value).restore
    )
    const rollbackOk = rollback !== undefined && rollback.application !== 'failed' && rollback.application !== 'cancelled'
    const target = describeReason(result.value)
    const recovery = rollbackOk || rollback === undefined ? undefined : describeReason(result.value.restore)
    return {
      outcome: rollbackOk ? 'restored' : 'failed',
      step: 'install',
      result: result.value,
      reason: [target, recovery === undefined ? undefined : `the previous version could not be restored (${recovery})`]
        .filter((part) => typeof part === 'string' && part !== '')
        .join('; ') || undefined,
    }
  }
  return { outcome: 'updated', step: 'install', result: result.value }
}

/**
 * Update a bundle installed from a public GitHub release TGZ.
 *
 * The moving latest link is both the saved dependency and the update channel, so
 * the update cannot be an ordinary reinstall of the saved spec: it must install
 * the artifact the check inspected, keep the stable link, and be able to bring
 * back the previous release even after the link has moved on. Recovery is
 * therefore established before anything is replaced, from the installed bytes
 * written out as a tarball, and a failure that already touched the package is
 * recovered from that verified backup rather than from the latest URL.
 * @param {{
 *   name: string,
 *   url: string,
 *   saved: string,
 *   target: {version: string, digest: string},
 *   profileDir: string,
 *   backupDir: string,
 *   host: {
 *     installBundle: (spec: string, options?: object) => Promise<object>,
 *     removeBundle: (name: string) => Promise<object>
 *   },
 *   inspect?: (request: {name: string, url: string}) => Promise<object>,
 *   requestId?: string,
 *   signal?: AbortSignal,
 *   onPhase?: (phase: string) => void
 * }} input Candidate facts, the checked artifact, and host capabilities.
 * @returns {Promise<object>} The outcome, naming the last step that ran.
 */
export async function updateRelease(input) {
  const announce = (phase) => input.onPhase?.(phase)
  const aborted = () => input.signal?.aborted === true
  const target = input.target ?? {}
  if (typeof target.version !== 'string' || typeof target.digest !== 'string'
    || typeof target.downloadUrl !== 'string' || target.downloadUrl === '') {
    return releaseFailure('prepare', 'asset-unavailable', 'the checked release asset is missing its version, digest or exact asset URL; check again before updating')
  }
  if (aborted()) return cancelled('cancelled before verifying the release')

  // Re-verify the moving link at the moment of the click: it can advance
  // between the check and the confirmation.
  announce('checking')
  const verified = await verifyReleaseTarget(input)
  if (!verified.ok) {
    if (aborted()) return cancelled('cancelled before installing')
    return releaseFailure('check', verified.code, verified.reason)
  }
  const downloadUrl = verified.downloadUrl ?? target.downloadUrl
  if (typeof downloadUrl !== 'string' || downloadUrl === '') {
    return releaseFailure('check', 'asset-unavailable', 'the release asset did not resolve to a tag-specific download; check again before updating')
  }
  // Establish the installed facts before writing anything: an unsupported or
  // changed saved source refuses the attempt with nothing replaced.
  const facts = await readReleaseFacts(input)
  if (!facts.ok) return releaseFailure('prepare', facts.code ?? 'source-unresolved', facts.reason)
  if (aborted()) return cancelled('cancelled before installing')

  // Recovery is proved against the installed tree before the running package is
  // touched. The checked bytes are then staged as an archive the manager can
  // install directly, so the moving link cannot substitute different content.
  const previous = await prepareReleaseRecovery(input, facts)
  if (!previous.ok) return releaseFailure('prepare', 'recovery-unavailable', previous.reason)
  const staged = await stageReleaseTarget(input, { version: target.version, digest: target.digest, downloadUrl })
  if (!staged.ok) {
    if (staged.code === 'cancelled' || aborted()) return cancelled('cancelled while staging the release')
    return releaseFailure('check', staged.code ?? 'asset-unavailable', staged.reason)
  }
  if (aborted()) return cancelled('cancelled before installing')
  const desired = {
    spec: input.saved,
    version: target.version,
    integrity: target.digest,
    tarball: downloadUrl,
    file: staged.path,
    fileSpec: staged.fileSpec,
    treeDigest: staged.treeDigest,
  }

  const state = { facts, previous, desired, target }
  const replacement = await beginReplacement(input)
  if (replacement.ok && aborted()) {
    if (replacement.mode === 'removed') {
      return recoverRelease(input, state, {
        outcome: 'cancelled',
        step: 'restore',
        reason: 'the update was cancelled after the previous package was removed',
      })
    }
    const scoped = await restoreScoped(input, facts)
    return {
      outcome: 'cancelled',
      step: 'restore',
      reason: 'the update was cancelled before the new package was installed',
      ...scoped.ok ? {} : { specRestoreFailed: scoped.reason },
    }
  }
  if (!replacement.ok) {
    // The native remove can fail after it already removed the package. Inspect
    // the profile instead of assuming the previous package is still there.
    const current = await readInstalledManifest(input.profileDir, input.name)
    const tree = await treeDigestOfDirectory(join(input.profileDir, 'node_modules', ...input.name.split('/')))
    const intact = current.name === input.name
      && current.version === previous.version
      && tree.ok === true
      && tree.digest === previous.treeDigest
    if (!intact) {
      return recoverRelease(input, state, {
        outcome: 'failed',
        step: 'remove',
        result: replacement.result,
        failure: replacement.failure,
        reason: replacement.reason,
      })
    }
    const scoped = await restoreScoped(input, facts)
    return {
      outcome: 'failed',
      step: 'remove',
      ...replacement.result === undefined ? {} : { result: replacement.result },
      failure: {
        ...replacement.failure,
        ...scoped.ok ? {} : { diagnostic: extraDiagnostic(replacement.failure, 'the previous selection could not be restored: ' + scoped.reason) },
      },
      reason: replacement.reason + (scoped.ok ? '' : '; the previous selection could not be restored (' + scoped.reason + ')'),
      ...scoped.ok ? {} : { specRestoreFailed: scoped.reason },
    }
  }

  // Install the saved link with activation deferred. The package manager writes
  // the bytes and the lockfile; the manager does not load them because the
  // bundle is not selected yet. The digest and exact resolution are checked
  // before the Host is asked to activate anything.
  announce('installing')
  const installed = await settle(() => input.host.installBundle(desired.fileSpec, {
    saveExact: true,
    enabled: false,
    expected: { name: input.name, version: target.version },
    ...input.requestId === undefined ? {} : { requestId: input.requestId },
  }))
  if (!succeeded(installed)) {
    if (aborted() || cancelledByHost(installed)) {
      return recoverRelease(input, state, {
        outcome: 'cancelled',
        step: 'install',
        reason: 'the update was cancelled before the new package could be verified',
      })
    }
    return recoverRelease(input, state, failureOutcome('install', installed))
  }
  if (aborted()) {
    return recoverRelease(input, state, {
      outcome: 'cancelled',
      step: 'restore',
      reason: 'the update was cancelled after the verified package was installed but before it was activated',
    })
  }
  const proof = await verifyInstalledTarget(input, desired)
  if (!proof.ok) {
    return recoverRelease(input, state, {
      outcome: 'failed',
      step: 'install',
      result: changeOf(installed),
      failure: { code: proof.code, diagnostic: proof.reason, restored: false },
      reason: proof.reason,
    })
  }
  // Restore the stable saved specifier first, then point the importer at that
  // specifier while its version keeps naming the staged archive. The pairing is
  // what a frozen install uses; pnpm is never asked to resolve the moving link.
  const dependency = await writeDependency(input.profileDir, input.name, input.saved)
  if (!dependency.ok) return recoverRelease(input, state, sourceFailure(changeOf(installed), dependency.reason))
  const exact = await writeFileResolution(input.profileDir, input.name, input.saved)
  if (!exact.ok) {
    return recoverRelease(input, state, sourceFailure(changeOf(installed), 'the exact staged resolution could not be recorded: ' + exact.reason))
  }
  const blocks = await captureLockBlocks(input.profileDir, input.name)
  await writeReleaseRecord(input.profileDir, input.name, {
    ...desired,
    ...blocks.ok === true
      ? { lock: { importer: blocks.importer, packages: blocks.packages, snapshots: blocks.snapshots, closure: blocks.closure } }
      : {},
  })
  if (aborted()) {
    return recoverRelease(input, state, {
      outcome: 'cancelled',
      step: 'restore',
      reason: 'the update was cancelled before the verified package was activated',
    })
  }
  if (!facts.selected) {
    const selection = await writeSelection(input.profileDir, input.name, false)
    if (!selection.ok) return recoverRelease(input, state, sourceFailure(changeOf(installed), selection.reason))
    // A plugin the user had deselected stays off; the verified package is saved
    // for the next intentional enable and no activation is attempted.
    return { outcome: 'updated', step: 'install', result: changeOf(installed) }
  }
  announce('installing')
  const enabled = await settle(() => input.host.setBundleEnabled(input.name, true))
  if (!succeeded(enabled)) {
    if (aborted() || cancelledByHost(enabled)) {
      return recoverRelease(input, state, {
        outcome: 'cancelled',
        step: 'restore',
        reason: 'the update was cancelled while the new package was being activated',
      })
    }
    return recoverRelease(input, state, {
      outcome: 'failed',
      step: 'install',
      result: changeOf(enabled),
      failure: failureOf(enabled),
      reason: describeReason(changeOf(enabled)) ?? reasonOf(enabled),
    })
  }
  return { outcome: 'updated', step: 'install', result: changeOf(enabled) }
}

/**
 * Read the installed facts an update is allowed to replace.
 * @param {object} input Candidate facts.
 * @returns {Promise<object>} The facts, or the reason the update is refused.
 */
async function readReleaseFacts(input) {
  let manifest
  try {
    manifest = await readManifest(input.profileDir)
  } catch (error) {
    return { ok: false, code: 'source-unresolved', reason: 'the profile manifest could not be read: ' + reasonOf(error) }
  }
  const installed = await readInstalledManifest(input.profileDir, input.name)
  if (installed.name !== input.name || typeof installed.version !== 'string' || installed.version === '') {
    return { ok: false, code: 'recovery-unavailable', reason: 'the installed files of ' + input.name + ' could not be verified' }
  }
  const dependency = manifest?.dependencies?.[input.name]
  if (typeof dependency !== 'string') {
    return { ok: false, code: 'source-unresolved', reason: 'the profile no longer saves a source for ' + input.name }
  }
  if (dependency !== input.saved) {
    return { ok: false, code: 'source-unresolved', reason: 'the saved source of ' + input.name + ' changed since the check; check again before updating' }
  }
  const selected = Array.isArray(manifest?.dsh?.profile?.bundles) && manifest.dsh.profile.bundles.includes(input.name)
  const resolution = await readInstalledResolution(input.profileDir, input.name)
  if (resolution.found !== true) {
    return { ok: false, code: 'source-unresolved', reason: 'the lockfile has no resolution for ' + input.name }
  }
  if (typeof resolution.integrity !== 'string' || resolution.integrity === '') {
    return { ok: false, code: 'source-unresolved', reason: 'the installed ' + input.name + ' has no integrity recorded in the lockfile' }
  }
  if (resolution.version !== installed.version) {
    return { ok: false, code: 'source-unresolved', reason: 'the lockfile resolution of ' + input.name + ' does not match the installed version' }
  }
  const blocks = await captureLockBlocks(input.profileDir, input.name)
  if (blocks.ok !== true) {
    return { ok: false, code: 'source-unresolved', reason: 'the lockfile entry of ' + input.name + ' could not be captured: ' + blocks.reason }
  }
  const record = (await readReleaseRecord(input.profileDir))[input.name]
  return { ok: true, version: installed.version, dependency, selected, resolution, blocks, record }
}

/**
 * Re-verify the checked artifact against the moving link.
 * @param {object} input Candidate facts.
 * @returns {Promise<{ok: true, downloadUrl?: string} | {ok: false, code: string, reason: string}>}
 *   The verdict.
 */
async function verifyReleaseTarget(input) {
  const inspect = input.inspect ?? ((request) => inspectReleaseAsset(request))
  let inspected
  try {
    inspected = await inspect({ name: input.name, url: input.url })
  } catch (error) {
    return { ok: false, code: 'asset-unavailable', reason: 'the release asset could not be verified: ' + reasonOf(error) }
  }
  if (inspected?.ok !== true) {
    return {
      ok: false,
      code: inspected?.blocked === true ? 'incompatible-version' : 'asset-unavailable',
      reason: inspected?.reason ?? 'the release asset could not be verified',
    }
  }
  if (inspected.version !== input.target.version || inspected.digest !== input.target.digest) {
    return {
      ok: false,
      code: 'asset-changed',
      reason: 'the release asset changed since the check; check again before updating',
    }
  }
  return {
    ok: true,
    ...typeof inspected.downloadUrl === 'string' && inspected.downloadUrl !== '' ? { downloadUrl: inspected.downloadUrl } : {},
  }
}

/**
 * Put the checked bytes into a stable staging archive.
 *
 * The manager is then asked to install that archive, not the moving link, so a
 * different response from the link cannot enter the live profile. The path is
 * fixed per package: pnpm keys the installed directory by the spec text, so
 * replacing this one file keeps the same directory identity across updates.
 * @param {object} input Candidate facts.
 * @param {{version: string, digest: string, downloadUrl: string}} target The
 *   checked artifact.
 * @returns {Promise<{ok: true, path: string, fileSpec: string, digest: string,
 *   version: string, treeDigest: string} | {ok: false, code: string, reason: string}>}
 *   The staged archive.
 */
export async function stageReleaseTarget(input, target) {
  if (typeof input.stage === 'function') return input.stage(target)
  const downloaded = await downloadArchive({
    url: target.downloadUrl,
    ...input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl },
    ...input.signal === undefined ? {} : { signal: input.signal },
    ...input.downloadTimeoutMs === undefined ? {} : { timeoutMs: input.downloadTimeoutMs },
    ...input.downloadMaxBytes === undefined ? {} : { maxBytes: input.downloadMaxBytes },
  })
  if (downloaded.ok !== true) {
    return {
      ok: false,
      code: downloaded.cancelled === true ? 'cancelled' : 'asset-unavailable',
      reason: downloaded.reason,
    }
  }
  const bytes = downloaded.bytes
  if (integrityOf(bytes) !== target.digest) {
    return { ok: false, code: 'asset-changed', reason: 'the release asset changed since the check; check again before updating' }
  }
  const safeName = input.name.replace(/[^A-Za-z0-9._-]+/g, '_')
  const directory = join(input.profileDir, '.dsh-plugin-updater', 'staged')
  // Content-addressed: a new artifact never overwrites the archive an earlier
  // successful resolution still names.
  const stamp = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
  const path = join(directory, safeName + '-' + stamp + '.tgz')
  try {
    await mkdir(directory, { recursive: true })
    const temporary = path + '.' + String(process.pid) + '.' + String(Date.now()) + '.tmp'
    await writeFile(temporary, bytes)
    const discard = async () => { await rm(temporary, { force: true }) }
    const manifest = await readPackageManifestFromFile(temporary)
    if (manifest.ok !== true || manifest.manifest?.name !== input.name || manifest.manifest?.version !== target.version) {
      await discard()
      return { ok: false, code: 'asset-changed', reason: 'the release asset does not contain the checked package and version' }
    }
    const tree = treeDigestOfTgz(bytes, input.expandedMaxBytes === undefined ? {} : { expandedLimit: input.expandedMaxBytes })
    if (tree.ok !== true) {
      await discard()
      return { ok: false, code: 'asset-unavailable', reason: tree.reason }
    }
    await rename(temporary, path)
    return { ok: true, path, fileSpec: 'file:' + path, digest: target.digest, version: target.version, treeDigest: tree.digest }
  } catch (error) {
    return { ok: false, code: 'asset-unavailable', reason: 'the release asset could not be staged: ' + reasonOf(error) }
  }
}

/**
 * Build the verified recovery source before any replacement.
 *
 * The installed directory is written out as a tarball, and the archive is
 * proved against the installed tree by content: every regular file's path,
 * mode, size and digest. A package the archive cannot represent faithfully —
 * a symbolic link, for example — is refused rather than backed up incorrectly.
 * @param {{name: string, profileDir: string, backupDir: string, saved: string, url?: string, inspect?: Function}} input Candidate and paths.
 * @param {object} [facts] Facts already read by {@link readReleaseFacts}.
 * @returns {Promise<{
 *   ok: true, name: string, version: string, path: string, digest: string,
 *   treeDigest: string
 * } | {ok: false, reason: string}>} The backup or why recovery cannot be established.
 */
export async function prepareReleaseRecovery(input, facts) {
  const resolved = facts ?? await readReleaseFacts(input)
  if (resolved.ok !== true) return { ok: false, reason: resolved.reason }
  const directory = join(input.profileDir, 'node_modules', ...input.name.split('/'))
  const tree = await treeDigestOfDirectory(directory)
  if (tree.ok !== true) return { ok: false, reason: tree.reason }
  const safeName = input.name.replace(/[^A-Za-z0-9._-]+/g, '_')
  const directoryPath = join(input.backupDir, safeName)
  await mkdir(directoryPath, { recursive: true })
  const temporary = join(directoryPath, '.tmp-' + String(process.pid) + '-' + String(Date.now()) + '.tgz')
  const packed = await packPackageDirectory({ directory, destination: temporary })
  if (packed.ok !== true) return { ok: false, reason: packed.reason }
  try {
    if (packed.treeDigest !== tree.digest) {
      return { ok: false, reason: 'the backup of ' + input.name + '@' + resolved.version + ' does not reproduce the installed tree' }
    }
    const written = await readPackageManifestFromFile(temporary)
    if (written.ok !== true || written.manifest?.name !== input.name || written.manifest?.version !== resolved.version) {
      return { ok: false, reason: 'the backup of ' + input.name + '@' + resolved.version + ' could not be verified' }
    }
    const bytes = await readFile(temporary)
    if (integrityOf(bytes) !== packed.digest) {
      return { ok: false, reason: 'the backup of ' + input.name + '@' + resolved.version + ' changed while it was written' }
    }
    const readBack = treeDigestOfTgz(bytes)
    if (readBack.ok !== true || readBack.digest !== tree.digest) {
      return { ok: false, reason: 'the backup of ' + input.name + '@' + resolved.version + ' does not match the installed tree' }
    }
    // Publish by content identity. A path another lockfile or record already
    // names is never replaced: an existing file is reused only when its full
    // digest agrees, otherwise the preparation refuses and both states remain.
    const stamp = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
    const destination = join(directoryPath, resolved.version + '-' + stamp + '.tgz')
    try {
      await link(temporary, destination)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const existing = await readFile(destination)
      if (integrityOf(existing) !== packed.digest) {
        return { ok: false, reason: 'the recovery archive ' + destination + ' already exists with different bytes' }
      }
    }
    return {
      ok: true,
      name: input.name,
      version: resolved.version,
      path: destination,
      digest: packed.digest,
      treeDigest: packed.treeDigest,
    }
  } finally {
    await rm(temporary, { force: true })
  }
}

/**
 * Verify the package manager installed exactly the checked artifact.
 * @param {object} input Candidate facts.
 * @param {{version: string, integrity: string}} desired The checked artifact.
 * @returns {Promise<{ok: true} | {ok: false, code: string, reason: string}>} The verdict.
 */
async function verifyInstalledTarget(input, desired) {
  const installed = await readInstalledManifest(input.profileDir, input.name)
  if (installed.name !== input.name || installed.version !== desired.version) {
    return {
      ok: false,
      code: 'asset-changed',
      reason: 'the package manager installed ' + String(installed.version) + ' instead of ' + desired.version,
    }
  }
  const resolution = await readInstalledResolution(input.profileDir, input.name)
  if (resolution.found !== true) {
    return { ok: false, code: 'asset-changed', reason: 'the lockfile no longer records the installed release' }
  }
  if (resolution.version !== desired.version) {
    return { ok: false, code: 'asset-changed', reason: 'the lockfile records another release version than the installed one' }
  }
  if (resolution.integrity !== desired.integrity) {
    return {
      ok: false,
      code: 'asset-changed',
      reason: 'the installed release does not match the integrity the check recorded',
    }
  }
  if (typeof resolution.resolved !== 'string' || !resolution.resolved.startsWith('file:')) {
    return { ok: false, code: 'asset-changed', reason: 'the installed release is not bound to the staged archive' }
  }
  const tree = await treeDigestOfDirectory(join(input.profileDir, 'node_modules', ...input.name.split('/')))
  if (tree.ok !== true || tree.digest !== desired.treeDigest) {
    return { ok: false, code: 'asset-changed', reason: 'the installed files do not match the staged archive' }
  }
  return { ok: true }
}

/**
 * Prepare the replacement: remove the running package when the Host permits it,
 * otherwise deselect it so activation can be deferred.
 * @param {object} input Candidate facts.
 * @returns {Promise<{ok: true, result?: object, mode: string} | {ok: false, result?: object, failure: object, reason: string}>}
 *   The phase outcome.
 */
async function beginReplacement(input) {
  input.onPhase?.('removing')
  const removal = await settle(() => input.host.removeBundle(input.name))
  if (succeeded(removal)) return { ok: true, result: changeOf(removal), mode: 'removed' }
  if (refusedAsRunning(removal)) {
    // Without live replacement the running package must stay; deselecting it
    // defers activation until the digest has been checked.
    const disabled = await settle(() => input.host.setBundleEnabled(input.name, false))
    if (succeeded(disabled)) return { ok: true, result: changeOf(disabled), mode: 'disabled' }
    return {
      ok: false,
      result: changeOf(disabled),
      failure: failureOf(disabled),
      reason: describeReason(changeOf(disabled)) ?? reasonOf(disabled),
    }
  }
  return {
    ok: false,
    result: changeOf(removal),
    failure: failureOf(removal),
    reason: describeReason(changeOf(removal)) ?? reasonOf(removal),
  }
}

/**
 * Whether a removal was refused because the running Host cannot unload it.
 * @param {{ok: boolean, value?: object}} settled The removal attempt.
 * @returns {boolean} True for the running-bundle refusals.
 */
function refusedAsRunning(settled) {
  const change = /** @type {{error?: {code?: string}, code?: string}} */ (changeOf(settled) ?? {})
  const code = change.error?.code ?? change.code
  return code === 'stop-profile' || code === 'bundle-in-use'
}

/**
 * Revalidate the backup before using it.
 * @param {{name: string, version: string, path: string, digest: string, treeDigest: string}} previous
 *   The recorded recovery source.
 * @returns {Promise<{ok: true} | {ok: false, reason: string}>} The verdict.
 */
async function revalidateBackup(previous) {
  let bytes
  try {
    bytes = await readFile(previous.path)
  } catch (error) {
    return { ok: false, reason: reasonOf(error) }
  }
  if (integrityOf(bytes) !== previous.digest) {
    return { ok: false, reason: 'the backup file changed after it was verified' }
  }
  const tree = treeDigestOfTgz(bytes)
  if (tree.ok !== true || tree.digest !== previous.treeDigest) {
    return { ok: false, reason: 'the backup no longer reproduces the previous tree' }
  }
  const written = await readPackageManifestFromFile(previous.path)
  if (written.ok !== true || written.manifest?.name !== previous.name || written.manifest?.version !== previous.version) {
    return { ok: false, reason: 'the backup manifest no longer matches the previous package' }
  }
  return { ok: true }
}

/**
 * Restore the candidate's dependency, selection and lockfile entry without
 * replacing unrelated profile writes.
 * @param {object} input Candidate facts.
 * @param {object} facts Facts captured before the attempt.
 * @param {{activate?: boolean, fileResolution?: {version: string, integrity: string},
 *   record?: object}} [options] Force a real activation, bind the lockfile to
 *   the staged recovery archive, and write its exact record.
 * @returns {Promise<{ok: true, activation?: object} | {ok: false, reason: string, activation?: object}>}
 *   Whether the profile was reconciled.
 */
async function restoreScoped(input, facts, options = {}) {
  const dependency = await writeDependency(input.profileDir, input.name, facts.dependency)
  if (dependency.ok !== true) return dependency
  let current
  try {
    current = await readManifest(input.profileDir)
  } catch (error) {
    return { ok: false, reason: reasonOf(error) }
  }
  const wasSelected = Array.isArray(current?.dsh?.profile?.bundles) && current.dsh.profile.bundles.includes(input.name)
  const selection = await writeSelection(input.profileDir, input.name, facts.selected)
  if (selection.ok !== true) return selection
  let lock
  if (options.fileResolution !== undefined) {
    const closure = await restoreClosure(input.profileDir, input.name, facts.blocks)
    if (closure.ok !== true) return closure
    lock = await writeFileResolution(input.profileDir, input.name, facts.dependency)
    if (lock.ok !== true) return lock
    const resolution = await readInstalledResolution(input.profileDir, input.name)
    if (resolution.found !== true
      || typeof resolution.resolved !== 'string'
      || !resolution.resolved.startsWith('file:')
      || resolution.version !== options.fileResolution.version
      || resolution.integrity !== options.fileResolution.integrity) {
      return { ok: false, reason: 'the lockfile could not be bound to the staged recovery archive' }
    }
  } else {
    lock = await restoreLockBlocks(input.profileDir, input.name, facts.blocks)
    if (lock.ok !== true) return lock
    const resolution = await readInstalledResolution(input.profileDir, input.name)
    if (resolution.found !== true
      || resolution.version !== facts.resolution.version
      || resolution.integrity !== facts.resolution.integrity
      || resolution.tarball !== facts.resolution.tarball
      || resolution.resolved !== facts.resolution.resolved) {
      return { ok: false, reason: 'the lockfile could not be returned to the previous release resolution' }
    }
  }
  // The exact resolution record follows the same rule: the previous one comes
  // back when there was one, and is removed when the package had no record.
  if (options.record !== undefined) await writeReleaseRecord(input.profileDir, input.name, options.record)
  else if (facts.record === undefined) await removeReleaseRecord(input.profileDir, input.name)
  else await writeReleaseRecord(input.profileDir, input.name, facts.record)
  // A recovery must obtain a real activation result, not infer one from a
  // selection the failed attempt may have written before its own enable failed.
  if (facts.selected && (options.activate === true || !wasSelected)) {
    if (options.activate === true && wasSelected) {
      await settle(() => input.host.setBundleEnabled(input.name, false))
    }
    const live = await settle(() => input.host.setBundleEnabled(input.name, true))
    if (!succeeded(live)) {
      return {
        ok: false,
        reason: describeReason(changeOf(live)) ?? reasonOf(live) ?? 'the previous selection could not be restored',
        activation: changeOf(live),
      }
    }
    return { ok: true, activation: changeOf(live) }
  }
  return { ok: true }
}

/**
 * Bring back the previous release, or report that it is still installed.
 *
 * Every recovery revalidates the backup, reinstalls it with activation deferred,
 * proves the restored tree, and reconciles only the candidate's saved source,
 * selection and lockfile entry.
 * @param {object} input Candidate facts.
 * @param {{facts: object, previous: object, desired: object, target: object}} state
 *   The established recovery and checked artifact.
 * @param {object} outcome The failure being recovered from.
 * @returns {Promise<object>} The outcome, with the recovery fields.
 */
async function recoverRelease(input, state, outcome) {
  input.onPhase?.('restoring')
  const valid = await revalidateBackup(state.previous)
  if (valid.ok !== true) {
    return recoveryFailure(input, state, outcome, 'the verified backup is no longer usable: ' + valid.reason)
  }
  const current = await readInstalledManifest(input.profileDir, input.name)
  const currentTree = await treeDigestOfDirectory(join(input.profileDir, 'node_modules', ...input.name.split('/')))
  // A version match is not proof that the manager left the previous bytes in
  // place: an attempt can write a different tree under the same version.
  const intact = current.name === input.name
    && current.version === state.previous.version
    && currentTree.ok === true
    && currentTree.digest === state.previous.treeDigest
  if (intact) {
    const scoped = await restoreScoped(input, state.facts, { activate: true })
    if (scoped.ok !== true) {
      return recoveryFailure(
        input,
        state,
        outcome,
        'the previous package is installed, but its saved source or selection could not be restored: ' + scoped.reason,
        undefined,
        scoped,
      )
    }
    return {
      ...outcome,
      ...scoped.activation === undefined ? {} : { restoreActivation: scoped.activation },
      ...outcome.failure === undefined ? {} : { failure: { ...outcome.failure, restored: false } },
    }
  }
  // The backup is installed over whatever is there: it is a different spec from
  // the saved link, so the Host can replace the files without the package being
  // removed first. Only a refused replacement removes the package and retries,
  // which keeps a failed recovery from leaving the profile without a package.
  const installed = await settle(() => input.host.installBundle('file:' + state.previous.path, {
    saveExact: true,
    enabled: false,
    expected: { name: input.name, version: state.previous.version },
  }))
  const after = await readInstalledManifest(input.profileDir, input.name)
  const tree = await treeDigestOfDirectory(join(input.profileDir, 'node_modules', ...input.name.split('/')))
  const restored = succeeded(installed)
    && after.name === input.name
    && after.version === state.previous.version
    && tree.ok === true
    && tree.digest === state.previous.treeDigest
  if (!restored) {
    // The installed tree is not proven to be the previous plugin. Do not put
    // the old spec, record or selection back over it, and never enable it.
    const present = after.name === input.name
      && tree.ok === true
      && after.version === state.previous.version
      && tree.digest === state.previous.treeDigest
    if (present) {
      const scoped = await restoreScoped(input, state.facts, { activate: true })
      return recoveryFailure(
        input,
        state,
        outcome,
        'could not restore ' + input.name + '@' + state.previous.version + ' from the verified backup '
          + state.previous.path + (scoped.ok ? '' : '; the profile could not be reconciled: ' + scoped.reason),
        changeOf(installed),
        scoped,
      )
    }
    const selection = await writeSelection(input.profileDir, input.name, false)
    return recoveryFailure(
      input,
      state,
      outcome,
      'could not restore ' + input.name + '@' + state.previous.version + ' from the verified backup '
        + state.previous.path + '; the unverified replacement was left deselected'
        + (selection.ok ? '' : ' (selection could not be cleared: ' + selection.reason + ')'),
      changeOf(installed),
      { ok: true, activation: undefined },
    )
  }
  const fileResolution = { version: state.previous.version, integrity: state.previous.digest }
  const scoped = await restoreScoped(input, state.facts, { activate: true, fileResolution })
  if (scoped.ok !== true) {
    return recoveryFailure(
      input,
      state,
      outcome,
      'the previous package was reinstalled, but its saved source or selection could not be restored: ' + scoped.reason,
      changeOf(installed),
      scoped,
    )
  }
  const recoveredBlocks = await captureLockBlocks(input.profileDir, input.name)
  await writeReleaseRecord(input.profileDir, input.name, {
    spec: state.facts.dependency,
    version: state.previous.version,
    integrity: state.previous.digest,
    file: state.previous.path,
    treeDigest: state.previous.treeDigest,
    ...recoveredBlocks.ok === true
      ? { lock: {
        importer: recoveredBlocks.importer,
        packages: recoveredBlocks.packages,
        snapshots: recoveredBlocks.snapshots,
        closure: recoveredBlocks.closure,
      } }
      : {},
  })
  return {
    ...outcome,
    outcome: outcome.outcome === 'cancelled' ? 'cancelled' : 'restored',
    step: 'restore',
    restore: changeOf(installed),
    ...scoped.activation === undefined ? {} : { restoreActivation: scoped.activation },
    ...outcome.failure === undefined ? {} : { failure: { ...outcome.failure, restored: true } },
    ...outcome.reason === undefined ? {} : { reason: outcome.reason },
  }
}

/**
 * Report a recovery that could not reconcile the profile or the previous tree.
 * @param {object} input Candidate facts.
 * @param {{facts: object, previous: object}} state The recovery record.
 * @param {object} outcome The original failure.
 * @param {string} reason The recovery reason.
 * @param {object} [restore] The backup installation result.
 * @param {object} [scoped] The profile reconciliation result.
 * @returns {object} The failed outcome.
 */
function recoveryFailure(input, state, outcome, reason, restore, scoped) {
  return {
    ...outcome,
    outcome: 'failed',
    step: 'restore',
    ...restore === undefined ? {} : { restore },
    ...scoped?.activation === undefined ? {} : { restoreActivation: scoped.activation },
    failure: {
      ...outcome.failure ?? {},
      restored: false,
      recovery: restore === undefined ? { diagnostic: reason } : describeFailure(restore),
      reference: state.previous.path,
      ...scoped === undefined || scoped.ok === true ? {} : { diagnostic: extraDiagnostic(outcome.failure ?? {}, 'the profile could not be reconciled: ' + scoped.reason) },
    },
    reason,
    ...scoped === undefined || scoped.ok === true ? {} : { specRestoreFailed: scoped.reason },
  }
}

/**
 * The failure outcome for an installation that did not apply.
 * @param {{ok: boolean, value?: object, reason?: string}} attempt The settled attempt.
 * @returns {object} The outcome.
 */
function sourceFailure(change, reason) {
  return {
    outcome: 'failed',
    step: 'install',
    result: change,
    failure: { code: 'source-restore-failed', diagnostic: reason, restored: false },
    reason,
  }
}

/**
 * The failure fields for one failed installation attempt.
 * @param {'install'|'remove'} step The step that failed.
 * @param {{ok: boolean, value?: object, reason?: string}} attempt The settled attempt.
 * @returns {object} The outcome.
 */
function failureOutcome(step, attempt) {
  return {
    outcome: 'failed',
    step,
    result: changeOf(attempt),
    failure: failureOf(attempt),
    reason: describeReason(changeOf(attempt)) ?? attempt.reason,
  }
}

/**
 * Add a sentence to a failure diagnostic without dropping the Host's own text.
 * @param {{diagnostic?: string}} failure The failure.
 * @param {string} extra The sentence to add.
 * @returns {string} The diagnostic.
 */
function extraDiagnostic(failure, extra) {
  return typeof failure.diagnostic === 'string' && failure.diagnostic !== '' ? failure.diagnostic + '; ' + extra : extra
}

/**
 * The profile files an installation can rewrite, with the selection it had.
 *
 * The package manifest and the lockfile are restored together after a recovery:
 * a manifest with the stable latest URL over a lockfile that resolved the backup
 * path would leave the next frozen install unable to reproduce what runs.
 * @param {string} profileDir Profile directory.
 * @param {string} name Candidate name.
 * @returns {Promise<{ok: true, files: Map<string, string|undefined>, selected: boolean} | {ok: false, reason: string}>}
 *   The snapshot or why it could not be read.
 */
async function readProfileSnapshot(profileDir, name) {
  try {
    const files = new Map()
    const manifestPath = join(profileDir, 'package.json')
    const manifestText = await readFile(manifestPath, 'utf8')
    files.set(manifestPath, manifestText)
    let selected = false
    try {
      const manifest = JSON.parse(manifestText)
      const bundles = manifest?.dsh?.profile?.bundles
      selected = Array.isArray(bundles) && bundles.includes(name)
    } catch {
      return { ok: false, reason: 'the profile manifest is not valid JSON' }
    }
    const lockPath = join(profileDir, 'pnpm-lock.yaml')
    try {
      files.set(lockPath, await readFile(lockPath, 'utf8'))
    } catch {
      // A profile without a lockfile still has a manifest to restore.
    }
    return { ok: true, files, selected }
  } catch (error) {
    return { ok: false, reason: reasonOf(error) }
  }
}

/**
 * Put the snapshotted profile files back.
 * @param {{files: Map<string, string|undefined>}} snapshot The snapshot.
 * @returns {Promise<{ok: true} | {ok: false, reason: string}>} Whether it worked.
 */
async function restoreProfileSnapshot(snapshot) {
  try {
    for (const [path, content] of snapshot.files) {
      if (content !== undefined) await writeFile(path, content, { mode: 0o600 })
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: reasonOf(error) }
  }
}

/**
 * The change a settled attempt carries.
 * @param {{ok: boolean, value?: object}} settled The attempt.
 * @returns {object|undefined} Its value.
 */
function changeOf(settled) {
  return settled.value
}

/**
 * The failure fields of a settled attempt.
 * @param {{ok: boolean, value?: object, reason?: string}} settled The attempt.
 * @returns {object} Its failure, with a thrown error's message as the diagnostic.
 */
function failureOf(settled) {
  const change = changeOf(settled)
  const failure = describeFailure(change)
  if (settled.ok !== true && typeof failure.diagnostic !== 'string' && typeof settled.reason === 'string') {
    return { ...failure, diagnostic: settled.reason }
  }
  return failure
}

/**
 * The readable diagnosis of a recovery attempt.
 * @param {{ok: boolean, value?: object, reason?: string}} settled The attempt.
 * @returns {{code?: string, diagnostic?: string}} Its diagnosis.
 */
function diagnosisOf(settled) {
  const failure = failureOf(settled)
  return {
    ...typeof failure.code === 'string' ? { code: failure.code } : {},
    ...typeof failure.diagnostic === 'string' ? { diagnostic: failure.diagnostic } : {},
  }
}

/**
 * A failure that happened before anything was replaced.
 * @param {string} step The step.
 * @param {string} code The failure code.
 * @param {string} reason The reason.
 * @returns {object} The outcome.
 */
function releaseFailure(step, code, reason) {
  return {
    outcome: 'failed',
    step,
    failure: { code, diagnostic: reason, restored: true },
    reason,
  }
}

/**
 * Reload a plugin installed from a local directory.
 *
 * Nothing is reinstalled: the directory is the package, so only the loaded
 * module is stale.
 * @param {{
 *   name: string,
 *   host: {setBundleEnabled: (name: string, enabled: boolean) => Promise<object>},
 *   onPhase?: (phase: string) => void
 * }} input Candidate facts and host capability.
 * @returns {Promise<{outcome: 'reloaded'|'failed', step: 'reload', result?: object, reason?: string}>}
 *   The outcome.
 */
export async function reloadLocal(input) {
  input.onPhase?.('reloading')
  const off = await settle(() => input.host.setBundleEnabled(input.name, false))
  if (!succeeded(off)) {
    return { outcome: 'failed', step: 'reload', result: changeOf(off), failure: failureOf(off), reason: describeReason(changeOf(off)) ?? reasonOf(off) }
  }
  const on = await settle(() => input.host.setBundleEnabled(input.name, true))
  if (!succeeded(on)) {
    // Disabling succeeded, so the plugin is now deselected: put it back before
    // reporting, or a failed reload would silently turn a working plugin off.
    const recovery = await settle(() => input.host.setBundleEnabled(input.name, true))
    return {
      outcome: 'failed',
      step: 'reload',
      result: changeOf(on),
      failure: {
        ...failureOf(on),
        ...succeeded(recovery) ? {} : { recovery: diagnosisOf(recovery) },
      },
      reason: describeReason(changeOf(on)) ?? reasonOf(on),
    }
  }
  // The Host's own application field decides what the row and notice say: a
  // reload that only loads after a restart must not read as live.
  return { outcome: 'reloaded', step: 'reload', result: changeOf(on) }
}

/**
 * Run a promise into a result rather than a rejection.
 * @param {() => Promise<object>} operation The operation.
 * @returns {Promise<{ok: boolean, value?: object, reason?: string, error?: unknown}>} Its outcome.
 *   `error` keeps the thrown value, which carries facts the reason text cannot,
 *   such as the pending build scripts a failed installation reported.
 */
async function settle(operation) {
  try {
    return { ok: true, value: await operation() }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
      error: error instanceof Error ? error : undefined,
      value: typeof error === 'object' && error !== null ? /** @type {object} */ (error) : undefined,
    }
  }
}

/**
 * Whether a settled installation actually applied.
 *
 * A host change resolves rather than throws when it fails, so the application
 * field is the only evidence of success. A cancelled change is not a success
 * either.
 * @param {{ok: boolean, value?: object}} result A settled outcome.
 * @returns {boolean} True only when the change applied or scheduled a restart.
 */
function succeeded(result) {
  if (result.ok !== true) return false
  const application = /** @type {{application?: string}} */ (result.value ?? {}).application
  return application !== 'failed' && application !== 'cancelled'
}

/**
 * A readable reason from a settled outcome.
 * @param {{reason?: string}} result A settled outcome.
 * @returns {string|undefined} The reason.
 */
function reasonOf(result) {
  return result.reason
}
