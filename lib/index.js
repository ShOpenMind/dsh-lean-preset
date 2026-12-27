/**
 * lean-tools — keeps a preset session's tool catalog small.
 *
 * Why this plugin exists: a preset can mount its own tools, but the profile's
 * bundle-level plugins (metaphysics, mind-tree, agent team, session search,
 * plugin manager, office, ...) register GLOBAL tools that no preset can remove.
 * Only `ctx.tools.restrict()` inside a scoped context can mask them.
 *
 * How the mask is written on DSH 0.4 (learned the hard way):
 *   `ctx.tools.restrict({ deny })` restricts the tools a scope INHERITS; a
 *   scope's own registrations stay exempt at that scope, but they become
 *   inherited tools of its descendants, so restrictions in the preset's
 *   generation layer apply to every session and sub-agent in that preset.
 *   The call must be made with the preset plugin's scoped `ctx` (Cordis binds
 *   `this.ctx` inside `ToolsService` to the calling context); `restrict()` on
 *   an unscoped context throws.
 *
 *   The unscoped `ctx.tools.getAll()` is the root's view: the global layer plus
 *   the registries included at the root (e.g. the agent-team registry's
 *   `team_task_*` tools). That is exactly the set of inherited tools that a
 *   preset cannot remove by unmounting its own plugins. Preset-owned tools —
 *   including tools that the preset's own plugins register late or through
 *   their own included registries (`web_search`, `web_fetch`, ...) — are NOT
 *   in that unscoped catalog, so they are never denied and survive
 *   inheritance into sessions and sub-agents.
 *
 *   Hence: DENY every name in the unscoped catalog that is not in `keep`. A
 *   deny list accepts arbitrary names, so it also covers globals that appear
 *   long after mount (`team_task_*`, memory tools, ...). Names in `keep` are
 *   never denied. `run_code` is reserved: `restrict()` refuses to name it, so
 *   it is skipped (lean/micro do not mount the PTC root).
 *
 *   On DSH 0.4.0-rc.1 `ToolsService` has no `view()` / `restrictableNames`;
 *   the previous implementation read those, silently saw `undefined`, and
 *   applied no mask at all. This version uses only public APIs: `getAll()`
 *   (unscoped catalog) and `restrict({ deny })` (scoped mask). The mask is
 *   recomputed whenever the tool registry changes, because globals register at
 *   different times during boot. `tools/change` is emitted synchronously
 *   while `restrict()` runs, so the listener never sweeps re-entrantly: it
 *   only records that another pass is needed, and the next pass runs from a
 *   timer. Failures are logged once per distinct message and retried; they are
 *   never silently swallowed.
 */

export const name = 'leanTools'
export const inject = ['tools']

/** Global tool names this preset keeps visible. Any global not listed here is
 *  denied. Preset-owned tools are never in the unscoped global catalog and
 *  therefore do not need to be listed (names that are also globals are). */
const DEFAULT_KEEP = [
  // kept globals: context management, cross-session memory, moving the session cwd
  'acp_status',
  'compress',
  'decompress',
  'memory_save',
  'memory_recall',
  'memory_update',
  'memory_forget',
  'working_directory',
  // mounted by the lean preset itself (kept for compatibility with sessions
  // where a same-named tool is offered globally)
  'ask_user_question',
  'bash',
  'create_goal',
  'edit',
  'get_goal',
  'glob',
  'grep',
  'job_kill',
  'job_list',
  'job_output',
  'present',
  'pwsh',
  'read',
  'read_image',
  'skill',
  'todo_write',
  'update_goal',
  'web_fetch',
  'web_search',
  'write',
]

/** Fast retry window right after mount: plugins finish registering in a burst. */
const POLL_MS = 100
const GRACE_MS = 8000
/** Safety net for globals that appear long after boot (slow bundle init). */
const FALLBACK_MS = 2000
const FALLBACK_WINDOW_MS = 60000
/** Retry delay after an async registry change, so restrict() never re-enters. */
const CHANGE_DEBOUNCE_MS = 50
/** Reserved PTC program entry: restrict() refuses to name it. */
const RESERVED_TOOL = 'run_code'

const errorMessage = (error) => (error instanceof Error ? error.message : String(error))

export function apply(ctx, config = {}) {
  const keep = new Set(
    Array.isArray(config.keep) && config.keep.length > 0 ? config.keep : DEFAULT_KEEP,
  )

  ctx.effect(() => {
    const disposers = []
    const denied = new Set()
    let stopped = false
    let sweeping = false
    let rerun = false
    let changeTimer
    let burstTimer
    let fallbackTimer
    let warned = ''
    const startedAt = Date.now()

    /** Names currently offered by the unscoped root view (global layer +
     *  root-level included registries). Throws rather than returning a partial
     *  or guessed catalog, so a broken registry is reported, not hidden. */
    const readGlobalNames = () => {
      const tools = ctx.tools.getAll()
      if (!Array.isArray(tools)) {
        throw new TypeError('tools.getAll() did not return an array')
      }
      const names = new Set()
      for (const tool of tools) {
        if (tool !== null && typeof tool === 'object' && typeof tool.name === 'string') {
          names.add(tool.name)
        }
      }
      return names
    }

    const report = (message) => {
      if (message === warned) return
      warned = message
      try {
        ctx.logger?.warn?.(message)
      } catch {
        /* a broken logger must not break the retry loop */
      }
    }

    const sweep = () => {
      if (stopped) return
      if (sweeping) {
        rerun = true
        return
      }
      sweeping = true
      try {
        const known = readGlobalNames()
        const pending = [...known].filter(
          (toolName) => toolName !== RESERVED_TOOL && !keep.has(toolName) && !denied.has(toolName),
        )
        if (pending.length > 0) {
          const dispose = ctx.tools.restrict({ deny: pending })
          disposers.push(dispose)
          for (const toolName of pending) denied.add(toolName)
        }
        warned = ''
      } catch (error) {
        report(`lean-tools: tool mask not applied: ${errorMessage(error)}`)
      } finally {
        sweeping = false
      }
      if (rerun) {
        rerun = false
        schedule()
      }
    }

    /** Defer a pass; records/coalesces instead of sweeping inside the
     *  synchronous `tools/change` notification fired by our own restrict(). */
    const schedule = () => {
      if (stopped) return
      if (sweeping) {
        rerun = true
        return
      }
      if (changeTimer !== undefined) return
      changeTimer = setTimeout(() => {
        changeTimer = undefined
        sweep()
      }, CHANGE_DEBOUNCE_MS)
      changeTimer.unref?.()
    }

    const changed = () => {
      try {
        schedule()
      } catch (error) {
        report(`lean-tools: tool mask not applied: ${errorMessage(error)}`)
      }
    }

    sweep()

    // A late plugin registering a global tool fires tools/change; re-sweep then.
    const off = ctx.on?.('tools/change', changed)

    // Burst polling covers registrations that happen between the first read
    // and listener attachment, and changes that do not announce themselves.
    burstTimer = setInterval(() => {
      if (stopped || Date.now() - startedAt >= GRACE_MS) {
        clearInterval(burstTimer)
        burstTimer = undefined
        return
      }
      sweep()
    }, POLL_MS)
    burstTimer.unref?.()

    fallbackTimer = setInterval(() => {
      if (stopped || Date.now() - startedAt > FALLBACK_WINDOW_MS) {
        clearInterval(fallbackTimer)
        fallbackTimer = undefined
        return
      }
      sweep()
    }, FALLBACK_MS)
    fallbackTimer.unref?.()

    return () => {
      stopped = true
      if (changeTimer !== undefined) clearTimeout(changeTimer)
      if (burstTimer !== undefined) clearInterval(burstTimer)
      if (fallbackTimer !== undefined) clearInterval(fallbackTimer)
      if (typeof off === 'function') {
        try {
          off()
        } catch {
          /* already detached */
        }
      }
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose()
        } catch {
          /* the scope is going away anyway */
        }
      }
    }
  })
}
