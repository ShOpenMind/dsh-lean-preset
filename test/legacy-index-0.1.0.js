/**
 * lean-tools — keeps a preset session's tool catalog small.
 *
 * Why this plugin exists: a preset can mount its own tools, but the profile's
 * bundle-level plugins (metaphysics, mind-tree, agent team, session search,
 * plugin manager, office, ...) register GLOBAL tools that no preset can remove.
 * Only `ctx.tools.restrict()` inside a scoped context can mask them.
 *
 * How the mask must be written (learned the hard way):
 *   `ToolsService.view(scope)` makes the viewing scope's OWN registrations
 *   unconditionally visible, but a tool registered in an ANCESTOR layer is
 *   visible only while every layer of the chain admits it. This plugin and the
 *   preset's own tool plugins sit side by side in the preset generation scope,
 *   so for a session (a CHILD of that scope) the preset's tools are inherited,
 *   not owned. An `allow` list therefore has to name the preset's own tools too
 *   — but `restrict()` validates names against `restrictableNames`, which
 *   excludes the calling scope's own registrations, so an allow list can only
 *   name global tools and would silently mask the preset's own tool plugins.
 *
 *   Hence: DENY the heavy globals explicitly and keep everything else. Names in
 *   `keep` are never denied, so the preset's own tools survive inheritance.
 *   The deny set is recomputed whenever the tool registry changes, because
 *   plugins register their globals at different times during boot and a single
 *   early snapshot would miss the late ones (restrictions intersect, so
 *   repeated denies only narrow the catalog).
 */

export const name = 'leanTools'
export const inject = ['tools']

/** Global tool names this preset keeps visible, plus every tool the preset
 *  mounts itself (those must never be denied, or inheritance masks them). */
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
  // mounted by the lean preset itself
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

export function apply(ctx, config = {}) {
  const keep = new Set(
    Array.isArray(config.keep) && config.keep.length > 0 ? config.keep : DEFAULT_KEEP,
  )

  ctx.effect(() => {
    const disposers = []
    const denied = new Set()
    let stopped = false
    let timer
    let fallbackTimer
    const startedAt = Date.now()

    const globalNames = () => {
      try {
        const names = ctx.tools.view(undefined)?.restrictableNames
        return names instanceof Set ? names : undefined
      } catch {
        return undefined
      }
    }

    const sweep = () => {
      if (stopped) return
      const known = globalNames()
      if (known !== undefined) {
        const pending = [...known].filter((toolName) => !keep.has(toolName) && !denied.has(toolName))
        if (pending.length > 0) {
          try {
            disposers.push(ctx.tools.restrict({ deny: pending }))
            for (const toolName of pending) denied.add(toolName)
          } catch (error) {
            ctx.logger?.warn?.(
              `lean-tools: could not hide ${pending.join(', ')}: ${error instanceof Error ? error.message : String(error)}`,
            )
          }
        }
      }
      if (Date.now() - startedAt < GRACE_MS) timer = setTimeout(sweep, POLL_MS)
    }

    sweep()

    // A late plugin registering a global tool fires tools/change; re-sweep then.
    const off = ctx.on?.('tools/change', () => {
      if (stopped || timer !== undefined) return
      sweep()
    })

    fallbackTimer = setInterval(() => {
      if (stopped || Date.now() - startedAt > FALLBACK_WINDOW_MS) {
        clearInterval(fallbackTimer)
        return
      }
      sweep()
    }, FALLBACK_MS)
    fallbackTimer.unref?.()

    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      if (fallbackTimer !== undefined) clearInterval(fallbackTimer)
      if (typeof off === 'function') {
        try {
          off()
        } catch {
          /* already detached */
        }
      }
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch {
          /* the scope is going away anyway */
        }
      }
    }
  })
}
