import { AlertTriangle } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import type { ClientCertificateRequest, HttpAuthRequest } from '../../../shared/passwords/types'
import { ModalShell } from '../ui/ModalShell'

function HttpAuthDialog({ request, onDone }: { request: HttpAuthRequest; onDone: () => void }): JSX.Element {
  const [username, setUsername] = useState(request.username ?? '')
  const [password, setPassword] = useState(request.password ?? '')
  // A saved login stays remembered; a new one is saved only when asked.
  const [remember, setRemember] = useState(Boolean(request.saved))
  const [saved, setSaved] = useState(Boolean(request.saved))
  const answer = (credentials: { username: string; password: string; remember: boolean } | null): void => {
    void window.vast.passwords.resolveHttpAuth(request.id, credentials)
    onDone()
  }
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    answer({ username, password, remember: request.canRemember && remember })
  }
  const forget = async (): Promise<void> => {
    const result = await window.vast.passwords.forgetHttpAuth(request.id)
    if (!result.ok) return
    setSaved(false)
    setRemember(false)
    setUsername('')
    setPassword('')
    document.querySelector<HTMLInputElement>('[data-testid="http-auth-username"]')?.focus()
  }
  return (
    <ModalShell onClose={() => answer(null)} width="max-w-sm" ariaLabel={`Sign in to ${request.host}`} topLayer dismissOnBackdrop={false}>
      <form className="p-5" onSubmit={submit} data-testid="http-auth-dialog">
        <h2 className="break-words text-[17px] font-semibold tracking-tight text-white">
          {request.isProxy ? 'Sign in to proxy' : 'Sign in to'} <span className="break-all">{request.host}</span>
        </h2>
        {request.realm && <p className="mt-1 break-words text-sm text-vast-soft">{request.realm}</p>}
        {request.insecure && (
          <p className="mt-2 flex items-center gap-1.5 text-xs text-amber-200">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Not private: the password is sent unencrypted.
          </p>
        )}
        <label className="mt-4 block text-xs font-medium text-vast-soft">
          Username
          <input autoFocus data-autofocus value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="off" spellCheck={false} className="password-dialog__input" data-testid="http-auth-username" />
        </label>
        <label className="mt-3 block text-xs font-medium text-vast-soft">
          Password
          <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="off" className="password-dialog__input" data-testid="http-auth-password" />
        </label>
        <div className="mt-5 flex items-center gap-3">
          {request.canRemember && (
            <label className="password-dialog__remember">
              <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} data-testid="http-auth-remember" />
              Remember
            </label>
          )}
          {saved && <button type="button" className="password-dialog__forget" onClick={() => void forget()} data-testid="http-auth-forget">Forget</button>}
          <div className="ml-auto flex gap-2">
            <button type="button" className="vast-button vast-button--secondary vast-button--sm" onClick={() => answer(null)}>Cancel</button>
            <button type="submit" className="vast-button vast-button--primary vast-button--sm" data-testid="http-auth-submit">Sign in</button>
          </div>
        </div>
      </form>
    </ModalShell>
  )
}

function CertificateDialog({ request, onDone }: { request: ClientCertificateRequest; onDone: () => void }): JSX.Element {
  const [selected, setSelected] = useState(request.certificates[0]?.id ?? '')
  const answer = (fingerprint: string | null): void => {
    void window.vast.passwords.resolveClientCertificate(request.id, fingerprint)
    onDone()
  }
  return (
    <ModalShell onClose={() => answer(null)} width="max-w-lg" ariaLabel={`Select a certificate for ${request.host}`} topLayer dismissOnBackdrop={false}>
      <div className="p-5" data-testid="client-certificate-dialog">
        <h2 className="text-[17px] font-semibold tracking-tight text-white">Select a certificate</h2>
        <p className="mt-1 break-words text-sm text-vast-soft">{request.host} asks for a certificate to identify you.</p>
        <div role="radiogroup" aria-label="Certificates" className="mt-4 max-h-72 space-y-1.5 overflow-y-auto">
          {request.certificates.map((certificate) => (
            <label key={certificate.id} className={`password-certificate ${selected === certificate.id ? 'is-selected' : ''}`}>
              <input type="radio" name="certificate" className="sr-only" checked={selected === certificate.id} onChange={() => setSelected(certificate.id)} />
              <span className="block truncate text-sm font-medium text-white">{certificate.subject || 'Unnamed certificate'}</span>
              <span className="block truncate text-xs text-vast-soft">Issued by {certificate.issuer || 'unknown'} · valid until {new Date(certificate.validTo).toLocaleDateString()}</span>
            </label>
          ))}
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" className="vast-button vast-button--secondary vast-button--sm" onClick={() => answer(null)}>Don't send</button>
          <button type="button" className="vast-button vast-button--primary vast-button--sm" disabled={!selected} onClick={() => answer(selected)}>Send certificate</button>
        </div>
      </div>
    </ModalShell>
  )
}

export type DialogRequest = { kind: 'http-auth'; request: HttpAuthRequest } | { kind: 'certificate'; request: ClientCertificateRequest }

export default function PasswordDialogContent({ dialog, onDone }: { dialog: DialogRequest; onDone: () => void }): JSX.Element {
  return dialog.kind === 'http-auth'
    ? <HttpAuthDialog request={dialog.request} onDone={onDone} />
    : <CertificateDialog request={dialog.request} onDone={onDone} />
}
