import { Check, ChevronDown } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { usePresence, useRetained } from '../../lib/motion'

export interface VastSelectOption<T extends string | number = string> {
  value: T
  label: string
  description?: string
  disabled?: boolean
  icon?: ReactNode
}

export type VastSelectSize = 'short' | 'medium' | 'long'

interface VastSelectProps<T extends string | number> {
  value: T
  options: readonly VastSelectOption<T>[]
  onChange: (value: T) => void
  ariaLabel: string
  disabled?: boolean
  placeholder?: string
  className?: string
  buttonClassName?: string
  menuClassName?: string
  size?: VastSelectSize
  dataSettingsSelect?: string
}

interface MenuPosition {
  left: number
  edge: number
  width: number
  rowHeight: number
  maxHeight: number
  placement: 'top' | 'bottom'
  font: string
  paddingInline: string
  columnGap: string
}

const viewportPadding = 10

function enabledOptionIndexes<T extends string | number>(options: readonly VastSelectOption<T>[]): number[] {
  return options.flatMap((option, index) => option.disabled ? [] : [index])
}

export function VastSelect<T extends string | number>({
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
  placeholder = 'Select',
  className = '',
  buttonClassName = '',
  menuClassName = '',
  size,
  dataSettingsSelect
}: VastSelectProps<T>): JSX.Element {
  const controlId = useId().replace(/:/g, '')
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const typeaheadRef = useRef('')
  const typeaheadTimerRef = useRef<number | undefined>(undefined)
  const [open, setOpen] = useState(false)
  const [highlightedIndex, setHighlightedIndex] = useState(0)
  const [position, setPosition] = useState<MenuPosition | null>(null)
  const selectedIndex = Math.max(0, options.findIndex((option) => option.value === value))
  const active = options[selectedIndex]
  const enabledIndexes = useMemo(() => enabledOptionIndexes(options), [options])

  const close = useCallback((restoreFocus = false) => {
    setOpen(false)
    setPosition(null)
    if (restoreFocus) window.requestAnimationFrame(() => buttonRef.current?.focus())
  }, [])

  const calculatePosition = useCallback(() => {
    const button = buttonRef.current
    if (!button) return
    const rect = button.getBoundingClientRect()
    const viewportHeight = window.innerHeight
    // Overlap the trigger border by one pixel so both surfaces share a seam.
    const availableBelow = viewportHeight - rect.bottom + 1 - viewportPadding
    const availableAbove = rect.top + 1 - viewportPadding
    const estimatedHeight = options.length * rect.height
    const placement: MenuPosition['placement'] = availableBelow < Math.min(180, estimatedHeight) && availableAbove > availableBelow ? 'top' : 'bottom'
    const availableHeight = placement === 'bottom' ? availableBelow : availableAbove
    const { font, paddingInline, columnGap } = getComputedStyle(button)
    setPosition({
      left: rect.left,
      edge: placement === 'bottom' ? rect.bottom - 1 : viewportHeight - rect.top - 1,
      width: rect.width,
      rowHeight: rect.height,
      maxHeight: Math.max(0, Math.min(304, availableHeight)),
      placement,
      font,
      paddingInline,
      columnGap
    })
  }, [options.length])

  const openMenu = useCallback((preferredIndex = selectedIndex) => {
    if (disabled || enabledIndexes.length === 0) return
    const initial = options[preferredIndex]?.disabled ? enabledIndexes[0] : preferredIndex
    setHighlightedIndex(initial)
    setOpen(true)
  }, [disabled, enabledIndexes, options, selectedIndex])

  const choose = useCallback((index: number) => {
    const option = options[index]
    if (!option || option.disabled) return
    onChange(option.value)
    close(true)
  }, [close, onChange, options])

  const moveHighlight = useCallback((direction: 1 | -1) => {
    if (enabledIndexes.length === 0) return
    const current = enabledIndexes.indexOf(highlightedIndex)
    const base = current >= 0 ? current : 0
    const next = (base + direction + enabledIndexes.length) % enabledIndexes.length
    setHighlightedIndex(enabledIndexes[next])
  }, [enabledIndexes, highlightedIndex])

  useLayoutEffect(() => {
    if (!open) return
    calculatePosition()
    const update = (): void => calculatePosition()
    const onScroll = (event: Event): void => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return
      update()
    }
    window.addEventListener('resize', update)
    window.addEventListener('scroll', onScroll, true)
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update)
    if (buttonRef.current) observer?.observe(buttonRef.current)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', onScroll, true)
      observer?.disconnect()
    }
  }, [calculatePosition, open])

  const menuOpen = open && position !== null
  useEffect(() => {
    if (!menuOpen) return
    const frame = window.requestAnimationFrame(() => {
      menuRef.current?.focus({ preventScroll: true })
      menuRef.current?.querySelector<HTMLElement>(`[data-option-index="${highlightedIndex}"]`)?.scrollIntoView({ block: 'nearest' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [menuOpen, highlightedIndex])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return
      close()
    }
    const onBlur = (): void => close()
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('blur', onBlur)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [close, open])

  useEffect(() => () => {
    if (typeaheadTimerRef.current !== undefined) window.clearTimeout(typeaheadTimerRef.current)
  }, [])

  const onButtonKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (disabled) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      openMenu(event.key === 'ArrowDown' ? selectedIndex : enabledIndexes.at(-1) ?? selectedIndex)
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      open ? close() : openMenu()
    } else if (event.key === 'Escape' && open) {
      event.preventDefault()
      close()
    }
  }

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveHighlight(event.key === 'ArrowDown' ? 1 : -1)
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      const index = event.key === 'Home' ? enabledIndexes[0] : enabledIndexes.at(-1)
      if (index !== undefined) setHighlightedIndex(index)
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      choose(highlightedIndex)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      close(true)
      return
    }
    if (event.key === 'Tab') {
      close()
      return
    }
    if (event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return
    typeaheadRef.current += event.key.toLocaleLowerCase()
    if (typeaheadTimerRef.current !== undefined) window.clearTimeout(typeaheadTimerRef.current)
    typeaheadTimerRef.current = window.setTimeout(() => { typeaheadRef.current = '' }, 650)
    const match = options.findIndex((option) => !option.disabled && option.label.toLocaleLowerCase().startsWith(typeaheadRef.current))
    if (match >= 0) setHighlightedIndex(match)
  }

  // Keep the last edge attached during exit and update placement without replaying the entrance.
  const presence = usePresence(menuOpen)
  const shownPosition = useRetained(position, presence.mounted)
  const menuMotionRef = presence.ref('select')
  const setMenuElement = useCallback((element: HTMLDivElement | null) => {
    menuRef.current = element
    menuMotionRef(element)
  }, [menuMotionRef])
  const menuStyle: CSSProperties | undefined = shownPosition ? {
    left: shownPosition.left,
    [shownPosition.placement === 'bottom' ? 'top' : 'bottom']: shownPosition.edge,
    width: shownPosition.width,
    maxHeight: shownPosition.maxHeight,
    font: shownPosition.font,
    '--vast-select-row-height': `${shownPosition.rowHeight}px`,
    '--vast-select-row-padding': shownPosition.paddingInline,
    '--vast-select-row-gap': shownPosition.columnGap
  } as CSSProperties : undefined
  const shell = buttonRef.current?.closest('.app-shell')
  // The menu portals to document.body, outside the app shell that carries the
  // user accent variables; re-declare them here so accent styling follows.
  const portalAccentStyle = (() => {
    if (!presence.mounted || !shell) return undefined
    const computed = getComputedStyle(shell)
    const accent = computed.getPropertyValue('--vast-accent').trim()
    if (!accent) return undefined
    const accentSecondary = computed.getPropertyValue('--vast-accent-secondary').trim()
    return { '--vast-accent': accent, '--vast-accent-secondary': accentSecondary } as CSSProperties
  })()
  const portalThemeClass = shell?.classList.contains('light-theme')
    ? 'light-theme'
    : shell?.classList.contains('dim-theme') ? 'dim-theme' : 'dark-theme'

  return (
    <div
      className={`vast-select-control ${size ? `vast-select-size-${size}` : ''} ${className}`.trim()}
      data-vast-select={ariaLabel}
      data-vast-select-size={size}
      data-settings-select={dataSettingsSelect}
      onClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <button
        ref={buttonRef}
        id={`${controlId}-button`}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${controlId}-listbox` : undefined}
        data-select-placement={shownPosition?.placement}
        className={`vast-select-button ${buttonClassName}`.trim()}
        onClick={() => open ? close() : openMenu()}
        onKeyDown={onButtonKeyDown}
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          {active?.icon && <span className="vast-select-leading-icon">{active.icon}</span>}
          <span className={`truncate ${active ? '' : 'text-vast-soft'}`}>{active?.label ?? placeholder}</span>
        </span>
        <span className="vast-select-trailing-icon" aria-hidden="true">
          <ChevronDown className={`h-4 w-4 transition-transform duration-150 ${open ? 'rotate-180' : ''}`} />
        </span>
      </button>
      {presence.mounted && shownPosition && createPortal(
        <div className={portalThemeClass} data-vast-select-portal-theme style={{ display: 'contents', ...portalAccentStyle }}>
          <div
            ref={setMenuElement}
            id={`${controlId}-listbox`}
            role="listbox"
            tabIndex={-1}
            aria-label={ariaLabel}
            aria-activedescendant={`${controlId}-option-${highlightedIndex}`}
            className={`vast-select-menu ${menuClassName}`.trim()}
            style={menuStyle}
            data-placement={shownPosition.placement}
            data-motion-side={shownPosition.placement === 'bottom' ? 'below' : 'above'}
            onKeyDown={onMenuKeyDown}
          >
            {options.map((option, index) => {
              const selected = option.value === value
              const highlighted = index === highlightedIndex
              return (
                <button
                  key={option.value}
                  id={`${controlId}-option-${index}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  aria-disabled={option.disabled || undefined}
                  disabled={option.disabled}
                  data-value={option.value}
                  data-option-index={index}
                  className={`vast-select-option${highlighted ? ' is-highlighted' : ''}`}
                  onMouseEnter={() => !option.disabled && setHighlightedIndex(index)}
                  onClick={() => choose(index)}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    {option.icon && <span className="vast-select-leading-icon">{option.icon}</span>}
                    <span className="vast-select-option-copy">
                      <span className="vast-select-option-label" title={option.label}>{option.label}</span>
                      {option.description && <span className="vast-select-description" title={option.description}>{option.description}</span>}
                    </span>
                  </span>
                  <span className="vast-select-check" aria-hidden="true">{selected && <Check className="h-4 w-4" />}</span>
                </button>
              )
            })}
          </div>
        </div>,
        document.body
      )}
    </div>
  )
}
