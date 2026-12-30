// The program that runs this plugin's own scripts: Orca's Electron binary in Node mode.
//
// That is usually `process.execPath`. On some installs Orca runs plugins in a second engine instead,
// a compiled Bun program (`resources/runtime/bun-aot/orca-runtime`, or a downloaded copy of it in the
// Orca profile). It runs only what is compiled into it: given a script it answers "Unknown command".
// So there the Electron binary of the same Orca is found and used.
import { existsSync } from 'node:fs'
import { posix, win32 } from 'node:path'

export type OrcaNodeOptions = {
  execPath?: string
  /** Whether this process is Orca's Bun engine. */
  bun?: boolean
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  exists?: (path: string) => boolean
}

export function inBunEngine(execPath: string = process.execPath): boolean {
  // The compiled runtime cannot execute scripts even if its host exposes Node-compatible metadata.
  const name = win32.basename(execPath).toLowerCase()
  return 'bun' in process.versions || name === 'orca-runtime' || name === 'orca-runtime.exe'
}

/** Orca's resources folder as the Bun engine knows it, or null. Orca names it; the bundled engine also sits inside it. */
export function engineResources(options: OrcaNodeOptions = {}): string | null {
  const platform = options.platform ?? process.platform
  const path = platform === 'win32' ? win32 : posix
  const named = ((options.env ?? process.env).ORCA_APP_RESOURCES_PATH ?? '').trim()
  if (named && path.isAbsolute(named)) return named
  const folder = path.dirname(options.execPath ?? process.execPath)
  const runtime = path.dirname(folder)
  return path.basename(folder) === 'bun-aot' && path.basename(runtime) === 'runtime' ? path.dirname(runtime) : null
}

/** The binary that runs a script with `ELECTRON_RUN_AS_NODE=1`, or null when this Orca's cannot be found. */
export function orcaNode(options: OrcaNodeOptions = {}): string | null {
  const execPath = options.execPath ?? process.execPath
  if (!(options.bun ?? inBunEngine(execPath))) return execPath
  const platform = options.platform ?? process.platform
  const path = platform === 'win32' ? win32 : posix
  const resources = engineResources(options)
  if (!resources) return null
  const app = path.dirname(resources)
  const candidates =
    platform === 'darwin'
      ? [path.join(app, 'Frameworks', 'Orca Helper.app', 'Contents', 'MacOS', 'Orca Helper'), path.join(app, 'MacOS', 'Orca')]
      : (platform === 'win32' ? ['Orca.exe'] : ['orca-ide', 'orca', 'Orca']).map((name) => path.join(app, name))
  return candidates.find(options.exists ?? existsSync) ?? null
}

/** The same, for a caller that cannot go on without it: a launcher that starts nothing is worse than none. */
export function requireOrcaNode(): string {
  const node = orcaNode()
  if (!node) throw new Error(`Orca’s own program was not found from ${process.execPath}`)
  return node
}
