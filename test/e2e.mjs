#!/usr/bin/env node
/**
 * Real-installation end-to-end test for dsh-lean-preset (DSH 0.4.0-rc.1).
 *
 * It boots a disposable COPY of the current desktop profile in-process against
 * the installed DSH runtime and inspects the real tool scopes of the lean,
 * micro, standard and cordis presets. It never starts or replaces the running
 * GUI/server: the copy binds port 0 with --no-open and DSH_HOME is redirected
 * to test/.tmp/home.
 *
 * SAFETY: the copy is made entirely of REAL files and directories. Links and
 * junctions from the source profile are dereferenced while copying, never
 * recreated. Cleanup uses safeRemoveTree(), which never follows a link and
 * refuses paths outside test/.tmp. It never calls recursive fs.rmSync on a tree
 * that might contain a junction and never touches the live profile, the
 * workspace bundles or the node_modules links (see README, "Tests").
 *
 * Run (from the bundle directory):
 *   node test/e2e.mjs            # the plugin as it is on disk (must pass)
 *   node test/e2e.mjs --baseline # the old 0.1.0 plugin (fails by design)
 * With a plain Node 24+ binary the script re-executes itself through the
 * installed Electron bundled Node so the installed DSH modules load. You can
 * also run it directly with `$env:ELECTRON_RUN_AS_NODE='1'; & 'D:\DeepseekHarness\DeepSeek Harness.exe' test/e2e.mjs`.
 *
 * Environment overrides:
 *   DSH_E2E_PROFILE   source profile directory (default ~/.dsh/profiles/desktop)
 *   DSH_E2E_HOME      DSH_HOME used by the boot (default test/.tmp/home)
 *   DSH_E2E_ASAR      file URL base of @deepseek-ai/ (default the bundled install)
 *   DSH_E2E_EXE       Electron executable used for re-exec (default the bundled install)
 *
 * --baseline substitutes test/legacy-index-0.1.0.js for the plugin's
 * lib/index.js IN THE DISPOSABLE PROFILE COPY ONLY (the workspace file is
 * never touched). That reproduces the DSH 0.4.0-rc.1 regression where the old
 * `ctx.tools.view(undefined)?.restrictableNames` silently produced no mask.
 *
 * Output: a JSON report at test/reports/e2e-report.json (or
 * test/reports/e2e-baseline-report.json in baseline mode), kept across runs.
 * The disposable profile copy itself lives in test/.tmp and may be deleted at
 * any time (the script recreates it). Exit code 0 only when
 * every check passes and no runtime error was recorded; baseline mode is
 * expected to exit 1.
 */
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync,
  readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const BUNDLE_DIR = resolve(HERE, '..')
const TMP = join(HERE, '.tmp')
const PROFILE_DIR = join(TMP, 'profile')
const SOURCE_PROFILE = process.env.DSH_E2E_PROFILE ?? join(homedir(), '.dsh', 'profiles', 'desktop')
const HOME_DIR = process.env.DSH_E2E_HOME ?? join(TMP, 'home')
const ASAR = process.env.DSH_E2E_ASAR ?? 'file:///D:/DeepseekHarness/resources/app.asar/dsh/node_modules/@deepseek-ai/'
const ELECTRON_EXE = process.env.DSH_E2E_EXE ?? 'D:\\DeepseekHarness\\DeepSeek Harness.exe'
const LATE_TOOL = 'e2e_late_global'
const BASELINE = process.argv.includes('--baseline')
const LEGACY_INDEX = join(HERE, 'legacy-index-0.1.0.js')
const REPORT_DIR = join(HERE, 'reports')
const REPORT_PATH = join(REPORT_DIR, BASELINE ? 'e2e-baseline-report.json' : 'e2e-report.json')

// Expected globals kept by each preset. These MUST agree with cordis.patch.yml;
// the script parses the patch and fails if the two drift apart.
const KEEP_LEAN = ['acp_status', 'compress', 'decompress', 'memory_save', 'memory_recall', 'memory_update', 'memory_forget']
const KEEP_MICRO = ['acp_status', 'compress', 'decompress', 'read', 'write', 'edit', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch']

// Tools the preset's own plugin rows register at the preset scope. These are
// measured from the installed runtime (see test/reports/e2e-report.json); they
// must survive the mask. web_search / web_fetch are NOT here: dsh-tool-web
// registers them through AgentToolRegistry for an Agent with a ready web
// route, so they never appear in a preset scope at all (and cannot be denied
// by the preset's inherited-tool restriction). They stay in the keep lists.
const LEAN_OWN = [
  'ask_user_question', 'pwsh',
  'job_kill', 'job_list', 'job_output',
  'create_goal', 'get_goal', 'update_goal',
  'todo_write',
  'read', 'write', 'edit', 'read_image', 'glob', 'grep',
  'skill', 'present',
]
const MICRO_OWN = ['read', 'write', 'edit', 'read_image', 'glob', 'grep']

// Heavy/optional tools that lean and micro exist to hide whenever they are
// registered as globals. Absent names are simply ignored (installations differ).
const HEAVY = [
  'metaphysics_chart', 'metaphysics_help', 'mind_tree',
  'subagent', 'subagent_fork', 'list_agents', 'wait_agent', 'send_message', 'list_subagent_models',
  'workflow', 'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
  'team_task_create', 'team_task_get', 'team_task_update', 'team_task_list',
  'plugin_manager', 'cordis_inspect', 'load_workspace_dependencies',
  'session_search', 'session_trace', 'session_event_read', 'session_event_search', 'session_event_trace',
  'search_context', 'cua_run_code', 'acp_cache', 'acp_read_original_image',
]

const log = (...args) => console.log('[e2e]', ...args)
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
const startedAt = Date.now()
const report = {
  ok: false,
  startedAt: new Date(startedAt).toISOString(),
  method: 'in-process boot of a disposable, link-free profile copy; real preset scopes and system prompt assembly',
  runtime: {
    electron: process.versions.electron ?? null,
    node: process.versions.node,
    execPath: process.execPath,
    asar: ASAR,
  },
  profile: { source: SOURCE_PROFILE, copy: PROFILE_DIR, dshHome: HOME_DIR },
  baseline: BASELINE,
  global: {},
  layers: {},
  presets: {},
  inheritance: {},
  late: {},
  checks: [],
  errors: [],
}

function check(name, pass, detail) {
  const entry = { name, pass: !!pass }
  if (detail !== undefined) entry.detail = detail
  report.checks.push(entry)
  if (!pass) log('FAIL', name, detail === undefined ? '' : JSON.stringify(detail))
  return !!pass
}

const sameList = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const diff = (actual, expected) => {
  const a = new Set(actual)
  const e = new Set(expected)
  return {
    missing: [...e].filter((name) => !a.has(name)).sort(),
    extra: [...a].filter((name) => !e.has(name)).sort(),
  }
}

// ---------------------------------------------------------------------------
// Link-free copying and link-safe removal
// ---------------------------------------------------------------------------

/** TMP must stay directly inside the bundle's test directory. */
function assertTmpLocation() {
  const rel = relative(HERE, TMP)
  if (rel !== '.tmp' || isAbsolute(rel)) throw new Error(`unexpected test temp directory: ${TMP}`)
}

/** Only paths at or below TMP may ever be removed. */
function assertUnderTmp(target) {
  const rel = relative(TMP, target)
  if (rel !== '' && (rel.startsWith('..') || isAbsolute(rel))) {
    throw new Error(`refusing to remove a path outside ${TMP}: ${target}`)
  }
}

/**
 * Remove a file, directory or link at/under TMP WITHOUT following links.
 * Junctions and symlinks are unlinked (their target is left untouched); real
 * directories are emptied recursively first. Never uses fs.rmSync.
 */
function safeRemoveTree(target) {
  assertUnderTmp(resolve(target))
  let stat
  try {
    stat = lstatSync(target)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (stat.isSymbolicLink()) {
    unlinkSync(target)
    return
  }
  if (stat.isDirectory()) {
    for (const name of readdirSync(target)) safeRemoveTree(join(target, name))
    try {
      rmdirSync(target)
    } catch (error) {
      if (error?.code === 'EPERM' || error?.code === 'EACCES') {
        chmodSync(target, 0o777)
        rmdirSync(target)
      } else {
        throw error
      }
    }
    return
  }
  try {
    unlinkSync(target)
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      chmodSync(target, 0o666)
      unlinkSync(target)
    } else {
      throw error
    }
  }
}

/** Audit a tree without following links: counts links, files, directories and bytes. */
function auditTree(root) {
  const out = { files: 0, dirs: 0, links: 0, linkPaths: [], bytes: 0 }
  const walk = (path) => {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) {
      out.links += 1
      if (out.linkPaths.length < 20) out.linkPaths.push(relative(root, path))
      return
    }
    if (stat.isDirectory()) {
      out.dirs += 1
      for (const name of readdirSync(path)) walk(join(path, name))
      return
    }
    out.files += 1
    out.bytes += stat.size
  }
  if (existsSync(root)) walk(root)
  return out
}

/**
 * Copy a directory tree as real files. Links (including Windows junctions) are
 * dereferenced, .git metadata is skipped, and the test temp directory itself is
 * never copied (the lean bundle lives in this workspace, next to test/.tmp).
 */
function copyRealTree(src, dest) {
  const stat = lstatSync(src)
  if (stat.isSymbolicLink()) {
    // Dereference the link: copy what it points at, as real files.
    copyRealTree(realpathSync(src), dest)
    return
  }
  if (!stat.isDirectory()) {
    copyFileSync(src, dest)
    return
  }
  mkdirSync(dest, { recursive: true })
  for (const name of readdirSync(src)) {
    const child = join(src, name)
    const path = resolve(child)
    // Never descend into the destination (.tmp lives inside this bundle's
    // test/ directory), and skip git metadata.
    if (path === TMP || path.startsWith(TMP + sep)) continue
    if (name === '.git' || name === '.github') continue
    copyRealTree(child, join(dest, name))
  }
}

function prepareProfile() {
  assertTmpLocation()
  safeRemoveTree(TMP)
  mkdirSync(HOME_DIR, { recursive: true })
  mkdirSync(PROFILE_DIR, { recursive: true })

  const sourcePkg = JSON.parse(readFileSync(join(SOURCE_PROFILE, 'package.json'), 'utf8'))
  const bundles = sourcePkg.dsh?.profile?.bundles ?? sourcePkg.dsh?.bundles ?? []
  const pkg = { ...sourcePkg, name: 'dsh-profile-lean-e2e' }
  writeFileSync(join(PROFILE_DIR, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
  writeFileSync(join(PROFILE_DIR, 'cordis.patch.yml'), readFileSync(join(SOURCE_PROFILE, 'cordis.patch.yml'), 'utf8'))

  // Materialize every node_modules entry as a real file/directory. The four
  // workspace bundles that the live profile points at through junctions become
  // ordinary copies here, so nothing in this tree can reach a real file.
  const sourceModules = join(SOURCE_PROFILE, 'node_modules')
  const targetModules = join(PROFILE_DIR, 'node_modules')
  mkdirSync(targetModules, { recursive: true })
  let entries = 0
  for (const name of readdirSync(sourceModules)) {
    copyRealTree(join(sourceModules, name), join(targetModules, name))
    entries += 1
  }
  // Baseline mode: swap the plugin implementation in the disposable copy only.
  // The live profile, the workspace bundle and the source profile stay as-is.
  let baselineApplied = false
  if (BASELINE) {
    const copiedLib = join(targetModules, 'dsh-lean-preset', 'lib', 'index.js')
    if (!existsSync(copiedLib)) throw new Error(`baseline: copied lean bundle not found at ${copiedLib}`)
    if (!existsSync(LEGACY_INDEX)) throw new Error(`baseline: legacy plugin fixture missing at ${LEGACY_INDEX}`)
    copyFileSync(LEGACY_INDEX, copiedLib)
    baselineApplied = true
  }
  const audit = auditTree(PROFILE_DIR)
  if (audit.links > 0) {
    throw new Error(`profile copy still contains ${audit.links} link(s) (${audit.linkPaths.join(', ')}); refusing to boot`)
  }
  if (existsSync(join(PROFILE_DIR, 'test'))) throw new Error('profile copy unexpectedly contains a test directory')
  return { sourcePackageName: sourcePkg.name, bundles, entries, audit, baselineApplied }
}

let watchdog
let profileBoot
function finish(code) {
  clearTimeout(watchdog)
  report.ok = code === 0
  report.finishedAt = new Date().toISOString()
  report.elapsedMs = Date.now() - startedAt
  try {
    mkdirSync(REPORT_DIR, { recursive: true })
    writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`)
    log('report:', REPORT_PATH)
  } catch (error) {
    log('could not write report:', error)
  }
  if (profileBoot !== undefined && typeof profileBoot.shutdown === 'function') {
    // Tear the disposable app down; the report is already on disk.
    profileBoot.shutdown.shutdown(code)
    setTimeout(() => process.exit(code), 4000).unref?.()
    return
  }
  process.exit(code)
}

// When started with a plain system Node, re-execute under the installed
// Electron binary (its bundled Node is the runtime the app actually uses).
// Do not key this on ELECTRON_RUN_AS_NODE: a DSH shell can already export it
// while still being plain Node. `process.versions.electron` is authoritative.
if (process.versions.electron === undefined) {
  if (process.env.DSH_E2E_CHILD === '1') {
    console.error('[e2e] ERROR re-exec did not reach Electron; run with: $env:ELECTRON_RUN_AS_NODE=1; & "D:\\DeepseekHarness\\DeepSeek Harness.exe" test/e2e.mjs')
    process.exit(2)
  }
  // Forward CLI flags (notably --baseline) to the Electron-as-node child.
  const result = spawnSync(ELECTRON_EXE, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_E2E_CHILD: '1' },
  })
  process.exit(result.status ?? 1)
}

function parseKeeps(patchText) {
  const lines = patchText.split(/\r?\n/)
  const keeps = {}
  for (const id of ['lean-tools', 'micro-tools']) {
    const start = lines.findIndex((line) => new RegExp(`^\\s*-\\s+id:\\s*${id}\\s*$`).test(line))
    if (start < 0) continue
    const indent = lines[start].match(/^(\s*)/)[1].length
    const values = []
    let inKeep = false
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i]
      if (!line.trim() || line.trim().startsWith('#')) continue
      const lineIndent = line.match(/^(\s*)/)[1].length
      if (/^\s*-\s+id:/.test(line) && lineIndent <= indent) break
      if (/^\s*keep:\s*$/.test(line)) {
        inKeep = true
        continue
      }
      if (!inKeep) continue
      const item = line.match(/^\s*-\s+([A-Za-z0-9_]+)\s*$/)
      if (item) {
        values.push(item[1])
        continue
      }
      if (lineIndent <= indent) break
      inKeep = false
    }
    keeps[id] = values
  }
  return keeps
}

function buildExpectations(keep, own, globalSet, inheritedGlobalSet) {
  // globals that actually reach a preset scope: the unscoped catalog also
  // contains agent-scoped registrations (e.g. team_task_* through
  // AgentToolRegistry) which no preset scope sees unless added for an Agent.
  const keptGlobals = [...inheritedGlobalSet].filter((name) => keep.includes(name)).sort()
  // A preset-own tool whose name is also a non-kept inherited global is visible
  // in the preset's own scope (own registrations are exempt from its
  // restriction) but hidden in a child (agent) scope (the inherited
  // registration is restricted).
  const gatedOwn = own.filter((name) => inheritedGlobalSet.has(name) && !keep.includes(name)).sort()
  const expectedPreset = [...new Set([...keptGlobals, ...own])].sort()
  const expectedChild = [...new Set([...keptGlobals, ...own.filter((name) => !gatedOwn.includes(name))])].sort()
  const expectedHidden = [...globalSet].filter((name) => !keep.includes(name)).sort()
  const inheritedHidden = [...inheritedGlobalSet].filter((name) => !keep.includes(name)).sort()
  const inheritedHeavy = [...inheritedGlobalSet].filter((name) => HEAVY.includes(name)).sort()
  return { keptGlobals, gatedOwn, expectedPreset, expectedChild, expectedHidden, inheritedHidden, inheritedHeavy }
}

async function main() {
  watchdog = setTimeout(() => {
    report.errors.push(`watchdog: boot/run exceeded ${Math.round((Date.now() - startedAt) / 1000)}s`)
    log('TIMEOUT', report.errors.at(-1))
    finish(2)
  }, 240000)
  watchdog.unref?.()

  // Keep boot state out of the user's real ~/.dsh as much as possible.
  process.env.DSH_HOME = HOME_DIR
  if (!process.env.DSH_PRIMARY_RUNTIME) {
    const runtime = 'D:\\DeepseekHarness\\resources\\runtime\\primary-runtime'
    if (existsSync(runtime)) process.env.DSH_PRIMARY_RUNTIME = runtime
  }

  const bundlePkg = JSON.parse(readFileSync(join(BUNDLE_DIR, 'package.json'), 'utf8'))
  report.bundle = { dir: BUNDLE_DIR, name: bundlePkg.name, version: bundlePkg.version }
  const patchText = readFileSync(join(BUNDLE_DIR, 'cordis.patch.yml'), 'utf8')
  const parsedKeeps = parseKeeps(patchText)
  report.patchKeeps = parsedKeeps
  check('cordis.patch.yml lean-tools keep list matches test expectation', sameList(parsedKeeps['lean-tools'] ?? [], KEEP_LEAN), parsedKeeps['lean-tools'])
  check('cordis.patch.yml micro-tools keep list matches test expectation', sameList(parsedKeeps['micro-tools'] ?? [], KEEP_MICRO), parsedKeeps['micro-tools'])

  const copyStart = Date.now()
  const prepared = prepareProfile()
  report.profile.copyMs = Date.now() - copyStart
  report.profile.sourcePackageName = prepared.sourcePackageName
  report.profile.bundles = prepared.bundles
  report.profile.baselineApplied = prepared.baselineApplied
  report.profile.copy = { entries: prepared.entries, files: prepared.audit.files, dirs: prepared.audit.dirs, bytes: prepared.audit.bytes, links: prepared.audit.links }
  if (BASELINE) log('BASELINE mode: legacy 0.1.0 lib/index.js substituted in the disposable profile copy only')
  check('disposable profile copy is link-free (0 symlinks/junctions)', prepared.audit.links === 0, prepared.audit)
  check('disposable profile copy contains the bundle dependencies', prepared.entries >= 40, { entries: prepared.entries })
  log(`prepared link-free profile copy in ${report.profile.copyMs}ms; ${prepared.entries} node_modules entries, ${prepared.audit.links} links, ${Math.round(prepared.audit.bytes / 1048576)}MB`)

  const appBoot = await import(ASAR + 'dsh-app-boot/lib/index.js')
  const { runProfile, INSTALL_ANCHOR } = await import(ASAR + 'dsh/lib/profile-boot.js')
  const dshScope = await import(ASAR + 'dsh-scope/lib/index.js')

  const profile = appBoot.loadProfileDirectory('dsh', PROFILE_DIR, INSTALL_ANCHOR)
  report.profile.layers = (profile.layers ?? []).map((layer) => ({
    packageName: layer.packageName,
    version: layer.version ?? null,
    packageDir: layer.packageDir ?? null,
  }))
  check('dsh-lean-preset is a loaded bundle layer', report.profile.layers.some((layer) => layer.packageName === 'dsh-lean-preset'))
  const copiedLeanPkg = jsonFile(join(PROFILE_DIR, 'node_modules', 'dsh-lean-preset', 'package.json'))
  report.profile.copiedLeanVersion = copiedLeanPkg?.version ?? null
  check('copied lean bundle is the workspace version under test', copiedLeanPkg?.version === bundlePkg.version, { copied: copiedLeanPkg?.version ?? null, workspace: bundlePkg.version })
  const copiedLeanLib = readFileSync(join(PROFILE_DIR, 'node_modules', 'dsh-lean-preset', 'lib', 'index.js'), 'utf8')
  if (BASELINE) {
    check('copied lean implementation is the legacy 0.1.0 fixture (--baseline)', copiedLeanLib === readFileSync(LEGACY_INDEX, 'utf8'))
  } else {
    check('copied lean implementation matches the workspace lib/index.js', copiedLeanLib === readFileSync(join(BUNDLE_DIR, 'lib', 'index.js'), 'utf8'))
  }

  log('booting profile copy (in-process, port 0, --no-open)...')
  const environment = appBoot.loadLayeredEnv('dsh')
  const bootStart = Date.now()
  const { ctx, shutdown } = await runProfile({
    environment,
    profile: 'desktop',
    patchFiles: [],
    args: ['--port', '0', '--no-open'],
    resolvedProfile: { profile, installAnchor: INSTALL_ANCHOR },
  })
  const bootedAt = Date.now()
  profileBoot = { ctx, shutdown }
  report.bootMs = bootedAt - startedAt
  report.dshVersion = appBoot.getDshRuntimeVersion?.() ?? null
  log(`booted in ${bootedAt - bootStart}ms; runtime`, report.dshVersion ?? 'unknown')

  try {
    await ctx.get('loader')?.await?.()
  } catch (error) {
    report.errors.push(`loader.await: ${String(error)}`)
  }

  const tools = ctx.tools
  check('tools service exists on the booted context', tools !== undefined)
  if (tools === undefined) throw new Error('ctx.tools is unavailable')

  report.capabilities = {
    hasView: typeof tools.view === 'function',
    hasGetAll: typeof tools.getAll === 'function',
    hasRestrict: typeof tools.restrict === 'function',
    hasNames: typeof tools.names === 'function',
    hasLayers: tools.layers !== undefined,
    hasScopedLayers: tools.layers?.scoped instanceof Map,
  }
  log('capabilities:', JSON.stringify(report.capabilities))
  check('installed ToolsService exposes the public getAll() and restrict() APIs', report.capabilities.hasGetAll && report.capabilities.hasRestrict, report.capabilities)

  // Let late plugin registrations settle: the global catalog must be stable.
  let signature = ''
  let stableSince = Date.now()
  const waitStart = Date.now()
  while (Date.now() - waitStart < 30000) {
    await sleep(300)
    const current = tools.getAll().map((tool) => tool.name).sort().join(',')
    if (current === signature) {
      if (Date.now() - stableSince >= 1500) break
    } else {
      signature = current
      stableSince = Date.now()
    }
  }
  await sleep(300)

  const listNames = (scope) => {
    try {
      return tools.getAll(scope).map((tool) => tool.name).sort()
    } catch (error) {
      report.errors.push(`tools.getAll(${String(scope)}): ${String(error)}`)
      return []
    }
  }
  const assemble = async (scope) => {
    try {
      const result = await ctx.systemPrompt.assemble({ scope })
      return {
        names: (result.tools ?? []).map((tool) => tool.name).sort(),
        schemaChars: JSON.stringify(result.tools ?? []).length,
      }
    } catch (error) {
      report.errors.push(`systemPrompt.assemble(${String(scope)}): ${String(error)}`)
      return { names: [], schemaChars: 0 }
    }
  }
  const inspectLayer = (key) => {
    const out = { key: String(key), restrictions: [], ownTools: [], error: null }
    try {
      const layer = tools.layers?.scoped?.get?.(key)
      if (layer === undefined) return out
      for (const filter of layer.restrictions.values()) {
        out.restrictions.push({
          allow: filter.allow === undefined ? null : [...filter.allow].sort(),
          deny: filter.deny === undefined ? null : [...filter.deny].sort(),
        })
      }
      out.ownTools = [...layer.tools.keys()].sort()
    } catch (error) {
      out.error = String(error)
      report.errors.push(`inspectLayer(${String(key)}): ${String(error)}`)
    }
    return out
  }
  const deniedUnion = (layer) => {
    const union = new Set()
    for (const filter of layer.restrictions) for (const name of filter.deny ?? []) union.add(name)
    return union
  }

  // --- Presets and their scope leases ---------------------------------------------
  const presets = ctx.get('agentPresets')
  check('agentPresets service exists', presets !== undefined)
  if (presets === undefined) throw new Error('agentPresets service is unavailable')
  const listed = await presets.list()
  report.presetsListed = listed.map((preset) => ({ id: preset.id, name: preset.name ?? null, broken: preset.broken ?? null }))
  check('lean preset is registered and not broken', listed.some((preset) => preset.id === 'lean' && preset.broken == null), report.presetsListed)
  check('micro preset is registered and not broken', listed.some((preset) => preset.id === 'micro' && preset.broken == null), report.presetsListed)

  const leases = {}
  const acquire = async (id) => {
    if (!listed.some((preset) => preset.id === id)) return undefined
    try {
      leases[id] = await presets.acquireScope(id)
      return leases[id]
    } catch (error) {
      report.errors.push(`acquireScope(${id}): ${String(error)}`)
      return undefined
    }
  }
  const leanLease = await acquire('lean')
  const microLease = await acquire('micro')
  const standardLease = await acquire('standard')
  const cordisLease = await acquire('cordis')
  check('acquired lean preset scope', leanLease !== undefined)
  check('acquired micro preset scope', microLease !== undefined)
  check('acquired standard preset scope (control)', standardLease !== undefined)
  check('acquired cordis preset scope (default control)', cordisLease !== undefined)

  // --- Late global registration after the plugin's grace window ------------------
  // Exercises the tools/change path: a global tool registered well after boot
  // must still be masked by lean/micro (without recursive listener re-entry)
  // and stay visible in standard/cordis.
  const graceWait = Math.max(0, 9300 - (Date.now() - bootedAt))
  if (graceWait > 0) await sleep(graceWait)
  let unregisterLate
  let lateRegistered = false
  try {
    unregisterLate = tools.register({
      name: LATE_TOOL,
      description: 'E2E probe: late-registered global tool (must be masked in lean/micro).',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      execute: async () => 'ok',
    })
    lateRegistered = true
  } catch (error) {
    report.errors.push(`late global register: ${String(error)}`)
  }
  check('late global tool registers after boot (post-grace)', lateRegistered)
  let lateSettleMs = -1
  if (lateRegistered) {
    const settleStart = Date.now()
    while (Date.now() - settleStart < 6000) {
      const leanHidden = leanLease === undefined || !listNames(leanLease.key).includes(LATE_TOOL)
      const microHidden = microLease === undefined || !listNames(microLease.key).includes(LATE_TOOL)
      const standardVisible = standardLease === undefined || listNames(standardLease.key).includes(LATE_TOOL)
      const cordisVisible = cordisLease === undefined || listNames(cordisLease.key).includes(LATE_TOOL)
      if (leanHidden && microHidden && standardVisible && cordisVisible) {
        lateSettleMs = Date.now() - settleStart
        break
      }
      await sleep(100)
    }
  }
  report.late = { name: LATE_TOOL, registeredAfterMs: Date.now() - bootedAt, settleMs: lateSettleMs }

  // --- Global (unscoped) catalog -------------------------------------------------
  const globalNames = listNames(undefined)
  const globalSet = new Set(globalNames)
  report.global = {
    count: globalNames.length,
    names: globalNames,
    heavyPresent: HEAVY.filter((name) => globalSet.has(name)),
  }
  check('global catalog is non-empty (>= 20 tools)', globalNames.length >= 20, { count: globalNames.length })
  check('global catalog still has heavy tools that the mask must hide', report.global.heavyPresent.length > 0, report.global.heavyPresent)
  check('late global tool is part of the global catalog', globalSet.has(LATE_TOOL), { globalCount: globalNames.length })

  // --- Per-preset inspection ------------------------------------------------------
  const scopes = [
    ['lean', leanLease],
    ['micro', microLease],
    ['standard', standardLease],
    ['cordis', cordisLease],
  ]
  for (const [id, lease] of scopes) {
    if (lease === undefined) continue
    const layer = inspectLayer(lease.key)
    const actual = listNames(lease.key)
    const assembled = await assemble(lease.key)
    report.presets[id] = {
      scopeKey: String(lease.key),
      tools: actual,
      toolCount: actual.length,
      assembledTools: assembled.names,
      schemaChars: assembled.schemaChars,
      layer,
      denyCount: deniedUnion(layer).size,
    }
    report.layers[id] = layer
    check(`${id}: systemPrompt.assemble tools match tools.getAll(scope)`, sameList(actual, assembled.names), diff(actual, assembled.names))
  }

  // Globals that actually reach preset scopes: the control (standard) has no
  // restrictions, so any unscoped global visible there is an inherited global.
  // Unscoped globals absent from the control (e.g. team_task_* registered via
  // AgentToolRegistry and only added for actual Agents) are denied too when
  // non-kept, but cannot be observed in a preset scope.
  const standardTools = new Set(report.presets.standard?.tools ?? [])
  const inheritedGlobalSet = new Set(globalNames.filter((name) => standardTools.has(name)))
  report.global.inheritedAtPreset = [...inheritedGlobalSet].sort()
  report.global.notInheritedAtPreset = globalNames.filter((name) => !inheritedGlobalSet.has(name))
  const heavyInherited = report.global.heavyPresent.filter((name) => inheritedGlobalSet.has(name))
  report.global.heavyInherited = heavyInherited

  const expectations = {
    lean: buildExpectations(KEEP_LEAN, LEAN_OWN, globalSet, inheritedGlobalSet),
    micro: buildExpectations(KEEP_MICRO, MICRO_OWN, globalSet, inheritedGlobalSet),
  }
  report.expectations = expectations

  const checkMasked = (id) => {
    const preset = report.presets[id]
    if (preset === undefined) return
    const actual = new Set(preset.tools)
    const layer = preset.layer
    const denied = deniedUnion(layer)
    const exp = expectations[id]
    const own = id === 'lean' ? LEAN_OWN : MICRO_OWN
    const control = report.presets.standard
    check(`${id}: no allow filter is used (deny-only mask keeps preset own tools inherited)`, layer.restrictions.every((filter) => filter.allow === null), layer.restrictions)
    check(`${id}: preset-scope deny union equals GLOBAL minus keep`, sameList([...denied].sort(), exp.expectedHidden), diff([...denied].sort(), exp.expectedHidden))
    check(`${id}: every unscoped global not visible in the preset is covered by the deny mask`, [...globalSet].every((name) => actual.has(name) || denied.has(name)), [...globalSet].filter((name) => !actual.has(name) && !denied.has(name)).sort())
    check(`${id}: every non-kept inherited global is hidden`, exp.inheritedHidden.every((name) => !actual.has(name)), exp.inheritedHidden.filter((name) => actual.has(name)).sort())
    check(`${id}: inherited globals visible in the preset are exactly the kept globals`, sameList([...inheritedGlobalSet].filter((name) => actual.has(name)).sort(), exp.keptGlobals), diff([...inheritedGlobalSet].filter((name) => actual.has(name)).sort(), exp.keptGlobals))
    check(`${id}: preset own tools survive the mask`, own.every((name) => actual.has(name)), own.filter((name) => !actual.has(name)).sort())
    check(`${id}: no own tool is shadowed by a non-kept global for child scopes`, exp.gatedOwn.length === 0, exp.gatedOwn)
    check(`${id}: heavy tools inherited by the preset are absent from the model-visible catalog`, exp.inheritedHeavy.every((name) => !actual.has(name)), exp.inheritedHeavy.filter((name) => actual.has(name)).sort())
    check(`${id}: visible set is exactly kept globals plus own tools`, sameList(preset.tools, exp.expectedPreset), diff(preset.tools, exp.expectedPreset))
    check(`${id}: mask trims the unmasked (standard) catalog`, control !== undefined && actual.size < control.tools.length, { visible: actual.size, standard: control?.tools.length ?? null })
    check(`${id}: late global tool is masked after tools/change`, !actual.has(LATE_TOOL), { late: report.late, visible: actual.has(LATE_TOOL) })
  }
  checkMasked('lean')
  checkMasked('micro')

  // Control assertions: other presets are untouched.
  for (const id of ['standard', 'cordis']) {
    const control = report.presets[id]
    if (control === undefined) continue
    const actual = new Set(control.tools)
    check(`${id}: every inherited global tool remains visible (unaffected by lean/micro)`, [...inheritedGlobalSet].every((name) => actual.has(name)), [...inheritedGlobalSet].filter((name) => !actual.has(name)).sort())
    check(`${id}: heavy inherited tools remain visible`, heavyInherited.every((name) => actual.has(name)), heavyInherited.filter((name) => !actual.has(name)).sort())
    check(`${id}: preset scope carries no restrictions`, control.layer.restrictions.length === 0, control.layer.restrictions)
    check(`${id}: late global tool stays visible`, actual.has(LATE_TOOL), { late: report.late, visible: actual.has(LATE_TOOL) })
  }

  // Late masking must be driven by tools/change, not just by the fallback poll:
  // the change debounce is 50ms and the fallback interval is 2s, so a settle
  // well under 1.5s shows the event path ran promptly.
  check('late global tool is masked promptly after tools/change (lean + micro)',
    lateRegistered && report.late.settleMs >= 0 && report.late.settleMs < 1500,
    { settleMs: report.late.settleMs, registered: lateRegistered })

  // --- Inheritance proof: a child scope behaves like an agent scope ---------------
  // Preset scope keys are the parent of each agent scope; a masked preset must
  // therefore mask a child that registers nothing of its own. Scope keys must
  // be objects (dsh-scope keys a WeakMap by identity), not strings.
  if (leanLease !== undefined && standardLease !== undefined) {
    let leanChild
    let standardChild
    try {
      const leanKey = {}
      const standardKey = {}
      leanChild = dshScope.createScope(ctx, leanKey, { parent: leanLease.key })
      standardChild = dshScope.createScope(ctx, standardKey, { parent: standardLease.key })
      await sleep(150)
      const leanChildNames = listNames(leanKey)
      const standardChildNames = listNames(standardKey)
      const standardExpected = report.presets.standard?.tools ?? []
      report.inheritance = {
        leanChild: { count: leanChildNames.length, tools: leanChildNames, expected: expectations.lean.expectedChild },
        standardChild: { count: standardChildNames.length, tools: standardChildNames, expected: standardExpected },
      }
      check('inheritance: child of lean scope sees kept globals plus ungated own tools', sameList(leanChildNames, expectations.lean.expectedChild), diff(leanChildNames, expectations.lean.expectedChild))
      check('inheritance: child of lean scope hides every non-kept inherited global', expectations.lean.inheritedHidden.every((name) => !leanChildNames.includes(name)), expectations.lean.inheritedHidden.filter((name) => leanChildNames.includes(name)).sort())
      check('inheritance: child of standard scope still sees the standard preset tool set', sameList(standardChildNames, standardExpected), diff(standardChildNames, standardExpected))
      check('inheritance: late global tool is hidden from the lean child and visible to the standard child', !leanChildNames.includes(LATE_TOOL) && standardChildNames.includes(LATE_TOOL), { lean: leanChildNames.includes(LATE_TOOL), standard: standardChildNames.includes(LATE_TOOL) })
    } catch (error) {
      report.inheritance.error = String(error?.stack ?? error)
      check('inheritance: child scope simulation ran', false, String(error))
    } finally {
      try { await leanChild?.dispose() } catch (error) { report.errors.push(`lean child dispose: ${String(error)}`) }
      try { await standardChild?.dispose() } catch (error) { report.errors.push(`standard child dispose: ${String(error)}`) }
    }
  }

  // --- Teardown -------------------------------------------------------------------
  try {
    unregisterLate?.()
  } catch (error) {
    report.errors.push(`late global unregister: ${String(error)}`)
  }
  for (const lease of [leanLease, microLease, standardLease, cordisLease]) {
    try {
      await lease?.[Symbol.asyncDispose]?.()
    } catch (error) {
      report.errors.push(`acquireScope dispose: ${String(error)}`)
    }
  }

  const failed = report.checks.filter((entry) => !entry.pass)
  log(`checks: ${report.checks.length - failed.length}/${report.checks.length} passed`)
  for (const id of ['lean', 'micro', 'standard', 'cordis']) {
    const preset = report.presets[id]
    if (preset !== undefined) log(`${id}: ${preset.toolCount} tools, ${preset.schemaChars} schema chars, deny=${preset.denyCount}`)
  }
  if (report.inheritance.leanChild !== undefined) log(`child(lean): ${report.inheritance.leanChild.count} tools; child(standard): ${report.inheritance.standardChild?.count} tools`)
  if (report.late) log(`late tool: registered=${lateRegistered}, settleMs=${report.late.settleMs}`)
  finish(failed.length === 0 && report.errors.length === 0 ? 0 : 1)
}

function jsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

main().catch((error) => {
  report.errors.push(String(error?.stack ?? error))
  log('ERROR', String(error?.stack ?? error))
  finish(1)
})
