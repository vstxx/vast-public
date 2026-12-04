// Serialized into a Chromium isolated world. Page scripts cannot modify this
// world's prototypes or the reference table. Its output is untrusted data.
export function operateOnDocument(command: string, args: Record<string, any>, origin: string) {
  if (self.origin !== origin || location.origin !== origin) return { error: 'SCOPE_CHANGED' }
  const world = globalThis as typeof globalThis & {
    vastAgentRefs?: { next: number; ids: WeakMap<Element, string>; elements: Map<string, WeakRef<Element>> }
    vastAgentWaits?: Map<string, () => void>
  }
  const refs = world.vastAgentRefs ??= { next: 0, ids: new WeakMap(), elements: new Map() }
  const trim = (value: string | null | undefined, length = 200) => (value ?? '').replace(/\s+/g, ' ').trim().slice(0, length)
  const visible = (el: Element) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible'
  const visit = function* (root: Document | ShadowRoot): Generator<Element> {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const el = node as Element
      yield el
      if (el.shadowRoot) yield* visit(el.shadowRoot)
    }
  }
  const matches = (selector: string, limit: number) => {
    const found: Element[] = []
    let inspected = 0
    for (const el of visit(document)) {
      if (++inspected > 30_000) break
      if (el.matches(selector) && visible(el)) found.push(el)
      if (found.length === limit) break
    }
    return found
  }
  const role = (el: Element) => el.getAttribute('role') ?? (
    el.matches('a[href]') ? 'link' : el.matches('button') ? 'button'
      : el.matches('input[type=checkbox]') ? 'checkbox' : el.matches('input[type=radio]') ? 'radio'
      : el.matches('input[type=button],input[type=submit],input[type=reset]') ? 'button'
      : el.matches('input[type=file]') ? 'file'
      : el.matches('select') ? 'combobox' : el.matches('input,textarea,[contenteditable]') ? 'textbox'
      : /^H[1-6]$/.test(el.tagName) ? 'heading' : el.tagName.toLowerCase()
  )
  const name = (el: Element) => {
    const labelled = el.getAttribute('aria-labelledby')?.split(/\s+/).map((id) =>
      (el.getRootNode() as Document | ShadowRoot).getElementById(id)?.textContent).join(' ')
    const labels = 'labels' in el ? [...((el as HTMLInputElement).labels ?? [])].map((label) => label.innerText).join(' ') : ''
    return trim(el.getAttribute('aria-label') || labelled || labels || el.getAttribute('placeholder') ||
      el.getAttribute('alt') || el.getAttribute('title') ||
      (el.matches('input[type=submit],input[type=button]') ? (el as HTMLInputElement).value : undefined) ||
      (el instanceof HTMLElement ? el.innerText : el.textContent))
  }
  const href = (el: Element) => {
    try {
      const url = new URL(el.getAttribute('href') ?? '', location.href)
      return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href.slice(0, 2048) : undefined
    } catch { return undefined }
  }
  const ref = (el: Element) => {
    let id = refs.ids.get(el)
    if (!id || !refs.elements.has(id)) {
      id = (++refs.next).toString(36)
      refs.ids.set(el, id)
      refs.elements.set(id, new WeakRef(el))
    }
    while (refs.elements.size > 2000) refs.elements.delete(refs.elements.keys().next().value!)
    return id
  }
  const inspect = (el: Element) => ({
    ref: ref(el),
    role: role(el),
    name: name(el),
    ...(el.matches('a[href]') ? { href: href(el) } : {}),
    ...(el.matches(':disabled,[aria-disabled=true]') ? { disabled: true } : {}),
    ...(el.matches('input[type=checkbox],input[type=radio]') ? { checked: (el as HTMLInputElement).checked } : {}),
    ...(el.matches('[aria-expanded]') ? { expanded: el.getAttribute('aria-expanded') === 'true' } : {}),
    ...(el instanceof HTMLSelectElement ? {
      options: [...el.options].slice(0, 50).map((option) => ({ value: trim(option.value, 128), label: trim(option.label), selected: option.selected }))
    } : {})
  })
  const summarizeTarget = (el: Element) => {
    const formControl = el as HTMLButtonElement
    const submit = el.matches('button:not([type]),button[type=submit],input[type=submit],input[type=image]') && Boolean(formControl.form)
    return {
      role: role(el), name: name(el),
      href: el.matches('a[href]') ? new URL(el.getAttribute('href')!, location.href).href : undefined,
      form: formControl.form ? (el.hasAttribute('formaction') ? formControl.formAction : formControl.form.action) : undefined,
      submit,
      sensitive: el.matches('input[type=password],input[autocomplete^=cc-],input[autocomplete=one-time-code]'),
      file: el.matches('input[type=file]')
    }
  }

  if (command === 'page.snapshot') {
    const selector = 'a[href],button,input:not([type=hidden]),textarea,select,summary,[role],[tabindex],[contenteditable],h1,h2,h3,h4,h5,h6,p,li'
    return matches(selector, args.limit).map(inspect)
  }
  if (command === 'page.dom') {
    return matches(args.selector, args.limit).map((el) => ({
      ...inspect(el),
      tag: el.tagName.toLowerCase(),
      attributes: [...el.attributes].filter((attr) => /^(id|class|type|name|role|aria-[\w-]+|data-test(?:id)?)$/.test(attr.name))
        .slice(0, 24).map((attr) => [attr.name, trim(attr.value)])
    }))
  }
  if (command === 'page.extract') {
    const els = matches(args.selector ?? (args.kind === 'links' ? 'a[href]' : args.kind === 'tables' ? 'tr' : 'body'), args.limit)
    if (args.kind === 'links') return els.filter((el) => el.matches('a[href]')).map((el) => ({ text: name(el), href: href(el) }))
    if (args.kind === 'tables') return els.flatMap((el) => el.matches('tr') ? [el] : [...el.querySelectorAll('tr')])
      .slice(0, args.limit).map((row) => [...row.children].slice(0, 32).map((cell) => trim((cell as HTMLElement).innerText)))
    return els.map((el) => trim((el as HTMLElement).innerText ?? el.textContent, 12_000)).join('\n').slice(0, 24_000)
  }
  if (command === 'page.selection') return trim(getSelection()?.toString(), 4000)
  if (command === 'page.cancel-wait') {
    world.vastAgentWaits?.get(args.id)?.()
    return { cancelled: true }
  }
  if (command === 'page.wait') {
    const waits = world.vastAgentWaits ??= new Map()
    const check = () => (matches(args.selector, 1).length === 1) !== (args.state === 'hidden')
    if (check()) return { matched: true }
    return new Promise((resolve) => {
      const finish = (matched: boolean) => {
        waits.delete(args.id)
        observer.disconnect()
        clearTimeout(timer)
        document.removeEventListener('transitionend', checkChange, true)
        document.removeEventListener('animationend', checkChange, true)
        resolve({ matched })
      }
      const checkChange = () => {
        observeRoots()
        if (check()) finish(true)
      }
      const observer = new MutationObserver(checkChange)
      const roots = new WeakSet<Node>()
      const observe = (root: Node) => {
        if (roots.has(root)) return
        observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true })
        roots.add(root)
      }
      const observeRoots = () => {
        observe(document)
        let count = 0
        for (const element of visit(document)) {
          if (++count > 30_000) break
          if (element.shadowRoot) observe(element.shadowRoot)
        }
      }
      const timer = setTimeout(() => finish(false), args.timeout)
      waits.set(args.id, () => finish(false))
      observeRoots()
      document.addEventListener('transitionend', checkChange, true)
      document.addEventListener('animationend', checkChange, true)
    })
  }

  const el = refs.elements.get(args.ref)?.deref()
  if (command === 'page.scroll' && !args.ref) {
    scrollBy({ left: args.x ?? 0, top: args.y, behavior: 'instant' })
    return { done: true }
  }
  if (!el?.isConnected) return { error: 'STALE_ELEMENT' }
  if (!visible(el) || el.closest('[inert]') || el.matches(':disabled,[aria-disabled=true]')) return { error: 'ELEMENT_UNAVAILABLE' }
  if (command === 'page.target') return summarizeTarget(el)
  if (args.expected) {
    const current = summarizeTarget(el)
    if (Object.entries(current).some(([field, value]) => value !== args.expected[field])) return { error: 'STALE_ELEMENT' }
  }
  if (command === 'page.point') {
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const rect = el.getBoundingClientRect()
    const left = Math.max(0, rect.left)
    const top = Math.max(0, rect.top)
    const right = Math.min(innerWidth, rect.right)
    const bottom = Math.min(innerHeight, rect.bottom)
    if (left >= right || top >= bottom) return { error: 'ELEMENT_UNAVAILABLE' }
    const x = (left + right) / 2
    const y = (top + bottom) / 2
    const root = el.getRootNode() as Document | ShadowRoot
    if (!el.contains(root.elementFromPoint(x, y))) return { error: 'ELEMENT_UNAVAILABLE' }
    return { x, y }
  }
  if (command === 'page.upload-node') return el.matches('input[type=file]') ? el : null
  if (command === 'page.click') {
    if (!(el instanceof HTMLElement) || el.matches('input[type=file]')) return { error: 'USE_UPLOAD' }
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    el.click()
  } else if (command === 'page.fill' || command === 'page.type') {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (el.readOnly || (el instanceof HTMLInputElement && !/^(text|search|email|url|tel|password|number)$/.test(el.type))) {
        return { error: 'NOT_EDITABLE' }
      }
      const position = el.selectionStart ?? el.value.length
      const end = el.selectionEnd ?? position
      const value = command === 'page.fill' ? args.text : el.value.slice(0, position) + args.text + el.value.slice(end)
      const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
      if (!el.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, composed: true, cancelable: true, data: args.text, inputType: 'insertText' }))) {
        return { error: 'NOT_EDITABLE' }
      }
      Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(el, value)
      if (el.selectionStart !== null) el.setSelectionRange(command === 'page.fill' ? value.length : position + args.text.length, command === 'page.fill' ? value.length : position + args.text.length)
    } else if (el instanceof HTMLElement && el.isContentEditable) {
      el.textContent = command === 'page.fill' ? args.text : (el.textContent ?? '') + args.text
    } else return { error: 'NOT_EDITABLE' }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: args.text, inputType: 'insertText' }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  } else if (command === 'page.select') {
    if (!(el instanceof HTMLSelectElement) || (!el.multiple && args.values.length !== 1)) return { error: 'NOT_EDITABLE' }
    if (args.values.some((value: string) => ![...el.options].some((option) => option.value === value && !option.disabled && !option.closest('optgroup:disabled')))) {
      return { error: 'OPTION_UNAVAILABLE' }
    }
    for (const option of el.options) option.selected = args.values.includes(option.value)
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  } else if (command === 'page.scroll') {
    el.scrollBy({ left: args.x ?? 0, top: args.y, behavior: 'instant' })
  } else if (command === 'page.select-text') {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (el.matches('input[type=password],input[autocomplete^=cc-],input[autocomplete=one-time-code]')) return { error: 'NOT_EDITABLE' }
      if (el.selectionStart === null) return { error: 'NOT_EDITABLE' }
      el.select()
    } else {
      const range = document.createRange()
      range.selectNodeContents(el)
      getSelection()?.removeAllRanges()
      getSelection()?.addRange(range)
    }
  } else if (command === 'page.hover') {
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, composed: true, pointerType: 'mouse' }))
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, composed: true }))
    el.dispatchEvent(new MouseEvent('mouseenter'))
  } else if (command === 'page.drag') {
    const target = refs.elements.get(args.target)?.deref()
    if (!target?.isConnected || !visible(target)) return { error: 'STALE_ELEMENT' }
    const dataTransfer = new DataTransfer()
    const emit = (target: Element, type: string) =>
      target.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, composed: true, cancelable: true }))
    if (!emit(el, 'dragstart')) return { error: 'ELEMENT_UNAVAILABLE' }
    emit(target, 'dragenter')
    emit(target, 'dragover')
    emit(target, 'drop')
    emit(el, 'dragend')
  } else if (command === 'page.key') {
    const options = { key: args.key, bubbles: true, composed: true, cancelable: true }
    const proceed = el.dispatchEvent(new KeyboardEvent('keydown', options))
    if (proceed && args.key === 'Enter' && el.matches('input') && (el as HTMLInputElement).form) {
      ;(el as HTMLInputElement).form?.requestSubmit()
    }
    if (proceed && (args.key === 'Enter' || args.key === ' ') && el.matches('button,a[href]')) (el as HTMLElement).click()
    el.dispatchEvent(new KeyboardEvent('keyup', options))
  }
  return { done: true }
}
