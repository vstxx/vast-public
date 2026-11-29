/**
 * True only for a session Chromium keeps on disk. Private and ephemeral
 * workspaces use in-memory partitions; anything decided, typed or chosen in
 * them must stay in memory with that session. An unreadable session is
 * treated as private (fail closed).
 */
export function isDurableSession(target: { isPersistent?: () => boolean } | null | undefined): boolean {
  try {
    return Boolean(target && typeof target.isPersistent === 'function' && target.isPersistent())
  } catch {
    return false
  }
}

type PrivateSessionHook = (target: Electron.Session) => void
const privateSessionHooks: PrivateSessionHook[] = []

/** Modules holding per-session private state register here to drop it. */
export function onPrivateSessionEnded(hook: PrivateSessionHook): void {
  privateSessionHooks.push(hook)
}

/**
 * A private workspace was closed: everything kept for its in-memory session
 * (permission decisions and grants, chosen client certificates, cookies,
 * storage, cache, HTTP auth) ends now, as when Chrome's last Incognito window
 * closes. A durable session is never touched.
 */
export async function endPrivateSession(target: Electron.Session): Promise<void> {
  if (isDurableSession(target)) return
  for (const hook of privateSessionHooks) {
    try {
      hook(target)
    } catch (error) {
      console.warn('[private] cleanup hook failed', error)
    }
  }
  await Promise.allSettled([target.clearData(), target.clearAuthCache(), target.clearCache(), target.closeAllConnections()])
}
