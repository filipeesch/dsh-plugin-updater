/**
 * Deciding whether a candidate package can run on this DeepSeek Harness.
 *
 * A release TGZ is inspected before it is installed, so its declared
 * requirements have to be checked here rather than by the package manager.
 * The rule is the Host's own: an own engines.dsh range decides alone, and
 * otherwise every @deepseek-ai/dsh peer must match. Prereleases participate in
 * ranges, exactly as the Host evaluates a plugin manifest, so this module
 * desugars the range grammar into comparators instead of approximating it.
 * @module dsh-plugin-updater/compatibility
 */

import { compareVersions, parseVersion } from './version.js'

/** A version or partial version with an optional prerelease. */
const PARTIAL = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

/** A digit-only or wildcard segment. */
const SEGMENT = /^(\d+|[xX*])$/

/**
 * Split a version into its declared numeric segments and prerelease.
 * @param {string} text A version or partial version.
 * @returns {{parts: number[], count: number, prerelease?: string}|undefined}
 *   The declared numbers and how many were written.
 */
function partialOf(text) {
  const match = PARTIAL.exec(text.trim())
  if (match === null) return undefined
  // semver rejects a numeric segment with a leading zero, so a range that
  // writes one is unreadable rather than silently normalised.
  if (match.slice(1, 4).some((group) => group !== undefined && group.length > 1 && group.startsWith('0'))) {
    return undefined
  }
  const parts = [Number(match[1])]
  let count = 1
  for (const group of [match[2], match[3]]) {
    if (group === undefined) break
    parts.push(Number(group))
    count += 1
  }
  // A numeric prerelease identifier may not carry a leading zero.
  if (match[4] !== undefined && match[4].slice(1).split('.').some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith('0'))) {
    return undefined
  }
  return {
    parts,
    count,
    ...match[4] === undefined ? {} : { prerelease: match[4] },
  }
}

/**
 * Read a version with wildcard segments into the declared numeric prefix.
 * @param {string} text A version such as 1.2.x or 1.
 * @returns {{parts: number[], count: number}|undefined} The declared segments.
 */
function wildcardOf(text) {
  const segments = text.split('.')
  const parts = []
  for (const segment of segments) {
    if (!SEGMENT.test(segment)) return undefined
    if (/^[xX*]$/.test(segment)) break
    parts.push(Number(segment))
  }
  return { parts, count: parts.length }
}

/**
 * Render a concrete version.
 * @param {number[]} parts Numeric segments.
 * @param {string} [suffix] Prerelease to append.
 * @returns {string} The version.
 */
function render(parts, suffix = '') {
  return parts.slice(0, 3).join('.') + suffix
}

/**
 * Zero-fill declared segments to three.
 * @param {number[]} parts Declared segments.
 * @returns {number[]} Three segments.
 */
function full(parts) {
  return [...parts, 0, 0, 0].slice(0, 3)
}

/**
 * The lowest version a partial names.
 * @param {{parts: number[], prerelease?: string}} partial Parsed parts.
 * @param {boolean} [prereleaseSafe] Append -0 when the version wrote no
 *   prerelease, which is how semver expands a partial lower bound under
 *   includePrerelease.
 * @returns {string} The version.
 */
function floorOf(partial, prereleaseSafe = false) {
  const suffix = partial.prerelease ?? (prereleaseSafe ? '-0' : '')
  return render(full(partial.parts), suffix)
}

/**
 * The first version above every version a partial names, prerelease-safe.
 * @param {{parts: number[], count: number}} partial Parsed parts.
 * @returns {string} The exclusive upper bound.
 */
function spanUpper(partial) {
  const parts = full(partial.parts)
  const next = partial.count === 1 || partial.count === 0
    ? [parts[0] + 1, 0, 0]
    : [parts[0], parts[1] + 1, 0]
  return render(next, '-0')
}

/**
 * The first stable version above a partial, as node-semver expands a strict
 * comparator such as >1.2 to >=1.3.0.
 * @param {{parts: number[], count: number}} partial Parsed parts.
 * @returns {string} The version.
 */
function ceilOf(partial) {
  const parts = full(partial.parts)
  const next = partial.count <= 1 ? [parts[0] + 1, 0, 0] : [parts[0], parts[1] + 1, 0]
  return render(next)
}

/**
 * A comparator set for a caret range.
 * @param {{parts: number[], count: number, prerelease?: string}} partial Parsed parts.
 * @returns {{op: string, version: string}[]} The comparators.
 */
function caret(partial) {
  const parts = full(partial.parts)
  let upper
  if (partial.count === 1) upper = parts[0] === 0 ? [1, 0, 0] : [parts[0] + 1, 0, 0]
  else if (parts[0] > 0) upper = [parts[0] + 1, 0, 0]
  else if (partial.count === 2) upper = [0, parts[1] + 1, 0]
  else if (parts[1] > 0) upper = [0, parts[1] + 1, 0]
  else upper = [0, 0, parts[2] + 1]
  return [
    { op: '>=', version: floorOf(partial, partial.count < 3) },
    { op: '<', version: render(upper, '-0') },
  ]
}

/**
 * A comparator set for a tilde range.
 * @param {{parts: number[], count: number, prerelease?: string}} partial Parsed parts.
 * @returns {{op: string, version: string}[]} The comparators.
 */
function tilde(partial) {
  const parts = full(partial.parts)
  const upper = partial.count <= 1
    ? [parts[0] + 1, 0, 0]
    : [parts[0], parts[1] + 1, 0]
  return [
    { op: '>=', version: floorOf(partial, partial.count < 3) },
    { op: '<', version: render(upper, '-0') },
  ]
}

/**
 * Expand one comparator token to comparators.
 * @param {string} token A token such as ^1.2, >=0.2.2-rc.3, or 1.2.x.
 * @returns {{op: string, version: string}[]|undefined} The comparators, or
 *   undefined when the token is unreadable.
 */
function expandToken(token) {
  const match = /^(>=|<=|>|<|=|~>|~|\^)?(.+)$/.exec(token)
  if (match === null) return undefined
  const sigil = match[1] ?? ''
  const body = match[2].trim()
  if (body === '' || /^[xX*]$/.test(body)) return []
  const wildcard = /[xX*]/.test(body)
  const partial = wildcard ? wildcardOf(body) : partialOf(body)
  if (partial === undefined) return undefined
  if (wildcard && partial.count === 0) return []
  if (sigil === '^') return caret(partial)
  if (sigil === '~' || sigil === '~>') return tilde(partial)
  const fullVersion = !wildcard && partial.count === 3
  const lower = floorOf(partial, !fullVersion)
  if (sigil === '>=') return [{ op: '>=', version: lower }]
  if (sigil === '>') {
    return fullVersion
      ? [{ op: '>', version: floorOf(partial) }]
      : [{ op: '>=', version: ceilOf(partial) + '-0' }]
  }
  if (sigil === '<') {
    return [{ op: '<', version: fullVersion ? floorOf(partial) : render(full(partial.parts), '-0') }]
  }
  if (sigil === '<=') {
    return fullVersion
      ? [{ op: '<=', version: floorOf(partial) }]
      : [{ op: '<', version: spanUpper(partial) }]
  }
  if (sigil === '=') {
    return fullVersion
      ? [{ op: '=', version: floorOf(partial) }]
      : [{ op: '>=', version: lower }, { op: '<', version: spanUpper(partial) }]
  }
  return fullVersion
    ? [{ op: '=', version: floorOf(partial) }]
    : [{ op: '>=', version: lower }, { op: '<', version: spanUpper(partial) }]
}

/**
 * Expand one hyphen range, such as 1.2 - 2.3.
 * @param {string} left Lower bound as written.
 * @param {string} right Upper bound as written.
 * @returns {{op: string, version: string}[]|undefined} The comparators.
 */
function hyphenRange(left, right) {
  const low = partialOf(left)
  const high = partialOf(right)
  if (low === undefined || high === undefined) return undefined
  return [
    // Hyphen ranges are the one place semver adds -0 to a full lower bound too.
    { op: '>=', version: floorOf(low, low.prerelease === undefined) },
    high.count === 3
      ? { op: '<=', version: floorOf(high) }
      : { op: '<', version: spanUpper(high) },
  ]
}

/**
 * Expand a range into comparator sets.
 * @param {string} range Range as declared.
 * @returns {{op: string, version: string}[][]|undefined} One comparator set per
 *   || clause, or undefined when the range is unreadable.
 */
function desugar(range) {
  const clauses = []
  for (const raw of range.split('||')) {
    const clause = raw.trim()
    if (clause === '') {
      // An empty || alternative is the wildcard alternative, as in node-semver.
      clauses.push([])
      continue
    }
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(clause)
    if (hyphen !== null) {
      const comparators = hyphenRange(hyphen[1], hyphen[2])
      if (comparators === undefined) return undefined
      clauses.push(comparators)
      continue
    }
    // Join an operator to its version when they are separated by whitespace,
    // which npm accepts and the Host's semver reads as one comparator.
    const text = clause.replace(/(>=|<=|>|<|=|~|\^)\s+/g, '$1').replace(/\s+/g, ' ').trim()
    if (text === '') return undefined
    const comparators = []
    for (const token of text.split(' ')) {
      if (token === '') continue
      const expanded = expandToken(token)
      if (expanded === undefined) return undefined
      comparators.push(...expanded)
    }
    clauses.push(comparators)
  }
  return clauses
}

/**
 * Whether one comparator holds for a version.
 * @param {string} version Version string.
 * @param {{op: string, version: string}} comparator Comparator.
 * @returns {boolean} True when it holds.
 */
function holds(version, comparator) {
  const order = compareVersions(version, comparator.version)
  if (order === undefined) return false
  if (comparator.op === '>') return order > 0
  if (comparator.op === '>=') return order >= 0
  if (comparator.op === '<') return order < 0
  if (comparator.op === '<=') return order <= 0
  return order === 0
}

/**
 * Whether a version satisfies a semver range.
 *
 * The grammar is the one plugin manifests use in practice: comparator sets,
 * ||, caret, tilde, hyphen and x-ranges, with prereleases participating as they
 * do in the Host. An unreadable range is unmet rather than met, so a malformed
 * requirement is never assumed to pass.
 * @param {string} version Version to test.
 * @param {string} range Range as declared.
 * @returns {boolean} True only when the version satisfies the range.
 */
export function satisfiesRange(version, range) {
  if (typeof version !== 'string' || typeof range !== 'string') return false
  if (parseVersion(version) === undefined) return false
  const clauses = desugar(range)
  if (clauses === undefined || clauses.length === 0) return false
  return clauses.some((comparators) => comparators.every((comparator) => holds(version, comparator)))
}

/**
 * The requirements a plugin manifest leaves unmet on a running Harness.
 *
 * An own engines.dsh range decides alone; otherwise every @deepseek-ai/dsh or
 * @deepseek-ai/dsh-* peer must match. A workspace protocol version on a peer
 * refers to the running version. A malformed value is reported as unmet with
 * its written text, so it is never mistaken for a compatible candidate.
 * @param {object} manifest Parsed plugin manifest.
 * @param {string} runtimeVersion Running DeepSeek Harness version.
 * @returns {{ok: true} | {ok: false, requirements: Record<string, string>}}
 *   The verdict. A manifest whose requirements cannot be parsed is unmet.
 */
export function evaluateCompatibility(manifest, runtimeVersion) {
  if (typeof runtimeVersion !== 'string' || runtimeVersion.trim() === '' || parseVersion(runtimeVersion) === undefined) {
    // Without a runtime version nothing can be claimed; the caller reports the
    // candidate as unchecked rather than offering it.
    return { ok: true }
  }
  const fields = typeof manifest === 'object' && manifest !== null ? manifest : {}
  const engines = /** @type {{dsh?: unknown}} */ (fields).engines
  if (Object.hasOwn(fields, 'engines') && (typeof engines !== 'object' || engines === null || Array.isArray(engines))) {
    return { ok: false, requirements: { engines: String(engines) } }
  }
  if (typeof engines === 'object' && engines !== null && Object.hasOwn(engines, 'dsh')) {
    const range = /** @type {{dsh: unknown}} */ (engines).dsh
    return typeof range === 'string' && range.trim() !== '' && satisfiesRange(runtimeVersion, range)
      ? { ok: true }
      : { ok: false, requirements: { 'engines.dsh': String(range) } }
  }
  const peers = /** @type {{peerDependencies?: unknown}} */ (fields).peerDependencies
  if (Object.hasOwn(fields, 'peerDependencies') && (typeof peers !== 'object' || peers === null || Array.isArray(peers))) {
    return { ok: false, requirements: { peerDependencies: String(peers) } }
  }
  if (typeof peers !== 'object' || peers === null) return { ok: true }
  // The Host validates every declared peer value before it decides which names
  // are DSH peers. A non-string on an unrelated peer still makes the manifest
  // invalid, and must not be filtered away.
  const entries = Object.entries(peers)
  const requirements = Object.fromEntries(entries.filter(([, value]) => typeof value !== 'string')
    .map(([name, value]) => [name, String(value)]))
  for (const [name, value] of entries) {
    if (typeof value !== 'string') continue
    if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-')) continue
    const range = ['workspace:^', 'workspace:~', 'workspace:*'].includes(value) ? runtimeVersion : value
    if (range.trim() === '' || !satisfiesRange(runtimeVersion, range)) requirements[name] = value
  }
  return Object.keys(requirements).length === 0 ? { ok: true } : { ok: false, requirements }
}

/**
 * One readable sentence naming the requirements a candidate does not meet.
 * @param {Record<string, string>} requirements Unmet requirements.
 * @returns {string} The text.
 */
export function describeRequirements(requirements) {
  return Object.entries(requirements)
    .map(([name, range]) => (name === 'engines.dsh' ? 'dsh ' + range : name + ' ' + range))
    .join(', ')
}
