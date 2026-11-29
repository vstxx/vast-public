import { AlertTriangle, RotateCw, ShieldAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Tab } from '../../../shared/types'
import { hostnameFor } from '../../lib/url'

/** net/base/net_error_list.h: -200 to -299 are certificate errors. */
function isCertificateError(code: number | undefined): boolean {
  return typeof code === 'number' && code <= -200 && code >= -299
}

export function ErrorPage({ tab, onReload, onContinueHttp }: { tab: Tab; onReload: () => void; onContinueHttp?: (httpUrl: string) => void }): JSX.Element {
  const crashed = tab.lifecycle === 'crashed'
  const certificate = !crashed && isCertificateError(tab.error?.code)
  const failedUrl = tab.error?.validatedUrl
  const [httpFallback, setHttpFallback] = useState<string | undefined>()
  const canContinueHttp = Boolean(onContinueHttp)

  // HTTPS-only mode upgraded this address and the secure load failed: offer
  // the HTTP site, as Chrome's HTTPS-First interstitial does.
  useEffect(() => {
    setHttpFallback(undefined)
    if (crashed || !failedUrl || !/^https:/i.test(failedUrl) || !canContinueHttp) return
    let cancelled = false
    void window.vast.browser.httpsFallback(failedUrl).then((result) => {
      if (!cancelled && result.ok && result.httpUrl) setHttpFallback(result.httpUrl)
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [crashed, failedUrl, canContinueHttp])

  const host = hostnameFor(failedUrl || tab.url) || 'this page'
  const title = crashed
    ? 'This tab crashed'
    : httpFallback
      ? 'Secure connection not available'
      : certificate
        ? 'Your connection is not private'
        : `Could not open ${host}`
  const message = crashed
    ? 'The web page process stopped unexpectedly. Your URL is preserved and the rest of Vast is still running.'
    : httpFallback
      ? `${host} could not be reached over HTTPS. You can continue to the HTTP site, but anyone on the network may see or change what you send and receive there.`
      : certificate
        ? `${host}'s certificate could not be verified, so Vast did not open the page. Attackers might be trying to steal your information.`
        : tab.error?.description || 'The page failed to load.'
  const Icon = certificate || httpFallback ? ShieldAlert : AlertTriangle

  return (
    <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#090909]/95 p-8">
      <div className="max-w-xl rounded-panel border border-white/10 bg-white/6 p-8 text-center shadow-glass">
        <div className={`mx-auto grid h-14 w-14 place-items-center rounded-card border ${certificate || httpFallback ? 'border-red-300/25 bg-red-400/10 text-red-200' : 'border-amber-300/25 bg-amber-300/10 text-amber-200'}`}>
          <Icon className="h-6 w-6" />
        </div>
        <h2 className="mt-5 text-2xl font-semibold text-white">{title}</h2>
        <p className="mt-3 text-sm leading-6 text-vast-soft">{message}</p>
        {!crashed && tab.error?.description && (certificate || httpFallback) && (
          <p className="mt-2 font-mono text-[12px] text-vast-soft">{tab.error.description}</p>
        )}
        <div className="mt-6 flex justify-center gap-2">
          <button type="button" onClick={onReload} className="vast-button vast-button--secondary vast-button--sm">
            <RotateCw className="h-4 w-4" />
            {crashed ? 'Reload tab' : 'Try again'}
          </button>
          {httpFallback && onContinueHttp && (
            <button type="button" onClick={() => onContinueHttp(httpFallback)} className="vast-button vast-button--ghost vast-button--sm">
              Continue to HTTP site
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
