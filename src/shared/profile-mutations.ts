import type { BrowserSettings, PersistedData } from './types.ts'

export const profileCollections = [
  'workspaces', 'tabGroups', 'tabs', 'recentlyClosedTabs', 'bookmarks', 'bookmarkFolders',
  'history', 'downloads', 'notes', 'readingList', 'quickLinks', 'siteMemory', 'todos',
  'macros', 'macroLogs', 'sessionSnapshots'
] as const
export type ProfileCollection = typeof profileCollections[number]
export const deferredProfileFields = ['notes', 'macroLogs', 'sessionSnapshots'] as const
export type DeferredProfileData = Pick<PersistedData, typeof deferredProfileFields[number]>

const rendererFields = new Set([
  'activeWorkspaceId', 'activeSidePanel', 'sidePanelOpen', 'sidebarCollapsed', 'focusMode',
  'splitView', 'recentCommandIds', 'onboarding'
])
const collectionNames = new Set<string>(profileCollections)
const invalidKeys = new Set(['__proto__', 'prototype', 'constructor'])

interface CollectionMutation {
  put: Array<[string, unknown]>
  remove: string[]
  order?: string[]
}

export interface ProfileMutation {
  fields: Record<string, unknown>
  removeFields: string[]
  collections: Partial<Record<ProfileCollection, CollectionMutation>>
}

interface RendererCollectionMutation extends CollectionMutation {
  added: string[]
  edit: Array<[string, string[]]>
}

type SettingMutation = { path: [string] | [string, string]; value?: unknown }
export interface RendererProfileMutation {
  generation: number
  fields: Record<string, unknown>
  removeFields: string[]
  collections: Partial<Record<ProfileCollection, RendererCollectionMutation>>
  settings: SettingMutation[]
}

export function profileGeneration(data: PersistedData): number {
  return data.importState?.generation ?? 0
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Normal navigation keeps references to unrelated records. Walk values only
// when identities differ, treating absent and undefined JSON fields alike.
export function sameProfileValue(before: unknown, after: unknown): boolean {
  if (before === after) return true
  if (Array.isArray(before) && Array.isArray(after)) {
    return before.length === after.length && before.every((value, index) => sameProfileValue(value, after[index]))
  }
  if (!record(before) || !record(after)) return false
  for (const [key, value] of Object.entries(before)) {
    if (!sameProfileValue(value, Object.hasOwn(after, key) ? after[key] : undefined)) return false
  }
  return Object.entries(after).every(([key, value]) => value === undefined || Object.hasOwn(before, key))
}

function recordIdentity(name: ProfileCollection, item: unknown): string {
  if (!record(item)) throw new Error('Invalid profile collection record.')
  const value = name === 'siteMemory' ? item.origin : item.id
  if (typeof value !== 'string' || !value) throw new Error('Profile collection record has no identity.')
  return value
}

function keyedRecords(name: ProfileCollection, records: readonly unknown[]): Map<string, unknown> {
  const next = new Map<string, unknown>()
  const occurrences = new Map<string, number>()
  for (const item of records) {
    const identity = recordIdentity(name, item)
    const ordinal = occurrences.get(identity) ?? 0
    occurrences.set(identity, ordinal + 1)
    // Legacy snapshots could contain duplicate identifiers. Preserve their
    // records and ordering without making ordinary identifiers ambiguous.
    next.set(ordinal === 0 && !identity.includes('\0') ? identity : JSON.stringify([identity, ordinal]) + '\0', item)
  }
  return next
}

function collectionMutation(name: ProfileCollection, before: readonly unknown[] | undefined, after: readonly unknown[]): RendererCollectionMutation | undefined {
  if (before === after) return undefined
  const previous = keyedRecords(name, before ?? [])
  const current = keyedRecords(name, after)
  const put: Array<[string, unknown]> = []
  const added: string[] = []
  const edit: RendererCollectionMutation['edit'] = []
  const remove: string[] = []
  const order = [...current.keys()]
  for (const [key, value] of current) {
    if (!previous.has(key)) {
      added.push(key)
      put.push([key, value])
    } else if (!sameProfileValue(previous.get(key), value)) {
      const old = previous.get(key) as Record<string, unknown>
      const next = value as Record<string, unknown>
      const fields = [...new Set([...Object.keys(old), ...Object.keys(next)])]
        .filter((field) => !invalidKeys.has(field) && !sameProfileValue(old[field], next[field]))
      if (fields.length) {
        put.push([key, value])
        edit.push([key, fields])
      }
    }
  }
  for (const key of previous.keys()) if (!current.has(key)) remove.push(key)
  const orderChanged = !before || !sameProfileValue([...previous.keys()], order)
  if (!put.length && !remove.length && !orderChanged) return undefined
  return { put, added, edit, remove, ...(orderChanged ? { order } : {}) }
}

export function diffNativeProfile(before: PersistedData | null, after: PersistedData): ProfileMutation {
  const fields: Record<string, unknown> = Object.create(null)
  const removeFields: string[] = []
  const collections: ProfileMutation['collections'] = {}
  const previous = before as Record<string, unknown> | null
  const current = after as unknown as Record<string, unknown>
  for (const key of new Set([...Object.keys(previous ?? {}), ...Object.keys(current)])) {
    if (key === 'startupRecovery' || collectionNames.has(key)) continue
    if (current[key] === undefined) {
      if (previous?.[key] !== undefined) removeFields.push(key)
    } else if (!sameProfileValue(previous?.[key], current[key])) {
      fields[key] = current[key]
    }
  }
  for (const name of profileCollections) {
    const mutation = collectionMutation(name, before?.[name], after[name])
    if (mutation) {
      const { put, remove, order } = mutation
      collections[name] = { put, remove, order }
    }
  }
  return { fields, removeFields, collections }
}

export function hasNativeProfileMutation(change: ProfileMutation): boolean {
  return Object.keys(change.fields).length > 0 || change.removeFields.length > 0 || Object.keys(change.collections).length > 0
}

function changedSettings(before: BrowserSettings, after: BrowserSettings): SettingMutation[] {
  if (before === after) return []
  const previous = before as unknown as Record<string, unknown>
  const current = after as unknown as Record<string, unknown>
  const settings: SettingMutation[] = []
  for (const key of new Set([...Object.keys(previous), ...Object.keys(current)])) {
    const left = previous[key]
    const right = current[key]
    if (left === right) continue
    if (record(left) && record(right)) {
      for (const child of new Set([...Object.keys(left), ...Object.keys(right)])) {
        if (key === 'security' && child === 'sitePermissions') continue
        if (!sameProfileValue(left[child], right[child])) settings.push({ path: [key, child], value: right[child] })
      }
    } else if (key !== 'security' && !sameProfileValue(left, right)) {
      settings.push({ path: [key], value: right })
    }
  }
  return settings
}

export function diffRendererProfile(before: PersistedData, after: PersistedData): RendererProfileMutation {
  const fields: Record<string, unknown> = Object.create(null)
  const removeFields: string[] = []
  const previous = before as unknown as Record<string, unknown>
  const current = after as unknown as Record<string, unknown>
  for (const key of rendererFields) {
    if (sameProfileValue(previous[key], current[key])) continue
    if (current[key] === undefined) removeFields.push(key)
    else fields[key] = current[key]
  }
  const collections: RendererProfileMutation['collections'] = {}
  for (const name of profileCollections) {
    if (name === 'downloads') continue
    const change = collectionMutation(name, before[name], after[name])
    if (change) collections[name] = change
  }
  return { generation: profileGeneration(after), fields, removeFields, collections, settings: changedSettings(before.settings, after.settings) }
}

export function applyRendererProfileMutation(current: PersistedData, payload: unknown): PersistedData {
  const invalid = (): never => { throw new Error('Invalid profile mutation.') }
  if (!record(payload) || !Number.isSafeInteger(payload.generation) || !record(payload.fields)
    || !Array.isArray(payload.removeFields) || !record(payload.collections) || !Array.isArray(payload.settings)) return invalid()
  const change = payload as unknown as RendererProfileMutation
  if (change.generation !== profileGeneration(current)) {
    throw new Error('Stale storage import generation. Reload the current profile before saving.')
  }
  const next: PersistedData = { ...current }
  const writable = next as unknown as Record<string, unknown>
  for (const [key, value] of Object.entries(change.fields)) {
    if (!rendererFields.has(key)) return invalid()
    writable[key] = value
  }
  for (const key of change.removeFields) {
    if (key !== 'onboarding') return invalid()
    delete next.onboarding
  }
  for (const [key, mutation] of Object.entries(change.collections)) {
    if (!collectionNames.has(key) || key === 'downloads' || !record(mutation)) return invalid()
    const { put, remove, order, added, edit } = mutation
    if (!validKeys(remove) || !validKeys(added) || (order !== undefined && !validKeys(order))
      || !Array.isArray(put) || put.length > 10_000 || !Array.isArray(edit) || edit.length > put.length) return invalid()
    const name = key as ProfileCollection
    const data = keyedRecords(name, current[name])
    const addedKeys = new Set(added)
    const editedFields = new Map<string, string[]>()
    for (const item of edit) {
      if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string' || !validKeys(item[1])
        || item[1].length > 128 || item[1].some((field) => invalidKeys.has(field)) || editedFields.has(item[0])) return invalid()
      editedFields.set(item[0], item[1])
    }
    for (const id of remove) data.delete(id)
    for (const pair of put) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') return invalid()
      const [id, value] = pair
      const identity = recordIdentity(name, value)
      if (id !== identity && (!id.endsWith('\0') || !id.startsWith(JSON.stringify([identity]).slice(0, -1) + ','))) return invalid()
      const existing = data.get(id)
      if (addedKeys.has(id)) {
        if (!existing) data.set(id, value)
      } else if (record(existing) && record(value)) {
        const fields = editedFields.get(id)
        if (!fields) return invalid()
        const merged = { ...existing }
        for (const field of fields) {
          if (Object.hasOwn(value, field)) merged[field] = value[field]
          else delete merged[field]
        }
        data.set(id, merged)
      }
    }
    if (!order) {
      writable[key] = [...data.values()]
      continue
    }
    const merged: unknown[] = []
    for (const id of order) {
      if (!data.has(id)) continue
      merged.push(data.get(id))
      data.delete(id)
    }
    writable[key] = merged.concat([...data.values()])
  }
  if (change.settings.length > 400) return invalid()
  if (change.settings.length) {
    const settings = { ...current.settings } as unknown as Record<string, unknown>
    for (const mutation of change.settings) {
      if (!record(mutation) || !Array.isArray(mutation.path) || ![1, 2].includes(mutation.path.length)
        || !mutation.path.every((key) => typeof key === 'string' && !invalidKeys.has(key))) return invalid()
      const [section, property] = mutation.path
      if (!Object.hasOwn(settings, section) || (section === 'security' && (!property || property === 'sitePermissions'))) return invalid()
      if (property) {
        const old = settings[section]
        if (!record(old)) return invalid()
        settings[section] = { ...old, [property]: mutation.value }
      } else {
        settings[section] = mutation.value
      }
    }
    next.settings = settings as unknown as BrowserSettings
  }
  return next
}

function validKeys(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 10_000
    && value.every((key) => typeof key === 'string' && key.length > 0 && key.length <= 4096)
}
