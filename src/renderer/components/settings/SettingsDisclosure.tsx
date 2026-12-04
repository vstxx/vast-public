import { ChevronDown } from 'lucide-react'
import { useId, useState, type ReactNode } from 'react'

// Long lists in Settings (saved site sign-ins, per-site permissions) start
// collapsed behind a small "Show" link. The region opens with a CSS grid
// row transition (0fr -> 1fr): no height is measured in JavaScript and the
// list is laid out once, so nothing runs per frame but the browser's own
// transition. Collapsed content is inert and hidden, so it is skipped by
// Tab, screen readers and paint. Reduced motion and Vast's "Animations off"
// make it instant through the shared motion rules.

export function useSettingsDisclosure(initiallyOpen = false): { open: boolean; toggle: () => void; regionId: string } {
  const [open, setOpen] = useState(initiallyOpen)
  const regionId = useId()
  return { open, toggle: () => setOpen((value) => !value), regionId }
}

export function SettingsDisclosureToggle({
  open,
  count,
  regionId,
  onToggle,
  label
}: {
  open: boolean
  count: number
  regionId: string
  onToggle: () => void
  /** What the list holds, for screen readers ("saved sign-ins"). */
  label: string
}): JSX.Element {
  return (
    <button
      type="button"
      className="settings-disclosure-toggle"
      aria-expanded={open}
      aria-controls={regionId}
      aria-label={`${open ? 'Hide' : 'Show'} ${count} ${label}`}
      onClick={onToggle}
    >
      <span>{open ? 'Hide' : `Show ${count}`}</span>
      <ChevronDown className="settings-disclosure-chevron" aria-hidden="true" />
    </button>
  )
}

export function SettingsDisclosureRegion({ open, regionId, children }: { open: boolean; regionId: string; children: ReactNode }): JSX.Element {
  return (
    <div id={regionId} className="settings-disclosure" data-open={open ? 'true' : 'false'} inert={!open}>
      <div className="settings-disclosure-inner">{children}</div>
    </div>
  )
}
