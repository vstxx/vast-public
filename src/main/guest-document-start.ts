import type { DocumentSpoofingConfig } from '../shared/spoofing'
import type { GuestDocumentStartResponse } from '../shared/guest-document-start'

const MAX_REQUESTED_URL_LENGTH = 32_768

export interface GuestDocumentStartDependencies<Contents, Frame> {
  /** True when the guest is hosted by a live Vast browser window. */
  trustedHost: (contents: Contents) => boolean
  spoofingConfig: (contents: Contents, url: string) => DocumentSpoofingConfig | null
  privacyScript: (contents: Contents, url: string) => string
  /** The permission state the page should read for each name Vast decides. */
  permissionStates: (contents: Contents, url: string) => Record<string, 'granted' | 'denied' | 'prompt'>
  documentRulesAllowed: (contents: Contents, url: string) => boolean
  /** Consumes the rules staged for this navigation; checks frame and URL itself. */
  takeDocumentRules: (contents: Contents, url: string, frame: Frame) => string[]
}

/**
 * Builds the single synchronous document-start reply for the guest preload.
 * It performs exactly what the three former channels did, in the same order
 * (spoofing, privacy, extension document rules) and with the same checks, so
 * merging them only removes two blocking round trips per document. A failure
 * in one part yields that part's empty value and never blocks navigation.
 */
export function guestDocumentStartResponse<Contents, Frame>(
  contents: Contents,
  frame: Frame,
  request: unknown,
  dependencies: GuestDocumentStartDependencies<Contents, Frame>
): GuestDocumentStartResponse {
  const response: GuestDocumentStartResponse = { spoofing: null, privacyScript: '', permissionStates: {}, documentRules: [] }
  if (!request || typeof request !== 'object') return response
  const { url, documentRules } = request as { url?: unknown; documentRules?: unknown }
  if (typeof url !== 'string') return response

  let trusted = false
  try {
    trusted = url.length <= MAX_REQUESTED_URL_LENGTH && dependencies.trustedHost(contents)
  } catch { /* An unreadable host is untrusted. */ }
  if (trusted) {
    try {
      response.spoofing = dependencies.spoofingConfig(contents, url)
    } catch { /* Network headers stay coherent without the JS surface. */ }
    try {
      const script = dependencies.privacyScript(contents, url)
      response.privacyScript = typeof script === 'string' ? script : ''
    } catch { /* Fall back to no document script. */ }
    try {
      const states = dependencies.permissionStates(contents, url)
      const valid = new Set(['granted', 'denied', 'prompt'])
      if (states && typeof states === 'object') {
        for (const [name, state] of Object.entries(states)) {
          if (/^[a-z-]{1,40}$/.test(name) && valid.has(state)) response.permissionStates[name] = state
        }
      }
    } catch { /* Pages keep the native "denied" reading. */ }
  }

  if (documentRules === true) {
    try {
      if (dependencies.documentRulesAllowed(contents, url)) {
        const rules = dependencies.takeDocumentRules(contents, url, frame)
        response.documentRules = Array.isArray(rules) ? rules.filter((rule): rule is string => typeof rule === 'string') : []
      }
    } catch { /* Unavailable document rules must never prevent navigation. */ }
  }
  return response
}
