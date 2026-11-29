import { useSyncExternalStore } from 'react'
import type { PasswordSaveOffer } from '../../shared/passwords/types'

// Per-tab password state for the browser chrome: an offer to save (shown in
// the bubble, then kept behind the key icon) and how many logins are saved
// for the page. Fed by main; read by the address bar and the bubble.

interface PasswordUiState {
  offers: ReadonlyMap<number, PasswordSaveOffer>
  savedCounts: ReadonlyMap<number, { host: string; count: number }>
  /** The offer whose bubble is open, if any. */
  openOfferId?: string
}

let state: PasswordUiState = { offers: new Map(), savedCounts: new Map() }
const listeners = new Set<() => void>()
let installed = false

function set(next: Partial<PasswordUiState>): void {
  state = { ...state, ...next }
  for (const listener of listeners) listener()
}

function install(): void {
  if (installed || typeof window === 'undefined' || !window.vast?.passwords) return
  installed = true
  window.vast.passwords.onOffer((offer) => {
    const offers = new Map(state.offers)
    offers.set(offer.webContentsId, offer)
    set({ offers, openOfferId: offer.offerId })
  })
  window.vast.passwords.onOfferClosed(({ webContentsId, offerId }) => {
    if (state.offers.get(webContentsId)?.offerId !== offerId) return
    const offers = new Map(state.offers)
    offers.delete(webContentsId)
    set({ offers, openOfferId: state.openOfferId === offerId ? undefined : state.openOfferId })
  })
  window.vast.passwords.onPageState(({ webContentsId, host, savedCount }) => {
    const savedCounts = new Map(state.savedCounts)
    savedCounts.set(webContentsId, { host, count: savedCount })
    set({ savedCounts })
  })
}

function subscribe(listener: () => void): () => void {
  install()
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function usePasswordUi(): PasswordUiState {
  return useSyncExternalStore(subscribe, () => state, () => state)
}

export function openPasswordOffer(offerId: string | undefined): void {
  set({ openOfferId: offerId })
}

/** The person answered: the offer leaves the key icon. */
export function forgetPasswordOffer(webContentsId: number): void {
  if (!state.offers.has(webContentsId)) return
  const offers = new Map(state.offers)
  const removed = offers.get(webContentsId)
  offers.delete(webContentsId)
  set({ offers, openOfferId: state.openOfferId === removed?.offerId ? undefined : state.openOfferId })
}
