import type { CoverHistorySettings, CoverLanguage, CoverRoutine } from './history-policy.ts'
import type { HistoryEntry, ID } from './types.ts'

type Page = readonly [title: string, url: string]
type Topic = readonly [query: string, ...pages: Page[]]

const topics: Record<CoverLanguage, Record<CoverRoutine, readonly Topic[]>> = {
  en: {
    everyday: [
      ['easy weeknight recipes', ['Weeknight dinners · BBC Good Food', 'https://www.bbcgoodfood.com/recipes/collection/quick-dinner-recipes'], ['Pasta recipes · BBC Good Food', 'https://www.bbcgoodfood.com/recipes/collection/pasta-recipes']],
      ['stargazing guide for beginners', ['NASA Skywatching', 'https://science.nasa.gov/skywatching/'], ['Stellarium Web', 'https://stellarium-web.org/']],
      ['how to get started with houseplants', ['Houseplants · RHS', 'https://www.rhs.org.uk/plants/types/houseplants']],
      ['public domain audiobooks', ['LibriVox', 'https://librivox.org/'], ['Project Gutenberg', 'https://www.gutenberg.org/']],
      ['find a walking route', ['OpenStreetMap', 'https://www.openstreetmap.org/'], ['Wikivoyage', 'https://en.wikivoyage.org/']]
    ],
    work: [
      ['how to make a pivot table in Excel', ['Microsoft Excel help', 'https://support.microsoft.com/en-us/excel'], ['Microsoft Excel', 'https://excel.cloud.microsoft/']],
      ['project status report template', ['Atlassian templates', 'https://www.atlassian.com/software/confluence/templates'], ['Notion templates', 'https://www.notion.com/templates']],
      ['how to share a calendar with a team', ['Google Calendar Help', 'https://support.google.com/calendar/'], ['Microsoft Outlook help', 'https://support.microsoft.com/en-us/outlook']],
      ['write accessible presentation slides', ['W3C accessibility fundamentals', 'https://www.w3.org/WAI/fundamentals/'], ['Microsoft PowerPoint help', 'https://support.microsoft.com/en-us/powerpoint']],
      ['convert time zones for a meeting', ['World Clock · timeanddate.com', 'https://www.timeanddate.com/worldclock/'], ['Time Zone Converter', 'https://www.timeanddate.com/worldclock/converter.html']]
    ],
    learning: [
      ['CSS grid layout examples', ['CSS grid layout · MDN', 'https://developer.mozilla.org/en-US/docs/Web/CSS/CSS_grid_layout'], ['Grid · web.dev', 'https://web.dev/learn/css/grid']],
      ['python list comprehensions examples', ['Data Structures · Python Tutorial', 'https://docs.python.org/3/tutorial/datastructures.html'], ['Python Tutor', 'https://pythontutor.com/']],
      ['learn linear algebra visually', ['Linear algebra · Khan Academy', 'https://www.khanacademy.org/math/linear-algebra'], ['3Blue1Brown', 'https://www.3blue1brown.com/']],
      ['learn to use git branches', ['Git branching · Pro Git', 'https://git-scm.com/book/en/v2/Git-Branching-Branches-in-a-Nutshell'], ['Learn Git Branching', 'https://learngitbranching.js.org/']],
      ['how does a solar eclipse work', ['Eclipses · NASA', 'https://science.nasa.gov/eclipses/'], ['Solar eclipse · Wikipedia', 'https://en.wikipedia.org/wiki/Solar_eclipse']]
    ]
  },
  pl: {
    everyday: [
      ['przepisy na szybki obiad', ['Kwestia Smaku', 'https://www.kwestiasmaku.com/'], ['AniaGotuje', 'https://aniagotuje.pl/']],
      ['prognoza pogody na weekend', ['Pogoda IMGW', 'https://meteo.imgw.pl/'], ['Mapa turystyczna', 'https://mapa-turystyczna.pl/']],
      ['darmowe audiobooki po polsku', ['Wolne Lektury', 'https://wolnelektury.pl/'], ['Polona', 'https://polona.pl/']],
      ['jak zacząć obserwować nocne niebo', ['Urania – Postępy Astronomii', 'https://www.urania.edu.pl/'], ['Stellarium Web', 'https://stellarium-web.org/']],
      ['pomysły na weekend w Polsce', ['Polska.travel', 'https://www.polska.travel/'], ['OpenStreetMap', 'https://www.openstreetmap.org/']]
    ],
    work: [
      ['jak zrobić tabelę przestawną w Excelu', ['Pomoc dotycząca programu Excel', 'https://support.microsoft.com/pl-pl/excel'], ['Microsoft Excel', 'https://excel.cloud.microsoft/']],
      ['jak udostępnić kalendarz zespołowi', ['Kalendarz Google – pomoc', 'https://support.google.com/calendar/?hl=pl'], ['Pomoc dotycząca programu Outlook', 'https://support.microsoft.com/pl-pl/outlook']],
      ['jak przygotować prezentację dostępną cyfrowo', ['Dostępność cyfrowa – Gov.pl', 'https://www.gov.pl/web/dostepnosc-cyfrowa'], ['Pomoc dotycząca programu PowerPoint', 'https://support.microsoft.com/pl-pl/powerpoint']],
      ['terminy ustawowych dni wolnych od pracy', ['Dni wolne od pracy – Wikipedia', 'https://pl.wikipedia.org/wiki/Dni_wolne_od_pracy_w_Polsce'], ['Serwis Rzeczypospolitej Polskiej', 'https://www.gov.pl/']],
      ['szablon raportu projektu', ['Canva po polsku', 'https://www.canva.com/pl_pl/'], ['Szablony Microsoft', 'https://create.microsoft.com/pl-pl']]
    ],
    learning: [
      ['jak działa siatka CSS', ['CSS · MDN', 'https://developer.mozilla.org/pl/docs/Web/CSS'], ['Kurs CSS · web.dev', 'https://web.dev/learn/css?hl=pl']],
      ['podstawy algebry liniowej', ['Khan Academy po polsku', 'https://pl.khanacademy.org/'], ['Algebra liniowa – Wikipedia', 'https://pl.wikipedia.org/wiki/Algebra_liniowa']],
      ['git gałęzie i scalanie', ['Pro Git po polsku', 'https://git-scm.com/book/pl/v2'], ['Learn Git Branching', 'https://learngitbranching.js.org/?locale=pl']],
      ['jak powstaje zaćmienie Słońca', ['Zaćmienie Słońca – Wikipedia', 'https://pl.wikipedia.org/wiki/Za%C4%87mienie_S%C5%82o%C5%84ca'], ['Urania – Postępy Astronomii', 'https://www.urania.edu.pl/']],
      ['darmowe kursy online po polsku', ['NAVOICA', 'https://navoica.pl/'], ['Zintegrowana Platforma Edukacyjna', 'https://zpe.gov.pl/']]
    ]
  }
}

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

function seededRandom(seed: string): () => number {
  let state = 0x811c9dc5
  for (const character of seed) state = Math.imul(state ^ character.charCodeAt(0), 0x01000193)
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x100000000
  }
}

export function generateCoverHistory(workspaceId: ID, settings?: CoverHistorySettings): HistoryEntry[] {
  if (!settings?.generation) return []
  const { seed, anchorAt } = settings.generation
  const random = seededRandom(seed + ':' + workspaceId)
  const catalog = topics[settings.language][settings.routine]
  const visits: HistoryEntry[] = []
  const counts = new Map<string, number>()
  const days = settings.days
  const anchorDay = Math.floor(anchorAt / DAY) * DAY
  const addVisit = ([title, url]: Page, time: number): void => {
    if (time > anchorAt || time <= anchorAt - days * DAY) return
    const visitCount = (counts.get(url) ?? 0) + 1
    counts.set(url, visitCount)
    visits.push({ id: `cover-${seed}-${visits.length}`, workspaceId, title, url, lastVisitedAt: time, visitCount })
  }
  let previousTopic: Topic | undefined
  for (let offset = days - 1; offset >= 0; offset--) {
    const day = anchorDay - offset * DAY
    const weekday = new Date(day).getUTCDay()
    const workday = weekday !== 0 && weekday !== 6
    if (offset > 1 && random() < (settings.routine === 'work' && !workday ? 0.9 : 0.35)) continue
    const topic = catalog[Math.floor(random() * catalog.length)]
    const hour = settings.routine === 'work' ? 8 + random() * 8 : 10 + random() * 11
    const start = day + Math.floor(hour * 60) * MINUTE
    const [query, ...pages] = topic
    addVisit([
      query + (settings.language === 'pl' ? ' – wyszukiwanie' : ' – search'),
      `https://www.google.com/search?${new URLSearchParams({ q: query, hl: settings.language })}`
    ], start)
    let time = start
    for (const page of pages) {
      time += (1 + Math.floor(random() * 8)) * MINUTE
      addVisit(page, time)
    }
    if (previousTopic && random() < 0.55) addVisit(previousTopic[1], time + (14 + Math.floor(random() * 25)) * MINUTE)
    previousTopic = topic
  }
  return visits.reverse()
}
