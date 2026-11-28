/**
 * Scoped edits to the profile files an update touches.
 *
 * A package manager operation can write the profile while an update is being
 * recovered, so a recovery must not replace the whole manifest and lockfile
 * with an older snapshot: that would discard an unrelated dependency or
 * selection change. These helpers edit only the candidate's dependency, its
 * bundle selection, and its own lockfile blocks, and write atomically.
 * @module dsh-plugin-updater/profile-files
 */

import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Write one file through a temporary sibling, so a reader never sees a partial
 * document.
 * @param {string} path Target path.
 * @param {string} text Content.
 * @returns {Promise<void>}
 */
async function atomicWrite(path, text) {
  const temporary = path + '.' + String(process.pid) + '.' + String(Date.now()) + '.tmp'
  await writeFile(temporary, text, { mode: 0o600 })
  await rename(temporary, path)
}

/** The Host's profile-write lock, when the running installation provides it. */
let lockModule
async function lockApi() {
  if (lockModule === undefined) {
    lockModule = import('@deepseek-ai/dsh-atomic-write').catch(() => null)
  }
  return lockModule
}

/**
 * Run a profile edit under the same lock the Host's package operations use.
 *
 * The lock is taken on package.json, exactly where the native manager takes it,
 * so a cooperating writer and this updater cannot interleave a read, edit and
 * publish. Outside a Host that provides the module, the edit still runs with its
 * own atomic write.
 * @template T
 * @param {string} profileDir Profile directory.
 * @param {() => Promise<T>} operation The edit.
 * @returns {Promise<T>} Its result.
 */
export async function withProfileLock(profileDir, operation) {
  const api = await lockApi()
  if (api?.withFileLock === undefined) return operation()
  return api.withFileLock(join(profileDir, 'package.json'), operation)
}

/**
 * Read the profile manifest.
 * @param {string} profileDir Profile directory.
 * @returns {Promise<object>} The parsed manifest.
 */
export async function readManifest(profileDir) {
  return JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
}

/**
 * Replace one dependency value, preserving every other field.
 * @param {string} profileDir Profile directory.
 * @param {string} name Dependency name.
 * @param {string} value Saved value.
 * @returns {Promise<{ok: true} | {ok: false, reason: string}>} Whether it worked.
 */
export async function writeDependency(profileDir, name, value) {
  return withProfileLock(profileDir, async () => {
    try {
      const manifest = await readManifest(profileDir)
      const dependencies = typeof manifest.dependencies === 'object' && manifest.dependencies !== null
        ? manifest.dependencies
        : {}
      dependencies[name] = value
      manifest.dependencies = dependencies
      await atomicWrite(join(profileDir, 'package.json'), JSON.stringify(manifest, undefined, 2) + '\n')
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  })
}

/**
 * Add or remove one bundle from the saved selection, preserving the order of
 * every other entry.
 * @param {string} profileDir Profile directory.
 * @param {string} name Bundle name.
 * @param {boolean} selected Whether it should be selected.
 * @returns {Promise<{ok: true} | {ok: false, reason: string}>} Whether it worked.
 */
export async function writeSelection(profileDir, name, selected) {
  return withProfileLock(profileDir, async () => {
    try {
      const manifest = await readManifest(profileDir)
      const current = Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []
      const present = current.includes(name)
      let next = current
      if (selected && !present) next = [...current, name]
      if (!selected && present) next = current.filter((entry) => entry !== name)
      manifest.dsh = manifest.dsh ?? {}
      manifest.dsh.profile = manifest.dsh.profile ?? {}
      manifest.dsh.profile.bundles = next
      await atomicWrite(join(profileDir, 'package.json'), JSON.stringify(manifest, undefined, 2) + '\n')
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  })
}

/**
 * Remove the quotes a lockfile puts around a key.
 * @param {string} value Key or value as written.
 * @returns {string} The unquoted text.
 */
function unquote(value) {
  const text = value.trim()
  if (text.length >= 2 && ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"')))) {
    return text.slice(1, -1)
  }
  return text
}

/**
 * The package name a lockfile key names.
 * @param {string} key Key without its trailing colon.
 * @returns {string|undefined} The package name.
 */
function keyName(key) {
  const text = unquote(key)
  const separator = text.startsWith('@')
    ? text.indexOf('@', text.indexOf('/') + 1)
    : text.indexOf('@')
  return separator <= 0 ? undefined : text.slice(0, separator)
}

/**
 * The resolved identity a lockfile key names.
 * @param {string} key Key without its trailing colon.
 * @returns {string|undefined} The text after the package name.
 */
function keyRest(key) {
  const text = unquote(key)
  const separator = text.startsWith('@')
    ? text.indexOf('@', text.indexOf('/') + 1)
    : text.indexOf('@')
  return separator <= 0 ? undefined : text.slice(separator + 1)
}

/**
 * Index one section's entry blocks at a given indentation.
 * @param {string[]} lines Lockfile lines.
 * @param {string} section Section header without the colon.
 * @param {number} indent Key indentation, in spaces.
 * @returns {{header: number, end: number, entries: {start: number, end: number, key: string}[]}}
 *   The section bounds and entry blocks.
 */
/**
 * Remove duplicate package/snapshot keys left by an older insertion.
 * @param {string[]} lines Lockfile lines.
 * @returns {string[]} The same array.
 */
function dedupeSections(lines) {
  for (const section of ['packages', 'snapshots']) {
    const blocks = sectionBlocks(lines, section, 2)
    const seen = new Set()
    for (const entry of [...blocks.entries].reverse()) {
      if (seen.has(entry.key)) {
        lines.splice(entry.start, entry.end - entry.start)
        continue
      }
      seen.add(entry.key)
    }
  }
  return lines
}

function blockKey(line, indent = 2) {
  if (line.endsWith(': {}')) return line.slice(indent, -4)
  return line.endsWith(':') ? line.slice(indent, -1) : undefined
}

function sectionBlocks(lines, section, indent) {
  const header = lines.findIndex((line) => line === section + ':')
  if (header === -1) return { header: -1, end: -1, entries: [] }
  let end = lines.length
  for (let index = header + 1; index < lines.length; index += 1) {
    if (/^[A-Za-z][A-Za-z-]*:\s*$/.test(lines[index])) {
      end = index
      break
    }
  }
  const entries = []
  const prefix = ' '.repeat(indent)
  for (let index = header + 1; index < end; index += 1) {
    const line = lines[index]
    if (!line.startsWith(prefix) || line.startsWith(prefix + ' ')) continue
    // pnpm writes a no-dependency entry inline as "key: {}".
    const inline = line.endsWith(': {}')
    const key = blockKey(line, indent)
    if (key === undefined) continue
    let blockEnd = index + 1
    if (!inline) {
      while (blockEnd < end && (lines[blockEnd] === '' || lines[blockEnd].startsWith(prefix + ' '))) blockEnd += 1
    }
    entries.push({
      start: index,
      end: blockEnd,
      key,
    })
  }
  return { header, end, entries }
}

/**
 * The dependency block of the root importer.
 * @param {string[]} lines Lockfile lines.
 * @param {string} name Dependency name.
 * @returns {{start: number, end: number, specifier?: string, version?: string}|undefined}
 *   The block and its fields.
 */
function importerBlock(lines, name) {
  const importers = sectionBlocks(lines, 'importers', 2)
  if (importers.header === -1) return undefined
  const root = importers.entries.find((entry) => entry.key === '.')
  if (root === undefined) return undefined
  for (let index = root.start + 1; index < root.end; index += 1) {
    const match = /^ {6}(.+):$/.exec(lines[index])
    if (match === null || unquote(match[1]) !== name) continue
    let end = index + 1
    while (end < root.end && !/^ {6}\S/.test(lines[end])) end += 1
    const block = { start: index, end }
    for (let field = index + 1; field < end; field += 1) {
      const found = /^ {8}(specifier|version): (.+)$/.exec(lines[field])
      if (found !== null) block[found[1]] = unquote(found[2])
    }
    return block
  }
  return undefined
}

/**
 * Capture the lockfile blocks that describe one candidate.
 * @param {string} profileDir Profile directory.
 * @param {string} name Dependency name.
 * @returns {Promise<{
 *   ok: true, text: string, importer?: object, packages?: object,
 *   snapshots?: object
 * } | {ok: false, reason: string}>} The blocks, or why they are unavailable.
 */
export async function captureLockBlocks(profileDir, name) {
  return withProfileLock(profileDir, async () => {
  let text
  try {
    text = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
  } catch {
    return { ok: false, reason: 'the profile has no lockfile' }
  }
  const lines = text.split('\n')
  const importer = importerBlock(lines, name)
  const collect = (section) => {
    const blocks = sectionBlocks(lines, section, 2)
    return blocks.entries
      .filter((entry) => keyName(entry.key) === name)
      .map((entry) => ({ lines: lines.slice(entry.start, entry.end), rest: keyRest(entry.key) }))
  }
  const packages = collect('packages')
  const snapshots = collect('snapshots')
  // The candidate's package alone is not a reinstallable graph: a transitive
  // dependency the target removed has to travel with the recovery snapshot.
  const packageEntries = new Map(sectionBlocks(lines, 'packages', 2).entries.map((entry) => [entry.key, entry]))
  const snapshotEntries = new Map(sectionBlocks(lines, 'snapshots', 2).entries.map((entry) => [entry.key, entry]))
  const closure = new Set()
  const visit = (key) => {
    const normalized = unquote(key)
    if (closure.has(normalized)) return
    closure.add(normalized)
    const entry = snapshotEntries.get(normalized) ?? snapshotEntries.get("'" + normalized + "'")
    if (entry === undefined) return
    let inDependencies = false
    for (let index = entry.start + 1; index < entry.end; index += 1) {
      if (/^ {4}dependencies:$/.test(lines[index])) {
        inDependencies = true
        continue
      }
      if (!inDependencies) continue
      const dependency = /^ {6}(.+): (.+)$/.exec(lines[index])
      if (dependency === null) {
        if (/^ {4}\S/.test(lines[index])) inDependencies = false
        continue
      }
      visit(unquote(dependency[1]) + '@' + unquote(dependency[2]))
    }
  }
  const rootRest = importer?.version ?? packages[0]?.rest
  if (rootRest !== undefined) visit(name + '@' + rootRest)
  const closureBlocks = (entries, values) => [...values]
    .map((key) => entries.get(key) ?? entries.get("'" + key + "'"))
    .filter((entry) => entry !== undefined)
    .map((entry) => ({ lines: lines.slice(entry.start, entry.end), rest: keyRest(entry.key) }))
  return {
    ok: true,
    text,
    ...importer === undefined ? {} : { importer: { lines: lines.slice(importer.start, importer.end), version: importer.version } },
    ...packages.length === 0 ? {} : { packages },
    ...snapshots.length === 0 ? {} : { snapshots },
    ...closure.size === 0 ? {} : {
      closure: {
        packages: closureBlocks(packageEntries, closure),
        snapshots: closureBlocks(snapshotEntries, closure),
      },
    },
  }
  })
}

/**
 * Replace the candidate's importer block and its own package/snapshot blocks,
 * leaving every unrelated entry untouched.
 * @param {string} profileDir Profile directory.
 * @param {string} name Dependency name.
 * @param {object} captured Result of {@link captureLockBlocks}.
 * @returns {Promise<{ok: true} | {ok: false, reason: string}>} Whether it worked.
 */
export async function restoreLockBlocks(profileDir, name, captured) {
  return withProfileLock(profileDir, async () => {
  let text
  try {
    text = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
  } catch {
    return { ok: false, reason: 'the profile has no lockfile' }
  }
  let lines = text.split('\n')
  // Keep distinct resolution keys; update captured entries by exact key below.
  const updatedImporter = importerBlock(lines, name)
  if (captured.importer !== undefined) {
    if (updatedImporter !== undefined) {
      lines.splice(updatedImporter.start, updatedImporter.end - updatedImporter.start, ...captured.importer.lines)
    } else {
      const root = sectionBlocks(lines, 'importers', 2).entries.find((entry) => entry.key === '.')
      if (root === undefined) return { ok: false, reason: 'the lockfile has no root importer' }
      let insertion = root.start + 1
      let hasDependencies = false
      for (let index = root.start + 1; index < root.end; index += 1) {
        if (/^ {4}dependencies:$/.test(lines[index])) {
          insertion = index + 1
          hasDependencies = true
          break
        }
      }
      lines.splice(insertion, 0, ...hasDependencies ? [] : ['    dependencies:'], ...captured.importer.lines)
    }
  } else if (updatedImporter !== undefined) {
    lines.splice(updatedImporter.start, updatedImporter.end - updatedImporter.start)
  }
  // Reinsert the candidate's own blocks and its captured dependency closure.
  for (const [section, blocks] of [
    ['packages', captured.packages],
    ['snapshots', captured.snapshots],
    ['packages', captured.closure?.packages],
    ['snapshots', captured.closure?.snapshots],
  ]) {
    if (!Array.isArray(blocks)) continue
    for (const block of blocks) {
      const target = sectionBlocks(lines, section, 2)
      if (target.header === -1) return { ok: false, reason: 'the lockfile has no ' + section + ' section' }
      const existing = target.entries.find((entry) => entry.key === blockKey(block.lines[0]))
      if (existing !== undefined) {
        lines.splice(existing.start, existing.end - existing.start, ...block.lines)
        continue
      }
      let insertion = target.header + 1
      while (insertion < target.end && lines[insertion] === '') insertion += 1
      lines.splice(insertion, 0, ...block.lines, '')
    }
  }
  try {
    await atomicWrite(join(profileDir, 'pnpm-lock.yaml'), lines.join('\n'))
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
  })
}

/**
 * Point the importer's saved specifier at the stable source while keeping the
 * file-keyed package entry pnpm installed from the verified staging archive.
 *
 * pnpm accepts a specifier/version pairing that names different text for a
 * tarball, and a frozen install then uses the file resolution. This is the
 * durable proof that the installed bytes came from the verified archive rather
 * than from whatever the moving link serves.
 * @param {string} profileDir Profile directory.
 * @param {string} name Dependency name.
 * @param {string} savedSpec Stable saved dependency value.
 * @returns {Promise<{ok: true, version: string} | {ok: false, reason: string}>}
 *   The recorded resolution, or why it cannot be recorded.
 */
export async function writeFileResolution(profileDir, name, savedSpec) {
  return withProfileLock(profileDir, async () => {
    let text
    try {
      text = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
    } catch {
      return { ok: false, reason: 'the profile has no lockfile' }
    }
    const lines = text.split('\n')
    const importer = importerBlock(lines, name)
    if (importer === undefined || typeof importer.version !== 'string') {
      return { ok: false, reason: 'the lockfile does not resolve ' + name }
    }
    if (!importer.version.startsWith('file:')) {
      return { ok: false, reason: 'the lockfile is not bound to the staged archive any more' }
    }
    const exists = sectionBlocks(lines, 'packages', 2).entries.some((entry) => keyName(entry.key) === name
      && keyRest(entry.key) === importer.version)
    if (!exists) return { ok: false, reason: 'the lockfile has no package entry for the staged archive' }
    for (let index = importer.start + 1; index < importer.end; index += 1) {
      if (/^ {8}specifier: /.test(lines[index])) lines[index] = '        specifier: ' + savedSpec
    }
    // Only the direct specifier changes. pnpm owns pruning: another importer
    // or snapshot may still refer to a different resolution of this name.
    try {
      dedupeSections(lines)
      await atomicWrite(join(profileDir, 'pnpm-lock.yaml'), lines.join('\n'))
      return { ok: true, version: importer.version }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  })
}

/**
 * Reinsert a captured dependency closure without touching the candidate's own
 * resolution. A recovery archive needs its old transitive graph to be
 * reinstallable; the backup package alone does not carry it.
 * @param {string} profileDir Profile directory.
 * @param {string} name Dependency name.
 * @param {{closure?: {packages?: object[], snapshots?: object[]}}} captured
 *   Captured blocks.
 * @returns {Promise<{ok: true} | {ok: false, reason: string}>} Whether it worked.
 */
export async function restoreClosure(profileDir, name, captured) {
  return withProfileLock(profileDir, async () => {
    let text
    try {
      text = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
    } catch {
      return { ok: false, reason: 'the profile has no lockfile' }
    }
    const lines = text.split('\n')
    for (const [section, blocks] of [['packages', captured.closure?.packages], ['snapshots', captured.closure?.snapshots]]) {
      if (!Array.isArray(blocks)) continue
      for (const block of blocks) {
        const target = sectionBlocks(lines, section, 2)
        if (target.header === -1) return { ok: false, reason: 'the lockfile has no ' + section + ' section' }
        const key = blockKey(block.lines[0])
        const existing = target.entries.find((entry) => entry.key === key)
        if (existing !== undefined) {
          lines.splice(existing.start, existing.end - existing.start, ...block.lines)
          continue
        }
        let insertion = target.header + 1
        while (insertion < target.end && lines[insertion] === '') insertion += 1
        lines.splice(insertion, 0, ...block.lines, '')
      }
    }
    // A package with no dependencies may have had no snapshot block in the
    // captured file; pnpm still requires one for a frozen install.
    for (const block of captured.closure?.packages ?? []) {
      const key = blockKey(block.lines[0])
      const target = sectionBlocks(lines, 'snapshots', 2)
      const existing = target.entries.find((entry) => entry.key === key)
      if (existing !== undefined) continue
      let insertion = target.header + 1
      while (insertion < target.end && lines[insertion] === '') insertion += 1
      lines.splice(insertion, 0, '  ' + key + ':', '    dependencies: {}', '')
    }
    try {
      dedupeSections(lines)
      await atomicWrite(join(profileDir, 'pnpm-lock.yaml'), lines.join('\n'))
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  })
}

/**
 * Write the exact resolution a stable dependency source points at.
 *
 * The importer keeps the saved specifier, and the package entry keeps that same
 * key, while the resolution names the immutable artifact and its integrity.
 * pnpm accepts this pairing and a frozen install then retrieves exactly those
 * bytes. The write is verified before it is reported.
 * @param {string} profileDir Profile directory.
 * @param {string} name Dependency name.
 * @param {{spec: string, version: string, integrity: string, tarball: string}} desired
 *   The exact resolution.
 * @returns {Promise<{ok: true} | {ok: false, reason: string}>} Whether the
 *   lockfile now records it.
 */
export async function writeExactResolution(profileDir, name, desired) {
  return withProfileLock(profileDir, async () => {
  let text
  try {
    text = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
  } catch {
    return { ok: false, reason: 'the profile has no lockfile' }
  }
  const lines = text.split('\n')
  const importer = importerBlock(lines, name)
  if (importer === undefined) {
    return { ok: false, reason: 'the lockfile does not declare the saved release source' }
  }
  // The importer must name the saved source; its package entry may still carry
  // the target installation's specifier, so the key is moved as well.
  const packages = sectionBlocks(lines, 'packages', 2)
  const existing = packages.entries.find((entry) => keyName(entry.key) === name
    && keyRest(entry.key) === importer.version)
  if (existing === undefined) {
    return { ok: false, reason: 'the lockfile has no package entry for the saved release source' }
  }
  for (let index = importer.start + 1; index < importer.end; index += 1) {
    if (/^ {8}specifier: /.test(lines[index])) lines[index] = '        specifier: ' + desired.spec
    if (/^ {8}version: /.test(lines[index])) lines[index] = '        version: ' + desired.spec
  }
  // Rebuild the entry under the saved key, keeping its declared engines and
  // other metadata but replacing resolution and version.
  const blockLines = lines.slice(existing.start, existing.end)
  const keyLine = "  '" + name + '@' + desired.spec + "':"
  const rewritten = [keyLine]
  let wroteResolution = false
  let wroteVersion = false
  for (const line of blockLines.slice(1)) {
    if (/^ {4}resolution: \{/.test(line)) {
      rewritten.push('    resolution: {integrity: ' + desired.integrity + ', tarball: ' + desired.tarball + '}')
      wroteResolution = true
      continue
    }
    if (/^ {4}version: /.test(line)) {
      rewritten.push('    version: ' + desired.version)
      wroteVersion = true
      continue
    }
    rewritten.push(line)
  }
  if (!wroteResolution) return { ok: false, reason: 'the package entry has no resolution to replace' }
  if (!wroteVersion) rewritten.push('    version: ' + desired.version)
  lines.splice(existing.start, existing.end - existing.start, ...rewritten)
  try {
    await atomicWrite(join(profileDir, 'pnpm-lock.yaml'), lines.join('\n'))
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
  return { ok: true }
  })
}
