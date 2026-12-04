import { Eraser } from 'lucide-react'
import { useState } from 'react'
import {
  BROWSING_DATA_KINDS,
  BROWSING_DATA_RANGES,
  hasSiteBrowsingData,
  type BrowsingDataKind,
  type BrowsingDataRange
} from '../../../shared/browsing-data'
import { deleteBrowsingData } from '../../lib/browsing-data-actions'
import { showToast } from '../../lib/history-actions'
import { VastButton } from '../ui/VastButton'
import { VastSelect } from '../ui/VastSelect'
import { useVastConfirm } from '../ui/useVastConfirm'
import { SettingsHint } from './SettingsHint'

const DEFAULT_SELECTION: readonly BrowsingDataKind[] = ['history', 'cookies', 'siteStorage', 'cache']
const RANGE_OPTIONS = BROWSING_DATA_RANGES.map(({ value, label }) => ({ value, label }))
const EXIT_KINDS = BROWSING_DATA_KINDS.filter((info) => info.onExit)

function KindRow({ kind, label, help, checked, disabled, testId, onChange }: {
  kind: BrowsingDataKind
  label: string
  help: string
  checked: boolean
  disabled?: boolean
  testId: string
  onChange: (kind: BrowsingDataKind, checked: boolean) => void
}): JSX.Element {
  return (
    <label className="settings-row">
      <span className="settings-row-label"><SettingsHint help={help}>{label}</SettingsHint></span>
      <span className="settings-row-control">
        <input className="settings-switch" type="checkbox" data-testid={`${testId}-${kind}`} checked={checked} disabled={disabled} onChange={(event) => onChange(kind, event.target.checked)} />
      </span>
    </label>
  )
}

/**
 * Delete browsing data and Clear on exit share one list of categories
 * (shared/browsing-data), so what each removes is defined once.
 */
export function BrowsingDataSettings({ clearOnExit, onClearOnExitChange }: {
  clearOnExit: readonly BrowsingDataKind[]
  onClearOnExitChange: (kinds: BrowsingDataKind[]) => void
}): JSX.Element {
  const confirm = useVastConfirm()
  const [range, setRange] = useState<BrowsingDataRange>('hour')
  const [selected, setSelected] = useState<ReadonlySet<BrowsingDataKind>>(() => new Set(DEFAULT_SELECTION))
  const [busy, setBusy] = useState(false)
  const kinds = BROWSING_DATA_KINDS.map((info) => info.kind).filter((kind) => selected.has(kind))
  const siteDataIgnoresRange = range !== 'all' && hasSiteBrowsingData(kinds)

  const toggle = (kind: BrowsingDataKind, checked: boolean): void => {
    setSelected((current) => {
      const next = new Set(current)
      if (checked) next.add(kind)
      else next.delete(kind)
      return next
    })
  }

  const run = async (): Promise<void> => {
    if (kinds.length === 0 || busy) return
    const rangeLabel = BROWSING_DATA_RANGES.find((item) => item.value === range)?.label.toLowerCase() ?? range
    const ok = await confirm(
      'Delete browsing data?',
      `${kinds.map((kind) => BROWSING_DATA_KINDS.find((info) => info.kind === kind)?.label).join(', ')} from ${rangeLabel} will be removed from every workspace and from Vast's automatic backups. This cannot be undone.`,
      'Delete data',
      { danger: true }
    )
    if (!ok) return
    setBusy(true)
    try {
      const result = await deleteBrowsingData({ kinds, range })
      showToast({
        tone: result.skipped > 0 ? 'warning' : 'success',
        title: 'Browsing data deleted',
        message: result.skipped > 0
          ? `${result.skipped} backup ${result.skipped === 1 ? 'file' : 'files'} could not be read and ${result.skipped === 1 ? 'was' : 'were'} left unchanged.`
          : 'The selected data was removed.',
        durationMs: 6_000
      })
    } catch (error) {
      showToast({ tone: 'error', title: 'Browsing data not deleted', message: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }

  const changeExit = (kind: BrowsingDataKind, checked: boolean): void => {
    const next = new Set(clearOnExit)
    if (checked) next.add(kind)
    else next.delete(kind)
    onClearOnExitChange(EXIT_KINDS.map((info) => info.kind).filter((item) => next.has(item)))
  }

  return (
    <>
      <div className="settings-card mt-3.5" data-testid="browsing-data-card">
        <h3 className="settings-card-title">Delete browsing data</h3>
        <div className="settings-rows">
          <div className="settings-row">
            <span className="settings-row-label settings-select-title">Time range</span>
            <span className="settings-row-control">
              <VastSelect value={range} options={RANGE_OPTIONS} onChange={setRange} ariaLabel="Time range" className="settings-select-control" dataSettingsSelect="Time range" />
            </span>
          </div>
          {BROWSING_DATA_KINDS.map((info) => (
            <KindRow key={info.kind} kind={info.kind} label={info.label} help={info.help} checked={selected.has(info.kind)} disabled={busy} testId="browsing-data-kind" onChange={toggle} />
          ))}
        </div>
        <div className="browsing-data-actions">
          <p className="browsing-data-note" aria-live="polite">
            {siteDataIgnoresRange
              ? 'Cookies, site storage and cached files carry no dates, so they are removed for all time.'
              : 'Applies to every workspace. Extension data, bookmarks and saved sign-ins are kept.'}
          </p>
          <VastButton variant="danger" size="sm" data-testid="browsing-data-delete" disabled={busy || kinds.length === 0} onClick={() => void run()}>
            <Eraser className="h-4 w-4" />
            {busy ? 'Deleting...' : 'Delete data'}
          </VastButton>
        </div>
      </div>
      <div className="settings-card mt-3.5" data-testid="clear-on-exit-card">
        <h3 className="settings-card-title">Clear when Vast closes</h3>
        <div className="settings-rows">
          {EXIT_KINDS.map((info) => (
            <KindRow key={info.kind} kind={info.kind} label={info.label} help={info.help} checked={clearOnExit.includes(info.kind)} testId="clear-on-exit-kind" onChange={changeExit} />
          ))}
        </div>
        <p className="browsing-data-note mt-2">If Vast does not close normally, the selected data is cleared the next time it starts, before any page loads.</p>
      </div>
    </>
  )
}
