// Electron's permission check can only answer "granted" or "denied", has no
// change subscriptions and its native reset is a no-op on this runtime. A
// permission still set to Ask therefore reads as denied, and a status object a
// page already holds never changes. Calling apps (Google Meet, Teams, Zoom)
// query first and then show their own "camera blocked" screen instead of
// asking, and sites never notice an Allow or a reset made in Vast.
//
// This bridge gives pages the state Vast's handlers actually enforce, as
// Chrome does: undecided is "prompt" (Notification.permission "default"),
// decisions and resets update every PermissionStatus the page holds and fire
// its `change` event. Nothing is granted here: requests still go through
// Vast's prompt and handlers. A page that tampers with the bridge only
// changes what it reads about itself.

export type BridgedPermissionState = 'granted' | 'denied' | 'prompt'

export const PERMISSION_STATE_EVENT_PREFIX = 'vast-permission-state:'

/** Runs in the page's main world at document start; must stay self-contained. */
export function installPermissionStateBridge(initialStates: Record<string, string>): void {
  try {
    const prefix = 'vast-permission-state:'
    const valid = ['granted', 'denied', 'prompt']
    const effective = new Map<string, string>()
    for (const [name, state] of Object.entries(initialStates ?? {})) {
      if (typeof name === 'string' && valid.includes(state)) effective.set(name, state)
    }
    if (effective.size === 0) return
    const statusName = new WeakMap<object, string>()
    const lastSeen = new WeakMap<object, string>()
    const tracked = new Map<string, Array<WeakRef<object>>>()
    const nativeState = Object.getOwnPropertyDescriptor(PermissionStatus.prototype, 'state')?.get
    const nativeQuery = Permissions.prototype.query
    const read = (status: object): string => {
      const name = statusName.get(status)
      const own = name === undefined ? undefined : effective.get(name)
      return own ?? (nativeState ? String(nativeState.call(status)) : 'prompt')
    }
    if (nativeState && typeof nativeQuery === 'function') {
      Object.defineProperty(PermissionStatus.prototype, 'state', {
        configurable: true,
        enumerable: true,
        get(this: PermissionStatus) {
          return read(this)
        }
      })
      const { query } = {
        query(this: Permissions, descriptor: PermissionDescriptor): Promise<PermissionStatus> {
          return nativeQuery.call(this, descriptor).then((status) => {
            const name = descriptor && typeof descriptor.name === 'string' ? descriptor.name : undefined
            if (name !== undefined && effective.has(name)) {
              statusName.set(status, name)
              lastSeen.set(status, read(status))
              const list = (tracked.get(name) ?? []).filter((ref) => ref.deref() !== undefined)
              list.push(new WeakRef(status))
              tracked.set(name, list.slice(-64))
            }
            return status
          })
        }
      }
      Object.defineProperty(Permissions.prototype, 'query', { configurable: true, writable: true, value: query })
    }
    const nativePermission = typeof Notification === 'function'
      ? Object.getOwnPropertyDescriptor(Notification, 'permission')?.get
      : undefined
    if (nativePermission && effective.has('notifications')) {
      Object.defineProperty(Notification, 'permission', {
        configurable: true,
        enumerable: true,
        get() {
          const state = effective.get('notifications')
          if (state === 'granted') return 'granted'
          if (state === 'denied') return 'denied'
          if (state === 'prompt') return 'default'
          return nativePermission.call(Notification)
        }
      })
    }
    const update = (name: string, state: string): void => {
      if (effective.get(name) === state) return
      effective.set(name, state)
      for (const ref of tracked.get(name) ?? []) {
        const status = ref.deref()
        if (!status) continue
        const now = read(status)
        if (lastSeen.get(status) === now) continue
        lastSeen.set(status, now)
        try {
          ;(status as EventTarget).dispatchEvent(new Event('change'))
        } catch {
          // A page handler threw; the next status still updates.
        }
      }
    }
    // Vast's guest preload relays decisions with plain events (no payload
    // crosses worlds). A page firing them can only mislead itself.
    for (const name of effective.keys()) {
      for (const state of valid) {
        globalThis.addEventListener(`${prefix}${name}:${state}`, () => update(name, state))
      }
    }
  } catch {
    // Leave the page's native behavior in place.
  }
}
