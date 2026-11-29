import { lazy, Suspense, useEffect, useState } from 'react'
import type { DialogRequest } from './PasswordDialogContent'

const PasswordDialogContent = lazy(() => import('./PasswordDialogContent'))

/** Keep subscriptions active while the dialog view loads on the first request. */
export function PasswordDialogs(): JSX.Element | null {
  const [queue, setQueue] = useState<DialogRequest[]>([])
  useEffect(() => window.vast.passwords.onHttpAuth((request) => setQueue((current) => [...current, { kind: 'http-auth', request }])), [])
  useEffect(() => window.vast.passwords.onClientCertificate((request) => setQueue((current) => [...current, { kind: 'certificate', request }])), [])
  useEffect(() => window.vast.passwords.onClientCertificateClosed(({ requestId }) => setQueue((current) => current.filter((item) => item.kind !== 'certificate' || item.request.id !== requestId))), [])
  const current = queue[0]
  if (!current) return null
  const done = (): void => setQueue((items) => items.filter((item) => item !== current))
  return (
    <Suspense fallback={null}>
      <PasswordDialogContent key={current.request.id} dialog={current} onDone={done} />
    </Suspense>
  )
}
