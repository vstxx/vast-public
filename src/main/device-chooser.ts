// Chrome's device chooser for WebHID, WebUSB, Web Serial and Web Bluetooth.
//
// Without handlers Electron cancels every request (Bluetooth) or picks
// nothing. Here the person chooses one device for the site in a Vast prompt
// attached to the tab. The chooser is the consent: choosing grants that one
// device for this session, as Chrome does; Settings or Site information can
// block the kind for a site, which cancels requests without asking.

import { webContents as allWebContents, type BrowserWindow, type Session, type WebContents, type WebFrameMain } from 'electron/main'
import { randomUUID } from 'node:crypto'
import type { SitePermissionKind, UiPromptPayload } from '../shared/types'
import { originFromPermissionUrl } from './permissions/permission-model.ts'

type DeviceKind = Extract<SitePermissionKind, 'usb' | 'hid' | 'serial' | 'bluetooth'>

export interface DeviceChoice {
  id: string
  label: string
  detail?: string
}

export interface DeviceChooserDependencies {
  ownerWindow: (contents: WebContents) => BrowserWindow | undefined
  requestPrompt: (window: BrowserWindow, prompt: Omit<UiPromptPayload, 'id'> & { id: string }, timeoutMs: number) => Promise<{ actionId: string | undefined; value?: string }>
  focusedWindow: () => BrowserWindow | undefined
  /** False when Settings or Site information block this kind for the site. */
  kindAllowed: (contents: WebContents, origin: string, kind: DeviceKind) => boolean
}

const CHOOSER_TIMEOUT_MS = 5 * 60 * 1000
/** Bluetooth devices appear while scanning; the list is shown after this. */
const BLUETOOTH_SCAN_MS = 3_000
const MAX_CHOICES = 64
const configured = new WeakSet<Session>()
const bluetoothInstalled = new Set<number>()

const KIND_TEXT: Record<DeviceKind, { noun: string; none: string }> = {
  usb: { noun: 'USB device', none: 'No compatible USB devices found.' },
  hid: { noun: 'HID device', none: 'No compatible devices found.' },
  serial: { noun: 'serial port', none: 'No compatible serial ports found.' },
  bluetooth: { noun: 'Bluetooth device', none: 'No compatible Bluetooth devices found nearby.' }
}

function hex4(value: unknown): string | undefined {
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : undefined
  return number === undefined || !Number.isFinite(number) ? undefined : number.toString(16).padStart(4, '0')
}

export function hidChoices(devices: readonly Electron.HIDDevice[]): DeviceChoice[] {
  // One HID device can expose several interfaces; Chrome lists the device once.
  const seen = new Set<string>()
  const choices: DeviceChoice[] = []
  for (const device of devices) {
    const key = `${device.vendorId}:${device.productId}:${device.serialNumber ?? ''}:${device.name}`
    if (seen.has(key)) continue
    seen.add(key)
    choices.push({ id: device.deviceId, label: device.name || 'Unknown device', detail: [hex4(device.vendorId), hex4(device.productId)].filter(Boolean).join(':') || undefined })
  }
  return choices.slice(0, MAX_CHOICES)
}

export function usbChoices(devices: readonly Electron.USBDevice[]): DeviceChoice[] {
  return devices.slice(0, MAX_CHOICES).map((device) => ({
    id: device.deviceId,
    label: device.productName || 'Unknown device',
    detail: [device.manufacturerName, [hex4(device.vendorId), hex4(device.productId)].filter(Boolean).join(':')].filter(Boolean).join(' · ') || undefined
  }))
}

export function serialChoices(ports: readonly Electron.SerialPort[]): DeviceChoice[] {
  return ports.slice(0, MAX_CHOICES).map((port) => ({
    id: port.portId,
    label: port.displayName || port.portName,
    detail: port.displayName && port.portName !== port.displayName ? port.portName : undefined
  }))
}

export function bluetoothChoices(devices: readonly Electron.BluetoothDevice[]): DeviceChoice[] {
  const byId = new Map<string, DeviceChoice>()
  for (const device of devices) {
    if (!device.deviceId) continue
    byId.set(device.deviceId, { id: device.deviceId, label: device.deviceName || 'Unknown or unsupported device', detail: device.deviceId })
  }
  return [...byId.values()].slice(0, MAX_CHOICES)
}

export function chooserPrompt(kind: DeviceKind, origin: string, choices: readonly DeviceChoice[]): Omit<UiPromptPayload, 'id' | 'sourceWebContentsId'> {
  let host = origin
  try {
    host = new URL(origin).host
  } catch {
    // Keep the origin text.
  }
  const text = KIND_TEXT[kind]
  return {
    tone: 'question',
    title: `${host} wants to connect to a ${text.noun}`,
    message: choices.length > 0 ? 'Choose one. The site can use only the device you choose.' : text.none,
    choices: choices.map((choice) => ({ id: `device:${choice.id}`, label: choice.label, ...(choice.detail ? { detail: choice.detail } : {}) })),
    choiceStyle: 'list',
    actions: [{ id: 'cancel', label: 'Cancel', tone: 'default' }]
  }
}

export function webAuthnAccountChoices(accounts: readonly Electron.WebAuthnAccount[]): DeviceChoice[] {
  const byId = new Map<string, DeviceChoice>()
  for (const account of accounts) {
    if (!account.credentialId || !/^[A-Za-z0-9_-]{1,1024}$/.test(account.credentialId)) continue
    const label = account.displayName?.trim() || account.name?.trim() || 'Unnamed account'
    const detail = account.name?.trim() && account.name.trim() !== label ? account.name.trim() : undefined
    byId.set(account.credentialId, { id: account.credentialId, label, ...(detail ? { detail } : {}) })
  }
  return [...byId.values()].slice(0, MAX_CHOICES)
}

export function webAuthnAccountPrompt(relyingPartyId: string, choices: readonly DeviceChoice[]): Omit<UiPromptPayload, 'id' | 'sourceWebContentsId'> {
  return {
    tone: 'question',
    title: `Sign in to ${relyingPartyId} with a passkey`,
    message: 'Choose the account to use.',
    choices: choices.map((choice) => ({ id: `account:${choice.id}`, label: choice.label, ...(choice.detail ? { detail: choice.detail } : {}) })),
    choiceStyle: 'list',
    actions: [{ id: 'cancel', label: 'Cancel', tone: 'default' }]
  }
}

function contentsForFrame(frame: WebFrameMain | null | undefined): WebContents | undefined {
  if (!frame) return undefined
  try {
    return allWebContents.fromFrame(frame) ?? undefined
  } catch {
    return undefined
  }
}

function frameOrigin(frame: WebFrameMain | null | undefined, contents: WebContents): string | undefined {
  try {
    return originFromPermissionUrl(frame?.origin && frame.origin !== 'null' ? frame.origin : contents.getURL())
  } catch {
    return undefined
  }
}

async function choose(
  dependencies: DeviceChooserDependencies,
  kind: DeviceKind,
  contents: WebContents | undefined,
  origin: string | undefined,
  choices: readonly DeviceChoice[]
): Promise<string | undefined> {
  if (!contents || contents.isDestroyed() || !origin) return undefined
  const window = dependencies.ownerWindow(contents)
  if (!window || window.isDestroyed() || !dependencies.kindAllowed(contents, origin, kind)) return undefined
  const result = await dependencies.requestPrompt(window, {
    id: randomUUID(),
    ...chooserPrompt(kind, origin, choices),
    sourceWebContentsId: contents.id
  }, CHOOSER_TIMEOUT_MS)
  if (contents.isDestroyed() || !result.actionId?.startsWith('device:')) return undefined
  const id = result.actionId.slice('device:'.length)
  // Only a device that was offered can be chosen.
  return choices.some((choice) => choice.id === id) ? id : undefined
}

export function installDeviceChoosers(target: Session, dependencies: DeviceChooserDependencies): void {
  if (configured.has(target)) return
  configured.add(target)

  target.on('select-hid-device', (event, details, callback) => {
    event.preventDefault()
    const contents = contentsForFrame(details.frame)
    void choose(dependencies, 'hid', contents, contents && frameOrigin(details.frame, contents), hidChoices(details.deviceList))
      .then((id) => (id ? callback(id) : callback()), () => callback())
  })
  target.on('select-usb-device', (event, details, callback) => {
    event.preventDefault()
    const contents = contentsForFrame(details.frame)
    void choose(dependencies, 'usb', contents, contents && frameOrigin(details.frame, contents), usbChoices(details.deviceList))
      .then((id) => (id ? callback(id) : callback()), () => callback())
  })
  target.on('select-serial-port', (event, portList, contents, callback) => {
    event.preventDefault()
    void choose(dependencies, 'serial', contents, frameOrigin(contents.mainFrame, contents), serialChoices(portList))
      .then((id) => callback(id ?? ''), () => callback(''))
  })

  // Several passkeys on one security key (or Touch ID): the person picks the
  // account to sign in with; Cancel gives the page NotAllowedError.
  target.on('select-webauthn-account', (event, details, callback) => {
    event.preventDefault()
    const contents = contentsForFrame(details.frame)
    const choices = webAuthnAccountChoices(details.accounts)
    const window = contents && !contents.isDestroyed() ? dependencies.ownerWindow(contents) : undefined
    if (!contents || !window || window.isDestroyed() || choices.length === 0) return callback()
    void dependencies.requestPrompt(window, {
      id: randomUUID(),
      ...webAuthnAccountPrompt(details.relyingPartyId, choices),
      sourceWebContentsId: contents.id
    }, CHOOSER_TIMEOUT_MS).then((result) => {
      const id = result.actionId?.startsWith('account:') ? result.actionId.slice('account:'.length) : undefined
      callback(id && choices.some((choice) => choice.id === id) ? id : undefined)
    }, () => callback())
  })

  // Bluetooth pairing (Windows and Linux): confirm, compare or enter a PIN.
  if (typeof target.setBluetoothPairingHandler === 'function' && process.platform !== 'darwin') {
    target.setBluetoothPairingHandler((details, callback) => {
      // Pairing follows a chooser the person just answered in the focused window.
      const window = dependencies.focusedWindow()
      if (!window || window.isDestroyed()) return callback({ confirmed: false })
      const providePin = details.pairingKind === 'providePin'
      void dependencies.requestPrompt(window, {
        id: randomUUID(),
        tone: 'question',
        title: 'Pair Bluetooth device?',
        message: details.pairingKind === 'confirmPin'
          ? `Confirm that ${details.pin ?? ''} is shown on the device.`
          : providePin ? 'Enter the PIN for the device.' : 'Allow this site to pair with the device?',
        ...(providePin ? { input: { defaultValue: '', maxLength: 16, label: 'PIN' } } : {}),
        actions: [{ id: 'pair', label: 'Pair', tone: 'primary' }, { id: 'cancel', label: 'Cancel', tone: 'default' }]
      }, CHOOSER_TIMEOUT_MS).then((result) => {
        if (result.actionId !== 'pair') return callback({ confirmed: false })
        callback(providePin ? { confirmed: true, pin: (result.value ?? '').slice(0, 16) } : { confirmed: true })
      }, () => callback({ confirmed: false }))
    })
  }
}

/** Web Bluetooth's chooser is a per-tab event that repeats while scanning. */
export function installBluetoothChooser(contents: WebContents, dependencies: DeviceChooserDependencies): void {
  if (bluetoothInstalled.has(contents.id)) return
  bluetoothInstalled.add(contents.id)
  const id = contents.id
  let pending: { callback: (deviceId: string) => void; devices: Electron.BluetoothDevice[]; timer?: NodeJS.Timeout } | undefined
  contents.on('select-bluetooth-device', (event, devices, callback) => {
    event.preventDefault()
    if (pending) {
      // Scanning reports more devices; the list is shown once.
      pending.devices = devices
      return
    }
    pending = { callback, devices }
    const request = pending
    request.timer = setTimeout(() => {
      const origin = frameOrigin(contents.mainFrame, contents)
      void choose(dependencies, 'bluetooth', contents, origin, bluetoothChoices(request.devices))
        .then((deviceId) => request.callback(deviceId ?? ''), () => request.callback(''))
        .finally(() => { if (pending === request) pending = undefined })
    }, BLUETOOTH_SCAN_MS)
  })
  contents.once('destroyed', () => {
    if (pending?.timer) clearTimeout(pending.timer)
    pending = undefined
    bluetoothInstalled.delete(id)
  })
}
