import { ipcRenderer } from 'electron/renderer'
import type { CredentialEvidenceKind } from '../shared/passwords/credential-capture-state'
import type { PasswordFieldFocus, PasswordFieldRole } from '../shared/passwords/types'
import {
  autofillPasswordInput,
  autofillUsernameInput,
  credentialFieldFacts,
  credentialScopeFor,
  hasCredentialFields,
  parseCredentialScope,
  visibleCredentialInput,
  type CredentialInteractionState
} from './credential-form-parser'
import { classifyCredentialField } from '../shared/passwords/credential-form-model'

// The page side of Vast's password manager. It never sees saved accounts:
// it reports which login field has focus (and where it is on screen), the
// browser chrome draws the account list, and only the account the person
// picks is sent back to fill. Submitted logins and the evidence that they
// worked are reported so Vast can offer to save them.

const ATTEMPT_TTL_MS = 30_000
const EVIDENCE_CHECKS_MS = [300, 900, 1_800, 3_500, 6_000, 10_000]

let interactions: CredentialInteractionState = { edited: new WeakSet(), order: new WeakMap() }
let interactionSequence = 0
const fieldTokens = new WeakMap<HTMLInputElement, string>()
const fieldsByToken = new Map<string, WeakRef<HTMLInputElement>>()
const generatedInputs = new WeakSet<HTMLInputElement>()
let focusedField: HTMLInputElement | undefined
let popupOpen = false
let popupHighlighted = false
let typedTimer: number | undefined

function randomToken(): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('')
}

function tokenFor(input: HTMLInputElement): string {
  let token = fieldTokens.get(input)
  if (!token) {
    token = randomToken()
    fieldTokens.set(input, token)
    fieldsByToken.set(token, new WeakRef(input))
  }
  return token
}

function inputForToken(token: unknown): HTMLInputElement | undefined {
  if (typeof token !== 'string') return undefined
  const input = fieldsByToken.get(token)?.deref()
  return input?.isConnected ? input : undefined
}

function fieldRole(input: HTMLInputElement): PasswordFieldRole | undefined {
  const scope = credentialScopeFor(input)
  const inputs = [...scope.querySelectorAll<HTMLInputElement>('input')]
  const role = classifyCredentialField(credentialFieldFacts(input, Math.max(0, inputs.indexOf(input)), interactions)).role
  if (role === 'new-password') return 'new-password'
  if (role === 'password' || role === 'current-password') {
    // Two empty or matching generic password fields without a current one: a sign-up form.
    const parsed = parseCredentialScope(scope, interactions)
    const passwords = parsed.fields.filter((field) => ['password', 'new-password', 'current-password'].includes(field.role) && field.field.visible)
    if (role === 'password' && passwords.length >= 2 && !passwords.some((field) => field.role === 'current-password')) return 'new-password'
    return 'password'
  }
  if (role === 'username') {
    // Only a username next to (or before) a password field, or a username-first page.
    return 'username'
  }
  return undefined
}

function viewportRect(input: HTMLInputElement): PasswordFieldFocus['rect'] {
  const rect = input.getBoundingClientRect()
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
}

function reportField(input: HTMLInputElement): void {
  if (!/^https?:$/.test(location.protocol) || !visibleCredentialInput(input)) return
  const role = fieldRole(input)
  if (!role) return
  focusedField = input
  const report: PasswordFieldFocus = {
    fieldToken: tokenFor(input),
    role,
    rect: viewportRect(input),
    typed: role === 'username' ? input.value.slice(0, 256) : '',
    maxLength: input.maxLength > 0 ? input.maxLength : undefined,
    minLength: input.minLength > 0 ? input.minLength : undefined
  }
  ipcRenderer.send('vast:passwords:field', report)
}

function hidePopup(): void {
  if (!focusedField && !popupOpen) return
  focusedField = undefined
  ipcRenderer.send('vast:passwords:field-blur')
}

function setInputValue(input: HTMLInputElement, value: string): void {
  input.focus({ preventScroll: true })
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  if (setter) setter.call(input, value)
  else input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
  interactions.edited.add(input)
  interactions.order.set(input, ++interactionSequence)
}

function fill(message: unknown): void {
  if (!message || typeof message !== 'object') return
  const { fieldToken, username, password, generated } = message as { fieldToken?: unknown; username?: unknown; password?: unknown; generated?: unknown }
  const anchor = inputForToken(fieldToken)
  if (!anchor || typeof password !== 'string') return
  const scope = credentialScopeFor(anchor)
  if (generated === true) {
    // A generated password goes into the new-password field and its confirmation.
    const targets = [...scope.querySelectorAll<HTMLInputElement>('input')]
      .filter((input) => visibleCredentialInput(input) && input.type.toLowerCase() === 'password')
      .filter((input, index) => {
        const role = classifyCredentialField(credentialFieldFacts(input, index, interactions)).role
        return role === 'new-password' || role === 'password'
      })
      .filter((input) => !/current/i.test(input.autocomplete))
    for (const input of targets.length > 0 ? targets : [anchor]) {
      setInputValue(input, password)
      generatedInputs.add(input)
    }
    anchor.focus({ preventScroll: true })
    return
  }
  const passwordInput = anchor.type.toLowerCase() === 'password' ? anchor : autofillPasswordInput(scope)
  const usernameInput = autofillUsernameInput(scope, passwordInput) ?? (anchor.type.toLowerCase() !== 'password' ? anchor : undefined)
  if (usernameInput && typeof username === 'string') setInputValue(usernameInput, username)
  if (passwordInput) setInputValue(passwordInput, password)
  ;(passwordInput ?? usernameInput ?? anchor).focus({ preventScroll: true })
}

// --- Submission capture -----------------------------------------------------

interface Attempt {
  id: string
  scope: ParentNode
  startedAt: number
  timers: number[]
  sent: Set<CredentialEvidenceKind>
  knownErrorRegions: WeakSet<Element>
}

const attempts = new Map<string, Attempt>()

function sendEvidence(attempt: Attempt, kind: CredentialEvidenceKind): void {
  if (attempt.sent.has(kind)) return
  attempt.sent.add(kind)
  ipcRenderer.send('vast:passwords:evidence', { attemptId: attempt.id, kind })
}

function scopeHasError(attempt: Attempt): boolean {
  const scope = attempt.scope
  const invalid = [...scope.querySelectorAll<HTMLInputElement>('input[aria-invalid="true"]')].some((input) => interactions.edited.has(input))
  if (invalid) return true
  return [...scope.querySelectorAll('[role="alert"], [aria-live="assertive"]')]
    .some((region) => !attempt.knownErrorRegions.has(region) && (region.textContent ?? '').trim().length > 0)
}

function evaluate(attempt: Attempt): void {
  if (!attempts.has(attempt.id)) return
  const elapsed = Date.now() - attempt.startedAt
  if (elapsed > ATTEMPT_TTL_MS) {
    finish(attempt)
    return
  }
  if (scopeHasError(attempt)) {
    sendEvidence(attempt, 'validation-error')
    return
  }
  const connected = attempt.scope === document || (attempt.scope instanceof Node && attempt.scope.isConnected)
  const current = connected ? parseCredentialScope(attempt.scope, interactions) : undefined
  const visiblePasswords = current?.fields.filter((field) => ['password', 'current-password', 'new-password'].includes(field.role) && field.field.visible) ?? []
  const visibleLogin = current?.fields.filter((field) => ['username', 'password', 'current-password', 'new-password'].includes(field.role) && field.field.visible) ?? []
  if (!connected || (elapsed >= 1_800 && visibleLogin.length === 0)) sendEvidence(attempt, 'form-disappeared')
  if (visiblePasswords.length === 0) sendEvidence(attempt, 'password-fields-disappeared')
  if (elapsed >= 1_800 && visiblePasswords.length > 0) sendEvidence(attempt, 'form-still-visible')
  const active = document.activeElement
  if (elapsed >= 800 && active instanceof HTMLInputElement && active.type.toLowerCase() === 'password' && !active.value) sendEvidence(attempt, 'password-refocused')
}

function finish(attempt: Attempt): void {
  for (const timer of attempt.timers) window.clearTimeout(timer)
  attempts.delete(attempt.id)
}

function submit(target: Element | null): void {
  if (!/^https?:$/.test(location.protocol)) return
  const scope = credentialScopeFor(target)
  const parsed = parseCredentialScope(scope, interactions)
  if (parsed.kind === 'username-first' && parsed.valid && parsed.username) {
    ipcRenderer.send('vast:passwords:username', { username: parsed.username.field.value.slice(0, 1_024) })
    return
  }
  if (!parsed.valid || parsed.kind === 'none' || parsed.kind === 'username-first') return
  const password = parsed.kind === 'login' ? parsed.password?.field.value : parsed.newPassword?.field.value
  if (!password) return
  for (const existing of attempts.values()) if (existing.scope === scope) finish(existing)
  const passwordInput = (parsed.kind === 'login' ? parsed.password : parsed.newPassword)?.field.id
  const generated = [...scope.querySelectorAll<HTMLInputElement>('input')].some((input) => generatedInputs.has(input) && input.value === password)
  const attempt: Attempt = { id: randomToken(), scope, startedAt: Date.now(), timers: [], sent: new Set(), knownErrorRegions: new WeakSet() }
  for (const region of scope.querySelectorAll('[role="alert"], [aria-live="assertive"]')) attempt.knownErrorRegions.add(region)
  attempts.set(attempt.id, attempt)
  ipcRenderer.send('vast:passwords:submitted', {
    attemptId: attempt.id,
    kind: parsed.kind,
    username: parsed.username?.field.value.slice(0, 1_024) ?? '',
    password,
    currentPassword: parsed.kind === 'change-password' ? parsed.currentPassword?.field.value : undefined,
    generated,
    fieldId: passwordInput
  })
  attempt.timers = EVIDENCE_CHECKS_MS.map((delay) => window.setTimeout(() => evaluate(attempt), delay))
  attempt.timers.push(window.setTimeout(() => finish(attempt), ATTEMPT_TTL_MS))
}

function isSubmitControl(target: Element): boolean {
  const control = target.closest('button, input[type="submit"], input[type="image"], input[type="button"], [role="button"]')
  if (!control) return false
  // A real submit button (or a type-less button inside a form) submits.
  if (control instanceof HTMLButtonElement && control.type === 'submit' && control.form !== null) return true
  if (control instanceof HTMLInputElement && (control.type === 'submit' || control.type === 'image')) return true
  // Form-less apps use plain buttons: judge them by what they say.
  const label = `${control.textContent ?? ''} ${control.getAttribute('aria-label') ?? ''} ${control instanceof HTMLInputElement ? control.value : ''}`.toLowerCase()
  return /log\s*in|sign\s*in|sign\s*up|register|continue|next|submit|create|save|zaloguj|dalej|kontynuuj|zarejestruj/.test(label)
}

// --- Page state ------------------------------------------------------------

let pageStateTimer: number | undefined
let lastPageState = ''

function reportPageState(): void {
  if (!/^https?:$/.test(location.protocol)) return
  const state = hasCredentialFields(document)
  const visibleLogin = [...document.querySelectorAll<HTMLInputElement>('input')].some((input, index) => {
    if (!visibleCredentialInput(input)) return false
    const role = classifyCredentialField(credentialFieldFacts(input, index)).role
    return role === 'password' || role === 'current-password'
  })
  const next = { hasLoginForm: state.login && visibleLogin, hasPasswordField: state.password }
  const key = `${next.hasLoginForm}:${next.hasPasswordField}`
  if (key === lastPageState) return
  lastPageState = key
  ipcRenderer.send('vast:passwords:page', next)
}

function schedulePageState(): void {
  if (pageStateTimer !== undefined) window.clearTimeout(pageStateTimer)
  pageStateTimer = window.setTimeout(() => {
    pageStateTimer = undefined
    reportPageState()
  }, 500)
}

// --- Wiring -----------------------------------------------------------------

export function installPasswordForms(): void {
  if (!/^https?:$/.test(location.protocol)) return

  document.addEventListener('input', (event) => {
    if (!(event.target instanceof HTMLInputElement) || !event.isTrusted) return
    interactions.edited.add(event.target)
    interactions.order.set(event.target, ++interactionSequence)
    generatedInputs.delete(event.target)
    if (event.target === focusedField) {
      if (typedTimer !== undefined) window.clearTimeout(typedTimer)
      const target = event.target
      typedTimer = window.setTimeout(() => reportField(target), 60)
    }
  }, true)

  document.addEventListener('focusin', (event) => {
    if (event.target instanceof HTMLInputElement) reportField(event.target)
  }, true)
  document.addEventListener('mousedown', (event) => {
    // Clicking a field that already has focus shows the list again.
    if (event.target instanceof HTMLInputElement && event.target === document.activeElement && event.isTrusted) reportField(event.target)
  }, true)
  document.addEventListener('focusout', (event) => {
    if (event.target === focusedField) hidePopup()
  }, true)
  window.addEventListener('scroll', () => { if (popupOpen) hidePopup() }, { capture: true, passive: true })
  window.addEventListener('resize', () => { if (popupOpen) hidePopup() }, { passive: true })

  document.addEventListener('keydown', (event) => {
    if (!event.isTrusted) return
    const target = event.target
    if (popupOpen && target === focusedField) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Escape' || (event.key === 'Enter' && popupHighlighted)) {
        event.preventDefault()
        event.stopImmediatePropagation()
        ipcRenderer.send('vast:passwords:popup-key', event.key)
        if (event.key === 'Escape') hidePopup()
        return
      }
      if (event.key === 'Tab') hidePopup()
    }
    if (event.key === 'Enter' && target instanceof HTMLInputElement) submit(target)
  }, true)
  document.addEventListener('submit', (event) => {
    if (event.isTrusted && event.target instanceof Element) submit(event.target)
  }, true)
  document.addEventListener('click', (event) => {
    if (event.isTrusted && event.target instanceof Element && isSubmitControl(event.target)) submit(event.target)
  }, true)

  ipcRenderer.on('vast:passwords:fill', (_event, message: unknown) => fill(message))
  ipcRenderer.on('vast:passwords:popup', (_event, state: unknown) => {
    const value = state as { open?: unknown; highlighted?: unknown } | undefined
    popupOpen = value?.open === true
    popupHighlighted = value?.highlighted === true
  })

  const observer = new MutationObserver(() => schedulePageState())
  const start = (): void => {
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['type', 'style', 'class', 'hidden'] })
    schedulePageState()
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true })
  else start()
  window.addEventListener('pagehide', () => {
    for (const attempt of [...attempts.values()]) finish(attempt)
  })
}
