const legacyUpgradeUrl = 'vast://upgrade'
const retiredReaderUrl = 'vast://reader'
const newTabUrl = 'vast://newtab'
const videoAudioUrl = 'vast://avidae'

function migrateVideoAudioTitle(title: string): string {
  return title === 'Avidae' || title.startsWith('Avidae —')
    ? title.replace(/^Avidae/, 'Video & Audio')
    : title
}

export function migrateLegacyInternalUrl(url: string): string {
  return url === legacyUpgradeUrl || url === retiredReaderUrl ? newTabUrl : url
}

export function migrateLegacyInternalTab<T extends { title: string; url: string }>(tab: T): T {
  const url = migrateLegacyInternalUrl(tab.url)
  const title = url !== tab.url ? 'New tab' : url === videoAudioUrl ? migrateVideoAudioTitle(tab.title) : tab.title
  return url === tab.url && title === tab.title ? stripRetiredReaderState(tab) : stripRetiredReaderState({ ...tab, title, url })
}

export function stripRetiredReaderState<T extends object>(value: T): T {
  if (!Object.hasOwn(value, 'readerMode')) return value
  const next = { ...value } as T & { readerMode?: boolean }
  delete next.readerMode
  return next
}

export function migrateLegacySessionSnapshot<
  T extends { activeUrl?: string; tabs?: Array<{ title: string; url: string }> }
>(snapshot: T): T {
  const activeUrl = snapshot.activeUrl ? migrateLegacyInternalUrl(snapshot.activeUrl) : undefined
  const tabs = snapshot.tabs?.map(migrateLegacyInternalTab)
  if (activeUrl === snapshot.activeUrl && tabs?.every((tab, index) => tab === snapshot.tabs?.[index]) !== false) return snapshot
  return { ...snapshot, activeUrl, tabs }
}
