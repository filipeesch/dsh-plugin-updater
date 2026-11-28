/**
 * Reading the profile: what is installed, from where, and at which commit.
 *
 * All reads are of files the host already owns. Nothing here writes.
 * @module dsh-plugin-updater/profile
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Read and parse a JSON file.
 * @param {string} path Absolute path.
 * @returns {Promise<unknown>} Parsed content.
 * @throws {Error} When the file is missing or is not JSON.
 */
async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

/**
 * The dependency map of a profile manifest.
 * @param {string} profileDir Profile directory.
 * @returns {Promise<Record<string, string>>} Dependency name to saved value.
 */
export async function readDependencies(profileDir) {
  const manifest = /** @type {{dependencies?: Record<string, string>}} */ (await readJson(join(profileDir, 'package.json')))
  return manifest.dependencies ?? {}
}

/**
 * The bundle selection of a profile manifest.
 * @param {string} profileDir Profile directory.
 * @returns {Promise<string[]>} Selected bundle names.
 */
export async function readSelection(profileDir) {
  const manifest = /** @type {{dsh?: {profile?: {bundles?: string[]}}}} */ (await readJson(join(profileDir, 'package.json')))
  return manifest.dsh?.profile?.bundles ?? []
}

import { selectCandidates } from './candidates.js'

/**
 * The commits the lockfile resolved for git-hosted packages.
 *
 * A git dependency resolves to an archive whose URL ends in the commit, and the
 * saved spec carries no ref, so the lockfile is the only place the installed
 * commit appears. The host in that URL varies by where the repository lives —
 * `codeload.github.com` for GitHub, a GitLab or Bitbucket archive URL, or a
 * self-hosted server — so the commit is read from any `tarball:` entry rather
 * than from one host's URL shape.
 * @param {string} profileDir Profile directory.
 * @returns {Promise<Map<string, string>>} Package name to installed commit.
 */
export async function readInstalledCommits(profileDir) {
  let text
  try {
    text = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
  } catch {
    return new Map()
  }
  const commits = new Map()
  // Read one package block at a time. A single regular expression spanning
  // lines would let an entry whose resolution carries no `tarball` — an older
  // pnpm writes `{commit, repo, type: git}` — borrow the next entry's commit,
  // and a wrong commit is worse than none: it defeats the "is this current"
  // comparison and points a restoration at a stranger's revision.
  let name
  let tarball
  const flush = () => {
    if (name !== undefined && tarball !== undefined) {
      const commit = commitOf(tarball)
      if (commit !== undefined) commits.set(name, commit)
    }
    name = undefined
    tarball = undefined
  }
  for (const line of text.split('\n')) {
    // A package key starts at two spaces; anything deeper belongs to its block.
    const key = /^ {2}(.+):$/.exec(line)
    if (key !== null) {
      flush()
      name = packageNameOf(key[1])
      continue
    }
    if (name !== undefined && tarball === undefined) {
      const found = /^\s+resolution: \{[^}]*tarball: (\S+?)\}/.exec(line)
      if (found !== null) tarball = found[1]
    }
  }
  flush()
  return commits
}

/**
 * The package name a lockfile key names.
 *
 * A git key is `<name>@<url>`, and pnpm quotes a name that begins with `@`, so
 * the key may read `'@acme/plugin'@https://…`. The version form (`lodash@4.17.21`)
 * is also accepted and simply yields a name with no commit behind it.
 * @param {string} key Key as written, without its trailing colon.
 * @returns {string} The package name.
 */
function packageNameOf(key) {
  const unquoted = key.startsWith("'") && key.endsWith("'")
    ? key.slice(1, -1)
    : key.startsWith("'")
      ? key.slice(1)
      : key
  // A scoped name carries its own leading `@`, so the separator is the next one.
  const from = unquoted.startsWith('@') ? unquoted.indexOf('@', unquoted.indexOf('/') + 1) : unquoted.indexOf('@')
  const name = from === -1 ? unquoted : unquoted.slice(0, from)
  return name.replace(/'$/, '')
}

/**
 * The commit an archive URL resolves to.
 * @param {string} url Archive URL from the lockfile.
 * @returns {string|undefined} A 40-character commit, when the URL names one.
 */
function commitOf(url) {
  const sha = /([a-f0-9]{40})(?:\b|$)/i.exec(url.replace(/[),}\]]+$/, ''))
  return sha === null ? undefined : sha[1].toLowerCase()
}

/**
 * The resolution the lockfile recorded for one dependency.
 *
 * The saved spec can be a moving link while the lockfile still records the
 * exact bytes that were installed: its integrity, the tarball it came from, and
 * the version the package manager resolved. Recovery needs those facts to say
 * whether a stable source exists and whether the recorded URL is still the
 * moving one.
 * @param {string} profileDir Profile directory.
 * @param {string} packageName Dependency name.
 * @returns {Promise<{
 *   found: true, specifier?: string, resolved?: string, integrity?: string,
 *   tarball?: string, version?: string, moving: boolean
 * } | {found: false, reason: string}>} The facts, or why there are none.
 */
export async function readInstalledResolution(profileDir, packageName) {
  let text
  try {
    text = await readFile(join(profileDir, 'pnpm-lock.yaml'), 'utf8')
  } catch {
    return { found: false, reason: 'the profile has no lockfile' }
  }
  const lines = text.split('\n')
  let importer = {}
  let inImporter = false
  let importerVersion
  let current
  let found
  let section = ''
  for (const line of lines) {
    const top = /^([A-Za-z][A-Za-z-]*):\s*$/.exec(line)
    if (top !== null) {
      section = top[1]
      inImporter = false
      continue
    }
    if (section === 'importers') {
      const key = /^ {6}(.+):$/.exec(line)
      if (key !== null) {
        const name = unquotedKey(key[1])
        if (name === packageName) {
          importer = {}
          inImporter = true
        } else {
          inImporter = false
        }
        continue
      }
      if (!inImporter) continue
      const field = /^ {8}(specifier|version): (.+)$/.exec(line)
      if (field !== null) {
        importer[field[1]] = stripYamlValue(field[2])
        if (field[1] === 'version') importerVersion = importer.version
      }
      continue
    }
    if (section === 'packages') {
      const key = /^ {2}(.+):$/.exec(line)
      if (key !== null) {
        // A key closes the entry before it and starts the next one. The matching
        // entry is kept only once its own fields have been read, so a later
        // package's resolution can never overwrite it.
        if (current?.matches === true) found = current
        const parsed = splitLockfileKey(key[1])
        const matches = parsed !== undefined && parsed.name === packageName
          && (importerVersion === undefined || parsed.rest === importerVersion)
        current = { matches, key: unquotedKey(key[1]), resolution: undefined, version: undefined }
        continue
      }
      if (current?.matches !== true) continue
      const resolution = /^ {4}resolution: \{(.*)\}$/.exec(line)
      if (resolution !== null) {
        current.resolution = resolution[1]
        continue
      }
      const version = /^ {4}version: (.+)$/.exec(line)
      if (version !== null) current.version = stripYamlValue(version[1])
    }
  }
  if (current?.matches === true) found = current
  if (found === undefined) return { found: false, reason: 'the lockfile has no resolved entry for ' + packageName }
  const integrity = found.resolution === undefined ? undefined : /integrity: ([^,\s}]+)/.exec(found.resolution)?.[1]
  const tarball = found.resolution === undefined ? undefined : /tarball: ([^,}\s]+)/.exec(found.resolution)?.[1]
  return {
    found: true,
    ...importer.specifier === undefined ? {} : { specifier: importer.specifier },
    ...importer.version === undefined ? {} : { resolved: importer.version },
    ...integrity === undefined ? {} : { integrity },
    ...tarball === undefined ? {} : { tarball },
    ...found.version === undefined ? {} : { version: found.version },
    moving: typeof tarball === 'string' && /\/releases\/latest\/download\//.test(tarball),
  }
}

/**
 * Remove the quotes a lockfile puts around a scoped key.
 * @param {string} key Key as written.
 * @returns {string} The key without surrounding quotes.
 */
function unquotedKey(key) {
  const text = key.trim()
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1)
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1)
  return text
}

/**
 * Remove the quotes a lockfile puts around a scalar value.
 * @param {string} value Value as written.
 * @returns {string} The value without surrounding quotes.
 */
function stripYamlValue(value) {
  const text = value.trim()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === "'" && last === "'") || (first === '"' && last === '"')) return text.slice(1, -1)
  }
  return text
}

/**
 * Split a packages key into the package name and the resolved identity.
 * @param {string} key Key as written, without its trailing colon.
 * @returns {{name: string, rest: string}|undefined} The split, when it is a key.
 */
function splitLockfileKey(key) {
  const text = unquotedKey(key)
  const separator = text.startsWith('@')
    ? text.indexOf('@', text.indexOf('/') + 1)
    : text.indexOf('@')
  if (separator <= 0) return undefined
  return { name: text.slice(0, separator), rest: text.slice(separator + 1) }
}

/**
 * Whether the package manager's workspace settings mention a package, which
 * tells whether it ever needed a build decision.
 * @param {string} profileDir Profile directory.
 * @param {string} packageName Package name.
 * @returns {Promise<boolean>} True when an approval key names it.
 */
export async function mentionsBuildApproval(profileDir, packageName) {
  try {
    const text = await readFile(join(profileDir, 'pnpm-workspace.yaml'), 'utf8')
    return new RegExp(`^ {2}${packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}@`, 'm').test(text)
  } catch {
    return false
  }
}

/**
 * Read a package manifest from the profile's installed files.
 * @param {string} profileDir Profile directory.
 * @param {string} packageName Package name.
 * @returns {Promise<{name?: string, version?: string, declaresBundle: boolean}>}
 *   The facts this plugin needs; a missing package reports no bundle.
 */
export async function readInstalledManifest(profileDir, packageName) {
  try {
    const manifest = /** @type {{name?: string, version?: string, dsh?: {bundle?: unknown}}} */ (
      await readJson(join(profileDir, 'node_modules', packageName, 'package.json'))
    )
    return {
      ...manifest.name === undefined ? {} : { name: manifest.name },
      ...manifest.version === undefined ? {} : { version: manifest.version },
      declaresBundle: manifest.dsh?.bundle !== undefined,
    }
  } catch {
    return { declaresBundle: false }
  }
}

/**
 * Every installed package that declares a bundle, with its source facts.
 * @param {string} profileDir Profile directory.
 * @param {(name: string, value: string) => import('./spec.js').ParsedDependency} parse
 * @param {{installationProvides?: (name: string) => boolean}} [facts]
 *   Facts the host owns. `installationProvides` answers whether the Harness
 *   itself supplies a bundle, which the Host reports as
 *   `BundleInfo.availability === 'installation'`.
 * @returns {Promise<{name: string, version?: string, saved: string, parsed: object}[]>}
 *   One entry per bundle dependency, in profile order.
 */
export async function readBundles(profileDir, parse, facts = {}) {
  const dependencies = await readDependencies(profileDir)
  // One manifest read per dependency, then the same selection rule the candidate
  // tests exercise: this way the rule that is tested is the rule that ships.
  const manifests = new Map()
  for (const name of Object.keys(dependencies)) {
    manifests.set(name, await readInstalledManifest(profileDir, name))
  }
  const chosen = new Set(selectCandidates({
    dependencies,
    declaresBundle: (name) => manifests.get(name)?.declaresBundle === true,
    ...facts.installationProvides === undefined ? {} : { installationProvides: facts.installationProvides },
  }))
  const bundles = []
  for (const [name, saved] of Object.entries(dependencies)) {
    if (!chosen.has(name)) continue
    const manifest = manifests.get(name) ?? { declaresBundle: false }
    bundles.push({
      name,
      ...manifest.version === undefined ? {} : { version: manifest.version },
      saved,
      parsed: parse(name, saved),
    })
  }
  return bundles
}

/**
 * The newest modification time of a local plugin's own files, and of the running
 * application's start time.
 * @param {string} directory Local plugin directory.
 * @param {string[]} relativePaths Files to compare, relative to the directory.
 * @returns {Promise<number|undefined>} Newest modification time in milliseconds.
 */
export async function newestModification(directory, relativePaths) {
  let newest
  for (const relative of relativePaths) {
    try {
      const { mtimeMs } = await import('node:fs/promises').then((fs) => fs.stat(join(directory, relative)))
      if (newest === undefined || mtimeMs > newest) newest = mtimeMs
    } catch {
      // A missing file says nothing about freshness.
    }
  }
  return newest
}
