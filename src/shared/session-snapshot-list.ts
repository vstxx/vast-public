import type { SessionSnapshot } from './types.ts'

function sessionSnapshotSignature(snapshot: SessionSnapshot): string {
  return [
    snapshot.workspaceId ?? 'workspace',
    snapshot.activeUrl ?? '',
    ...(snapshot.tabs ?? []).map((tab) => `${tab.url}|${tab.pinned ? 1 : 0}|${tab.groupName ?? ''}`)
  ].join('::')
}

export function appendSessionSnapshot(current: SessionSnapshot[], snapshot: SessionSnapshot | null): SessionSnapshot[] {
  if (!snapshot) return current
  const latest = current[0]
  if (latest?.workspaceId === snapshot.workspaceId && latest?.trigger === snapshot.trigger &&
      snapshot.createdAt - latest.createdAt < 3 * 60_000 &&
      sessionSnapshotSignature(latest) === sessionSnapshotSignature(snapshot)) return current
  return [snapshot, ...current].slice(0, 80)
}

export function mergeDeferredSessionSnapshots(local: SessionSnapshot[], saved: SessionSnapshot[]): SessionSnapshot[] {
  const savedIds = new Set(saved.map(({ id }) => id))
  return local.reduceRight((snapshots, entry) => savedIds.has(entry.id) ? snapshots : appendSessionSnapshot(snapshots, entry), saved.slice(0, 80))
}
