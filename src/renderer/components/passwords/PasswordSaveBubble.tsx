import { Check, Eye, EyeOff, KeyRound, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { INTERNAL_PASSWORDS_URL } from '../../../shared/constants'
import type { PasswordSaveOffer } from '../../../shared/passwords/types'
import { useBrowserRuntime } from '../../app/browser-runtime'
import { forgetPasswordOffer, openPasswordOffer, usePasswordUi } from '../../lib/password-ui'

function anchorPosition(): { top: number; right: number } {
  const icon = document.querySelector('[data-testid="password-key-icon"]')?.getBoundingClientRect()
  if (icon && icon.width > 0) return { top: icon.bottom + 8, right: Math.max(8, window.innerWidth - icon.right - 12) }
  const stage = document.querySelector('[data-testid="browser-stage"]')?.getBoundingClientRect()
  return { top: (stage?.top ?? 64) + 8, right: 16 }
}

function OfferBody({ offer, onClose }: { offer: PasswordSaveOffer; onClose: () => void }): JSX.Element {
  const runtime = useBrowserRuntime()
  const [username, setUsername] = useState(offer.username)
  const [password, setPassword] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const resolve = async (action: 'save' | 'never'): Promise<void> => {
    setBusy(true)
    const result = await window.vast.passwords.resolveOffer(offer.offerId, action, action === 'save' ? username : undefined)
    setBusy(false)
    if (!result.ok) {
      setError(result.error ?? 'The password could not be saved.')
      return
    }
    forgetPasswordOffer(offer.webContentsId)
  }

  const toggleReveal = async (): Promise<void> => {
    if (password !== null) {
      setPassword(null)
      return
    }
    const result = await window.vast.passwords.offerPassword(offer.offerId)
    if (result.ok && typeof result.password === 'string') setPassword(result.password)
  }

  if (offer.saved) {
    return (
      <>
        <div className="password-bubble__head">
          <span className="password-bubble__title"><Check className="h-4 w-4 text-emerald-300" aria-hidden="true" />Password saved</span>
          <button type="button" className="password-bubble__close" aria-label="Close" onClick={onClose}><X className="h-4 w-4" /></button>
        </div>
        <p className="password-bubble__text">Vast saved the password it suggested for {offer.host}{offer.username ? ` (${offer.username})` : ''}.</p>
        <div className="password-bubble__actions">
          <button type="button" className="vast-button vast-button--secondary vast-button--sm" onClick={() => { forgetPasswordOffer(offer.webContentsId); void window.vast.passwords.resolveOffer(offer.offerId, 'dismiss'); runtime.openUrlInNewTab(INTERNAL_PASSWORDS_URL) }}>Manage passwords</button>
          <button type="button" className="vast-button vast-button--primary vast-button--sm" onClick={() => { forgetPasswordOffer(offer.webContentsId); void window.vast.passwords.resolveOffer(offer.offerId, 'save') }}>Done</button>
        </div>
      </>
    )
  }

  const update = offer.mode === 'update'
  return (
    <>
      <div className="password-bubble__head">
        <span className="password-bubble__title"><KeyRound className="h-4 w-4 text-vast-cyan" aria-hidden="true" />{update ? 'Update password?' : 'Save password?'}</span>
        <button type="button" className="password-bubble__close" aria-label="Close" onClick={onClose}><X className="h-4 w-4" /></button>
      </div>
      <p className="password-bubble__text">
        {update ? `Vast will replace the saved password for ${offer.host}.` : `Vast will fill it in next time you sign in to ${offer.host}.`}
      </p>
      <label className="password-bubble__field">
        <span>Username</span>
        <input
          value={username}
          onChange={(event) => setUsername(event.target.value.slice(0, 1_024))}
          readOnly={update}
          spellCheck={false}
          autoComplete="off"
          data-testid="password-offer-username"
        />
      </label>
      <label className="password-bubble__field">
        <span>Password</span>
        <span className="password-bubble__password">
          <input value={password ?? '•'.repeat(Math.min(offer.passwordLength, 24))} readOnly spellCheck={false} className={password === null ? '' : 'font-mono'} />
          <button type="button" aria-label={password === null ? 'Show password' : 'Hide password'} onClick={() => void toggleReveal()}>
            {password === null ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
          </button>
        </span>
      </label>
      {error && <p role="alert" className="password-bubble__error">{error}</p>}
      <div className="password-bubble__actions">
        {update
          ? <button type="button" className="vast-button vast-button--secondary vast-button--sm" disabled={busy} onClick={onClose}>Not now</button>
          : <button type="button" className="vast-button vast-button--secondary vast-button--sm" disabled={busy} onClick={() => void resolve('never')} data-testid="password-offer-never">Never</button>}
        <button type="button" className="vast-button vast-button--primary vast-button--sm" disabled={busy} onClick={() => void resolve('save')} data-testid="password-offer-save">
          {update ? 'Update' : 'Save'}
        </button>
      </div>
    </>
  )
}

/**
 * Chrome's "Save password?" bubble, under the key icon in the address bar.
 * Closing it keeps the offer behind the key icon until the tab moves on.
 */
export function PasswordSaveBubble(): JSX.Element | null {
  const { offers, openOfferId } = usePasswordUi()
  const offer = [...offers.values()].find((candidate) => candidate.offerId === openOfferId)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const [position, setPosition] = useState(anchorPosition)

  useEffect(() => {
    if (!offer) return
    setPosition(anchorPosition())
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (panelRef.current?.contains(target) || (target instanceof Element && target.closest('[data-testid="password-key-icon"]'))) return
      openPasswordOffer(undefined)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') openPasswordOffer(undefined)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKey)
    }
  }, [offer])

  if (!offer) return null
  return (
    <div ref={panelRef} role="dialog" aria-label={offer.mode === 'update' ? 'Update password' : 'Save password'} className="password-bubble" style={{ top: position.top, right: position.right }} data-testid="password-save-bubble">
      <OfferBody key={offer.offerId} offer={offer} onClose={() => openPasswordOffer(undefined)} />
    </div>
  )
}
