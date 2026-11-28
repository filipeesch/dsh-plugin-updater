/**
 * Checking a public GitHub release TGZ.
 *
 * The saved URL can be the only fixed fact: the package manager records the
 * moving latest-download link, and the release tag may lag or disagree with the
 * manifest inside the asset. The check therefore inspects the archive itself,
 * compares the version it declares, and keeps the digest of exactly the bytes it
 * read so the update installs and verifies that artifact rather than whatever
 * the link serves later.
 * @module dsh-plugin-updater/release
 */

import { downloadArchive, readTgzManifest } from './archive.js'
import { describeRequirements, evaluateCompatibility } from './compatibility.js'
import { isNewer, parseVersion } from './version.js'

/**
 * The file name an asset URL ends with, for diagnostics and display.
 * @param {string} url Asset URL.
 * @returns {string|undefined} The file name.
 */
export function assetNameOf(url) {
  try {
    const segments = new URL(url).pathname.split('/')
    const last = segments.at(-1) ?? ''
    return last === '' ? undefined : decodeURIComponent(last)
  } catch {
    return undefined
  }
}

/**
 * The release tag a resolved asset URL names, which is display-only.
 * @param {string} url Final download URL.
 * @returns {string|undefined} The tag, such as v0.1.4.
 */
export function releaseTagOf(url) {
  try {
    const segments = new URL(url).pathname.split('/').filter((segment) => segment !== '')
    const at = segments.indexOf('download')
    return at === -1 || at + 1 >= segments.length ? undefined : segments[at + 1]
  } catch {
    return undefined
  }
}

/**
 * Inspect a public release asset before it is offered or installed.
 * @param {{
 *   url: string,
 *   name: string,
 *   runtimeVersion?: string,
 *   fetchImpl?: Function,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   maxBytes?: number
 * }} input The asset URL, the installed package it must contain, and the seam.
 * @returns {Promise<{
 *   ok: true, version: string, digest: string, downloadUrl?: string,
 *   asset?: string, tag?: string
 * } | {ok: false, reason: string, blocked?: boolean, cancelled?: boolean}>}
 *   The inspected artifact or why it cannot be offered. `downloadUrl` is the
 *   tag-specific asset URL, which is installed instead of the moving link.
 */
export async function inspectReleaseAsset(input) {
  if (input.signal?.aborted === true) {
    return { ok: false, cancelled: true, reason: 'the check was cancelled' }
  }
  const downloaded = await downloadArchive({
    url: input.url,
    fetchImpl: input.fetchImpl,
    signal: input.signal,
    timeoutMs: input.timeoutMs,
    maxBytes: input.maxBytes,
  })
  if (downloaded.ok !== true) return downloaded
  const read = await readTgzManifest(downloaded.bytes)
  if (read.ok !== true) return { ok: false, reason: read.reason }
  const manifest = read.manifest
  const declared = /** @type {{name?: unknown, version?: unknown, dsh?: {bundle?: unknown}}} */ (manifest)
  if (typeof declared.name !== 'string' || declared.name !== input.name) {
    const found = typeof declared.name === 'string' ? declared.name : 'no package name'
    return { ok: false, reason: 'the asset contains ' + found + ' instead of ' + input.name }
  }
  if (typeof declared.version !== 'string' || parseVersion(declared.version) === undefined) {
    return { ok: false, reason: 'the asset declares no valid version (' + String(declared.version) + ')' }
  }
  const declaredBundle = declared.dsh?.bundle
  const bundle = typeof declaredBundle === 'object' && declaredBundle !== null && !Array.isArray(declaredBundle)
    ? /** @type {{patch?: unknown}} */ (declaredBundle)
    : undefined
  const bundleDeclared = bundle !== undefined
    && (typeof bundle.patch === 'string'
      || (Array.isArray(bundle.patch)
        && bundle.patch.length > 0
        && bundle.patch.every((file) => typeof file === 'string')))
  if (!bundleDeclared) {
    return { ok: false, reason: input.name + '@' + declared.version + ' declares no usable DSH bundle patch' }
  }
  if (typeof input.runtimeVersion !== 'string' || input.runtimeVersion.trim() === ''
    || parseVersion(input.runtimeVersion) === undefined) {
    return {
      ok: false,
      reason: 'the running DeepSeek Harness version could not be read, so compatibility of '
        + input.name + '@' + declared.version + ' cannot be verified',
    }
  }
  const compatibility = evaluateCompatibility(manifest, input.runtimeVersion)
  if (compatibility.ok !== true) {
    return {
      ok: false,
      blocked: true,
      reason: input.name + '@' + declared.version + ' requires ' + describeRequirements(compatibility.requirements)
        + '; this DeepSeek Harness runs ' + input.runtimeVersion,
    }
  }
  return {
    ok: true,
    version: declared.version,
    digest: downloaded.digest,
    ...downloaded.assetUrl === undefined ? {} : { downloadUrl: downloaded.assetUrl },
    ...assetNameOf(input.url) === undefined ? {} : { asset: assetNameOf(input.url) },
    ...releaseTagOf(downloaded.finalUrl) === undefined ? {} : { tag: releaseTagOf(downloaded.finalUrl) },
  }
}

/**
 * Check one release-asset candidate.
 *
 * The artifact is compared by the version its manifest declares, never by the
 * release tag, and only a strictly newer version of the same package with a
 * bundle declaration is offered. A failure is this candidate's own state, not a
 * failed check for the others.
 * @param {{
 *   name: string,
 *   url: string,
 *   installed?: string,
 *   repository?: string,
 *   inspect: (request: {name: string, url: string}) => Promise<object>
 * }} input Candidate facts and the inspection seam.
 * @returns {Promise<object>} The candidate state.
 */
export async function checkRelease(input) {
  const base = {
    name: input.name,
    kind: 'release',
    ...input.repository === undefined ? {} : { repository: input.repository },
    ...input.installed === undefined ? {} : { installed: input.installed },
  }
  let inspected
  try {
    inspected = await input.inspect({ name: input.name, url: input.url })
  } catch (error) {
    return { ...base, state: 'unchecked', reason: error instanceof Error ? error.message : String(error) }
  }
  if (inspected?.ok !== true) {
    return {
      ...base,
      state: inspected?.blocked === true ? 'blocked' : 'unchecked',
      reason: inspected?.reason ?? 'the release asset could not be inspected',
    }
  }
  if (input.installed === undefined || !isNewer(inspected.version, input.installed)) {
    return { ...base, state: 'current' }
  }
  return {
    ...base,
    state: 'update',
    identity: {
      kind: 'version',
      installed: input.installed,
      available: inspected.version,
      digest: inspected.digest,
      ...inspected.downloadUrl === undefined ? {} : { downloadUrl: inspected.downloadUrl },
      ...inspected.asset === undefined ? {} : { asset: inspected.asset },
      ...inspected.tag === undefined ? {} : { tag: inspected.tag },
    },
  }
}
