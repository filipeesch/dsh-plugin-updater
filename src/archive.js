/**
 * Reading and writing package archives.
 *
 * A public GitHub release asset is a gzipped tar. Checking it means reading its
 * package manifest without extracting a filesystem tree, and recovering an
 * installed plugin means writing the installed directory back out as a tarball
 * the package manager accepts. Both directions are bounded and live here.
 * @module dsh-plugin-updater/archive
 */

import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createGunzip, gunzipSync, gzipSync } from 'node:zlib'

/** Largest archive accepted from a release download, in bytes. */
export const ARCHIVE_MAX_BYTES = 64 * 1024 * 1024
/** Largest decompressed stream accepted while looking for the manifest, in bytes. */
export const EXPANDED_MAX_BYTES = 512 * 1024 * 1024
/** Largest package manifest accepted, in bytes. */
export const MANIFEST_MAX_BYTES = 1024 * 1024
/** Deadline for one release download, in milliseconds. */
export const DOWNLOAD_TIMEOUT_MS = 20_000
/** How many redirects a download may follow. */
export const REDIRECT_LIMIT = 5
/** Hosts a public release download may pass through, including GitHub's asset CDN. */
const RELEASE_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
  'github-releases.githubusercontent.com',
])
/** HTTP statuses that move a download elsewhere. */
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])
/** A GitHub release asset URL that names one tag rather than the moving latest link. */
const IMMUTABLE_ASSET = /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/[^/?#]+$/

/**
 * Whether a URL is a download this module will follow.
 * @param {unknown} value Candidate URL.
 * @returns {boolean} True for an HTTPS URL on an approved host.
 */
export function isReleaseDownloadUrl(value) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && RELEASE_HOSTS.has(url.hostname)
  } catch {
    return false
  }
}

/**
 * The sha512 integrity the package manager records for a tarball.
 * @param {Buffer} bytes Tarball bytes.
 * @returns {string} The integrity string, such as sha512-... .
 */
export function integrityOf(bytes) {
  return 'sha512-' + createHash('sha512').update(bytes).digest('base64')
}

/**
 * A message from an unknown thrown value.
 * @param {unknown} error Thrown value.
 * @returns {string} Its message.
 */
function reasonOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Read a response body with a hard size bound.
 * @param {object} response A fetch response.
 * @param {number} maxBytes Largest accepted body.
 * @returns {Promise<{bytes: Buffer}|{tooLarge: true}>} The body or the bound.
 */
async function readBody(response, maxBytes) {
  const declared = Number(response.headers?.get?.('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxBytes) return { tooLarge: true }
  const body = response.body
  if (body === null || body === undefined) {
    const bytes = Buffer.from(await response.arrayBuffer())
    return bytes.length > maxBytes ? { tooLarge: true } : { bytes }
  }
  const chunks = []
  let total = 0
  if (typeof body.getReader === 'function') {
    const reader = body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          return { tooLarge: true }
        }
        chunks.push(Buffer.from(value))
      }
    } finally {
      reader.releaseLock?.()
    }
    return { bytes: Buffer.concat(chunks) }
  }
  for await (const chunk of body) {
    total += chunk.byteLength ?? chunk.length
    if (total > maxBytes) return { tooLarge: true }
    chunks.push(Buffer.from(chunk))
  }
  return { bytes: Buffer.concat(chunks) }
}

/**
 * Download a release archive, following only approved HTTPS redirects.
 *
 * The redirect chain is walked manually rather than delegated to fetch so every
 * hop is checked: the stable latest-download URL resolves through GitHub to a
 * signed asset host, and a chain that leaves the approved hosts is refused
 * before its bytes are read.
 * @param {{
 *   url: string,
 *   fetchImpl?: Function,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   maxBytes?: number
 * }} input URL, seam, cancellation and bounds.
 * @returns {Promise<{
 *   ok: true, bytes: Buffer, digest: string, finalUrl: string, assetUrl?: string
 * } | {ok: false, reason: string, cancelled?: boolean}>} The download or why it failed.
 *   `assetUrl` is the immutable tag-specific URL the moving link resolved to,
 *   which is what an update installs so a stale lockfile cannot serve old bytes.
 */
export async function downloadArchive(input) {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'this process has no fetch implementation' }
  const maxBytes = input.maxBytes ?? ARCHIVE_MAX_BYTES
  const timeoutMs = input.timeoutMs ?? DOWNLOAD_TIMEOUT_MS
  const control = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    control.abort()
  }, timeoutMs)
  const signal = input.signal === undefined ? control.signal : AbortSignal.any([input.signal, control.signal])
  let current = input.url
  let assetUrl
  try {
    for (let hop = 0; hop <= REDIRECT_LIMIT; hop += 1) {
      if (!isReleaseDownloadUrl(current)) {
        return { ok: false, reason: 'the download left the approved GitHub hosts' }
      }
      // The tag-specific hop is the immutable artifact reference; the signed URL
      // it redirects to expires and must never be stored or installed.
      if (IMMUTABLE_ASSET.test(current)) assetUrl = current
      let response
      try {
        response = await fetchImpl(current, {
          redirect: 'manual',
          signal,
          headers: { accept: 'application/octet-stream' },
        })
      } catch (error) {
        if (input.signal?.aborted === true) return { ok: false, cancelled: true, reason: 'the check was cancelled' }
        if (timedOut) return { ok: false, reason: 'the download timed out' }
        return { ok: false, reason: 'the download failed: ' + reasonOf(error) }
      }
      if (REDIRECT_STATUS.has(response.status)) {
        const location = response.headers?.get?.('location')
        if (typeof location !== 'string' || location === '') {
          return { ok: false, reason: 'the download redirected without a location' }
        }
        let next
        try {
          next = new URL(location, current)
        } catch {
          return { ok: false, reason: 'the download redirected to an unreadable location' }
        }
        current = next.href
        continue
      }
      if (response.ok !== true) {
        return { ok: false, reason: 'the download answered HTTP ' + String(response.status) }
      }
      const body = await readBody(response, maxBytes)
      if (body.tooLarge === true) {
        return { ok: false, reason: 'the download is larger than ' + String(maxBytes) + ' bytes' }
      }
      return {
        ok: true,
        bytes: body.bytes,
        digest: integrityOf(body.bytes),
        finalUrl: current,
        ...assetUrl === undefined ? {} : { assetUrl },
      }
    }
    return { ok: false, reason: 'the download redirected more than ' + String(REDIRECT_LIMIT) + ' times' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * An incremental tar reader that keeps only the one manifest it was asked for.
 *
 * The whole archive is still hashed by the caller, so this parses to the end
 * while discarding every other entry instead of accumulating the archive in
 * memory.
 * @param {number} limit Largest manifest accepted, in bytes.
 * @returns {{push: (chunk: Buffer) => string|undefined, contents: () => string|undefined}}
 *   The reader.
 */
function createTarReader(limit) {
  let buffer = Buffer.alloc(0)
  let skip = 0
  let collect
  let contents
  let done = false
  /**
   * Consume buffered bytes.
   * @returns {string|undefined} The manifest once complete.
   */
  function pump() {
    while (!done) {
      if (skip > 0) {
        const take = Math.min(skip, buffer.length)
        buffer = buffer.subarray(take)
        skip -= take
        if (skip > 0) return contents
        continue
      }
      if (collect !== undefined) {
        const want = collect.size - collect.got
        const take = Math.min(want, buffer.length)
        if (take > 0) {
          collect.parts.push(Buffer.from(buffer.subarray(0, take)))
          collect.got += take
          buffer = buffer.subarray(take)
        }
        if (collect.got < collect.size) return contents
        contents = Buffer.concat(collect.parts).toString('utf8')
        done = true
        return contents
      }
      if (buffer.length < 512) return contents
      const header = buffer.subarray(0, 512)
      buffer = buffer.subarray(512)
      if (header.every((byte) => byte === 0)) {
        done = true
        return contents
      }
      const name = header.toString('utf8', 0, 100).replace(/\0.*$/, '')
      const raw = header.toString('utf8', 124, 136).replace(/\0.*$/, '').trim()
      const size = parseInt(raw === '' ? '0' : raw, 8)
      if (!Number.isSafeInteger(size) || size < 0) {
        done = true
        return contents
      }
      if (name === 'package/package.json') {
        if (size > limit) throw new RangeError('the package manifest is larger than ' + String(limit) + ' bytes')
        collect = { size, got: 0, parts: [] }
      } else {
        skip = size + ((512 - (size % 512)) % 512)
      }
    }
    return contents
  }
  return {
    push(chunk) {
      if (done) return contents
      buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk])
      return pump()
    },
    contents: () => contents,
  }
}

/**
 * Read a package manifest out of a gzipped tarball without extracting it.
 * @param {Buffer} bytes Tarball bytes.
 * @param {{manifestLimit?: number, expandedLimit?: number}} [options] Manifest
 *   and expanded-stream bounds.
 * @returns {Promise<{ok: true, manifest: object} | {ok: false, reason: string}>}
 *   The manifest or why it could not be read.
 */
export async function readTgzManifest(bytes, options = {}) {
  const limit = options.manifestLimit ?? MANIFEST_MAX_BYTES
  const expandedLimit = options.expandedLimit ?? EXPANDED_MAX_BYTES
  const reader = createTarReader(limit)
  const gunzip = createGunzip({ maxOutputLength: EXPANDED_MAX_BYTES })
  const source = Readable.from([bytes])
  source.pipe(gunzip)
  let expanded = 0
  try {
    for await (const chunk of gunzip) {
      // maxOutputLength is not enforced on every Node stream path, so the
      // cumulative size is counted here rather than assumed.
      expanded += chunk.length
      if (expanded > expandedLimit) {
        gunzip.destroy()
        return { ok: false, reason: 'the archive expands beyond ' + String(expandedLimit) + ' bytes' }
      }
      const found = reader.push(chunk)
      if (found !== undefined) {
        gunzip.destroy()
        break
      }
    }
  } catch (error) {
    return { ok: false, reason: 'the archive could not be read: ' + reasonOf(error) }
  } finally {
    source.destroy()
    gunzip.destroy()
  }
  const text = reader.contents()
  if (text === undefined) return { ok: false, reason: 'the archive has no package/package.json' }
  let manifest
  try {
    manifest = JSON.parse(text)
  } catch (error) {
    return { ok: false, reason: 'the package manifest is not valid JSON: ' + reasonOf(error) }
  }
  if (typeof manifest !== 'object' || manifest === null) {
    return { ok: false, reason: 'the package manifest is not an object' }
  }
  return { ok: true, manifest }
}

/**
 * Write one numeric tar header field as octal.
 * @param {Buffer} buffer Header buffer.
 * @param {number} offset Field offset.
 * @param {number} length Field length.
 * @param {number} value Number to write.
 * @returns {void}
 */
function writeOctal(buffer, offset, length, value) {
  const text = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, '0')
  buffer.write(text.slice(-(length - 1)), offset, length - 1, 'utf8')
  buffer[offset + length - 1] = 0
}

/**
 * Build one ustar header for a regular file.
 * @param {string} name Path inside the archive, already prefixed.
 * @param {number} size File size in bytes.
 * @param {number} mode Permission bits.
 * @param {number} mtime Modification time in seconds.
 * @returns {Buffer} The 512-byte header.
 */
function tarHeader(name, size, mode, mtime) {
  const header = Buffer.alloc(512)
  let path = name
  let prefix = ''
  if (Buffer.byteLength(path, 'utf8') > 100) {
    const split = path.lastIndexOf('/', path.length - 1)
    if (split <= 0) throw new RangeError('the archive path is too long: ' + path)
    prefix = path.slice(0, split)
    path = path.slice(split + 1)
    if (Buffer.byteLength(prefix, 'utf8') > 155 || Buffer.byteLength(path, 'utf8') > 100) {
      throw new RangeError('the archive path is too long: ' + name)
    }
  }
  header.write(path, 0, 100, 'utf8')
  writeOctal(header, 100, 8, mode & 0o777)
  writeOctal(header, 108, 8, 0)
  writeOctal(header, 116, 8, 0)
  writeOctal(header, 124, 12, size)
  writeOctal(header, 136, 12, mtime)
  header.fill(0x20, 148, 156)
  header.write('0', 156, 1, 'utf8')
  header.write('ustar\0', 257, 6, 'utf8')
  header.write('00', 263, 2, 'utf8')
  if (prefix !== '') header.write(prefix, 345, 155, 'utf8')
  let checksum = 0
  for (const byte of header) checksum += byte
  writeOctal(header, 148, 8, checksum)
  return header
}

/**
 * Collect every regular file below a directory, refusing anything a faithful
 * tarball cannot represent.
 *
 * A symbolic link is not dereferenced into a regular file: that changes what
 * the backup means, so the caller is told the package cannot be backed up
 * safely rather than given an archive that differs from what is installed.
 * @param {string} directory Package directory.
 * @param {string} [prefix] Path accumulated so far.
 * @returns {Promise<{ok: true, files: {relative: string, path: string, mode: number, mtime: number}[]} | {ok: false, reason: string}>}
 *   The files or why a faithful archive is impossible.
 */
async function collectRegularFiles(directory, prefix = '') {
  const entries = await readdir(directory, { withFileTypes: true })
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  const files = []
  for (const entry of entries) {
    const path = join(directory, entry.name)
    const relative = prefix === '' ? entry.name : prefix + '/' + entry.name
    const info = await lstat(path)
    if (info.isSymbolicLink()) {
      return {
        ok: false,
        reason: 'the installed package contains the symbolic link ' + relative + ', so a faithful backup cannot be made',
      }
    }
    if (info.isDirectory()) {
      const nested = await collectRegularFiles(path, relative)
      if (nested.ok !== true) return nested
      files.push(...nested.files)
      continue
    }
    if (!info.isFile()) {
      return {
        ok: false,
        reason: 'the installed package contains ' + relative + ', which is not a regular file',
      }
    }
    files.push({ relative, path, mode: info.mode, mtime: Math.floor(info.mtimeMs / 1000) })
  }
  return { ok: true, files }
}

/**
 * Compute the canonical digest of a set of regular files.
 * @param {{relative: string, mode: number, size: number, sha256: string}[]} entries Files.
 * @returns {string} The digest.
 */
function treeDigest(entries) {
  const text = [...entries]
    .sort((left, right) => (left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0))
    .map((entry) => [entry.relative, String(entry.mode), String(entry.size), entry.sha256].join('\u0000'))
    .join('\n')
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Compute the canonical digest of a directory's regular files.
 * @param {string} directory Package directory.
 * @returns {Promise<{ok: true, digest: string, files: number} | {ok: false, reason: string}>}
 *   The digest or why the tree cannot be represented faithfully.
 */
export async function treeDigestOfDirectory(directory) {
  try {
    const collected = await collectRegularFiles(directory)
    if (collected.ok !== true) return collected
    const entries = []
    for (const file of collected.files) {
      const data = await readFile(file.path)
      entries.push({
        relative: file.relative,
        mode: file.mode & 0o777,
        size: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
      })
    }
    return { ok: true, digest: treeDigest(entries), files: entries.length }
  } catch (error) {
    return { ok: false, reason: reasonOf(error) }
  }
}

/**
 * Compute the same digest from a tarball, proving the archive reproduces the
 * tree it was made from.
 * @param {Buffer} bytes Tarball bytes.
 * @param {{expandedLimit?: number}} [options] Expanded bound.
 * @returns {{ok: true, digest: string, files: number} | {ok: false, reason: string}}
 *   The digest or why the archive is not usable.
 */
export function treeDigestOfTgz(bytes, options = {}) {
  const expandedLimit = options.expandedLimit ?? EXPANDED_MAX_BYTES
  let expanded
  try {
    // The synchronous API enforces the bound while inflating, before the whole
    // buffer is allocated; the streaming createGunzip option was not honoured.
    expanded = gunzipSync(bytes, { maxOutputLength: expandedLimit })
  } catch (error) {
    const message = reasonOf(error)
    return {
      ok: false,
      reason: /maxOutputLength|buffer/i.test(message)
        ? 'the archive expands beyond ' + String(expandedLimit) + ' bytes'
        : 'the archive could not be expanded: ' + message,
    }
  }
  const entries = []
  let offset = 0
  while (offset + 512 <= expanded.length) {
    const header = expanded.subarray(offset, offset + 512)
    offset += 512
    if (header.every((byte) => byte === 0)) break
    const rawName = header.toString('utf8', 0, 100).replace(/\0.*$/, '')
    const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/, '')
    const name = prefix === '' ? rawName : prefix + '/' + rawName
    const rawSize = header.toString('utf8', 124, 136).replace(/\0.*$/, '').trim()
    const size = parseInt(rawSize === '' ? '0' : rawSize, 8)
    const rawMode = header.toString('utf8', 100, 108).replace(/\0.*$/, '').trim()
    const mode = parseInt(rawMode === '' ? '0' : rawMode, 8) & 0o777
    const type = String.fromCharCode(header[156] ?? 0)
    const padded = size + ((512 - (size % 512)) % 512)
    if (!Number.isSafeInteger(size) || size < 0 || offset + padded > expanded.length) {
      return { ok: false, reason: 'the archive has a malformed tar entry' }
    }
    const data = expanded.subarray(offset, offset + size)
    offset += padded
    if (type === '2') {
      return { ok: false, reason: 'the archive contains the symbolic link ' + name }
    }
    if (type !== '0' && type !== '\u0000' && type !== '') continue
    if (!name.startsWith('package/') || name.endsWith('/')) continue
    entries.push({
      relative: name.slice('package/'.length),
      mode,
      size,
      sha256: createHash('sha256').update(data).digest('hex'),
    })
  }
  return { ok: true, digest: treeDigest(entries), files: entries.length }
}

/**
 * Pack an installed package directory into a tarball the package manager accepts.
 *
 * This is the verified recovery source for an update: the installed bytes are
 * the only copy of the previous release that is guaranteed to exist once the
 * moving latest URL serves a newer one.
 * @param {{
 *   directory: string,
 *   destination: string,
 *   maxBytes?: number
 * }} input Source directory, destination file, and bound.
 * @returns {Promise<{
 *   ok: true, path: string, digest: string, treeDigest: string, bytes: number,
 *   files: number
 * } | {ok: false, reason: string}>} The tarball or why it could not be written.
 */
export async function packPackageDirectory(input) {
  const maxBytes = input.maxBytes ?? ARCHIVE_MAX_BYTES
  try {
    const collected = await collectRegularFiles(input.directory)
    if (collected.ok !== true) return collected
    const files = collected.files
    if (files.length === 0) return { ok: false, reason: 'the installed package has no files' }
    const parts = []
    const entries = []
    let total = 0
    for (const file of files) {
      const data = await readFile(file.path)
      total += data.length
      if (total > maxBytes) {
        return { ok: false, reason: 'the installed package is larger than ' + String(maxBytes) + ' bytes' }
      }
      entries.push({
        relative: file.relative,
        mode: file.mode & 0o777,
        size: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
      })
      const name = 'package/' + file.relative
      parts.push(tarHeader(name, data.length, file.mode, file.mtime))
      parts.push(data)
      parts.push(Buffer.alloc((512 - (data.length % 512)) % 512))
    }
    // Two zero blocks terminate the archive, as ustar requires.
    parts.push(Buffer.alloc(1024))
    const compressed = gzipSync(Buffer.concat(parts))
    await mkdir(join(input.destination, '..'), { recursive: true })
    const temporary = input.destination + '.' + String(process.pid) + '.tmp'
    await writeFile(temporary, compressed, { mode: 0o600 })
    await rename(temporary, input.destination)
    return {
      ok: true,
      path: input.destination,
      digest: integrityOf(compressed),
      bytes: compressed.length,
      files: files.length,
      treeDigest: treeDigest(entries),
    }
  } catch (error) {
    return { ok: false, reason: reasonOf(error) }
  }
}

/**
 * Read the manifest of a local tarball, to prove a backup is what it claims.
 * @param {string} path Tarball path.
 * @returns {Promise<{ok: true, manifest: object} | {ok: false, reason: string}>}
 *   The manifest or why it could not be read.
 */
export async function readPackageManifestFromFile(path) {
  try {
    return await readTgzManifest(await readFile(path))
  } catch (error) {
    return { ok: false, reason: reasonOf(error) }
  }
}
