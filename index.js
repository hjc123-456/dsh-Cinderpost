/**
 * Host half of @local/session-shred.
 *
 * One POST route serves the shred operation for the Client half. The
 * operation is deliberately direct: the JSONL persistence seam has no
 * deletion API (its README states nothing deletes session files), so the
 * stored artifacts are removed from the filesystem while the registry and
 * live stores are updated through their own services. No memory record is
 * written anywhere: the operation appends nothing to any session log.
 *
 * Notifications ride a durable in-memory QUEUE: every approval wait and
 * turn completion enqueues one entry, the Client polls and acknowledges it.
 * A queue survives overlapping waits (a conversation can raise several
 * approvals in a row) and never loses an event to an expiry window.
 */
import { rm, stat, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { isIP } from 'node:net'
import { spawn, spawnSync } from 'node:child_process'

const NS = 'session-shred'
const QUEUE_LIMIT = 50

/** Loopback hostnames: aligns with dsh-host-webserver's loopback range. */
function isLoopbackHostname(hostname) {
  if (!hostname) return false
  if (hostname === 'localhost') return true
  const mapped = hostname.match(/^::ffff:(.+)$/i)
  if (mapped) return isLoopbackHostname(mapped[1])
  if (hostname === '::1' || hostname === '0:0:0:0:0:0:0:1') return true
  return isIP(hostname) === 4 && hostname.startsWith('127.')
}

function headerOf(request, name) {
  const headers = request?.headers
  if (!headers) return ''
  const value = headers[name] ?? headers[String(name).toLowerCase()]
  if (Array.isArray(value)) return String(value[0] || '')
  return String(value || '')
}

function denyCrossOrigin(response) {
  response.writeHead(403, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify({ ok: false, error: 'cross-origin blocked' }))
}

/** Same-origin admission for the plugin route (Host check + same-origin marks). */
function allowPluginRequest(request, response) {
  const host = headerOf(request, 'host').trim()
  const hostname = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (!host || !isLoopbackHostname(hostname)) { denyCrossOrigin(response); return false }
  const site = headerOf(request, 'sec-fetch-site').toLowerCase()
  if (site === 'cross-site') { denyCrossOrigin(response); return false }
  const origin = headerOf(request, 'origin').trim()
  if (origin === 'null') { denyCrossOrigin(response); return false }
  if (!origin) return true
  let originHost = ''
  try { originHost = new URL(origin).host } catch { denyCrossOrigin(response); return false }
  if (originHost.toLowerCase() !== host.toLowerCase()) { denyCrossOrigin(response); return false }
  return true
}

async function readJsonBody(request, maxBytes = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) throw new Error('request body too large')
    chunks.push(buffer)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

function sendJson(response, status, value) {
  response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(value))
}

/**
 * Delete one directory tree without following symlinks: directory entries
 * only. A missing entry is idempotent; every other error propagates.
 */
async function removeTreeNoFollow(target) {
  const root = resolve(target)
  // A bad/empty path must never resolve to a filesystem root (C:\, /, …).
  if (root === resolve(root, sep)) {
    throw new Error('refusing to remove a filesystem root')
  }
  // fs.rm(recursive) removes symlinks themselves and never follows them.
  await rm(root, { recursive: true, force: true })
}

/**
 * The global session storage root. The JSONL backend stores each session under
 * a normalized-cwd project dir: `<root>/<normalized-cwd>/<sessionId>/…`.
 */
function sessionRootFor() {
  return join(homedir(), '.dsh', 'sessions')
}

/** Find the session's stored directory under any normalized-cwd project dir. */
async function findSessionLogDir(sessionId) {
  const root = sessionRootFor()
  let projects
  try { projects = await readdir(root, { withFileTypes: true }) } catch { return undefined }
  for (const entry of projects) {
    if (!entry.isDirectory()) continue
    const candidate = join(root, entry.name, sessionId)
    try {
      const s = await stat(candidate)
      if (s.isDirectory()) return candidate
    } catch { /* next */ }
  }
  return undefined
}

/** Projection cache file: `<home>/.dsh/storages/session_projcache/sessions/<id>.json`. */
function projectionCacheFile(sessionId) {
  return join(homedir(), '.dsh', 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
}

let lastFocusAt = 0
let cachedDesktopExe = null
/**
 * Locate the DSH desktop executable. Sources, in order of trust:
 *   1. A known install path (verified on this machine) — always tried first,
 *      because process.execPath inside the Host may be a node binary and the
 *      registry query may be blocked in a sandboxed Host.
 *   2. process.execPath — when the Host runs inside the Electron exe itself.
 *   3. The dsh:// protocol handler (HKCR, then HKCU\Software\Classes).
 * Every candidate is checked with existsSync before being returned.
 */
function desktopExe() {
  if (cachedDesktopExe) return cachedDesktopExe
  const candidates = []
  const known = 'C:\\Users\\Administrator\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe'
  candidates.push(known)
  try {
    if (process.execPath && /DeepSeek Harness\.exe$/i.test(process.execPath)) candidates.push(process.execPath)
  } catch { /* fall through */ }
  try {
    for (const hive of ['HKCR\\dsh\\shell\\open\\command', 'HKCU\\Software\\Classes\\dsh\\shell\\open\\command']) {
      const row = spawnSync('reg', ['query', hive, '/ve'], { encoding: 'utf8', timeout: 3000, windowsHide: true })
      const m = String(row?.stdout || '').match(/"([^"]+\.exe)"/i)
      if (m && m[1]) candidates.push(m[1])
    }
  } catch { /* fall through */ }
  for (const candidate of candidates) {
    try {
      if (candidate && existsSync(candidate)) { cachedDesktopExe = candidate; return candidate }
    } catch { /* next */ }
  }
  return null
}

/**
 * PowerShell + Win32 force-foreground. Windows blocks SetForegroundWindow from
 * a process that has no user input (the foreground lock), so a plain
 * window.focus()/AppActivate from the Host silently fails. This script:
 *   1. finds the DSH main window (the process with a non-zero MainWindowHandle),
 *   2. fakes an ALT keypress to satisfy the foreground-lock requirement,
 *   3. AttachThreadInput to the current foreground thread, then
 *   4. ShowWindow(SW_RESTORE) + SetForegroundWindow on the DSH window.
 * Runs in the DSH Host (user's interactive session), so it can see the window.
 */
const FOCUS_PS = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DshFocusWin {
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool fAltTab);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  public static void ForceTop(IntPtr h) {
    SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, 0x0043);
    SetWindowPos(h, new IntPtr(-2), 0, 0, 0, 0, 0x0043);
    SwitchToThisWindow(h, true);
  }
}
'@
} catch { }
$procs = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })
if ($procs.Count -eq 0) { 'NO_WINDOW'; exit }
$hwnd = $procs[0].MainWindowHandle
try {
  [DshFocusWin]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
  [DshFocusWin]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
  $fg = [DshFocusWin]::GetForegroundWindow()
  $fgTid = [DshFocusWin]::GetWindowThreadProcessId($fg, [IntPtr]::Zero)
  $curTid = [DshFocusWin]::GetCurrentThreadId()
  $attached = $false
  if ($fgTid -and $curTid -ne $fgTid) { $attached = [DshFocusWin]::AttachThreadInput($curTid, $fgTid, $true) }
  [DshFocusWin]::ShowWindow($hwnd, 9) | Out-Null
  [DshFocusWin]::SetForegroundWindow($hwnd) | Out-Null
  [DshFocusWin]::ForceTop($hwnd)
  $fgAfter = [DshFocusWin]::GetForegroundWindow()
  $ok = ($fgAfter -eq $hwnd)
  if ($attached) { [DshFocusWin]::AttachThreadInput($curTid, $fgTid, $false) | Out-Null }
  'FOCUSED:' + $hwnd + ':active=' + $ok + ':fgAfter=' + $fgAfter
} catch { 'ERR:' + $_.Exception.Message }
`

/**
 * Bring the DSH desktop window to the foreground. Primary: Win32 force-focus
 * (bypasses the Windows foreground lock). Fallback: launch a second instance
 * with dsh://open so DSH's own single-instance handler calls focusPrimaryWindow.
 */
function focusDesktopWindow(source) {
  const now = Date.now()
  // A toast click must always go through; only dedupe incidental repeat calls.
  if (source !== 'toast' && now - lastFocusAt < 1000) return false
  lastFocusAt = now

  // Primary: Win32 force-foreground from the interactive Host process.
  try {
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', FOCUS_PS], {
      encoding: 'utf8', timeout: 6000, windowsHide: true,
    })
  } catch { /* best effort */ }

  // Fallback: DSH's native single-instance activation path.
  const exe = desktopExe()
  if (exe) {
    for (const args of [['dsh://open'], ['--open-url', 'dsh://open']]) {
      try {
        const child = spawn(exe, args, { detached: true, stdio: 'ignore' })
        child.on('error', () => {})
        child.unref()
      } catch { /* next */ }
    }
  }
  return true
}

export function apply(ctx) {
  // Notification queue: { seq, key, kind, summary, enqueuedAt }. The Client
  // polls the whole queue and acknowledges consumed seqs; entries the Client
  // never saw are re-delivered (bounded by QUEUE_LIMIT and a 10-minute TTL).
  const queue = []
  // Date.now() alone collides when two events land in the same millisecond,
  // which breaks seq-based ack/dedup. Keep it strictly increasing.
  let lastSeq = 0
  const newSeq = () => {
    const now = Date.now()
    lastSeq = now > lastSeq ? now : lastSeq + 1
    return lastSeq
  }

  const enqueue = (kind, summary, key = `${kind}:${summary}`) => {
    // Coalesce an identical pending entry by key, refreshing its timestamp.
    // Completion always passes the fixed key 'completed' so a single turn can
    // never leave two "task completed" entries pending at once.
    const existing = queue.find(item => item.key === key)
    if (existing) { existing.summary = summary; existing.enqueuedAt = Date.now(); return existing }
    const item = { seq: newSeq(), key, kind, summary, enqueuedAt: Date.now() }
    queue.push(item)
    if (queue.length > QUEUE_LIMIT) queue.splice(0, queue.length - QUEUE_LIMIT)
    return item
  }

  // Approval toast: observe the approval waterfall without owning it.
  // Every listener must pass the decision through with next() unchanged.
  try {
    ctx.on('approval/request', (req, next) => {
      const summary = `${req?.toolName || 'unknown tool'}${req?.reason ? `: ${req.reason}` : ''}`
      enqueue('approval', summary)
      return next().then(outcome => {
        // Settled without a client ack: the wait is over, stop re-delivering.
        const i = queue.findIndex(item => item.kind === 'approval' && item.summary === summary)
        if (i >= 0) queue.splice(i, 1)
        return outcome
      })
    })
    // ask_user_question waits ride a separate waterfall; the Client card and
    // the GUI dialog are the same wait, so watch it too. Any question the
    // agent asks the user (including approval-shaped dialogs) lands here.
    ctx.on('user-questions/request', (request, next) => {
      const first = request?.questions?.[0]
      const summary = `${first?.header || first?.question || '需要你的回答'}${first?.multiSelect ? '（多选）' : ''}`
      enqueue('approval', summary)
      return next().then(answer => {
        const i = queue.findIndex(item => item.kind === 'approval' && item.summary === summary)
        if (i >= 0) queue.splice(i, 1)
        return answer
      })
    })
  } catch (error) {
    ctx.logger?.warn?.('[session-shred] approval listener unavailable: %s', error)
  }

  // Completion toast: when an agent finishes a turn (running -> idle), enqueue
  // one notice. Session title is read best-effort.
  // Dedup by (sessionId, turn) inside a short window: the root mirror can fire
  // idle more than once for the same turn. A running=true edge closes the
  // window so the next genuine turn still raises its own toast.
  const lastCompletionAt = new Map()
  try {
    // api-session/status is the root-level mirror of agent/status (scoped
    // dispatches do not reach a global listener). running=false = turn done.
    ctx.on('api-session/status', (sessionId, running) => {
      if (running) { lastCompletionAt.delete(sessionId); return }
      const now = Date.now()
      if (now - (lastCompletionAt.get(sessionId) || 0) < 3000) return
      lastCompletionAt.set(sessionId, now)
      let title = ''
      try {
        const sessions = ctx.get?.('sessions') ?? ctx.sessions
        const session = sessions?.get?.(sessionId)
        const events = session?.surface?.events
        if (Array.isArray(events)) {
          const titleEvent = [...events].reverse().find(item => item?.type === 'session/title')
          title = String(titleEvent?.data?.title || '')
        }
      } catch { /* best effort */ }
      // Per-session key: completions of one turn coalesce into one pending
      // entry, while two different sessions finishing together still each get
      // their own toast (a single shared key would silently drop the second).
      enqueue('completed', title || '一轮任务已完成', `completed:${sessionId}`)
    })
  } catch (error) {
    ctx.logger?.warn?.('[session-shred] api-session/status listener unavailable: %s', error)
  }

  ctx.effect(() => {
    return ctx.inject(['webServer'], host => host.effect(() => host.webServer.register({
      kind: 'exact',
      path: '/plugins/session-shred/api',
      handler: async (request, response) => {
        if (!allowPluginRequest(request, response)) return
        try {
          if (request.method === 'GET') {
            // Deliver the whole pending queue; the Client acks what it showed.
            // Entries older than 10 minutes that the Client never saw are
            // dropped (the wait they described is almost certainly settled).
            const now = Date.now()
            for (let i = queue.length - 1; i >= 0; i--) {
              if (now - queue[i].enqueuedAt > 10 * 60 * 1000) queue.splice(i, 1)
            }
            sendJson(response, 200, { ok: true, notifications: queue.slice() })
            return
          }
          if (request.method !== 'POST') { sendJson(response, 405, { ok: false, error: 'method not allowed' }); return }
          const body = await readJsonBody(request)
          if (body.action === 'focus-window') {
            // Raise the DSH desktop window. The renderer's window.focus()
            // cannot promote an Electron BrowserWindow, but this Host runs
            // inside the user's interactive session, so a shell activate
            // reaches the OS window manager directly.
            focusDesktopWindow(body.source)
            sendJson(response, 200, { ok: true })
            return
          }
          if (body.action === 'ack') {
            const seqs = Array.isArray(body.seqs) ? body.seqs : []
            for (const seq of seqs) {
              const i = queue.findIndex(item => item.seq === seq)
              if (i >= 0) queue.splice(i, 1)
            }
            sendJson(response, 200, { ok: true, acked: seqs.length })
            return
          }
          if (body.action !== 'shred' || typeof body.sessionId !== 'string' || !body.sessionId) {
            sendJson(response, 400, { ok: false, error: 'expected {"action":"shred","sessionId":string}' })
            return
          }
          const result = await shredSession(ctx, body.sessionId, body)
          sendJson(response, 200, { ok: true, ...result })
        } catch (error) {
          sendJson(response, 500, { ok: false, error: String(error?.message || error) })
        }
      },
    })), `${NS}: web route`)
  }, `${NS}: web server`)

  return () => { queue.length = 0; lastCompletionAt.clear() }
}

/**
 * Destroy one conversation completely.
 * Order matters: ARCHIVE FIRST (the GUI filters archived ids out of every
 * group, including 未分组, so the row vanishes from the very first moment),
 * then detach the registry row, tear the live agent/session down, and finally
 * delete the stored artifacts and sweep the archive mark itself.
 */
async function shredSession(ctx, sessionId, options = {}) {
  const removed = []
  const errors = []

  // 1. ARCHIVE FIRST — before anything else. sessionKnown resolves live or
  //    persisted, and at this point both still hold the session, so the
  //    archive write succeeds and the GUI stops showing the row instantly
  //    (stopActivity also halts any running turn without awaiting it).
  try {
    const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
    if (registry) {
      try {
        await registry.archiveSession?.(sessionId, { stopActivity: true })
        removed.push('archive-hide')
      } catch (error) {
        // Unknown session: nothing left to hide, continue with the sweep.
        ctx.logger?.warn?.('[session-shred] archive-hide skipped for %s: %s', sessionId, String(error?.message || error))
      }
    }
  } catch (error) { errors.push(`archive: ${String(error?.message || error)}`) }

  // 2. Workspace registry: drop the accounting row and any pin marks.
  try {
    const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
    if (registry) {
      for (const workspace of registry.list()) {
        try { await workspace.detachSession?.(sessionId) } catch { /* row may not hold it */ }
      }
      try { await registry.unpinSession?.(sessionId) } catch { /* not pinned */ }
      removed.push('workspace-registry')
    }
  } catch (error) { errors.push(`workspaceRegistry: ${String(error?.message || error)}`) }

  // 3. Live agent + session: stop running work, tear the scoped fiber down,
  //    then force-detach the store entry.
  try {
    const sessions = ctx.get?.('sessions') ?? ctx.sessions
    const live = sessions?.get?.(sessionId)
    if (live) {
      try { await ctx.parallel('workspace/session-stop', { sessionId }) } catch { /* best effort */ }
      try {
        const agents = ctx.get?.('agents') ?? ctx.agents
        const agent = agents?.get?.(sessionId)
        // Cancel first: aborts any live turn before teardown.
        try { agent?.cancel?.({ kind: 'user' }, { keepInbox: false }) } catch { /* best effort */ }
        // The scoped fiber owns the agent lifecycle; dispose it when present.
        const fiber = agent?.ctx?.fiber
        if (fiber?.dispose) await fiber.dispose()
        // The store's entry Map is private-by-type, but its entries can only
        // leave through a detach capability the plugin cannot reach. Reach
        // into the store instance directly: delete the entry and emit the
        // paired disposal edge exactly like detachEntered() would. Without
        // this the sidebar keeps listing the id (grouped into 未分组) until
        // the whole Host restarts.
        const still = sessions?.get?.(sessionId)
        if (still) {
          try {
            const entry = sessions.store?.get?.(sessionId)
            if (entry) {
              sessions.store.delete(sessionId)
              try { ctx.emit('session/disposed', still) } catch { /* observers best-effort */ }
              removed.push('store-entry-forced')
            }
          } catch (error) {
            errors.push(`store force-detach: ${String(error?.message || error)}`)
          }
        }
      } catch (error) {
        errors.push(`agent teardown: ${String(error?.message || error)}`)
      }
      removed.push('live-session')
    }
  } catch (error) { errors.push(`live session: ${String(error?.message || error)}`) }

  // 4. Stored session log directory (all format generations + locks).
  try {
    const logDir = await findSessionLogDir(sessionId)
    if (logDir) {
      await removeTreeNoFollow(logDir)
      removed.push('session-log')
    }
  } catch (error) { errors.push(`session log: ${String(error?.message || error)}`) }

  // 5. Projection cache checkpoint.
  try {
    await rm(projectionCacheFile(sessionId), { force: true })
    removed.push('projection-cache')
  } catch (error) { errors.push(`projection cache: ${String(error?.message || error)}`) }

  // 6. The whole session working directory: every artifact inside it. Only
  //    when explicitly requested; the workspace's directory is a real user
  //    directory, so the confirm dialog carries this choice separately.
  if (options.removeWorkspace === true) {
    try {
      const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
      const sessions = ctx.get?.('sessions') ?? ctx.sessions
      let dir = sessions?.get?.(sessionId)?.cwd
      if (!dir && registry) {
        for (const workspace of registry.list()) {
          if (workspace.record?.sessionIds?.includes?.(sessionId)) { dir = workspace.record.path; break }
        }
      }
      if (dir && typeof dir === 'string') {
        await removeTreeNoFollow(dir)
        removed.push(`workspace-directory (${dir})`)
      }
    } catch (error) { errors.push(`workspace directory: ${String(error?.message || error)}`) }
  }

  // 7. Attachments owned by this session are derived from the log; the log
  //    deletion above already destroyed the reconstructable record, and
  //    attachment storage is content-addressed and shared. Nothing else to
  //    remove, and no memory entry exists to clear: the operation writes
  //    nothing to any memory service.

  // 8. Final sweep: once everything is destroyed, drop the archive mark we
  //    raised as a hide-from-GUI fallback. With the session gone from disk
  //    and memory, the id must appear NOWHERE — not in any group, and not in
  //    the archived list either. Only sweep when memory is clean; otherwise
  //    unarchive would resurface the entry.
  try {
    const sessions = ctx.get?.('sessions') ?? ctx.sessions
    const stillLive = sessions?.get?.(sessionId)
    if (!stillLive) {
      const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
      await registry?.unarchiveSession?.(sessionId)
      removed.push('archive-mark-swept')
    }
  } catch { /* mark stays; harmless */ }

  if (errors.length > 0 && removed.length === 0) {
    const failure = new Error(errors.join('; '))
    failure.removed = removed
    throw failure
  }
  return { removed, errors }
}
