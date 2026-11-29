import { AlertTriangle, Copy, Download, Eye, EyeOff, Globe, KeyRound, Pencil, Plus, Search, ShieldAlert, Trash2, Upload, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import type { PasswordReauthResult } from '../../../shared/types'
import type { PasswordManagerState, SavedPassword } from '../../../shared/passwords/types'
import { useBrowserStore } from '../../store/browser-store'
import { InternalEmptyState, InternalFilterButton, InternalLoadingSkeleton, InternalPageHero, InternalPageShell } from '../internal/InternalPage'
import { useVastConfirm } from '../ui/useVastConfirm'

type Filter = 'all' | 'weak' | 'reused'

function hostOf(origin: string): string {
  try {
    return new URL(origin).host
  } catch {
    return origin
  }
}

function PasswordRow({
  item,
  weak,
  reused,
  withReauth,
  onChanged,
  onError
}: {
  item: SavedPassword
  weak: boolean
  reused: boolean
  withReauth: <T extends PasswordReauthResult>(run: (fallbackConfirmed?: boolean) => Promise<T>) => Promise<T | undefined>
  onChanged: () => void
  onError: (message: string) => void
}): JSX.Element {
  const confirm = useVastConfirm()
  const [password, setPassword] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState({ username: item.username, password: '', note: item.note ?? '' })
  const [copied, setCopied] = useState<'username' | 'password' | null>(null)

  const reveal = async (): Promise<string | undefined> => {
    if (password !== null) return password
    const result = await withReauth((fallback) => window.vast.passwords.reveal(item.id, fallback))
    if (result?.ok && typeof result.password === 'string') {
      setPassword(result.password)
      return result.password
    }
    return undefined
  }

  const copy = async (field: 'username' | 'password'): Promise<void> => {
    const result = field === 'username'
      ? await window.vast.passwords.copy(item.id, 'username')
      : await withReauth((fallback) => window.vast.passwords.copy(item.id, 'password', fallback))
    if (result?.ok) {
      setCopied(field)
      window.setTimeout(() => setCopied(null), 1_500)
    }
  }

  const startEdit = async (): Promise<void> => {
    const current = await reveal()
    if (current === undefined) return
    setDraft({ username: item.username, password: current, note: item.note ?? '' })
    setEditing(true)
  }

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const result = await withReauth((fallback) => window.vast.passwords.update(item.id, draft, fallback))
    if (!result) return
    if (!result.ok) {
      onError(result.error ?? 'The password could not be changed.')
      return
    }
    setEditing(false)
    setPassword(null)
    onChanged()
  }

  const remove = async (): Promise<void> => {
    if (!await confirm(`Delete the password for ${hostOf(item.origin)}?`, item.username ? `Username: ${item.username}` : undefined, 'Delete', { danger: true })) return
    const result = await window.vast.passwords.remove(item.id)
    if (!result.ok) onError(result.error ?? 'The password could not be deleted.')
    onChanged()
  }

  if (editing) {
    return (
      <form className="passwords-row passwords-row--editing" onSubmit={(event) => void save(event)} data-testid="password-edit-form">
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="passwords-label">Username<input value={draft.username} onChange={(event) => setDraft({ ...draft, username: event.target.value })} className="passwords-input" spellCheck={false} /></label>
          <label className="passwords-label">Password<input value={draft.password} onChange={(event) => setDraft({ ...draft, password: event.target.value })} className="passwords-input font-mono" spellCheck={false} /></label>
          <label className="passwords-label sm:col-span-2">Note<textarea value={draft.note} onChange={(event) => setDraft({ ...draft, note: event.target.value })} className="passwords-input min-h-16" /></label>
        </div>
        <div className="mt-3 flex justify-end gap-2">
          <button type="button" className="vast-button vast-button--secondary vast-button--sm" onClick={() => { setEditing(false); setPassword(null) }}>Cancel</button>
          <button type="submit" className="vast-button vast-button--primary vast-button--sm" disabled={!draft.password}>Save</button>
        </div>
      </form>
    )
  }

  return (
    <div className="passwords-row" data-testid="password-row">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-white">{item.username || <span className="text-vast-soft">No username</span>}</span>
          {item.kind === 'http-auth' && <span className="passwords-tag">Site sign-in{item.realm ? ` · ${item.realm}` : ''}</span>}
          {weak && <span className="passwords-tag passwords-tag--warn">Weak</span>}
          {reused && <span className="passwords-tag passwords-tag--warn">Reused</span>}
        </div>
        <div className="mt-0.5 flex items-center gap-2 text-xs text-vast-soft">
          <span className={password === null ? '' : 'font-mono text-white'} data-testid="password-value">{password ?? '••••••••••'}</span>
          {item.note && <span className="truncate">· {item.note}</span>}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <button type="button" className="passwords-icon-button" aria-label={password === null ? 'Show password' : 'Hide password'} onClick={() => password === null ? void reveal() : setPassword(null)} data-testid="password-reveal">
          {password === null ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
        </button>
        <button type="button" className="passwords-icon-button" aria-label="Copy username" onClick={() => void copy('username')}>{copied === 'username' ? <span className="text-[11px]">Copied</span> : <Copy className="h-4 w-4" />}</button>
        <button type="button" className="passwords-icon-button" aria-label="Copy password" onClick={() => void copy('password')}>{copied === 'password' ? <span className="text-[11px]">Copied</span> : <KeyRound className="h-4 w-4" />}</button>
        <button type="button" className="passwords-icon-button" aria-label="Edit" onClick={() => void startEdit()}><Pencil className="h-4 w-4" /></button>
        <button type="button" className="passwords-icon-button passwords-icon-button--danger" aria-label="Delete" onClick={() => void remove()} data-testid="password-delete"><Trash2 className="h-4 w-4" /></button>
      </div>
    </div>
  )
}

function AddPasswordForm({ onDone, onError }: { onDone: () => void; onError: (message: string) => void }): JSX.Element {
  const [draft, setDraft] = useState({ url: '', username: '', password: '', note: '' })
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    const url = /^https?:\/\//i.test(draft.url.trim()) ? draft.url.trim() : `https://${draft.url.trim()}`
    const result = await window.vast.passwords.add({ ...draft, url })
    if (!result.ok) {
      onError(result.error ?? 'The password could not be added.')
      return
    }
    onDone()
  }
  return (
    <form className="vast-glass-panel rounded-panel p-4" onSubmit={(event) => void submit(event)} data-testid="password-add-form">
      <h2 className="text-sm font-semibold text-white">Add password</h2>
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        <label className="passwords-label sm:col-span-2">Site<input required value={draft.url} onChange={(event) => setDraft({ ...draft, url: event.target.value })} placeholder="example.com" className="passwords-input" spellCheck={false} /></label>
        <label className="passwords-label">Username<input value={draft.username} onChange={(event) => setDraft({ ...draft, username: event.target.value })} className="passwords-input" spellCheck={false} /></label>
        <label className="passwords-label">Password<input required type="password" value={draft.password} onChange={(event) => setDraft({ ...draft, password: event.target.value })} className="passwords-input" /></label>
        <label className="passwords-label sm:col-span-2">Note<input value={draft.note} onChange={(event) => setDraft({ ...draft, note: event.target.value })} className="passwords-input" /></label>
      </div>
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" className="vast-button vast-button--secondary vast-button--sm" onClick={onDone}>Cancel</button>
        <button type="submit" className="vast-button vast-button--primary vast-button--sm">Save</button>
      </div>
    </form>
  )
}

export function PasswordsPage({ initialSearch = '' }: { initialSearch?: string }): JSX.Element {
  const confirm = useVastConfirm()
  const settings = useBrowserStore((state) => state.settings.passwords)
  const updateSettings = useBrowserStore((state) => state.updateSettings)
  const [state, setState] = useState<PasswordManagerState | null>(null)
  const [query, setQuery] = useState(initialSearch)
  const [filter, setFilter] = useState<Filter>('all')
  const [adding, setAdding] = useState(false)
  const [message, setMessage] = useState<{ tone: 'error' | 'info'; text: string } | null>(null)

  const refresh = useCallback(async () => {
    const result = await window.vast.passwords.state()
    if (result.ok && result.state) setState(result.state)
    else setMessage({ tone: 'error', text: result.error ?? 'Passwords could not be loaded.' })
  }, [])

  useEffect(() => {
    void refresh()
    return window.vast.passwords.onChanged(() => void refresh())
  }, [refresh])

  // Windows Hello confirms the person; without it, Vast asks explicitly.
  const withReauth = useCallback(async <T extends PasswordReauthResult>(run: (fallbackConfirmed?: boolean) => Promise<T>): Promise<T | undefined> => {
    const first = await run()
    if (first.ok || !first.reauth) {
      if (!first.ok && first.error) setMessage({ tone: 'error', text: first.error })
      return first
    }
    if (first.reauth === 'cancelled') return undefined
    const proceed = await confirm(
      'Windows Hello is not set up',
      'Vast cannot ask Windows to confirm it is you, so anyone using this computer could see your passwords. Set up Windows Hello in Windows Settings to protect them. Continue anyway?',
      'Continue'
    )
    return proceed ? run(true) : undefined
  }, [confirm])

  const weak = useMemo(() => new Set(state?.insights.weak), [state])
  const reused = useMemo(() => new Set(state?.insights.reused), [state])
  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const items = (state?.items ?? []).filter((item) =>
      (!needle || hostOf(item.origin).toLowerCase().includes(needle) || item.username.toLowerCase().includes(needle)) &&
      (filter === 'all' || (filter === 'weak' ? weak.has(item.id) : reused.has(item.id))))
    const byOrigin = new Map<string, SavedPassword[]>()
    for (const item of items) byOrigin.set(item.origin, [...(byOrigin.get(item.origin) ?? []), item])
    return [...byOrigin.entries()].sort(([left], [right]) => hostOf(left).localeCompare(hostOf(right)))
  }, [filter, query, reused, state, weak])

  const importCsv = async (): Promise<void> => {
    const result = await window.vast.passwords.importCsv()
    if (!result.ok) setMessage({ tone: 'error', text: result.error ?? 'The file could not be imported.' })
    else if (result.result) setMessage({ tone: 'info', text: `Imported ${result.result.added} new, updated ${result.result.updated}, skipped ${result.result.skipped}.` })
  }

  const exportCsv = async (): Promise<void> => {
    if (!await confirm('Export passwords?', 'The file is not encrypted: anyone who can open it can read every password. Delete it after you use it.', 'Export')) return
    const result = await withReauth((fallback) => window.vast.passwords.exportCsv(fallback))
    if (result?.ok && typeof result.count === 'number') setMessage({ tone: 'info', text: `Exported ${result.count} passwords.` })
  }

  return (
    <InternalPageShell className="passwords-page bg-[#070707] p-5 lg:p-6" data-testid="passwords-page">
      <div className="mx-auto max-w-5xl space-y-5">
        <InternalPageHero
          icon={KeyRound}
          title="Passwords"
          actions={
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className="vast-button vast-button--secondary vast-button--sm" onClick={() => setAdding(true)} disabled={!state?.available}><Plus className="h-4 w-4" />Add</button>
              <button type="button" className="vast-button vast-button--secondary vast-button--sm" onClick={() => void importCsv()} disabled={!state?.available}><Upload className="h-4 w-4" />Import</button>
              <button type="button" className="vast-button vast-button--secondary vast-button--sm" onClick={() => void exportCsv()} disabled={!state?.items.length}><Download className="h-4 w-4" />Export</button>
            </div>
          }
        />

        {state && !state.available && (
          <div role="alert" className="flex items-start gap-3 rounded-card border border-amber-400/20 bg-amber-400/[0.07] px-4 py-3 text-sm text-amber-100"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />{state.unavailableReason ?? 'Passwords cannot be stored on this system.'}</div>
        )}
        {state?.managedByExtension && (
          <div className="flex items-start gap-3 rounded-card border border-white/10 bg-white/[0.03] px-4 py-3 text-sm text-white"><ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-vast-cyan" />{state.managedByExtension.name} manages your passwords, so Vast does not offer to save or fill them. Turn this off in {state.managedByExtension.name}'s settings to use Vast's password manager.</div>
        )}
        {message && (
          <div role={message.tone === 'error' ? 'alert' : 'status'} className={`flex items-start justify-between gap-3 rounded-card border px-4 py-3 text-sm ${message.tone === 'error' ? 'border-red-400/15 bg-red-400/[0.07] text-red-100' : 'border-white/10 bg-white/[0.03] text-white'}`}>
            <span>{message.text}</span>
            <button type="button" aria-label="Dismiss" onClick={() => setMessage(null)}><X className="h-4 w-4" /></button>
          </div>
        )}

        <section className="vast-glass-panel rounded-panel p-4">
          <label className="flex items-center justify-between gap-4 py-1.5">
            <span><span className="block text-sm font-medium text-white">Offer to save passwords</span><span className="block text-xs text-vast-soft">After you sign in, Vast asks whether to save the password.</span></span>
            <input type="checkbox" role="switch" className="settings-switch" checked={settings.offerToSave} onChange={(event) => updateSettings({ passwords: { ...settings, offerToSave: event.target.checked } })} data-testid="passwords-offer-switch" />
          </label>
          <label className="flex items-center justify-between gap-4 py-1.5">
            <span><span className="block text-sm font-medium text-white">Show saved passwords under login fields</span><span className="block text-xs text-vast-soft">Pick an account to fill the username and password.</span></span>
            <input type="checkbox" role="switch" className="settings-switch" checked={settings.autofill} onChange={(event) => updateSettings({ passwords: { ...settings, autofill: event.target.checked } })} />
          </label>
        </section>

        {adding && <AddPasswordForm onDone={() => { setAdding(false); void refresh() }} onError={(text) => setMessage({ tone: 'error', text })} />}

        {state && state.items.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <label className="passwords-search">
              <Search className="h-4 w-4 text-vast-soft" aria-hidden="true" />
              <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search passwords" aria-label="Search passwords" data-testid="passwords-search" />
            </label>
            <InternalFilterButton active={filter === 'all'} onClick={() => setFilter('all')}>All {state.items.length}</InternalFilterButton>
            <InternalFilterButton active={filter === 'weak'} onClick={() => setFilter('weak')}>Weak {state.insights.weak.length}</InternalFilterButton>
            <InternalFilterButton active={filter === 'reused'} onClick={() => setFilter('reused')}>Reused {state.insights.reused.length}</InternalFilterButton>
          </div>
        )}

        {!state ? <InternalLoadingSkeleton title="Loading passwords" lines={4} /> : state.items.length === 0 ? (
          <InternalEmptyState icon={KeyRound} title="No saved passwords" />
        ) : (
          <section className="space-y-3" aria-label="Saved passwords">
            {groups.length === 0 && <p className="text-sm text-vast-soft">No passwords match.</p>}
            {groups.map(([origin, items]) => (
              <article key={origin} className="vast-glass-panel rounded-panel p-3" data-testid="password-site">
                <header className="flex items-center gap-2 px-1 pb-2">
                  <Globe className="h-4 w-4 text-vast-soft" aria-hidden="true" />
                  <h3 className="truncate text-sm font-semibold text-white">{hostOf(origin)}</h3>
                  {origin.startsWith('http:') && <span className="passwords-tag passwords-tag--warn">Not secure</span>}
                </header>
                <div className="space-y-1">
                  {items.map((item) => (
                    <PasswordRow key={item.id} item={item} weak={weak.has(item.id)} reused={reused.has(item.id)} withReauth={withReauth} onChanged={() => void refresh()} onError={(text) => setMessage({ tone: 'error', text })} />
                  ))}
                </div>
              </article>
            ))}
          </section>
        )}

        {state && state.neverSaved.length > 0 && (
          <section className="vast-glass-panel rounded-panel p-4" aria-label="Never saved">
            <h2 className="text-sm font-semibold text-white">Never saved</h2>
            <p className="mt-1 text-xs text-vast-soft">Vast does not offer to save passwords on these sites.</p>
            <ul className="mt-3 space-y-1">
              {state.neverSaved.map((origin) => (
                <li key={origin} className="flex items-center justify-between gap-3 rounded-control px-2 py-1.5 text-sm text-white hover:bg-white/[0.04]">
                  <span className="truncate">{hostOf(origin)}</span>
                  <button type="button" className="vast-button vast-button--secondary vast-button--xs" onClick={() => void window.vast.passwords.setNeverSaved(origin, false)}>Remove</button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </InternalPageShell>
  )
}
