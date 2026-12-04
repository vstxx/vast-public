export const AGENT_PROTOCOL_VERSION = 1
export const AGENT_MAX_REQUEST = 128 * 1024
export const AGENT_MAX_RESPONSE = 8 * 1024 * 1024

export type AgentScope = 'public' | 'observe' | 'interact' | 'browser'
type Field = {
  type: 'string' | 'number' | 'boolean' | 'array'
  description: string
  optional?: true
  enum?: readonly string[]
  maxLength?: number
  minimum?: number
  maximum?: number
  maxItems?: number
  items?: { type: 'string' | 'object' }
}

function command(scope: AgentScope, description: string, fields: Record<string, Field> = {}) {
  const properties = Object.fromEntries(Object.entries(fields).map(([key, { optional: _optional, ...field }]) => [key, field]))
  const required = Object.keys(fields).filter((key) => !fields[key].optional)
  return { scope, description, input: { type: 'object', additionalProperties: false, properties, required } } as const
}

const str = (description: string, maxLength = 128): Field => ({ type: 'string', description, maxLength })
const num = (description: string, minimum: number, maximum: number): Field => ({ type: 'number', description, minimum, maximum })
const flag = (description: string): Field => ({ type: 'boolean', description, optional: true })
const choice = (description: string, ...values: string[]): Field => ({ type: 'string', description, enum: values })
const optional = (field: Field): Field => ({ ...field, optional: true })
const tab = str('Tab ID reported by tab.list')
const ref = str('Element reference from the current document snapshot')
const url = str('HTTP or HTTPS URL in the approved origins', 8192)
const query = optional(str('Search text', 256))
const limit = optional(num('Maximum entries, defaults to 30', 1, 200))
const actions: Field = { type: 'array', description: 'Ordered objects containing command and args', maxItems: 24, items: { type: 'object' } }
const timeout = optional(num('Maximum wait in milliseconds, defaults to 10000', 1, 30_000))

export const AGENT_COMMANDS = {
  doctor: command('public', 'Discover Vast and the supported protocol and commands'),
  'session.start': command('public', 'Request a temporary grant from a person in Vast', {
    origins: optional({ type: 'array', description: 'Exact HTTP(S) origins for existing and isolated sessions', maxItems: 8, items: { type: 'string' } }),
    mode: optional(choice('Browser-wide access (default), the active signed-in tab, or a new ephemeral workspace', 'browser', 'existing', 'isolated')),
    access: optional(choice('Request observation or observation and interaction. Browser-wide sessions default to interaction.', 'observe', 'interact')),
    browser: flag('Also request access to native bookmark, history, download, Automation and appearance commands'),
    background: flag('Keep tabs controlled by this session awake while hidden. Browser-wide sessions default to true.'),
    label: optional(str('Task label displayed to the person approving the session', 64))
  }),
  'session.status': command('observe', 'Show granted origins, permissions, tab IDs and expiry'),
  'session.share': command('observe', 'Ask to add the focused signed-in web tab to the session'),
  'session.stop': command('observe', 'Revoke the current session'),
  events: command('observe', 'Stream session events as newline-delimited JSON'),
  batch: command('observe', 'Execute ordered commands and stop on the first failure', { actions }),
  'job.start': command('observe', 'Start a browser task that continues after this command exits', { actions }),
  'job.get': command('observe', 'Get a task status and its results', { job: str('Job ID') }),
  'job.cancel': command('observe', 'Cancel the remaining steps of a job', { job: str('Job ID') }),
  'window.list': command('observe', 'List windows available to the session'),
  'window.focus': command('interact', 'Focus a window containing a session tab', { window: num('Vast window ID', 1, 2 ** 31 - 1) }),
  'window.state': command('interact', 'Minimize, maximize or restore an authorized window', {
    window: num('Vast window ID', 1, 2 ** 31 - 1), state: choice('Requested state', 'minimized', 'maximized', 'restored')
  }),
  'window.open': command('interact', 'Open a Vast window with a session-owned tab', { url }),
  'window.close': command('interact', 'Close an authorized Vast window', { window: num('Vast window ID', 1, 2 ** 31 - 1) }),
  'workspace.list': command('observe', 'List workspaces available to the session'),
  'workspace.create': command('interact', 'Create an ephemeral workspace with a session-owned tab', { name: str('Workspace name', 64), url }),
  'workspace.switch': command('interact', 'Switch to an authorized workspace', { workspace: str('Workspace ID'), window: optional(num('Vast window ID', 1, 2 ** 31 - 1)) }),
  'workspace.rename': command('interact', 'Rename an authorized workspace', { workspace: str('Workspace ID'), name: str('Workspace name', 64), window: optional(num('Vast window ID', 1, 2 ** 31 - 1)) }),
  'workspace.close': command('interact', 'Close a session-created workspace after confirmation', { workspace: str('Workspace ID') }),
  'tab.list': command('observe', 'List web tabs available to the session'),
  'tab.open': command('interact', 'Open a tab in an authorized workspace', { url, workspace: optional(str('Workspace ID')), window: optional(num('Vast window ID', 1, 2 ** 31 - 1)), activate: flag('Activate the tab') }),
  'tab.focus': command('interact', 'Activate an authorized tab', { tab }),
  'tab.close': command('interact', 'Close an authorized tab', { tab }),
  'tab.move': command('interact', 'Reorder two authorized tabs in the same workspace', { tab, target: str('Tab ID to move relative to'), placement: choice('Position relative to target', 'before', 'after') }),
  'tab.navigate': command('interact', 'Navigate an authorized tab', { tab, url }),
  'tab.back': command('interact', 'Go back one entry if its origin is authorized', { tab }),
  'tab.forward': command('interact', 'Go forward one entry if its origin is authorized', { tab }),
  'tab.reload': command('interact', 'Reload the authorized page', { tab }),
  'tab.stop': command('interact', 'Stop a navigation in an authorized tab', { tab }),
  'page.frames': command('observe', 'List frames with authorized origins', { tab }),
  'page.snapshot': command('observe', 'Observe semantic elements and text or get changes since a previous snapshot', {
    tab, since: optional(str('Previous snapshot revision')), limit: optional(num('Maximum entries, defaults to 180', 1, 500))
  }),
  'page.ax': command('observe', 'Read Chromium accessibility nodes in the selected authorized frame', { tab, frame: optional(str('Frame ID from page.frames')), limit }),
  'page.dom': command('observe', 'Inspect element attributes and rendered text with a CSS selector', { tab, selector: str('CSS selector, including open shadow roots', 1024), frame: optional(str('Frame ID')), limit }),
  'page.extract': command('observe', 'Extract text, links, or table rows from rendered content', { tab, kind: choice('Result format', 'text', 'links', 'tables'), selector: optional(str('CSS selector', 1024)), frame: optional(str('Frame ID')), limit }),
  'page.screenshot': command('observe', 'Capture a PNG of the authorized tab viewport', { tab }),
  'page.wait': command('observe', 'Wait for a selector to be visible or hidden using DOM events', {
    tab, selector: str('CSS selector', 1024), frame: optional(str('Frame ID')), state: optional(choice('Expected state, defaults to visible', 'visible', 'hidden')), timeout
  }),
  'page.click': command('interact', 'Click an actionable element', { tab, ref }),
  'page.fill': command('interact', 'Replace the text in an editable element', { tab, ref, text: str('Replacement text', 16_384) }),
  'page.type': command('interact', 'Insert text into an editable element', { tab, ref, text: str('Text to insert', 16_384) }),
  'page.select': command('interact', 'Select options by value', { tab, ref, values: { type: 'array', description: 'Option values', maxItems: 32, items: { type: 'string' } } }),
  'page.selection': command('observe', 'Read selected text from the chosen authorized frame', { tab, frame: optional(str('Frame ID')) }),
  'page.select-text': command('interact', 'Select the text of an element or editable field', { tab, ref }),
  'page.hover': command('interact', 'Move the pointer over an element', { tab, ref }),
  'page.drag': command('interact', 'Drag between two elements in the same frame', { tab, ref, target: str('Destination element reference') }),
  'page.scroll': command('interact', 'Scroll the selected document or an element', { tab, ref: optional(ref), frame: optional(str('Frame ID')), x: optional(num('Horizontal pixels', -100_000, 100_000)), y: num('Vertical pixels', -100_000, 100_000) }),
  'page.key': command('interact', 'Press a key in a scoped page element', { tab, ref, key: str('DOM key name or single character', 30) }),
  'page.upload': command('interact', 'Ask the person in Vast to choose local files for a file input', { tab, ref }),
  'page.download': command('interact', 'Download from an authorized URL', { tab, url }),
  'page.evaluate': command('interact', 'Run a JavaScript expression in an authorized frame', { tab, expression: str('JavaScript expression', 2048), frame: optional(str('Frame ID')) }),
  'bookmark.list': command('browser', 'Search bookmarks in the approved origins', { query, limit }),
  'bookmark.add': command('browser', 'Add an approved URL to Vast bookmarks', { url, title: str('Bookmark title', 512) }),
  'bookmark.remove': command('browser', 'Remove a bookmark in an approved origin', { id: str('Bookmark ID') }),
  'history.list': command('browser', 'Search browsing history in the approved origins', { query, limit }),
  'download.list': command('browser', 'List managed downloads from the approved origins', { limit }),
  'download.update': command('browser', 'Pause, resume or cancel a managed download from an approved origin', { id: str('Download ID'), action: choice('Transfer action', 'pause', 'resume', 'cancel') }),
  'automation.list': command('browser', 'List enabled Vast Automations by name'),
  'automation.run': command('browser', 'Run a compatible Vast Automation on an authorized tab', { id: str('Automation ID'), tab }),
  'settings.get': command('browser', 'Read agent-accessible appearance settings'),
  'settings.update': command('browser', 'Update agent-accessible appearance settings', {
    theme: optional(choice('Vast color theme', 'system', 'dark', 'dim', 'light')),
    animations: flag('Enable or disable Vast animations'),
    bookmarksBarVisible: flag('Show or hide the bookmarks bar')
  }),
  'audit.list': command('observe', 'Read operation names and outcomes for this session', { limit })
} as const

export type AgentCommand = keyof typeof AGENT_COMMANDS
export type AgentValue = string | number | boolean | unknown[]
export type AgentArgs = Record<string, AgentValue>
export interface AgentRequest {
  version: 1
  command: AgentCommand
  args: AgentArgs
  token?: string
}
export interface AgentTab {
  id: string
  workspace: string
  window: number
  url: string
  title: string
  guest?: number
}
export interface AgentWorkspace {
  id: string
  name: string
  temporary: boolean
  active: boolean
}
export interface AgentUiRequest {
  id: string
  operation: string
  args: Record<string, unknown>
}
export interface AgentUiSession {
  id: string
  label: string
  paused: boolean
  tabs: string[]
  background: boolean
}

export class AgentError extends Error {
  readonly code: string
  readonly hint?: string

  constructor(code: string, message: string, hint?: string) {
    super(message)
    this.code = code
    this.hint = hint
  }
}

function record(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
}

export function parseAgentRequest(value: unknown): AgentRequest {
  if (!record(value) || value.version !== AGENT_PROTOCOL_VERSION) {
    throw new AgentError('PROTOCOL_VERSION', 'Expected Vast Agent protocol 1.', 'Update Vast and vast-agent together.')
  }
  if (typeof value.command !== 'string' || !Object.hasOwn(AGENT_COMMANDS, value.command)) {
    throw new AgentError('UNKNOWN_COMMAND', 'Unknown agent command.', 'Run vast-agent schema to list available commands.')
  }
  const commandName = value.command as AgentCommand
  const args = value.args ?? {}
  const token = value.token
  if (!record(args) || (token !== undefined && (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)))) {
    throw new AgentError('INVALID_ARGUMENT', 'Invalid arguments or session token.')
  }
  const schema = AGENT_COMMANDS[commandName].input
  for (const key of schema.required) {
    if (!Object.hasOwn(args, key)) throw new AgentError('INVALID_ARGUMENT', `Missing argument "${key}".`)
  }
  for (const [key, item] of Object.entries(args)) {
    const field = Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined
    const valid = field?.type === 'string' ? typeof item === 'string' && item.length <= (field.maxLength ?? 256) && (!field.enum || field.enum.includes(item))
      : field?.type === 'number' ? typeof item === 'number' && Number.isSafeInteger(item) && item >= field.minimum! && item <= field.maximum!
      : field?.type === 'boolean' ? typeof item === 'boolean'
      : field?.type === 'array' && Array.isArray(item) && item.length <= field.maxItems! &&
        item.every((entry) => field.items?.type === 'object' ? record(entry) : typeof entry === 'string' && entry.length <= 2048)
    if (!valid) throw new AgentError('INVALID_ARGUMENT', `Invalid argument "${key}".`, `Run vast-agent schema ${commandName}.`)
  }
  if (commandName === 'session.start') {
    const mode = typeof args.mode === 'string' ? args.mode : args.origins === undefined ? 'browser' : 'existing'
    if (mode === 'browser' && args.origins !== undefined) {
      throw new AgentError('INVALID_ARGUMENT', 'Choose existing or isolated mode to request specific origins.')
    }
    if (mode !== 'browser' && (!Array.isArray(args.origins) || !args.origins.length || args.access === undefined)) {
      throw new AgentError('INVALID_ARGUMENT', 'Scoped sessions require origins and an access level.')
    }
    return { version: 1, command: commandName, args: { ...args, mode } as AgentArgs, ...(token ? { token } : {}) }
  }
  return { version: 1, command: commandName, args: args as AgentArgs, ...(token ? { token } : {}) }
}

export function webOrigin(input: string): string {
  try {
    const url = new URL(input)
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url.origin
  } catch {
    // Keep malformed input out of the error and activity log.
  }
  throw new AgentError('INVALID_URL', 'Use an HTTP or HTTPS URL without embedded credentials.')
}
