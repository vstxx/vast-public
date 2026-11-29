import { sitePermissionLabel } from '../../../shared/permission-labels'
import type { SiteInformation, SitePermissionKind } from '../../../shared/types'
import { VastSelect, type VastSelectOption } from '../ui/VastSelect'

type Decision = 'allow' | 'block'
type RowSetting = Decision | 'visit'

const decisionOptions: readonly VastSelectOption<RowSetting>[] = [
  { value: 'allow', label: 'Allow' },
  { value: 'block', label: 'Block' }
]
const visitOptions: readonly VastSelectOption<RowSetting>[] = [
  { value: 'visit', label: 'This visit' },
  ...decisionOptions
]

interface Row {
  kind: SitePermissionKind
  setting: RowSetting
  embeddingOrigin?: string
}

/**
 * Site information's permission rows for the open site: stored decisions
 * (this private workspace's in-memory ones when private), one-time grants and
 * file access. Every change goes to the main process, which updates open
 * pages' PermissionStatus at once.
 */
export function SitePermissionControls({ info, webContentsId, onChanged }: { info: SiteInformation; webContentsId: number; onChanged: () => void }): JSX.Element | null {
  const origin = info.origin
  if (!origin) return null
  const stored = info.privateSession ? info.privatePermissions ?? [] : info.permissions
  const rows: Row[] = stored.map((item) => ({ kind: item.permission, setting: item.setting, embeddingOrigin: item.embeddingOrigin }))
  for (const kind of info.visitPermissions ?? []) {
    if (!rows.some((row) => row.kind === kind && !row.embeddingOrigin)) rows.push({ kind, setting: 'visit' })
  }
  const editable = info.fileAccess?.editable ?? []
  const change = (kind: SitePermissionKind | undefined, setting: Decision | undefined, embeddingOrigin?: string): void => {
    void window.vast.privacy.changeSitePermission({ webContentsId, origin, kind, setting, embeddingOrigin }).then(onChanged)
  }
  if (rows.length === 0 && editable.length === 0) {
    return <div className="text-[13px] text-vast-soft">No permissions changed for this site{info.privateSession ? ' in this private workspace' : ''}.</div>
  }
  return (
    <div className="space-y-1.5">
      {rows.map((row) => (
        <div key={`${row.kind}-${row.embeddingOrigin ?? ''}`} className="flex items-center justify-between gap-3">
          <span className="min-w-0 truncate" title={row.embeddingOrigin ? `On ${row.embeddingOrigin}` : undefined}>
            {sitePermissionLabel(row.kind)}{row.embeddingOrigin ? <span className="text-vast-soft"> · on {row.embeddingOrigin.replace(/^https?:\/\//, '')}</span> : null}
          </span>
          <VastSelect
            value={row.setting}
            options={row.setting === 'visit' ? visitOptions : decisionOptions}
            ariaLabel={`${sitePermissionLabel(row.kind)} for ${origin}`}
            onChange={(next) => { if (next !== 'visit') change(row.kind, next, row.embeddingOrigin) }}
          />
        </div>
      ))}
      {editable.length > 0 && (
        <div className="flex items-start justify-between gap-3">
          <span className="min-w-0">
            Can edit
            {editable.slice(0, 3).map((path) => <span key={path} className="block truncate text-[12px] text-vast-soft" title={path}>{path}</span>)}
            {editable.length > 3 && <span className="block text-[12px] text-vast-soft">and {editable.length - 3} more</span>}
          </span>
          <button
            type="button"
            className="shrink-0 rounded-control px-2 py-1 text-[12px] text-vast-cyan hover:bg-white/10"
            onClick={() => void window.vast.privacy.revokeFileAccess(webContentsId, origin).then(onChanged)}
          >
            Revoke
          </button>
        </div>
      )}
      <button
        type="button"
        className="mt-1 w-full rounded-control border border-white/8 px-2 py-1.5 text-[12px] text-vast-soft transition hover:bg-white/10 hover:text-white"
        onClick={() => change(undefined, undefined)}
      >
        Reset permissions
      </button>
    </div>
  )
}
