import type { SitePermissionKind } from './types'

const LABELS: Record<SitePermissionKind, string> = {
  camera: 'Camera',
  microphone: 'Microphone',
  media: 'Camera and microphone',
  geolocation: 'Location',
  notifications: 'Notifications',
  clipboard: 'Clipboard',
  fullscreen: 'Fullscreen',
  'pointer-lock': 'Mouse pointer lock',
  'keyboard-lock': 'Keyboard lock',
  'window-management': 'Window management',
  'local-network': 'Local network',
  'loopback-network': 'Apps on this device',
  'screen-wake-lock': 'Keep screen on',
  'storage-access': 'Third-party sign-in and cookies',
  'speaker-selection': 'Speakers',
  'file-editing': 'File editing',
  usb: 'USB devices',
  hid: 'HID devices',
  serial: 'Serial ports',
  bluetooth: 'Bluetooth devices'
}

/** A readable name for a site permission, for Site information and Settings. */
export function sitePermissionLabel(kind: string): string {
  return (LABELS as Record<string, string>)[kind] ?? kind
}
