import { screen, type BrowserWindow } from 'electron/main'

declare const __VAST_INCLUDE_INTERNAL_TEST_HARNESS__: boolean

/**
 * Automated tests can run Vast without putting windows in front of the
 * person using the computer: the window opens off-screen, is never activated
 * and stays out of the taskbar. Only test builds (internal harness included)
 * with an isolated test profile honour this.
 */
export function testWindowsInBackground(): boolean {
  return __VAST_INCLUDE_INTERNAL_TEST_HARNESS__ &&
    Boolean(process.env.VAST_TEST_USER_DATA_DIR) &&
    process.env.VAST_TEST_WINDOW_MODE === 'background'
}

/** A position left of every display, so the window is never visible. */
export function offscreenWindowOrigin(width: number): { x: number; y: number } {
  const displays = screen.getAllDisplays()
  const left = Math.min(...displays.map((display) => display.bounds.x))
  const top = Math.min(...displays.map((display) => display.bounds.y))
  return { x: left - width - 400, y: top }
}

/** Keeps every later show()/focus() of a test window inactive and off-screen. */
export function keepTestWindowInBackground(window: BrowserWindow): void {
  window.show = () => window.showInactive()
  window.focus = () => undefined
}
