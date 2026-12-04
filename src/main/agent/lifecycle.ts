import { app, type BrowserWindow } from 'electron/main'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import type { BrowserSettings } from '../../shared/types'
import type { IpcHandle, SenderWindowFor } from '../ipc/registration'
import { requestRendererPrompt, showRendererNotification } from '../ui-bridge'
import { windowRegistry } from '../windows/WindowRegistry'
import type { AgentRuntime } from './runtime'

function registerWindowsShellCommand(): void {
  if (process.platform !== 'win32' || !app.isPackaged ||
    !existsSync(join(dirname(app.getPath('exe')), 'Uninstall Vast.exe'))) return
  const directory = join(process.resourcesPath, 'vast-agent')
  if (process.env.PATH?.split(delimiter).some((entry) => entry.replace(/^"|"$/g, '').toLowerCase() === directory.toLowerCase())) return
  // Use the browser user's identity, including after an elevated, shared install.
  execFile(join(directory, 'vast-agent.exe'), ['--register-shell'], { windowsHide: true, timeout: 5000 }, () => undefined)
}

export function createAgentLifecycle(settings: () => BrowserSettings, openWindow: () => BrowserWindow) {
  let runtime: AgentRuntime | undefined
  let enabled = false
  let generation = 0
  let activationPending = false
  let starting: Promise<boolean> | undefined

  const setRuntime = (next: boolean): Promise<boolean> => {
    if (enabled === next) return starting ?? Promise.resolve(enabled)
    enabled = next
    const current = ++generation
    runtime?.stop()
    runtime = undefined
    if (!next) {
      windowRegistry.broadcast('vast:agent:enabled', false)
      starting = undefined
      return Promise.resolve(false)
    }
    starting = import('./runtime').then(async ({ AgentRuntime }) => {
      if (current !== generation) return false
      const instance = new AgentRuntime({ settings, openWindow })
      runtime = instance
      await instance.start()
      if (current !== generation) return false
      registerWindowsShellCommand()
      windowRegistry.broadcast('vast:agent:enabled', true)
      return true
    }).catch(() => {
      if (current === generation) {
        void setRuntime(false)
        showRendererNotification(undefined, {
          title: 'Agentic Use could not start', message: 'Try turning it on again in Vast Labs.', tone: 'error'
        })
      }
      return false
    })
    return starting
  }

  return {
    initialize: () => { void setRuntime(settings().labs.agenticUse === true) },
    shutdown: () => { void setRuntime(false) },
    register(handle: IpcHandle, senderWindow: SenderWindowFor): void {
      handle('vast:agent:set-enabled', async (event, requested: unknown) => {
        if (requested === false) {
          void setRuntime(false)
          return true
        }
        if (requested !== true || activationPending) return false
        activationPending = true
        try {
          const action = await requestRendererPrompt(senderWindow(event), {
            tone: 'warning',
            title: 'Enable Agentic Use?',
            message: 'Authorized AI agents can read and interact with websites in Vast, including signed-in pages and potentially sensitive information. An agent may send what it reads to its provider.',
            detail: 'Run vast-agent session.start in a local shell to request one approval for browser-wide access. You can pause or stop the session from any Vast window.',
            actions: [{ id: 'enable', label: 'Enable Agentic Use', tone: 'primary' }, { id: 'cancel', label: 'Cancel' }]
          })
          if (action !== 'enable') return false
          return await setRuntime(true)
        } finally {
          activationPending = false
        }
      })
      handle('vast:agent:status', (event) => runtime?.status(senderWindow(event)) ?? [])
      handle('vast:agent:ready', (event) => runtime?.markUiReady(senderWindow(event)))
      handle('vast:agent:tabs-closed', (event, tabs: unknown) => runtime?.tabsClosed(senderWindow(event), tabs))
      handle('vast:agent:reply', (event, id: string, value: unknown, error?: string) => runtime?.reply(event.sender, id, value, error))
      handle('vast:agent:intervene', (event, id: string, action: unknown) => runtime?.intervene(senderWindow(event), id, action))
    }
  }
}
