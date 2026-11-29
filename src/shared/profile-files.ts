export const profileDatabaseDirectory = 'ProfileStorage'

export function isNativeProfileArtifact(path: string): boolean {
  const root = path.split(/[\\/]/, 1)[0].toLowerCase()
  const name = profileDatabaseDirectory.toLowerCase()
  return root === name || root.startsWith(name + '.invalid-')
}
