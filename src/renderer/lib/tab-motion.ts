import { useLayoutEffect, useRef, type RefObject } from 'react'
import { selectActiveTab, useBrowserStore } from '../store/browser-store'
import { currentMotionLevel, repositionDuration } from './motion'

// FLIP motion for tab strips (horizontal, vertical sidebar, Purist). Right
// before the store changes which tabs show or their order, where each tab is
// on screen is recorded; after React renders, each tab slides from there to
// its new place. Tabs only ever translate (widths change through CSS), so
// contents never stretch, and nothing is measured unless something moved.
// Tabs outside the window are left alone, so long strips stay cheap.
//
// Opening and closing mirror one another and share the slide's timing, so
// edges stay together: a new tab unfolds from its leading edge while its
// neighbours make room, and a closed tab folds into its leading edge,
// underneath its neighbours, while they close the gap. Nothing floats over
// the strip, so tabs never overlap and a highlight never shows twice.

const knownTabs = new Set<string>()
const elements = new Map<string, HTMLElement>()
const MOTION_ID = 'vast-tab-motion'
const EASE_MOVE = 'cubic-bezier(0.2, 0.8, 0.2, 1)'
const MAX_GHOSTS = 24
const REVEAL_MASK = 'linear-gradient(#000 0 0)'
let positions: Map<string, { left: number; top: number }> | null = null
// False for the frame after a workspace switch: its tabs appear, they do not open.
let entering = true
let unsubscribe: (() => void) | undefined

type StoreState = ReturnType<typeof useBrowserStore.getState>

// What decides where tabs sit: their workspace, order, pinning and grouping.
function stripSignature(state: StoreState): string {
  let signature = `${state.activeWorkspaceId}#`
  for (const tab of state.tabs) signature += `${tab.id}:${tab.workspaceId}:${tab.pinned ? 1 : 0}:${tab.groupId ?? ''}|`
  return signature
}

function onScreen(rect: { left: number; top: number }, element: HTMLElement): boolean {
  return rect.top < window.innerHeight && rect.top + element.offsetHeight > 0 && rect.left < window.innerWidth && rect.left + element.offsetWidth > 0
}

function isVertical(element: Element): boolean {
  return Boolean(element.closest('[data-tab-sidebar]'))
}

// Whether any of the element shows inside the scrollers around it.
function visible(element: HTMLElement, rect: DOMRect): boolean {
  let top = 0
  let left = 0
  let right = window.innerWidth
  let bottom = window.innerHeight
  for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    const style = getComputedStyle(parent)
    if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
    const box = parent.getBoundingClientRect()
    top = Math.max(top, box.top)
    left = Math.max(left, box.left)
    right = Math.min(right, box.right)
    bottom = Math.min(bottom, box.bottom)
  }
  return right > rect.left && left < rect.right && bottom > rect.top && top < rect.bottom
}

// Where the ghost goes: right after the tab, or after the wrapper React
// removes with it, so the ghost takes the tab's place among its siblings.
function ghostAnchor(element: HTMLElement): HTMLElement {
  let anchor = element
  for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    if (getComputedStyle(parent).display !== 'contents' || parent.querySelectorAll('[data-tab-motion-id]').length !== 1) break
    anchor = parent
  }
  return anchor
}

// The element whose box lays the ghost out (display: contents wrappers have none).
function layoutParent(anchor: HTMLElement): HTMLElement | null {
  let parent = anchor.parentElement
  while (parent && getComputedStyle(parent).display === 'contents') parent = parent.parentElement
  return parent
}

const FROZEN_STYLES = [
  'background-color', 'background-image', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'color', 'opacity', 'padding-left', 'padding-right', 'box-shadow', 'visibility'
] as const
const ACTIVE_CLASSES = ['is-active', 'vast-tab-active']

// The snapshot keeps the exact look the tab had (hover included), since it
// no longer matches the strip's selectors; a selected tab keeps only its
// contents, because its highlight has already moved to the next tab.
function freezeLook(source: HTMLElement, ghost: HTMLElement, selected: boolean): void {
  const sources = [source, ...source.querySelectorAll<HTMLElement>('*:not(svg *)')]
  const copies = [ghost, ...ghost.querySelectorAll<HTMLElement>('*:not(svg *)')]
  sources.forEach((node, index) => {
    const copy = copies[index]
    if (!copy) return
    const computed = getComputedStyle(node)
    for (const property of FROZEN_STYLES) copy.style.setProperty(property, computed.getPropertyValue(property), 'important')
    copy.style.setProperty('transition', 'none', 'important')
    copy.style.setProperty('animation', 'none', 'important')
    if (!selected) return
    const highlighted = index === 0 || ACTIVE_CLASSES.some((name) => node.classList.contains(name)) || /surface/.test(node.getAttribute('class') ?? '')
    copy.classList.remove(...ACTIVE_CLASSES)
    copy.removeAttribute('aria-selected')
    if (!highlighted) return
    copy.style.setProperty('background-color', 'transparent', 'important')
    copy.style.setProperty('background-image', 'none', 'important')
    copy.style.setProperty('border-color', 'transparent', 'important')
    copy.style.setProperty('box-shadow', 'none', 'important')
  })
}

// A closed tab folds away in its own slot: a snapshot of it stays in the
// strip and shrinks to nothing, so the tabs after it (and the New tab button)
// follow through layout. They never overlap it, never get clipped by a strip
// that already shrank, and a strip scrolled to its end eases back instead of
// jumping. The tabs after it do not slide on top, because nothing moved yet.
function withdraw(element: HTMLElement, selected: boolean, duration: number): void {
  const rect = element.getBoundingClientRect()
  if (rect.width < 1 || rect.height < 1 || !visible(element, rect)) return
  const anchor = ghostAnchor(element)
  const container = layoutParent(anchor)
  if (!container) return
  const vertical = isVertical(element)
  const computed = getComputedStyle(element)
  const containerStyle = getComputedStyle(container)
  const flexRow = containerStyle.display.includes('flex') && !containerStyle.flexDirection.startsWith('column')
  const gap = Number.parseFloat(flexRow ? containerStyle.columnGap : containerStyle.rowGap) || 0

  // A last row in a spaced list leaves its predecessor's spacing behind once
  // it is gone; the ghost takes that back too.
  const previousSibling = !anchor.nextElementSibling && vertical ? anchor.previousElementSibling : null
  const orphanedSpacing = previousSibling ? Number.parseFloat(getComputedStyle(previousSibling).marginBottom) || 0 : 0

  const snapshot = element.cloneNode(true) as HTMLElement
  for (const node of [snapshot, ...snapshot.querySelectorAll('[data-tab-motion-id]')]) node.removeAttribute('data-tab-motion-id')
  snapshot.removeAttribute('draggable')
  freezeLook(element, snapshot, selected)
  Object.assign(snapshot.style, {
    position: 'relative', left: '0', top: '0', margin: '0', transform: 'none', flex: 'none',
    width: `${rect.width}px`, height: `${rect.height}px`, contentVisibility: 'visible'
  })

  const ghost = document.createElement('div')
  ghost.dataset.tabGhost = ''
  ghost.setAttribute('aria-hidden', 'true')
  ghost.inert = true
  Object.assign(ghost.style, {
    position: 'relative',
    flex: 'none',
    alignSelf: computed.alignSelf,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    marginTop: computed.marginTop,
    marginRight: computed.marginRight,
    marginBottom: computed.marginBottom,
    marginLeft: computed.marginLeft,
    overflow: 'hidden',
    pointerEvents: 'none'
  })
  ghost.append(snapshot)
  anchor.after(ghost)

  // The slot closes completely: size to zero, and the gap that followed the
  // tab is taken back with a matching negative margin, so removing the ghost
  // at the end moves nothing.
  const frames: Keyframe[] = vertical
    ? [
        { height: `${rect.height}px`, marginTop: computed.marginTop, marginBottom: computed.marginBottom },
        { height: '0px', marginTop: `${-orphanedSpacing}px`, marginBottom: `${-gap}px` }
      ]
    : [{ width: `${rect.width}px`, marginRight: computed.marginRight }, { width: '0px', marginRight: `${(Number.parseFloat(computed.marginLeft) || 0) * -1 - gap}px` }]
  const fold = ghost.animate(frames, { duration, easing: EASE_MOVE, fill: 'forwards' })
  ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: Math.round(duration * 0.75), easing: 'cubic-bezier(0.4, 0, 1, 1)', fill: 'forwards' })
  const remove = (): void => ghost.remove()
  fold.onfinish = remove
  fold.oncancel = remove
  // Only if the animation never finishes (a stalled or detached renderer).
  window.setTimeout(() => { if (fold.playState !== 'running') remove() }, duration + 1_000)
}

function capture(state: StoreState, previous: StoreState): void {
  const next = new Map<string, { left: number; top: number }>()
  for (const [id, element] of elements) {
    if (!element.isConnected) continue
    const rect = element.getBoundingClientRect()
    next.set(id, { left: rect.left, top: rect.top })
  }
  positions = next
  entering = state.activeWorkspaceId === previous.activeWorkspaceId
  if (entering && state.tabs.length < previous.tabs.length) {
    const remaining = new Set(state.tabs.map((tab) => tab.id))
    const selectedId = selectActiveTab(previous)?.id
    const duration = repositionDuration()
    let ghosts = 0
    for (const tab of previous.tabs) {
      if (ghosts >= MAX_GHOSTS) break
      const element = elements.get(tab.id)
      if (remaining.has(tab.id) || !element?.isConnected || element.closest('.no-motion')) continue
      withdraw(element, tab.id === selectedId, duration)
      ghosts += 1
    }
  }
  // Every strip has rendered the change by the next frame.
  window.requestAnimationFrame(() => {
    positions = null
    entering = true
  })
}

function watchStore(): void {
  if (unsubscribe) return
  unsubscribe = useBrowserStore.subscribe((state, previous) => {
    if (elements.size === 0 || currentMotionLevel() === 'off') return
    if (state.tabs === previous.tabs && state.tabGroups === previous.tabGroups && state.activeWorkspaceId === previous.activeWorkspaceId) return
    if (state.tabGroups !== previous.tabGroups || stripSignature(state) !== stripSignature(previous)) capture(state, previous)
  })
}

function runningMotion(element: HTMLElement): Animation | undefined {
  return element.getAnimations().find((animation) => animation.id === MOTION_ID)
}

function playMotion(element: HTMLElement, frames: Keyframe[], options: KeyframeAnimationOptions): void {
  const animation = element.animate(frames, options)
  animation.id = MOTION_ID
}

/**
 * Enter and reorder motion for a tab. `layoutKey` changes when the strip's
 * tabs or their order change, so title, loading or activation updates never
 * measure anything. Something that follows the tabs without being one (the
 * New tab button) passes `enter: false`, so it only ever slides.
 */
export function useTabMotion<T extends HTMLElement = HTMLButtonElement>(
  tabId: string,
  layoutKey: string,
  options: { enter?: boolean } = {}
): RefObject<T | null> {
  const ref = useRef<T | null>(null)
  const enter = options.enter ?? true

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return undefined
    watchStore()
    elements.set(tabId, element)
    return () => {
      if (elements.get(tabId) === element) elements.delete(tabId)
    }
  }, [tabId])

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const known = knownTabs.has(tabId)
    knownTabs.add(tabId)
    const duration = repositionDuration()
    if (!positions || !duration || element.closest('.no-motion')) return

    const first = positions.get(tabId)
    if (!first) {
      if (known || !enter || !entering) return
      const last = element.getBoundingClientRect()
      if (!onScreen(last, element)) return
      if (!isVertical(element)) {
        // In a row the new tab grows into its slot, the mirror of closing:
        // the tabs after it and the New tab button follow through layout, in
        // step with any CSS width change, so nothing jumps and then slides back.
        const container = layoutParent(element)
        const gap = container ? Number.parseFloat(getComputedStyle(container).columnGap) || 0 : 0
        const width = getComputedStyle(element).width
        playMotion(
          element,
          [
            { width: '0px', marginRight: `${-gap}px`, opacity: 0, offset: 0 },
            { opacity: 1, offset: 0.7 },
            { width, marginRight: '0px', opacity: 1, offset: 1 }
          ],
          { duration, easing: EASE_MOVE }
        )
        return
      }
      // In the sidebar a new row unfolds from its top edge while the rows below
      // slide down. A mask, not clip-path: a mask leaves hit-testing alone, so
      // the whole row (its close button too) takes clicks while it unfolds.
      const folded = '100% 0%'
      playMotion(
        element,
        [
          { opacity: 0, maskImage: REVEAL_MASK, maskRepeat: 'no-repeat', maskSize: folded, offset: 0 },
          { opacity: 1, offset: 0.65 },
          { opacity: 1, maskImage: REVEAL_MASK, maskRepeat: 'no-repeat', maskSize: '100% 100%', offset: 1 }
        ],
        { duration, easing: EASE_MOVE }
      )
      return
    }

    runningMotion(element)?.cancel()
    const last = element.getBoundingClientRect()
    const deltaX = first.left - last.left
    const deltaY = first.top - last.top
    if (Math.abs(deltaX) < 0.5 && Math.abs(deltaY) < 0.5) return
    if (!onScreen(first, element) && !onScreen(last, element)) return
    playMotion(
      element,
      [{ transform: `translate3d(${deltaX}px, ${deltaY}px, 0)` }, { transform: 'none' }],
      { duration, easing: EASE_MOVE }
    )
  }, [enter, tabId, layoutKey])

  return ref
}
