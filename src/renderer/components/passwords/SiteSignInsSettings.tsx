import { useCallback, useEffect, useState } from 'react'
import type { PasswordManagerState, SavedSiteSignIn } from '../../../shared/passwords/types'
import { useVastConfirm } from '../ui/useVastConfirm'
import { SettingsDisclosureRegion, SettingsDisclosureToggle, useSettingsDisclosure } from '../settings/SettingsDisclosure'

function hostOf(origin: string): string {
  try {
    return new URL(origin).host
  } catch {
    return origin
  }
}

function describe(item: SavedSiteSignIn): string {
  return [item.username || 'No username', item.realm].filter(Boolean).join(' · ')
}

/**
 * Settings > Security rows for Vast's small password manager: the sign-ins
 * saved from Vast's own sign-in dialog, each with Delete, and, once, the
 * website passwords Vast 1.1.0 saved, to export and delete.
 */
export function SiteSignInsSettings(): JSX.Element | null {
  const confirm = useVastConfirm()
  const [state, setState] = useState<PasswordManagerState>()
  const [message, setMessage] = useState<{ tone: 'info' | 'error'; text: string } | null>(null)
  const list = useSettingsDisclosure()

  const refresh = useCallback(async () => {
    const result = await window.vast.passwords.state()
    if (result.ok && result.state) setState(result.state)
  }, [])

  useEffect(() => {
    void refresh()
    return window.vast.passwords.onChanged(() => void refresh())
  }, [refresh])

  if (!state) return null

  const remove = async (item: SavedSiteSignIn): Promise<void> => {
    if (!await confirm(`Delete the sign-in for ${hostOf(item.origin)}?`, item.username ? `Username: ${item.username}` : undefined, 'Delete', { danger: true })) return
    const result = await window.vast.passwords.remove(item.id)
    if (!result.ok) setMessage({ tone: 'error', text: result.error ?? 'The sign-in could not be deleted.' })
  }

  const exportLegacy = async (): Promise<void> => {
    if (!await confirm('Export website passwords?', 'The file is not encrypted: anyone who can open it can read every password. Import it into your password manager, then delete the file.', 'Export')) return
    let result = await window.vast.passwords.exportLegacy()
    if (!result.ok && result.reauth === 'unavailable') {
      // Windows Hello confirms the person; without it, Vast asks explicitly.
      const proceed = await confirm(
        'Windows Hello is not set up',
        'Vast cannot ask Windows to confirm it is you, so anyone using this computer could export these passwords. Set up Windows Hello in Windows Settings to protect them. Continue anyway?',
        'Continue'
      )
      if (!proceed) return
      result = await window.vast.passwords.exportLegacy(true)
    }
    if (!result.ok) {
      if (result.reauth !== 'cancelled') setMessage({ tone: 'error', text: result.error ?? 'The passwords could not be exported.' })
      return
    }
    if (typeof result.count === 'number') setMessage({ tone: 'info', text: `Exported ${result.count} ${result.count === 1 ? 'password' : 'passwords'}.` })
  }

  const removeLegacy = async (): Promise<void> => {
    const count = state.legacyWebsitePasswords
    if (!await confirm(`Delete ${count} website ${count === 1 ? 'password' : 'passwords'}?`, 'Export them first if they are not saved anywhere else. This cannot be undone.', 'Delete', { danger: true })) return
    const result = await window.vast.passwords.removeLegacy()
    if (!result.ok) setMessage({ tone: 'error', text: result.error ?? 'The passwords could not be deleted.' })
  }

  return (
    <>
      {!state.available && (
        <div className="settings-row" role="alert">
          <span className="settings-row-label">
            Sign-ins cannot be saved
            <span className="settings-row-sub">{state.unavailableReason ?? 'This system cannot encrypt passwords for Vast.'}</span>
          </span>
        </div>
      )}
      <div className="settings-row" data-testid="site-sign-ins">
        <span className="settings-row-label">
          Saved site sign-ins
          {state.items.length === 0 && <span className="settings-row-sub">None yet. Tick Remember in a site's sign-in dialog to save one.</span>}
        </span>
        {state.items.length > 0 && (
          <span className="settings-row-control">
            <SettingsDisclosureToggle open={list.open} count={state.items.length} regionId={list.regionId} onToggle={list.toggle} label={state.items.length === 1 ? 'saved sign-in' : 'saved sign-ins'} />
          </span>
        )}
      </div>
      {state.items.length > 0 && (
        <SettingsDisclosureRegion open={list.open} regionId={list.regionId}>
          {state.items.map((item) => (
            <div key={item.id} className="settings-row" data-testid="site-sign-in">
              <span className="settings-row-label">
                <span className="block truncate">{hostOf(item.origin)}</span>
                <span className="settings-row-sub truncate">{describe(item)}</span>
              </span>
              <span className="settings-row-control">
                <button type="button" className="vast-button vast-button--secondary vast-button--sm" onClick={() => void remove(item)} aria-label={`Delete the sign-in for ${hostOf(item.origin)}`} data-testid="site-sign-in-delete">Delete</button>
              </span>
            </div>
          ))}
        </SettingsDisclosureRegion>
      )}
      {state.legacyWebsitePasswords > 0 && (
        <div className="settings-row" data-testid="legacy-website-passwords">
          <span className="settings-row-label">
            Website passwords from Vast 1.1
            <span className="settings-row-sub">
              Vast no longer saves or fills passwords on web pages; use a password-manager extension for those. Export the {state.legacyWebsitePasswords} saved {state.legacyWebsitePasswords === 1 ? 'password' : 'passwords'} to import them there, then delete them.
            </span>
          </span>
          <span className="settings-row-control">
            <button type="button" className="vast-button vast-button--secondary vast-button--sm" onClick={() => void exportLegacy()} disabled={!state.available} data-testid="legacy-website-passwords-export">Export</button>
            <button type="button" className="vast-button vast-button--secondary vast-button--sm" onClick={() => void removeLegacy()} data-testid="legacy-website-passwords-delete">Delete</button>
          </span>
        </div>
      )}
      {message && (
        <div className="settings-row" role={message.tone === 'error' ? 'alert' : 'status'}>
          <span className={`settings-row-label ${message.tone === 'error' ? 'text-red-200' : ''}`}>{message.text}</span>
          <span className="settings-row-control">
            <button type="button" className="vast-button vast-button--secondary vast-button--sm" onClick={() => setMessage(null)}>Dismiss</button>
          </span>
        </div>
      )}
    </>
  )
}
