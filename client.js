/**
 * Client half of @local/session-shred.
 *
 * - A shred button on every Session row (hover action, after the "..." menu).
 * - A confirm modal with the professional irreversible-deletion warning.
 * - Desktop notifications (approval waits and turn completions) polled from
 *   the Host route; clicking a toast focuses the DSH window.
 */
window.__ModuleLoader__.load({
  id: '@local/session-shred',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    // ---- locale -----------------------------------------------------------
    // The locale service arrives through the module face's inject declaration
    // (see the return below); ctx.locale is available inside apply(ctx).
    let localeBind = null
    const localeT = (key) => {
      try {
        if (localeBind) { const v = localeBind(key); if (v && v !== key) return v }
      } catch { /* fall through */ }
      return key
    }
    const tt = (k, fallback) => {
      const v = localeT(k)
      if (v && v !== k) return v
      return fallback
    }

    // ---- native desktop notification ---------------------------------------
    // In the Electron renderer, the Web Notification API raises a real OS
    // toast (the same kind WorkBuddy shows), visible even when DSH is in the
    // background. Falls back silently where the API is unavailable/denied.
    // Clicking the toast asks the Host to raise the desktop window: the
    // renderer's window.focus() cannot promote an Electron BrowserWindow,
    // but the Host can reach it through the OS.
    let notifPermRequested = false
    function focusDshWindow(source) {
      try { window.focus() } catch { /* ignore */ }
      try { window.top?.focus?.() } catch { /* ignore */ }
      // keepalive: a toast click can drop the renderer's focus the same instant,
      // so the request must still reach the Host. The Host-side Win32 force-focus
      // does the real work; this just has to be delivered.
      const url = new URL('/plugins/session-shred/api', window.location.origin).toString()
      fetch(url, {
        method: 'POST', credentials: 'same-origin', keepalive: true,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'focus-window', source: source || 'direct' }),
      }).catch(() => {})
    }
    function nativeNotify(title, body, tag) {
      try {
        if (typeof Notification === 'undefined') return
        const fire = () => {
          try {
            // Windows collapses toasts with the same tag/title/body into a
            // silent replace. Make every instance unique so consecutive
            // approvals in the SAME conversation each raise a fresh toast.
            const uid = `${tag || 'session-shred'}-${Date.now()}`
            const n = new Notification(title, {
              body: `${body}${body ? '  ' : ''}#${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
              tag: uid,
              silent: false,
              requireInteraction: true,
            })
            // Electron honours onclick / click on the INSTANCE; the non-standard
            // `onclick` constructor option is silently ignored. Bind both, guarded
            // so a double event cannot fire twice.
            let activated = false
            const activate = () => {
              if (activated) return
              activated = true
              try { n.close() } catch {}
              focusDshWindow('toast')
            }
            try { n.onclick = activate } catch {}
            try { if (typeof n.addEventListener === 'function') n.addEventListener('click', activate) } catch {}
            if (n && typeof n.close === 'function') setTimeout(() => { try { n.close() } catch {} }, 20000)
          } catch { /* ignore */ }
        }
        if (Notification.permission === 'granted') { fire(); return }
        if (Notification.permission === 'default' && !notifPermRequested) {
          notifPermRequested = true
          try { Notification.requestPermission().then(p => { if (p === 'granted') fire() }).catch(() => {}) } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }

    // Dictionaries keyed by the locale service's namespace convention.
    const LOCALE = {
      en: {
        'meta.title': 'Session shred',
        button: 'Delete',
        confirmTitle: 'Permanently delete this conversation?',
        confirmBody: 'This action is immediate and irreversible. It destroys all data of this conversation: the session log, local caches, derived projections, and the entire session working directory including every artifact inside it. Nothing is written to memory. The conversation cannot be recovered by any means.',
        confirmLabel: 'Permanently delete',
        confirmWorkspace: 'Also delete the whole session working directory (with all artifacts)',
        cancel: 'Cancel',
        shredding: 'Shredding…',
        done: 'Conversation destroyed.',
        failed: 'Shred failed',
        approvalTitle: 'Approval required',
        approvalBody: 'An operation is waiting for your approval.',
        doneTitle: 'Task completed',
      },
      zh: {
        'meta.title': '会话彻底删除',
        button: '删除',
        confirmTitle: '永久删除此对话？',
        confirmBody: '此操作将立即且不可逆地删除该会话的全部数据，包括对话记录、会话日志、本地缓存、派生投影，以及整个会话工作目录（含其中所有产物）。不向 memory 写入任何记录。删除后无法通过任何方式恢复。',
        confirmLabel: '永久删除',
        confirmWorkspace: '同时删除该会话的整个工作目录（含全部产物）',
        cancel: '取消',
        shredding: '正在删除…',
        done: '会话已销毁。',
        failed: '删除失败',
        approvalTitle: '需要你的授权',
        approvalBody: '有一个操作正在等待你批准。',
        doneTitle: '任务已完成',
      },
    }

    // ---- API --------------------------------------------------------------
    function apiBase() {
      try {
        const url = new URL(window.location.href, window.location.origin)
        const marker = url.pathname.indexOf('/plugins/')
        if (marker >= 0) return url.pathname.slice(0, marker + 1)
      } catch { /* fall through */ }
      return '/'
    }
    async function apiGet(path) {
      const r = await fetch(new URL(path, new URL(apiBase(), window.location.origin)).toString(), {
        cache: 'no-store', credentials: 'same-origin',
      })
      if (!r.ok) throw new Error(`${r.status}`)
      return r.json()
    }
    async function apiPost(path, body) {
      const r = await fetch(new URL(path, new URL(apiBase(), window.location.origin)).toString(), {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await r.json().catch(() => null)
      if (!r.ok || !data?.ok) throw new Error(data?.error || `${r.status}`)
      return data
    }

    // ---- notification polling (desktop notifications only) ---------------
    // The Host keeps a durable queue; every pending entry is delivered and
    // then acknowledged, so overlapping waits (several approvals in one
    // conversation) each raise their own toast and nothing is lost.
    // Windows silently drops toasts that arrive in a burst (<1s apart) and
    // collapses identical titles, so each toast is staggered and carries a
    // per-instance title counter on top of the unique tag.
    let pollTimer = null
    let toastCounter = 0
    // The Host drops an entry when we ack it, but a fetch already in flight can
    // return that same entry after the ack and hand it to us a second time.
    // Remember every seq we have already surfaced so a stale re-delivery can
    // never raise a duplicate toast. This is the definitive guard against the
    // "two popups on task completion" symptom.
    const shownSeqs = new Set()
    function startApprovalPolling() {
      if (pollTimer) return
      const tick = async () => {
        let pending = []
        try {
          const data = await apiGet('plugins/session-shred/api')
          pending = Array.isArray(data?.notifications) ? data.notifications : []
        } catch { return } // host unreachable: retry on next tick
        // Discard anything already surfaced or lacking a usable seq.
        const fresh = pending.filter(item =>
          item && item.seq != null && !shownSeqs.has(item.seq)
        )
        if (fresh.length === 0) return
        for (const item of fresh) shownSeqs.add(item.seq)

        fresh.forEach((item, index) => {
          window.setTimeout(() => {
            const n = ++toastCounter
            if (item.kind === 'approval') {
              nativeNotify(
                `${tt('approvalTitle', '需要你的授权')} #${n}`,
                `${tt('approvalBody', '有一个操作正在等待你批准。')} ${item.summary || ''}`.trim(),
                'session-shred-approval'
              )
            } else {
              nativeNotify(`${tt('doneTitle', '任务已完成')} #${n}`, item.summary || '', 'session-shred-done')
            }
          }, index * 700)
        })

        // Ack immediately: toasts are already scheduled locally, so the Host
        // entry can go now instead of waiting out the stagger window. That
        // shrinks the race with the next poll to a single network round trip;
        // shownSeqs covers a stale fetch that still beats the ack.
        apiPost('plugins/session-shred/api', { action: 'ack', seqs: fresh.map(item => item.seq) }).catch(() => {})

        // Bound the dedup set so a long-lived page cannot grow it forever.
        if (shownSeqs.size > 200) {
          const keep = [...shownSeqs].slice(-100)
          shownSeqs.clear()
          for (const seq of keep) shownSeqs.add(seq)
        }
      }
      tick()
      pollTimer = window.setInterval(tick, 1500)
    }

    // ---- styles (fixed light, opaque — matches the desktop toast) ----------
    const CSS = `
.ssr-overlay { position: fixed; inset: 0; z-index: 9000; display: flex; align-items: center; justify-content: center; padding: 24px; background: rgba(0,0,0,.45); }
.ssr-modal { width: min(460px, 100%); box-sizing: border-box; padding: 20px 20px 16px; border-radius: 14px; background: #ffffff; color: #1a1a1a; border: 1px solid #d8d8dc; box-shadow: 0 18px 50px rgba(0,0,0,.35); }
.ssr-modal h4 { margin: 0 0 10px; font-size: 17px; font-weight: 650; color: #1a1a1a; }
.ssr-modal p { margin: 0 0 16px; font-size: 13px; line-height: 1.65; color: #55555c; }
.ssr-ops { display: flex; justify-content: flex-end; gap: 8px; }
.ssr-btn { appearance: none; font: inherit; font-size: 13px; padding: 7px 14px; border-radius: 9px; border: 1px solid #d0d0d6; background: #f4f4f6; color: #1a1a1a; cursor: pointer; }
.ssr-btn:hover { background: #e9e9ee; }
.ssr-btn-danger { background: #b3261e; border-color: #b3261e; color: #fff; font-weight: 600; }
.ssr-btn-danger:hover { background: #99201a; }
.ssr-btn:disabled { opacity: .5; cursor: default; }
.ssr-rowbtn-wrap { position: relative; display: inline-flex; align-items: center; justify-content: center; }
.ssr-rowbtn { appearance: none; display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--dsh-sidebar-icon-color, #8a8a94); cursor: pointer; transition: color .12s, background .12s; }
.ssr-rowbtn:hover { color: #e0524b; background: rgba(224,82,75,.12); }
.ssr-rowtip { position: absolute; bottom: calc(100% + 8px); right: 0; z-index: 9500; white-space: nowrap; padding: 5px 9px; border-radius: 6px; background: #2b2b31; color: #f2f2f4; font-size: 12px; line-height: 1; box-shadow: 0 4px 14px rgba(0,0,0,.28); pointer-events: none; opacity: 0; transform: translateY(3px); transition: opacity .12s, transform .12s; }
.ssr-rowbtn-wrap:hover .ssr-rowtip { opacity: 1; transform: translateY(0); }
`
    let styleEl = null
    function ensureStyles() {
      if (styleEl) return
      styleEl = document.createElement('style')
      styleEl.textContent = CSS
      document.head.appendChild(styleEl)
    }

    // ---- components --------------------------------------------------------
    function ConfirmModal({ sessionId, onClose }) {
      const [busy, setBusy] = React.useState(false)
      const [confirmWorkspace, setConfirmWorkspace] = React.useState(true)
      const run = async () => {
        setBusy(true)
        try {
          await apiPost('plugins/session-shred/api', { action: 'shred', sessionId, removeWorkspace: confirmWorkspace })
          nativeNotify(tt('done', 'Conversation destroyed.'), '', 'session-shred-result')
          onClose()
          // No reload: the Host now force-detaches the store entry and emits
          // session/disposed, so the sidebar updates live.
        } catch (error) {
          nativeNotify(tt('failed', '删除失败'), String(error?.message || error), 'session-shred-result')
          setBusy(false)
        }
      }
      return h('div', { className: 'ssr-overlay', onMouseDown: (e) => { if (e.target === e.currentTarget && !busy) onClose() } },
        h('div', { className: 'ssr-modal', role: 'dialog', 'aria-modal': true },
          h('h4', null, tt('confirmTitle', '永久删除此对话？')),
          h('p', null, tt('confirmBody', '此操作将立即且不可逆地删除该会话的全部数据，包括对话记录、会话日志、本地缓存、派生投影，以及整个会话工作目录（含其中所有产物）。不向 memory 写入任何记录。删除后无法通过任何方式恢复。')),
          h('label', { style: { display: 'flex', gap: 8, alignItems: 'flex-start', marginBottom: 16, fontSize: 13 } },
            h('input', { type: 'checkbox', checked: confirmWorkspace, onChange: (e) => setConfirmWorkspace(e.target.checked), disabled: busy }),
            h('span', null, tt('confirmWorkspace', '同时删除该会话的整个工作目录（含全部产物）'))),
          h('div', { className: 'ssr-ops' },
            h('button', { className: 'ssr-btn', onClick: onClose, disabled: busy }, tt('cancel', '取消')),
            h('button', { className: 'ssr-btn ssr-btn-danger', onClick: run, disabled: busy },
              busy ? tt('shredding', '正在删除…') : tt('confirmLabel', '永久删除')))))
    }

    function ShredRowButton({ sessionId }) {
      const [open, setOpen] = React.useState(false)
      const label = tt('button', '删除')
      return h(React.Fragment, null,
        h('span', { className: 'ssr-rowbtn-wrap' },
          h('button', {
            className: 'ssr-rowbtn',
            'aria-label': label,
            onClick: (e) => { e.stopPropagation(); e.preventDefault(); setOpen(true) },
          },
            h('svg', { viewBox: '0 0 24 24', width: 15, height: 15, fill: 'none', 'aria-hidden': true },
              h('path', { d: 'M4 7h16', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }),
              h('path', { d: 'M9 7V4.8c0-.44.36-.8.8-.8h4.4c.44 0 .8.36.8.8V7', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }),
              h('path', { d: 'M6.5 7l.85 12.2c.05.7.63 1.25 1.33 1.25h6.64c.7 0 1.28-.55 1.33-1.25L17.5 7', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' }),
              h('path', { d: 'M10 10.5v6.2M14 10.5v6.2', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' }))),
          h('span', { className: 'ssr-rowtip', role: 'tooltip' }, label)),
        open ? h(ConfirmModal, { sessionId, onClose: () => setOpen(false) }) : null)
    }

    // ---- registration ------------------------------------------------------
    return {
      inject: ['slots', 'uiWorkspace', 'sessions', 'locale'],
      apply(ctx) {
        // One-time correction: the workspace view store persists
        // `archivedFilter`. With 'show', every archived conversation stays
        // visible in ALL groups (including 未分组), which makes shredded
        // sessions look undeletable. Shredding expects archived ids to be
        // hidden, so restore the default filter unless the user explicitly
        // chose to keep archived sessions visible in THIS page load.
        try {
          const STORE_KEY = 'dsh.workspace.view.v5'
          const FLAG = 'session-shred.filter-fixed'
          if (typeof localStorage !== 'undefined' && !localStorage.getItem(FLAG)) {
            const raw = localStorage.getItem(STORE_KEY)
            if (raw) {
              const view = JSON.parse(raw)
              if (view?.archivedFilter && view.archivedFilter !== 'default') {
                view.archivedFilter = 'default'
                localStorage.setItem(STORE_KEY, JSON.stringify(view))
              }
            }
            localStorage.setItem(FLAG, '1')
          }
        } catch { /* ignore */ }
        // Prime the OS notification permission up front; on Electron this is
        // normally granted, so the first toast is not lost.
        try {
          if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
            Notification.requestPermission().catch(() => {})
          }
        } catch { /* ignore */ }
        // The locale facade: register our dictionaries and bind the translator.
        try {
          if (ctx.locale && typeof ctx.locale.register === 'function') {
            ctx.locale.register('session-shred', LOCALE)
            if (typeof ctx.locale.bind === 'function') localeBind = ctx.locale.bind('session-shred')
          }
        } catch { /* keys remain the fallback */ }
        ensureStyles()

        ctx.slots.inject('sidebar.workspaces.session.row.action', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.row.action',
          id: 'session-shred',
          order: 90,
          inject: (sessionId) => ({ sessionId }),
        }, ShredRowButton), 'session-shred: row action')

        startApprovalPolling()
        ctx.effect(() => () => {
          if (pollTimer) { window.clearInterval(pollTimer); pollTimer = null }
        }, 'session-shred: poll cleanup')
      },
    }
  },
})
