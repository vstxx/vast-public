export type SettingsSearchSectionId =
  | 'Appearance'
  | 'Advanced'
  | 'Labs'
  | 'Network'
  | 'Developer'
  | 'Privacy'
  | 'Spoofing'
  | 'Security'
  | 'Site Data'
  | 'Search'
  | 'Downloads'
  | 'Automation'
  | 'Workspaces'
  | 'Shortcuts'
  | 'Data'

type SearchDefinition = readonly [label: string, ...aliases: string[]]

export interface SettingsSearchEntry {
  section: SettingsSearchSectionId
  label: string
  aliases: readonly string[]
}

export interface SettingsSearchResult extends SettingsSearchEntry {
  score: number
  matchedAlias?: string
}

const groups: Record<SettingsSearchSectionId, readonly SearchDefinition[]> = {
  Appearance: [
    ['Appearance', 'display look visuals wyglad wygląd interfejs'],
    ['Layout', 'tab layout vertical horizontal purist rozmieszczenie układ zakladki zakładki'],
    ['Theme', 'dark light dim mode color scheme motyw tryb ciemny jasny'],
    ['Force dark mode on websites', 'website dark mode night pages ciemne strony nocny tryb ciemny stron'],
    ['New Tab background', 'wallpaper canvas backdrop custom image tlo tło'],
    ['Accent color', 'primary colour highlight kolor akcentu'],
    ['Secondary accent', 'second accent colour drugi kolor'],
    ['Background tint', 'canvas color tlo kolor'],
    ['Surface tint', 'panel surface color kolor paneli'],
    ['Sidebar density', 'vertical tabs workspaces compact comfortable spacing gestosc gęstość paska'],
    ['Side panel mode', 'sidebar notes bookmarks history dock beside floating pinned overlay auto panel boczny przypiety przypięty'],
    ['Side panel width', 'sidebar panel size szerokosc szerokość'],
    ['Side panel labels', 'sidebar section icons text names etykiety panelu'],
    ['Corner radius', 'roundness rounded corners zaokraglenie zaokrąglenie'],
    ['Background blur', 'blur dim backdrop behind dialogs settings palette rozmycie tla tła'],
    ['Transparency', 'opacity see-through translucent glass side panel menus popovers notifications przezroczystosc przezroczystość'],
    ['Frost', 'glassiness frosted glass blur acrylic szklo szkło matowe'],
    ['Glow', 'neon bloom poswiata poświata'],
    ['Borders', 'outlines obramowanie ramki'],
    ['Shadow depth', 'shadows elevation cien cienie'],
    ['Gradients', 'gradient intensity przejscia kolorow'],
    ['Panel opacity', 'panel transparency przezroczystosc panelu'],
    ['Saturation', 'color intensity nasycenie'],
    ['Motion', 'animations motion transitions enhanced standard off reduced ruch animacje'],
    ['Opening animation', 'startup splash launch animation animacja startowa'],
    ['Opening sound', 'startup audio launch sound dzwiek startowy'],
    ['Bookmarks bar', 'favorites bar pasek zakladek ulubione'],
    ['Show bookmarks bar only on New Tab', 'new tab favorites only zakladki tylko nowa karta'],
    ['Clean toolbar icons', 'minimal toolbar buttons icons no background czyste ikony paska bez tla'],
    ['Visual style', 'window effects appearance style styl wizualny']
  ],
  Advanced: [
    ['Advanced', 'power user zaawansowane'],
    ['Check spelling', 'spellcheck spell checker dictionary language misspelled sprawdzanie pisowni slownik'],
    ['Compact sidebar', 'ui density vertical tabs tight spacing kompaktowy pasek boczny'],
    ['Memory target (best effort)', 'ram limit memory pressure memory target limit pamieci pamięci'],
    ['Hibernate after minutes', 'sleep inactive tabs timeout uspij karty hibernacja'],
    ['Discard after minutes', 'unload inactive tabs timeout odrzuc karty zwolnij ram'],
    ['Keep pinned tabs awake', 'never unload pinned przypiete karty aktywne'],
    ['Confirm before closing many tabs', 'close warning bulk tabs ostrzezenie zamykanie wielu kart'],
    ['Confirm before deleting workspace', 'workspace delete warning potwierdzenie usuniecia przestrzeni'],
    ['Show advanced More actions', 'more menu extra actions wiecej akcji'],
    ['Show internal pages in command palette', 'vast pages commands internal command menu'],
    ['Experimental features', 'experiments beta flags funkcje eksperymentalne'],
    ['Developer Mode', 'dev mode tools tryb programisty'],
    ['Labs', 'experimental programs lab laboratorium']
  ],
  Labs: [
    ['Labs', 'experimental features feature flags laboratorium eksperymenty'],
    ['Video & Audio', 'media downloader video audio av idae pobieranie filmow muzyki'],
    ['Network Devices', 'lan devices discovery urzadzenia sieciowe'],
    ['Automation', 'macros automate workflow automatyzacja makra'],
    ['Diagnostics', 'advanced debug diagnostics logs troubleshooting diagnostyka'],
    ['Spoofing', 'tools fingerprint identity user agent privacy spoofing maskowanie'],
    ['Agentic Use', 'local AI agent browser control CLI shell permissions']
  ],
  Network: [
    ['Network Devices', 'lan local devices discovery siec urzadzenia sieciowe'],
    ['Enable Network Devices', 'turn on lan discovery wlacz urzadzenia sieciowe'],
    ['Allow local scans', 'scan lan network skanowanie sieci lokalnej'],
    ['Passive mDNS / SSDP discovery', 'bonjour upnp passive discovery wykrywanie pasywne'],
    ['Active local probing', 'probe hosts active scan aktywne skanowanie'],
    ['Remember devices', 'save discovered devices zapamietaj urzadzenia'],
    ['Show raw metadata', 'device details raw data surowe metadane'],
    ['Probe timeout', 'network scan timeout limit czasu skanowania'],
    ['Probe concurrency', 'parallel scan workers rownolegle skanowanie'],
    ['Open Network Devices', 'device list network page lista urzadzen'],
    ['Clear network cache', 'forget devices reset discovery wyczysc cache sieci']
  ],
  Developer: [
    ['Developer', 'dev tools debugging programista'],
    ['Enable Developer Mode', 'turn on devtools wlacz tryb programisty'],
    ['Open tab DevTools', 'inspect webview chromium console developer tools'],
    ['Reload active webview', 'refresh current page przeladuj strone'],
    ['Reload app chrome', 'refresh vast ui restart renderer przeladuj interfejs'],
    ['Copy debug report', 'support report diagnostics clipboard raport bledu'],
    ['Open Diagnostics', 'runtime diagnostics troubleshooting diagnostyka'],
    ['Copy diagnostics', 'copy system info debug data'],
    ['Vast version', 'app build release version wersja aplikacji'],
    ['Electron version', 'electron runtime version'],
    ['Chromium version', 'chrome engine version silnik'],
    ['Node version', 'nodejs runtime version'],
    ['Active URL', 'current page address aktywny adres']
  ],
  Privacy: [
    ['Privacy', 'tracking protection prywatnosc prywatność'],
    ['Vast Services', 'relay privacy notice support service data telemetry'],
    ['Privacy Notice', 'vast privacy policy relay data disclosure'],
    ['Review site data', 'local website storage cookies permissions'],
    ['Block common trackers', 'anti tracking tracker blocker blokowanie sledzenia'],
    ['Clean tracking parameters while opening links', 'strip utm clean url remove tracking link tracking czysc linki'],
    ['Also remove affiliate parameters', 'strip affiliate referral links usun afiliacje'],
    ['Block third-party cookies', 'cross site cookies tracking cookies blokuj ciasteczka'],
    ['Cookie/login exceptions (domains, comma-separated)', 'cookie allowlist login exceptions wyjatki logowania'],
    ['Fingerprinting', 'browser fingerprint canvas protection odcisk przegladarki'],
    ['WebRTC', 'ip leak rtc network privacy wyciek ip'],
    ['Fingerprinting exceptions (domains, comma-separated)', 'fingerprint allowlist wyjatki fingerprintingu'],
    ['WebRTC exceptions (domains, comma-separated)', 'rtc allowlist wyjatki webrtc'],
    ['Open WebRTC leak test', 'test ip leak browserleaks sprawdz wyciek'],
    ['Workspace history', 'cover history fake browsing history disable history globally stop browsing history record off noise decoy privacy falszywa historia wylacz historie'],
    ['Cover routine', 'cover history everyday work learning'],
    ['Cover language', 'cover history english polish'],
    ['Cover history length', 'cover history days range'],
    ['Make new workspaces temporary by default', 'private ephemeral incognito workspace prywatne przestrzenie'],
    ['Disable recently closed tabs', 'no closed tab log wylacz ostatnio zamkniete'],
    ['Disable page text capture', 'stop indexing page content wylacz zapis tekstu stron'],
    ['Disable favicons', 'no site icons wylacz ikony stron'],
    ['Delete browsing data', 'clear browsing data history cookies cache erase wipe usun dane przegladania wyczysc'],
    ['Time range', 'last hour 24 hours 7 days 4 weeks all time zakres czasu'],
    ['Browsing history', 'visited pages visit counts clear history usun historie'],
    ['Download history', 'downloads list clear downloads historia pobierania'],
    ['Site Memory', 'per site zoom mute side panel remembered pamiec stron'],
    ['Session snapshots', 'session timeline workspace snapshots migawki sesji'],
    ['Recently closed tabs', 'reopen closed tabs ostatnio zamkniete karty'],
    ['Cookies', 'sign out logins ciasteczka'],
    ['Site storage', 'local storage indexeddb service workers dane witryn'],
    ['Cached files', 'cache images scripts code cache pamiec podreczna'],
    ['Site permissions', 'reset permissions allow block uprawnienia stron'],
    ['Clear when Vast closes', 'clear on exit shutdown delete cookies history on close czysc dane przy wyjsciu']
  ],
  Spoofing: [
    ['Spoofing', 'fingerprint identity masking maskowanie tozsamosci'],
    ['Enabled', 'enable spoofing wlacz maskowanie'],
    ['Browser brand', 'browser profile chrome firefox safari marka przegladarki'],
    ['Languages', 'locale accept language jezyki'],
    ['Timezone', 'time zone strefa czasowa'],
    ['Do Not Track', 'dnt privacy request nie sledz'],
    ['Custom user agent', 'ua browser identity wlasny user agent'],
    ['CPU cores', 'hardware concurrency processor rdzenie procesora'],
    ['Device memory GB', 'ram navigator memory pamiec urzadzenia'],
    ['Touch points', 'touchscreen max touch dotyk ekran dotykowy'],
    ['WebGL vendor', 'gpu manufacturer graphics fingerprint producent karty'],
    ['WebGL renderer', 'gpu model graphics fingerprint karta graficzna'],
    ['Location', 'geolocation gps spoof fake location lokalizacja'],
    ['Latitude', 'gps north south szerokosc geograficzna'],
    ['Longitude', 'gps east west dlugosc geograficzna'],
    ['Accuracy meters', 'gps precision dokladnosc lokalizacji'],
    ['Reset spoofing', 'restore fingerprint defaults resetuj maskowanie'],
    ['Use Warsaw profile', 'poland polish location warszawa profil']
  ],
  Security: [
    ['Security', 'protection safety bezpieczenstwo'],
    ['Remember site sign-ins', 'password manager http basic auth sign in login username saved site sign-ins hasla logowanie'],
    ['Saved site sign-ins', 'password manager saved passwords logins delete export website passwords hasla menedzer'],
    ['HTTPS-only mode', 'secure connections force https tylko https'],
    ['Secure DNS', 'dns over https doh cloudflare google quad9 resolver encrypted dns bezpieczny dns'],
    ['External link confirmation', 'open other apps protocol warning potwierdz linki zewnetrzne'],
    ['Dangerous download warnings', 'malware executable download alert ostrzezenia pobierania'],
    ['Reset security settings', 'restore protection defaults resetuj bezpieczenstwo'],
    ['Unsafe protocols', 'blocked schemes dangerous links niebezpieczne protokoly'],
    ['WebSecurity', 'same origin cors electron web security'],
    ['Sandbox', 'electron isolation piaskownica']
  ],
  'Site Data': [
    ['Site Data / Permissions', 'website storage permissions dane stron uprawnienia'],
    ['Open Diagnostics & Site Data', 'site storage inspector diagnostics dane witryn'],
    ['Browsing data', 'delete clear cache storage cookies history wyczysc dane przegladania'],
    ['Camera', 'webcam permission aparat kamera uprawnienie'],
    ['Microphone', 'mic permission mikrofon uprawnienie'],
    ['Location', 'geolocation gps permission lokalizacja uprawnienie'],
    ['Notifications', 'push alerts permission powiadomienia uprawnienie'],
    ['Clipboard', 'copy paste permission schowek uprawnienie'],
    ['Fullscreen', 'full screen permission pelny ekran uprawnienie'],
    ['Mouse pointer lock', 'pointer lock mouse capture cursor games remote desktop kursor mysz blokada uprawnienie'],
    ['Keyboard lock', 'keyboard capture system keys alt tab windows key remote desktop klawiatura blokada uprawnienie'],
    ['Window management', 'multi monitor multiple displays screens second screen placement wiele monitorow ekrany uprawnienie'],
    ['Per-site permissions', 'website exceptions origin overrides uprawnienia witryn'],
    ['Revoke', 'remove site permission cofnij uprawnienie']
  ],
  Search: [
    ['Search and Startup', 'search engine launch new tab wyszukiwanie uruchamianie'],
    ['Search engine', 'google duckduckgo brave perplexity youtube wikipedia provider wyszukiwarka'],
    ['Startup', 'launch open behavior start uruchamianie'],
    ['New tab layout', 'dashboard blank workspace homepage nowa karta wyglad'],
    ['Compact dashboard cards', 'small new tab widgets kompaktowe kafelki'],
    ['Show quick links', 'new tab shortcuts speed dial szybkie linki'],
    ['Show recent pages', 'new tab history ostatnie strony'],
    ['Show bookmarks', 'new tab favorites zakladki na nowej karcie'],
    ['Show to-do', 'new tab tasks todo zadania'],
    ['Show notes', 'new tab notes notatki'],
    ['Show recently closed', 'new tab closed tabs ostatnio zamkniete'],
    ['Show workspace summary', 'new tab workspace overview podsumowanie przestrzeni'],
    ['Show session timeline', 'new tab browsing timeline os czasu sesji'],
    ['Restore previous session', 'continue tabs after restart przywroc poprzednia sesje'],
    ['Hibernate inactive tabs', 'sleep tabs memory saver uspij nieaktywne karty'],
    ['Default browser', 'set as default make default windows http https domyslna przegladarka']
  ],
  Downloads: [
    ['Downloads', 'downloads pobieranie pobrania'],
    ['Download folder', 'location path default destination save files change folder katalog folder pobierania lokalizacja'],
    ['Ask where to save each file', 'ask before downloading prompt save as automatic downloads pytaj gdzie zapisac plik automatyczne pobieranie']
  ],
  Automation: [
    ['Automation', 'macros workflows automatyzacja makra'],
    ['Open Automation', 'automation page macro editor otworz automatyzacje'],
    ['Run first macro', 'execute workflow uruchom makro'],
    ['Macros installed', 'macro count installed workflows zainstalowane makra'],
    ['Automation model', 'local visible user controlled security model']
  ],
  Workspaces: [
    ['Workspaces', 'profiles containers spaces przestrzenie robocze'],
    ['New workspace', 'create profile add space nowa przestrzen'],
    ['Rename workspace', 'change profile name zmien nazwe przestrzeni'],
    ['Customize workspace', 'workspace icon color appearance dostosuj przestrzen'],
    ['Delete workspace', 'remove profile usun przestrzen'],
    ['Identity', 'session storage isolation profile tozsamosc sesja'],
    ['Network route', 'proxy connection routing trasa sieciowa'],
    ['Proxy URL', 'proxy server socks http serwer proxy'],
    ['Proxy bypass rules', 'no proxy exceptions wyjatki proxy']
  ],
  Shortcuts: [
    ['Keyboard Shortcuts', 'hotkeys key bindings skroty klawiszowe'],
    ['Reset shortcuts', 'restore hotkeys defaults resetuj skroty']
  ],
  Data: [
    ['Data', 'storage profile backup dane kopia profil'],
    ['Current Vast data directory', 'profile folder user data location folder danych'],
    ['Open data folder', 'show profile directory otworz folder danych'],
    ['Change Vast data directory', 'move profile storage location zmien folder danych'],
    ['Clear history', 'delete browsing history wyczysc historie'],
    ['Session timeline', 'browsing activity history os czasu sesji'],
    ['Export all Vast data', 'full backup migrate archive eksport kopia danych'],
    ['Import Vast data', 'restore full backup migrate import przywroc dane'],
    ['Backup report', 'migration result backup status raport kopii']
  ]
}

export const settingsSearchCatalog: readonly SettingsSearchEntry[] = (
  Object.entries(groups) as Array<[SettingsSearchSectionId, readonly SearchDefinition[]]>
).flatMap(([section, definitions]) => definitions.map(([label, ...aliases]) => ({ section, label, aliases })))

export function normalizeSettingsSearchText(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[łŁ]/g, 'l')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

function editDistanceWithin(left: string, right: string, limit: number): number | undefined {
  if (Math.abs(left.length - right.length) > limit) return undefined
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex]
    let rowMinimum = current[0]
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const cost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1
      const value = Math.min(
        previous[rightIndex] + 1,
        current[rightIndex - 1] + 1,
        previous[rightIndex - 1] + cost
      )
      current.push(value)
      rowMinimum = Math.min(rowMinimum, value)
    }
    if (rowMinimum > limit) return undefined
    previous = current
  }
  return previous[right.length] <= limit ? previous[right.length] : undefined
}

function wordMatchScore(token: string, word: string): number {
  if (token === word) return 32
  if (word.startsWith(token) && token.length >= 2) return 25 - Math.min(8, word.length - token.length)
  if (token.startsWith(word) && word.length >= 4) return 16 - Math.min(6, token.length - word.length)
  if (word.includes(token) && token.length >= 3) return 13
  const limit = token.length >= 7 ? 2 : token.length >= 4 ? 1 : 0
  if (limit === 0) return 0
  const distance = editDistanceWithin(token, word, limit)
  return distance === undefined ? 0 : 11 - (distance * 3)
}

function phraseScore(query: string, text: string, label: boolean): number {
  if (!text) return 0
  if (text === query) return label ? 240 : 190
  if (text.startsWith(query)) return label ? 185 : 145
  if (text.includes(query)) return label ? 150 : 115
  return 0
}

function scoreEntry(entry: SettingsSearchEntry, normalizedQuery: string): SettingsSearchResult | undefined {
  const label = normalizeSettingsSearchText(entry.label)
  const aliases = entry.aliases.map((alias) => ({ original: alias, normalized: normalizeSettingsSearchText(alias) }))
  let score = phraseScore(normalizedQuery, label, true)
  let matchedAlias: string | undefined

  for (const alias of aliases) {
    const aliasScore = phraseScore(normalizedQuery, alias.normalized, false)
    if (aliasScore > score) {
      score = aliasScore
      matchedAlias = alias.original
    }
  }

  const queryTokens = normalizedQuery.split(' ').filter(Boolean)
  const labelWords = label.split(' ').filter(Boolean)
  const aliasWords = aliases.flatMap((alias) => alias.normalized.split(' ').filter(Boolean))
  let tokenScore = 0
  for (const token of queryTokens) {
    const bestLabelScore = Math.max(0, ...labelWords.map((word) => wordMatchScore(token, word)))
    const bestAliasScore = Math.max(0, ...aliasWords.map((word) => wordMatchScore(token, word)))
    const best = Math.max(bestLabelScore + (bestLabelScore > 0 ? 5 : 0), bestAliasScore)
    if (best <= 0) return undefined
    tokenScore += best
  }

  score += tokenScore
  if (!matchedAlias && phraseScore(normalizedQuery, label, true) === 0) {
    matchedAlias = aliases.find((alias) => normalizedQuery.split(' ').every((token) =>
      alias.normalized.split(' ').some((word) => wordMatchScore(token, word) > 0)
    ))?.original
  }
  return { ...entry, score, matchedAlias }
}

export function searchSettings(
  query: string,
  allowedSections?: ReadonlySet<SettingsSearchSectionId>,
  extraEntries: readonly SettingsSearchEntry[] = [],
  limit = 24
): SettingsSearchResult[] {
  const normalizedQuery = normalizeSettingsSearchText(query)
  if (!normalizedQuery) return []
  return [...settingsSearchCatalog, ...extraEntries]
    .filter((entry) => !allowedSections || allowedSections.has(entry.section))
    .map((entry) => scoreEntry(entry, normalizedQuery))
    .filter((result): result is SettingsSearchResult => Boolean(result))
    .sort((left, right) => right.score - left.score || left.label.localeCompare(right.label))
    .slice(0, Math.max(1, limit))
}
