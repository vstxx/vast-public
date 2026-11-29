import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { PERMISSION_STATE_EVENT_PREFIX, installPermissionStateBridge } from '../../src/shared/permission-prompt-state.ts'

// Stand-ins for the browser objects: Electron's check reports every
// permission that is not explicitly allowed as "denied".
function installBrowserStandIns(nativeStates: Record<string, string>, notification = 'denied'): EventTarget {
  class PermissionStatus extends EventTarget {
    readonly name: string
    constructor(name: string) {
      super()
      this.name = name
    }
    get state(): string { return nativeStates[this.name] ?? 'denied' }
  }
  class Permissions { query(descriptor: { name: string }): Promise<PermissionStatus> { return Promise.resolve(new PermissionStatus(descriptor.name)) } }
  class Notification { static get permission(): string { return notification } }
  const windowTarget = new EventTarget()
  Object.assign(globalThis, {
    PermissionStatus,
    Permissions,
    Notification,
    addEventListener: windowTarget.addEventListener.bind(windowTarget),
    dispatchEvent: windowTarget.dispatchEvent.bind(windowTarget)
  })
  return windowTarget
}

const permissions = (): { query(descriptor: { name: string }): Promise<EventTarget & { state: string }> } => new (globalThis as any).Permissions()

test('pages read the state Vast enforces: Ask is "prompt" and notifications "default"', async () => {
  installBrowserStandIns({ camera: 'denied', microphone: 'denied', geolocation: 'granted' })
  installPermissionStateBridge({ camera: 'prompt', microphone: 'granted', notifications: 'prompt' })
  assert.equal((await permissions().query({ name: 'camera' })).state, 'prompt')
  assert.equal((await permissions().query({ name: 'microphone' })).state, 'granted')
  // A name Vast does not decide keeps the native reading.
  assert.equal((await permissions().query({ name: 'geolocation' })).state, 'granted')
  assert.equal((globalThis as any).Notification.permission, 'default')
})

test('a blocked site reads "denied"', async () => {
  installBrowserStandIns({})
  installPermissionStateBridge({ camera: 'denied', notifications: 'denied' })
  assert.equal((await permissions().query({ name: 'camera' })).state, 'denied')
  assert.equal((globalThis as any).Notification.permission, 'denied')
})

test('a decision or a reset updates statuses the page holds and fires change once', async () => {
  const windowTarget = installBrowserStandIns({})
  installPermissionStateBridge({ camera: 'prompt', microphone: 'prompt' })
  const camera = await permissions().query({ name: 'camera' })
  const microphone = await permissions().query({ name: 'microphone' })
  let cameraChanges = 0
  let microphoneChanges = 0
  camera.addEventListener('change', () => cameraChanges++)
  microphone.addEventListener('change', () => microphoneChanges++)

  windowTarget.dispatchEvent(new Event(`${PERMISSION_STATE_EVENT_PREFIX}camera:granted`))
  assert.equal(camera.state, 'granted')
  assert.equal(cameraChanges, 1)
  assert.equal(microphoneChanges, 0, 'other permissions are untouched')

  // The same state again is not a change.
  windowTarget.dispatchEvent(new Event(`${PERMISSION_STATE_EVENT_PREFIX}camera:granted`))
  assert.equal(cameraChanges, 1)

  // Reset in Site information: back to Ask.
  windowTarget.dispatchEvent(new Event(`${PERMISSION_STATE_EVENT_PREFIX}camera:prompt`))
  assert.equal(camera.state, 'prompt')
  assert.equal(cameraChanges, 2)

  // A status queried after the change reads the new state too.
  assert.equal((await permissions().query({ name: 'camera' })).state, 'prompt')
})

test('notifications follow decisions as Notification.permission', () => {
  const windowTarget = installBrowserStandIns({})
  installPermissionStateBridge({ notifications: 'prompt' })
  windowTarget.dispatchEvent(new Event(`${PERMISSION_STATE_EVENT_PREFIX}notifications:denied`))
  assert.equal((globalThis as any).Notification.permission, 'denied')
})

test('malformed initial states are ignored and the bridge stays out of the way', async () => {
  installBrowserStandIns({ camera: 'denied' })
  installPermissionStateBridge({ camera: 'allow', microphone: 42 as never })
  assert.equal((await permissions().query({ name: 'camera' })).state, 'denied')
})

test('the guest preload wires document-start states and relays decisions as plain events', () => {
  const guest = readFileSync(new URL('../../src/preload/guest.ts', import.meta.url), 'utf8')
  assert.match(guest, /contextBridge\.executeInMainWorld\(\{ func: installPermissionStateBridge, args: \[documentStart\.permissionStates\] \}\)/)
  assert.match(guest, /ipcRenderer\.on\('vast:permission-state'/)
  assert.match(guest, /window\.dispatchEvent\(new Event\(`\$\{PERMISSION_STATE_EVENT_PREFIX\}\$\{name\}:\$\{state\}`\)\)/)
  assert.match(readFileSync(new URL('../../src/main/ipc.ts', import.meta.url), 'utf8'), /permissionStates: permissionStatesForGuest/)
})
