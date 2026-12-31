/** Names of project folders, short but still telling same named projects apart. */

function baseOf(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

/** A short project name, with enough parent folders to tell same named projects apart. */
export function projectLabel(path: string, paths: string[]): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  const base = parts[parts.length - 1] ?? path
  const others = paths.filter((other) => other !== path)
  if (!others.some((other) => baseOf(other) === base)) return base
  for (let count = 2; count <= parts.length; count++) {
    const candidate = parts.slice(-count).join('/')
    const same = others.some((other) => other.split(/[\\/]/).filter(Boolean).slice(-count).join('/') === candidate)
    if (!same) return candidate
  }
  return path
}
