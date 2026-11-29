// Spellcheck for browser tabs: on/off, language (Windows and Linux; macOS
// always follows the system) and the custom dictionary, through Electron's
// session spellchecker APIs.

import type { Session } from 'electron/main'
import type { BrowserSettings } from '../shared/types'

const sessions = new Set<Session>()
let currentSettings: (() => BrowserSettings) | undefined

export function configureSpellcheck(getSettings: () => BrowserSettings): void {
  currentSettings = getSettings
}

function apply(target: Session, settings: BrowserSettings): void {
  try {
    target.setSpellCheckerEnabled(settings.advanced.spellcheck)
    if (process.platform === 'darwin') return
    const available = new Set(target.availableSpellCheckerLanguages)
    const wanted = settings.advanced.spellcheckLanguages.filter((language) => available.has(language))
    // An empty choice leaves Chromium's default (the app locale).
    if (wanted.length > 0) target.setSpellCheckerLanguages(wanted)
  } catch (error) {
    console.warn('[spellcheck] Could not apply settings:', error instanceof Error ? error.message : String(error))
  }
}

export function registerSpellcheckSession(target: Session): void {
  if (sessions.has(target)) return
  sessions.add(target)
  if (currentSettings) apply(target, currentSettings())
}

export function applySpellcheckSettings(settings: BrowserSettings): void {
  for (const target of sessions) apply(target, settings)
}

export function spellcheckLanguages(): string[] {
  const first = sessions.values().next().value as Session | undefined
  if (process.platform === 'darwin' || !first) return []
  try {
    return [...first.availableSpellCheckerLanguages].sort()
  } catch {
    return []
  }
}

/** Words added with "Add to dictionary", across the browser's sessions. */
export async function customDictionaryWords(): Promise<string[]> {
  const words = new Set<string>()
  for (const target of sessions) {
    try {
      for (const word of await target.listWordsInSpellCheckerDictionary()) words.add(word)
    } catch {
      // A session without a dictionary.
    }
  }
  return [...words].sort((a, b) => a.localeCompare(b)).slice(0, 2_000)
}

export function removeCustomDictionaryWord(word: string): boolean {
  let removed = false
  for (const target of sessions) {
    try {
      removed = target.removeWordFromSpellCheckerDictionary(word) || removed
    } catch {
      // Not present in this session.
    }
  }
  return removed
}
