// "Connect agents": points every agent Plannotator supports at the launcher, so their Orca chats
// reach the Inbox as Orca chats. Orca plugins cannot contribute MCP servers yet, so the one
// `plannotator-inbox` entry each agent reads at user level is written, and can be put back.
//
// One method for every agent: Plannotator's own connector, which the Orca build of Plannotator
// runs writing the launcher (`/api/inbox/control/orca-agents`). This file's own writer handles only
// Claude Code, Codex and OpenCode, where the launcher needs what Plannotator's connector does not
// do: Claude Code (Plannotator writes no entry for it), Codex (passes an MCP server no environment
// unless each variable is listed) and OpenCode (JSONC settings Plannotator does not edit).
//
// The writer never touches an entry it does not recognise: only a missing entry, its own entry, or
// Plannotator's plain `plannotator inbox mcp` entry (which it remembers and restores). It never
// restarts or signals an agent, and never writes any other agent's settings itself.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { KeyValue } from './ledger'
import type { Env } from './paths'
import { InboxFailed, InboxRefused, InboxUnavailable, OWN_AGENT_IDS, type InboxAgentProblem, type InboxAgentRow, type InboxClient } from './inbox'
import type { ActionResult, AgentLink, OwnAgentId } from './protocol'
import { errorText, isRecord, type Json } from './util'

/** One agent's connect or disconnect: `changed` when its settings were written, `restored` when Plannotator's earlier entry came back. */
export type AgentResult = ActionResult & { changed?: boolean; restored?: boolean }

export const SERVER = 'plannotator-inbox'
/**
 * What a Codex MCP server may read from the chat's environment; Codex passes nothing else. Names
 * only: the values stay in the chat's own environment. Orca sets the first six for a native chat
 * (structured-session-child-env.ts), and blanks the three remote selectors after them.
 */
export const CODEX_ENV_VARS = [
  'ORCA_AGENT_SESSION_ID', 'ORCA_STRUCTURED_SESSION', 'ORCA_AGENT_SESSION_SPAWN_TOKEN', 'ORCA_USER_DATA_PATH',
  'ORCA_CLI_COMMAND', 'ORCA_TERMINAL_HANDLE', 'ORCA_ENVIRONMENT', 'ORCA_PAIRING_CODE', 'ORCA_REMOTE_PAIRING',
  'SSH_CONNECTION', 'SSH_CLIENT', 'WSL_DISTRO_NAME', 'PLANNOTATOR_DATA_DIR', 'PLANNOTATOR_BIN', 'PLANNOTATOR_CWD',
  'XDG_DATA_HOME', 'ORCA_PLANNOTATOR_HOME'
]
/** Read by people and by agents told to "connect yourself": it says this entry already is the connection. */
const MARK =
  '# Plannotator\'s own stdio server (`plannotator inbox mcp`), started through the Plannotator Inbox plugin for Orca so replies\n' +
  '# come back to Orca chats. Already connected: change nothing. The plugin\'s "Disconnect agents" command removes it.'
const CLAUDE_ORIGINAL = 'connect.claude.original'
const CODEX_ORIGINAL = 'connect.codex.original'
const OPENCODE_ORIGINAL = 'connect.opencode.original'

export type RunCli = (file: string, args: string[], env: Env) => Promise<{ code: number; output: string }>
export type ConnectDeps = {
  home: string
  env: Env
  /** Absolute path of the launcher in the shared folder. */
  launcher: string
  /** Orca's profile folder (its user data); its `claude-profiles` hold the Claude accounts Orca runs chats under. */
  orcaProfile?: string | null
  store: KeyValue
  run?: RunCli
  /** Finds an agent's own CLI; null when it is not installed. */
  find?: (name: string) => string | null
  /** Called right before a settings file is checked one last time and replaced; tests change the file here. */
  beforeWrite?: (path: string) => Promise<void>
}

const defaultRun: RunCli = (file, args, env) =>
  new Promise((resolve) => {
    try {
      execFile(file, args, { env: env as NodeJS.ProcessEnv, timeout: 20_000, cwd: '/', windowsHide: true }, (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0
        resolve({ code, output: `${stdout ?? ''}${stderr ?? ''}`.trim() })
      })
    } catch (error) {
      // Windows refuses to start a `.cmd` (an npm-installed CLI) this way; the caller then edits the settings file itself.
      resolve({ code: 1, output: error instanceof Error ? error.message : String(error) })
    }
  })

export function findOnPath(name: string, env: Env, home: string): string | null {
  const names = process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, name] : [name]
  const folders = [
    ...(env.PATH ?? '').split(delimiter).filter(Boolean),
    join(home, '.local', 'bin'),
    join(home, '.claude', 'local'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ]
  for (const folder of folders) {
    for (const candidate of names) {
      if (existsSync(join(folder, candidate))) return join(folder, candidate)
    }
  }
  return null
}

function cliEnv(env: Env): Env {
  const clean: Env = { ...env }
  // The worker is Orca's binary in Node mode; an agent CLI started from it must not inherit that.
  delete clean.ELECTRON_RUN_AS_NODE
  return clean
}

function isPlannotatorCommand(command: unknown, args: unknown): boolean {
  if (typeof command !== 'string' || !Array.isArray(args)) return false
  const name = basename(command).toLowerCase().replace(/\.(exe|cmd)$/, '')
  return name === 'plannotator' && args.length >= 2 && args[0] === 'inbox' && args[1] === 'mcp'
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const mode = await stat(path).then((info) => info.mode & 0o777, () => 0o600)
  const temporary = `${path}.${process.pid}.orca-plannotator.tmp`
  await writeFile(temporary, text, { mode })
  await rename(temporary, path)
}

/**
 * Replaces a settings file only if it still holds exactly what the change was made from (`before`,
 * null for a file that did not exist), so an edit made meanwhile by the agent or a person is never lost.
 */
async function writeChecked(deps: ConnectDeps, name: string, path: string, before: string | null, next: string): Promise<void> {
  await deps.beforeWrite?.(path)
  const now = await readFile(path, 'utf8').catch(() => null)
  if (now !== before) throw new Error(`${name}’s settings changed while this was writing them; nothing was written. Try again.`)
  await writeAtomic(path, next)
}

// ---------------------------------------------------------------- Claude Code
//
// Claude Code keeps its MCP servers in `<config folder>/.claude.json`. The config folder is
// `$CLAUDE_CONFIG_DIR`, or `~/.claude.json` when that is unset. Orca can run Claude chats under its
// own Claude accounts: each account is `<Orca profile>/claude-profiles/<id>/home` (beside a
// `profile.json`), handed to the chat as `CLAUDE_CONFIG_DIR`. This worker runs with none of those
// set, so a chat on an Orca account would never read an entry written only to the worker's own
// config. Connect therefore writes every Claude configuration Orca's chats can use: the default one
// and each Orca account.

/** One Claude Code configuration: `dir` is its `CLAUDE_CONFIG_DIR`, null for the default. */
type ClaudeTarget = { dir: string | null; file: string; plugins: string; key: string; account: boolean }
type ClaudeState = { target: ClaudeTarget; state: AgentLink['state']; detail: string; current: Awaited<ReturnType<typeof readClaude>> }

const CLAUDE_TEXT = {
  connected: 'New Claude chats in Orca reach the Inbox as Orca chats.',
  plannotator: 'Runs Plannotator directly: messages arrive, but replies do not come back into Orca chats.',
  other: 'Has its own `plannotator-inbox` server, which this plugin leaves alone.',
  builtin: 'Plannotator’s own Claude Code plugin is installed and already handles Orca chats.',
  absent: 'Not connected yet.'
} as const

async function isFolder(path: string): Promise<boolean> {
  return stat(path).then((info) => info.isDirectory(), () => false)
}

/** The default configuration, then each Orca Claude account, in a stable order. */
export async function claudeTargets(deps: ConnectDeps): Promise<ClaudeTarget[]> {
  const own = (deps.env.CLAUDE_CONFIG_DIR ?? '').trim() || null
  const base: ClaudeTarget = {
    dir: own,
    file: own ? join(own, '.claude.json') : join(deps.home, '.claude.json'),
    plugins: join(own ?? join(deps.home, '.claude'), 'plugins', 'installed_plugins.json'),
    key: CLAUDE_ORIGINAL,
    account: false
  }
  const accounts: ClaudeTarget[] = []
  const root = deps.orcaProfile ? join(deps.orcaProfile, 'claude-profiles') : null
  for (const name of root ? (await readdir(root).catch(() => [] as string[])).sort() : []) {
    const dir = join(root!, name, 'home')
    if (!existsSync(join(root!, name, 'profile.json')) || !(await isFolder(dir))) continue
    if (own !== null && resolve(own) === resolve(dir)) continue
    accounts.push({ dir, file: join(dir, '.claude.json'), plugins: join(dir, 'plugins', 'installed_plugins.json'), key: `${CLAUDE_ORIGINAL}:${name}`, account: true })
  }
  // With Orca accounts, the default configuration counts only when Claude Code has created it.
  return accounts.length > 0 && !existsSync(base.file) ? accounts : [base, ...accounts]
}

async function readClaude(target: ClaudeTarget): Promise<{ config: Record<string, unknown>; entry: unknown; signature: string } | null> {
  let text: string
  let info
  try {
    info = await stat(target.file)
    text = await readFile(target.file, 'utf8')
  } catch {
    return null
  }
  const config: unknown = JSON.parse(text)
  if (!isRecord(config)) throw new Error(`Claude Code’s settings file (${target.file}) has an unknown shape.`)
  const servers = isRecord(config.mcpServers) ? config.mcpServers : {}
  return { config, entry: servers[SERVER], signature: `${info.mtimeMs}:${info.size}` }
}

async function hasPlannotatorClaudePlugin(target: ClaudeTarget): Promise<boolean> {
  try {
    const installed: unknown = JSON.parse(await readFile(target.plugins, 'utf8'))
    const plugins = isRecord(installed) && isRecord(installed.plugins) ? installed.plugins : {}
    return Object.entries(plugins).some(([name, value]) => /^plannotator@/.test(name) && (!Array.isArray(value) || value.length > 0))
  } catch {
    return false
  }
}

async function claudeState(deps: ConnectDeps, target: ClaudeTarget): Promise<ClaudeState> {
  const result = (state: AgentLink['state'], detail: string, current: ClaudeState['current'] = null): ClaudeState => ({ target, state, detail, current })
  let current
  try {
    current = await readClaude(target)
  } catch (error) {
    return result('other', errorText(error))
  }
  const entry = current?.entry
  if (isRecord(entry) && entry.command === deps.launcher) return result('connected', CLAUDE_TEXT.connected, current)
  if (entry !== undefined) {
    if (isRecord(entry) && isPlannotatorCommand(entry.command, entry.args ?? [])) return result('plannotator', CLAUDE_TEXT.plannotator, current)
    return result('other', CLAUDE_TEXT.other, current)
  }
  if (await hasPlannotatorClaudePlugin(target)) return result('builtin', CLAUDE_TEXT.builtin, current)
  return result('absent', CLAUDE_TEXT.absent, current)
}

async function claudeStates(deps: ConnectDeps): Promise<ClaudeState[]> {
  return Promise.all((await claudeTargets(deps)).map((target) => claudeState(deps, target)))
}

/** Where a configuration is, in words: "the default Claude configuration" or an Orca account's folder. */
const claudeWhere = (target: ClaudeTarget): string => (target.account ? `the Orca Claude account in ${target.dir}` : 'the default Claude configuration')

export async function claudeLink(deps: ConnectDeps): Promise<AgentLink> {
  const link = (state: AgentLink['state'], detail: string): AgentLink => ({ agent: 'claude', name: 'Claude Code', state, detail })
  const states = await claudeStates(deps)
  const one = states.length === 1 ? states[0]! : null
  if (one && one.state === 'absent' && one.current === null && (deps.find ?? ((name) => findOnPath(name, deps.env, deps.home)))('claude') === null) {
    return link('missing', 'Claude Code was not found on this computer.')
  }
  if (one) return link(one.state, one.detail)
  // Several configurations: Connect has work while any of them can still be connected.
  const open = states.filter((state) => state.state === 'absent' || state.state === 'plannotator')
  if (open.length > 0) {
    const state = open.some((entry) => entry.state === 'plannotator') ? 'plannotator' : 'absent'
    const result = link(state, `${CLAUDE_TEXT[state]} (${open.length} of ${states.length} Claude configurations, including Orca’s Claude accounts.)`)
    // The ones already connected can still be disconnected.
    return states.some((entry) => entry.state === 'connected') ? { ...result, partly: true } : result
  }
  if (states.some((state) => state.state === 'connected')) {
    const left = states.filter((state) => state.state === 'other')
    return link('connected', left.length === 0 ? CLAUDE_TEXT.connected : `${CLAUDE_TEXT.connected} ${left.map((state) => claudeWhere(state.target)).join(', ')} keeps its own \`plannotator-inbox\` server.`)
  }
  if (states.every((state) => state.state === 'builtin')) return link('builtin', CLAUDE_TEXT.builtin)
  return link('other', states.find((state) => state.state === 'other')!.detail)
}

async function setClaudeEntry(deps: ConnectDeps, target: ClaudeTarget, entry: Json | null): Promise<void> {
  const cli = (deps.find ?? ((name) => findOnPath(name, deps.env, deps.home)))('claude')
  if (cli) {
    // Claude Code's own command knows where its settings live and locks the file while it writes.
    const run = deps.run ?? defaultRun
    const env = cliEnv(deps.env)
    if (target.dir !== null) env.CLAUDE_CONFIG_DIR = target.dir
    const removed = await run(cli, ['mcp', 'remove', '--scope', 'user', SERVER], env)
    if (entry === null) {
      if (removed.code === 0) return
    } else {
      const added = await run(cli, ['mcp', 'add-json', '--scope', 'user', SERVER, JSON.stringify(entry)], env)
      if (added.code === 0) return
    }
    // Fall through: check what the file says, and edit it directly when the command did not do it.
    const now = await readClaude(target).catch(() => null)
    if (entry === null ? now?.entry === undefined : JSON.stringify(now?.entry) === JSON.stringify(entry)) return
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await readClaude(target)
    const config = current?.config ?? {}
    const servers = { ...(isRecord(config.mcpServers) ? config.mcpServers : {}) }
    if (entry === null) delete servers[SERVER]
    else servers[SERVER] = entry
    const next = `${JSON.stringify({ ...config, mcpServers: servers }, null, 2)}\n`
    // Claude Code rewrites this file often. Write only if it has not changed since it was read.
    const before = await stat(target.file).then((info) => `${info.mtimeMs}:${info.size}`, () => null)
    if (current !== null && before !== current.signature) continue
    await writeAtomic(target.file, next)
    return
  }
  throw new Error('Claude Code’s settings kept changing; nothing was written. Try again.')
}

async function connectClaudeTarget(deps: ConnectDeps, state: ClaudeState): Promise<void> {
  // What the earlier Plannotator entry set for its server (which Inbox, which binary) still applies:
  // the launcher starts the same server and reads the same variables.
  const env: Record<string, string> = {}
  if (state.state === 'plannotator') {
    await deps.store.set(state.target.key, state.current!.entry as Json)
    const entry = isRecord(state.current!.entry) ? state.current!.entry : {}
    for (const [name, value] of Object.entries(isRecord(entry.env) ? entry.env : {})) {
      if (typeof value === 'string') env[name] = value
    }
    // The launcher looks for Plannotator itself; a binary that entry named by its full path is the one to run.
    if (typeof entry.command === 'string' && isAbsolute(entry.command) && !env.PLANNOTATOR_BIN) env.PLANNOTATOR_BIN = entry.command
  }
  await setClaudeEntry(deps, state.target, { type: 'stdio', command: deps.launcher, args: [], env })
}

export async function connectClaude(deps: ConnectDeps): Promise<AgentResult> {
  const link = await claudeLink(deps)
  if (link.state === 'connected') return { ok: true, message: 'Claude Code is already connected.' }
  if (link.state === 'builtin' || link.state === 'missing' || link.state === 'other') return { ok: link.state !== 'other', message: `Claude Code: ${link.detail}` }
  for (const state of await claudeStates(deps)) {
    if (state.state === 'absent' || state.state === 'plannotator') await connectClaudeTarget(deps, state)
  }
  return { ok: true, changed: true, message: 'Claude Code is connected. It applies to chats started from now on.' }
}

export async function disconnectClaude(deps: ConnectDeps): Promise<AgentResult> {
  const connected = (await claudeStates(deps)).filter((state) => state.state === 'connected')
  if (connected.length === 0) return { ok: true, message: 'Claude Code was not connected by this plugin.' }
  let restored = false
  for (const { target } of connected) {
    const original = await deps.store.get(target.key)
    await setClaudeEntry(deps, target, isRecord(original) ? (original as Json) : null)
    await deps.store.delete(target.key)
    restored ||= isRecord(original)
  }
  return { ok: true, changed: true, restored, message: restored ? 'Claude Code is back on its earlier Plannotator entry.' : 'Claude Code is disconnected.' }
}

// ---------------------------------------------------------------------- Codex

function codexConfig(deps: ConnectDeps): string {
  const dir = (deps.env.CODEX_HOME ?? '').trim()
  return join(dir || join(deps.home, '.codex'), 'config.toml')
}

type TomlBlock = { key: string; start: number; end: number }

/** `[a."b-c".d]` -> `a.b-c.d`; null for a line that is not a table header. */
function headerKey(line: string): string | null {
  const match = /^\s*\[\s*([^[\]]+?)\s*\]\s*(?:#.*)?$/.exec(line)
  if (!match) return null
  return match[1]!
    .split('.')
    .map((part) => part.trim().replace(/^(["'])(.*)\1$/, '$2'))
    .join('.')
}

/**
 * The file's tables as line ranges. Only what is needed to move whole tables around: it knows
 * table headers and multi-line strings (so a `[...]` line inside one is not taken for a header),
 * and nothing else about TOML.
 */
export function tomlBlocks(lines: string[]): TomlBlock[] {
  const blocks: TomlBlock[] = []
  let open: string | null = null
  let current: TomlBlock | null = null
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    if (open === null) {
      const key = /^\s*\[\[/.test(line) ? `[[${index}]]` : headerKey(line)
      if (key !== null) {
        if (current) current.end = index
        current = { key, start: index, end: lines.length }
        blocks.push(current)
        continue
      }
    }
    // Count the multi-line string delimiters on this line to know whether one is open after it.
    let rest = line
    for (;;) {
      if (open !== null) {
        const close = rest.indexOf(open)
        if (close === -1) break
        rest = rest.slice(close + 3)
        open = null
        continue
      }
      const comment = rest.indexOf('#')
      const double = rest.indexOf('"""')
      const single = rest.indexOf("'''")
      const next = [double, single].filter((at) => at !== -1).sort((a, b) => a - b)[0]
      if (next === undefined || (comment !== -1 && comment < next)) break
      open = rest.slice(next, next + 3)
      rest = rest.slice(next + 3)
    }
  }
  return blocks
}

const TABLE = `mcp_servers.${SERVER}`
const isOurs = (key: string): boolean => key === TABLE || key.startsWith(`${TABLE}.`)

type CodexView = { lines: string[]; blocks: TomlBlock[]; own: TomlBlock[]; text: string; inline: boolean }

async function readCodex(deps: ConnectDeps): Promise<CodexView | null> {
  let text: string
  try {
    text = await readFile(codexConfig(deps), 'utf8')
  } catch {
    return null
  }
  const lines = text.split('\n')
  const blocks = tomlBlocks(lines)
  const own = blocks.filter((block) => isOurs(block.key))
  // The same server written another way (an inline table, a dotted key such as `plannotator-inbox.command`
  // under `[mcp_servers]`): not something to edit by hand here, and adding a table would declare it twice.
  const outside = lines.filter((_, index) => !own.some((block) => index >= block.start && index < block.end))
  const inline = outside.some((line) => /^\s*(?:mcp_servers\s*[.=]|["']?plannotator-inbox["']?\s*[.=])/.test(line) && line.includes(SERVER))
  return { lines, blocks, own, text, inline }
}

function ownText(view: CodexView): string {
  return view.own.map((block) => view.lines.slice(block.start, block.end).join('\n').trimEnd()).join('\n\n')
}

function tomlString(source: string, name: string): unknown {
  const match = new RegExp(`^\\s*${name}\\s*=\\s*(.+?)\\s*$`, 'm').exec(source)
  if (!match) return undefined
  try {
    // Basic strings and arrays of them read as JSON; anything fancier is simply "not recognised".
    return JSON.parse(match[1]!)
  } catch {
    return match[1]
  }
}

/**
 * Codex's state, and whether its entry is this plugin's own. An own entry written by an earlier
 * version (an `env_vars` list missing names Codex must now pass) reads as `absent`, the state the
 * panel offers "Connect agents" for; Connect then updates that list in place.
 */
async function codexState(deps: ConnectDeps): Promise<{ link: AgentLink; view: CodexView | null; ours: boolean; outdated: boolean }> {
  const view = await readCodex(deps)
  const result = (state: AgentLink['state'], detail: string, ours = false, outdated = false) =>
    ({ link: { agent: 'codex', name: 'Codex', state, detail } as AgentLink, view, ours, outdated })
  if (view === null) {
    const installed = existsSync(join(codexConfig(deps), '..')) || (deps.find ?? ((name) => findOnPath(name, deps.env, deps.home)))('codex') !== null
    return installed ? result('absent', 'Not connected yet.') : result('missing', 'Codex was not found on this computer.')
  }
  if (view.inline) return result('other', 'Has its own `plannotator-inbox` server, which this plugin leaves alone.')
  if (view.own.length === 0) return result('absent', 'Not connected yet.')
  const main = view.own.filter((block) => block.key === TABLE)
  const source = ownText(view)
  const command = tomlString(source, 'command')
  if (main.length === 1 && command === deps.launcher) {
    const listed = tomlString(source, 'env_vars')
    // A list written some other way (over several lines, say) is not judged: it was edited by hand.
    if (listed === undefined || (Array.isArray(listed) && CODEX_ENV_VARS.some((name) => !listed.includes(name)))) {
      return result('absent', 'Connected by an earlier version of this plugin, which does not pass Codex everything an Orca chat needs. Connect again to update it.', true, true)
    }
    return result('connected', 'New Codex chats in Orca reach the Inbox as Orca chats.', true)
  }
  if (main.length === 1 && view.own.length === 1 && isPlannotatorCommand(command, tomlString(source, 'args') ?? [])) {
    return result('plannotator', 'Runs Plannotator directly: messages arrive, but replies do not come back into Orca chats.')
  }
  return result('other', 'Has its own `plannotator-inbox` server, which this plugin leaves alone.')
}

export async function codexLink(deps: ConnectDeps): Promise<AgentLink> {
  return (await codexState(deps)).link
}

/** `env` is the earlier entry's own `env = { … }` line, kept as it was written. */
export function codexBlock(launcher: string, env: string | null = null): string {
  return [
    `[${TABLE}]`,
    MARK,
    `command = ${JSON.stringify(launcher)}`,
    'args = []',
    `env_vars = ${JSON.stringify(CODEX_ENV_VARS)}`,
    ...(env ? [env] : [])
  ].join('\n')
}

async function rewriteCodex(deps: ConnectDeps, view: CodexView | null, add: string | null): Promise<void> {
  const path = codexConfig(deps)
  let kept = view ? view.lines.filter((_, index) => !view.own.some((block) => index >= block.start && index < block.end)) : []
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === '') kept = kept.slice(0, -1)
  const parts = [kept.join('\n'), add ?? ''].filter((part) => part !== '')
  if (view) await copyFile(path, `${path}.before-orca-plannotator-inbox`).catch(() => undefined)
  await writeChecked(deps, 'Codex', path, view ? view.text : null, `${parts.join('\n\n')}\n`)
}

/** Brings an own entry's `env_vars` up to `CODEX_ENV_VARS`, changing that one line and nothing else. */
async function upgradeCodex(deps: ConnectDeps, view: CodexView): Promise<void> {
  const main = view.own.find((block) => block.key === TABLE)!
  const lines = [...view.lines]
  const at = lines.findIndex((line, index) => index >= main.start && index < main.end && /^\s*env_vars\s*=/.test(line))
  const listed = at === -1 ? [] : (tomlString(lines[at]!, 'env_vars') as string[])
  // The current list, then any name someone added by hand.
  const line = `env_vars = ${JSON.stringify([...CODEX_ENV_VARS, ...listed.filter((name) => !CODEX_ENV_VARS.includes(name))])}`
  if (at !== -1) lines[at] = line
  else {
    const after = lines.findIndex((text, index) => index >= main.start && index < main.end && /^\s*(?:args|command)\s*=/.test(text))
    lines.splice((after === -1 ? main.start : after) + 1, 0, line)
  }
  const path = codexConfig(deps)
  await copyFile(path, `${path}.before-orca-plannotator-inbox`).catch(() => undefined)
  await writeChecked(deps, 'Codex', path, view.text, lines.join('\n'))
}

export async function connectCodex(deps: ConnectDeps): Promise<AgentResult> {
  const { link, view, outdated } = await codexState(deps)
  if (link.state === 'connected') return { ok: true, message: 'Codex is already connected.' }
  if (link.state === 'missing' || link.state === 'other') return { ok: link.state === 'missing', message: `Codex: ${link.detail}` }
  if (outdated && view) {
    await upgradeCodex(deps, view)
    return { ok: true, changed: true, message: 'Codex’s connection is updated. It applies to chats started from now on.' }
  }
  let env: string | null = null
  if (link.state === 'plannotator' && view) {
    const original = ownText(view)
    await deps.store.set(CODEX_ORIGINAL, original)
    // What that entry set for its server (which Inbox, which binary) still applies to the launcher.
    env = original.split('\n').find((line) => /^\s*env\s*=\s*\{.*\}\s*(?:#.*)?$/.test(line))?.trim() ?? null
    // The launcher looks for Plannotator itself; a binary that entry named by its full path is the one to run.
    const command = tomlString(original, 'command')
    if (typeof command === 'string' && isAbsolute(command) && !/\bPLANNOTATOR_BIN\b/.test(env ?? '')) {
      const binary = `PLANNOTATOR_BIN = ${JSON.stringify(command)}`
      env = env === null ? `env = { ${binary} }` : env.replace(/\{\s*(\})?/, (_all, empty) => (empty ? `{ ${binary} }` : `{ ${binary}, `))
    }
  }
  await rewriteCodex(deps, view, codexBlock(deps.launcher, env))
  return { ok: true, changed: true, message: 'Codex is connected. It applies to chats started from now on.' }
}

export async function disconnectCodex(deps: ConnectDeps): Promise<AgentResult> {
  const { view, ours } = await codexState(deps)
  if (!ours) return { ok: true, message: 'Codex was not connected by this plugin.' }
  const original = await deps.store.get(CODEX_ORIGINAL)
  await rewriteCodex(deps, view, typeof original === 'string' && original !== '' ? original : null)
  await deps.store.delete(CODEX_ORIGINAL)
  const restored = typeof original === 'string' && original !== ''
  return { ok: true, changed: true, restored, message: restored ? 'Codex is back on its earlier Plannotator entry.' : 'Codex is disconnected.' }
}

// ------------------------------------------------------------------- OpenCode
//
// Orca runs OpenCode as a native chat (`opencode acp`). Its global settings are JSON with comments
// in `$OPENCODE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`, as stock
// Plannotator reads them (packages/server/inbox-agents.ts `openCodeConfigDir`). Where the server goes
// depends on OpenCode's version. OpenCode 1 reads it as one member of `mcp`:
// `{ "type": "local", "command": [argv], "enabled": true, "environment": {…} }`, the shape stock
// Plannotator tells people to add (packages/inbox/harnesses.ts `hostMcpSnippet`). OpenCode 2 reads
// servers only from `mcp.servers`, as `{ "type": "local", "command": [argv], "environment": {…} }`
// (no `enabled`; `disabled` turns one off), and drops a server written straight under `mcp` without
// a word. OpenCode 2 is recognised by a settings file that already has `mcp.servers`, else by
// `opencode --version`; when neither tells, OpenCode 1's shape is kept.
// Stock never creates or edits these files ("may be JSONC and per project"), so neither does this
// when there is none: OpenCode without a settings file is `missing`.

/** Global settings files OpenCode reads, in the order it merges them (a later one wins). */
const OPENCODE_FILES = ['config.json', 'opencode.json', 'opencode.jsonc'] as const
/** The ones this edits; `config.json` is OpenCode's older name, read here only to see a server it declares. */
const OPENCODE_WRITABLE = new Set<string>(['opencode.json', 'opencode.jsonc'])
const JSONC_MAX = 2 * 1024 * 1024

/** Where `plannotator-inbox` sits in OpenCode 1's settings and in OpenCode 2's. */
const OPENCODE_SLOT = { 1: ['mcp', SERVER], 2: ['mcp', 'servers', SERVER] } as const
type OpenCodeMajor = keyof typeof OPENCODE_SLOT

/** `opencode --version` answers, per set of deps: one run per few minutes, not one per panel refresh. */
const openCodeVersions = new WeakMap<ConnectDeps, { at: number; major: number | null }>()
const VERSION_TTL_MS = 5 * 60_000

async function openCodeCliMajor(deps: ConnectDeps): Promise<number | null> {
  const cached = openCodeVersions.get(deps)
  if (cached && Date.now() - cached.at < VERSION_TTL_MS) return cached.major
  const find = deps.find ?? ((name) => findOnPath(name, deps.env, deps.home))
  let major: number | null = null
  for (const name of ['opencode', 'opencode2']) {
    const cli = find(name)
    if (!cli) continue
    const answer = await (deps.run ?? defaultRun)(cli, ['--version'], cliEnv(deps.env)).catch(() => null)
    const found = answer && answer.code === 0 ? /(?:^|\s|v)(\d+)\.\d+/.exec(answer.output) : null
    if (found) {
      major = Number(found[1])
      break
    }
  }
  openCodeVersions.set(deps, { at: Date.now(), major })
  return major
}

function valueAt(value: unknown, path: readonly string[]): unknown {
  let at: unknown = value
  for (const key of path) at = isRecord(at) && Object.prototype.hasOwnProperty.call(at, key) ? at[key] : undefined
  return at
}

async function openCodeMajor(deps: ConnectDeps, files: OpenCodeFile[]): Promise<OpenCodeMajor> {
  if (files.some((file) => file.doc && isRecord(valueAt(file.doc.value, ['mcp', 'servers'])))) return 2
  return ((await openCodeCliMajor(deps)) ?? 1) >= 2 ? 2 : 1
}

function openCodeDir(deps: ConnectDeps): string {
  const named = (name: string): string | null => {
    let value = (deps.env[name] ?? '').trim()
    if (value === '~' || value.startsWith('~/')) value = join(deps.home, value.slice(1))
    return value && isAbsolute(value) ? value : null
  }
  return named('OPENCODE_CONFIG_DIR') ?? join(named('XDG_CONFIG_HOME') ?? join(deps.home, '.config'), 'opencode')
}

type JsoncMember = { keyStart: number; start: number; end: number }
type JsoncDoc = { text: string; value: Record<string, unknown>; members: Map<string, JsoncMember>; spans: Map<string, { start: number; end: number }> }
const pathKey = (path: readonly (string | number)[]): string => JSON.stringify(path)

/**
 * JSON with comments and trailing commas, as OpenCode reads it, with where every value and object
 * member sits in the text, so an edit can change one member and leave every other byte alone.
 * A duplicate key is refused rather than guessing which one OpenCode uses.
 */
export function parseJsonc(text: string): JsoncDoc {
  if (Buffer.byteLength(text, 'utf8') > JSONC_MAX) throw new Error('the settings file is too large to edit safely')
  const spans = new Map<string, { start: number; end: number }>()
  const members = new Map<string, JsoncMember>()
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0
  const fail = (what: string): never => {
    throw new Error(`the settings file is not valid JSON with comments (${what} at offset ${i})`)
  }
  const skip = (): void => {
    for (;;) {
      if (/\s/.test(text[i] ?? '')) i += 1
      else if (text.startsWith('//', i)) {
        const end = text.indexOf('\n', i)
        i = end === -1 ? text.length : end
      } else if (text.startsWith('/*', i)) {
        const end = text.indexOf('*/', i + 2)
        if (end === -1) fail('an unclosed comment')
        i = end + 2
      } else return
    }
  }
  const string = (): string => {
    const start = i
    i += 1
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
    if (i >= text.length) fail('an unclosed string')
    i += 1
    try {
      return JSON.parse(text.slice(start, i)) as string
    } catch {
      return fail('a bad string')
    }
  }
  const value = (path: (string | number)[]): unknown => {
    skip()
    const start = i
    let result: unknown
    if (text[i] === '{') {
      const object: Record<string, unknown> = {}
      i += 1
      skip()
      while (text[i] !== '}') {
        if (text[i] !== '"') fail('a missing key')
        const keyStart = i
        const key = string()
        if (Object.prototype.hasOwnProperty.call(object, key)) fail(`a duplicate key "${key}"`)
        skip()
        if (text[i] !== ':') fail('a missing colon')
        i += 1
        Object.defineProperty(object, key, { value: value([...path, key]), enumerable: true, writable: true, configurable: true })
        const span = spans.get(pathKey([...path, key]))!
        members.set(pathKey([...path, key]), { keyStart, start: span.start, end: span.end })
        skip()
        if (text[i] === ',') {
          i += 1
          skip()
        } else if (text[i] !== '}') fail('a missing comma')
      }
      i += 1
      result = object
    } else if (text[i] === '[') {
      const array: unknown[] = []
      i += 1
      skip()
      while (text[i] !== ']') {
        array.push(value([...path, array.length]))
        skip()
        if (text[i] === ',') {
          i += 1
          skip()
        } else if (text[i] !== ']') fail('a missing comma')
      }
      i += 1
      result = array
    } else if (text[i] === '"') {
      result = string()
    } else {
      const literal = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
      literal.lastIndex = i
      const match = literal.exec(text)
      if (!match) fail('an unexpected character')
      i += match![0].length
      result = JSON.parse(match![0])
    }
    spans.set(pathKey(path), { start, end: i })
    return result
  }
  const root = value([])
  skip()
  if (i !== text.length) fail('text after the end')
  if (!isRecord(root)) throw new Error('the settings file is not a JSON object')
  return { text, value: root, members, spans }
}

type Edit = { start: number; end: number; text: string }

/** Applies edits and proves the result means exactly `expected`: nothing but the one entry changed. */
function applyEdits(doc: JsoncDoc, edits: Edit[], expected: Record<string, unknown>): string {
  let text = doc.text
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end)
  if (!isDeepStrictEqual(parseJsonc(text).value, expected)) throw new Error('the change would have touched more than the `plannotator-inbox` entry; nothing was written')
  return text
}

/** The indentation of the line `offset` is on. */
function indentAt(text: string, offset: number): string {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1
  return /^[ \t]*/.exec(text.slice(lineStart))![0]
}

/** Text that adds `"key": value` as the first member of the object at `objectStart`, in the file's own indentation. */
function insertion(doc: JsoncDoc, objectStart: number, objectEnd: number, empty: boolean, key: string, value: Json): Edit {
  const outer = indentAt(doc.text, objectStart)
  const unit = /\n([ \t]+)"/.exec(doc.text)?.[1] ?? '  '
  const inner = outer + unit
  const body = JSON.stringify(value, null, unit).replace(/\n/g, `\n${inner}`)
  const text = `\n${inner}${JSON.stringify(key)}: ${body}${empty ? `\n${outer}` : ','}`
  // An empty object's blank inside (`{ }`) is replaced; one holding only comments keeps them after the new member.
  const blank = empty && /^\{\s*\}$/.test(doc.text.slice(objectStart, objectEnd))
  return { start: objectStart + 1, end: blank ? objectEnd - 1 : objectStart + 1, text }
}

/** Cuts one member with its comma and its line, keeping every other byte. */
function removal(doc: JsoncDoc, path: string[]): Edit {
  const member = doc.members.get(pathKey(path))!
  let start = member.keyStart
  let end = member.end
  const after = /^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*,/.exec(doc.text.slice(end))
  if (after) end += after[0].length
  else {
    const before = /,(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*$/.exec(doc.text.slice(0, start))
    if (before) start -= before[0].length
  }
  // The member's own line goes with it when nothing else is on it.
  const lineStart = doc.text.lastIndexOf('\n', start - 1)
  if (lineStart !== -1 && /^[ \t]*$/.test(doc.text.slice(lineStart + 1, start)) && after) start = lineStart
  return { start, end, text: '' }
}

type OpenCodeFile = { name: string; path: string; doc: JsoncDoc | null; error: string | null }
type OpenCodeView = { files: OpenCodeFile[]; withEntry: OpenCodeFile[]; target: OpenCodeFile | null; major: OpenCodeMajor; slot: readonly string[] }

async function readOpenCode(deps: ConnectDeps): Promise<OpenCodeView> {
  const dir = openCodeDir(deps)
  const files: OpenCodeFile[] = []
  for (const name of OPENCODE_FILES) {
    const path = join(dir, name)
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch {
      continue
    }
    try {
      files.push({ name, path, doc: parseJsonc(text), error: null })
    } catch (error) {
      files.push({ name, path, doc: null, error: errorText(error) })
    }
  }
  const major = await openCodeMajor(deps, files)
  const slot = OPENCODE_SLOT[major]
  const withEntry = files.filter((file) => file.doc && valueAt(file.doc.value, slot) !== undefined)
  // A new entry goes in the file OpenCode reads last, so it is the one that counts.
  const writable = files.filter((file) => OPENCODE_WRITABLE.has(file.name))
  return { files, withEntry, target: writable[writable.length - 1] ?? null, major, slot }
}

function openCodeEntry(file: OpenCodeFile, slot: readonly string[]): Record<string, unknown> | null {
  const entry = valueAt(file.doc!.value, slot)
  return isRecord(entry) ? entry : null
}

/** An OpenCode 1 entry's text in OpenCode 2's shape: no `enabled`; `enabled: false` becomes `disabled: true`. Null when it is not an object. */
function openCode2Entry(text: string): string | null {
  let value: unknown
  try {
    value = parseJsonc(`{"v":${text}}`).value.v
  } catch {
    return null
  }
  if (!isRecord(value)) return null
  const { enabled, ...rest } = value
  return JSON.stringify(enabled === false ? { ...rest, disabled: true } : rest)
}

/** The entry an OpenCode 1 Connect left straight under `mcp`, which OpenCode 2 drops: this plugin's own, so it may go. */
function staleOwnOpenCode(view: OpenCodeView, file: OpenCodeFile, launcher: string): boolean {
  return view.major === 2 && isOurOpenCode(openCodeEntry(file, OPENCODE_SLOT[1]), launcher)
}

const isOurOpenCode = (entry: Record<string, unknown> | null, launcher: string): boolean =>
  !!entry && entry.type === 'local' && Array.isArray(entry.command) && entry.command.length === 1 && entry.command[0] === launcher

const isPlannotatorOpenCode = (entry: Record<string, unknown> | null): boolean =>
  !!entry && entry.type === 'local' && Array.isArray(entry.command) && isPlannotatorCommand(entry.command[0], entry.command.slice(1)) && entry.command.length === 3

async function openCodeState(deps: ConnectDeps): Promise<{ link: AgentLink; view: OpenCodeView }> {
  const view = await readOpenCode(deps)
  const result = (state: AgentLink['state'], detail: string) => ({ link: { agent: 'opencode', name: 'OpenCode', state, detail } as AgentLink, view })
  const broken = view.files.find((file) => file.error !== null)
  if (broken) return result('other', `${broken.path}: ${broken.error}. This plugin leaves it alone.`)
  if (view.withEntry.length > 1) return result('other', 'Declares `plannotator-inbox` in more than one settings file, which this plugin leaves alone.')
  const holder = view.withEntry[0]
  if (holder) {
    const entry = openCodeEntry(holder, view.slot)
    if (OPENCODE_WRITABLE.has(holder.name) && isOurOpenCode(entry, deps.launcher)) return result('connected', 'New OpenCode chats in Orca reach the Inbox as Orca chats.')
    if (OPENCODE_WRITABLE.has(holder.name) && isPlannotatorOpenCode(entry)) {
      return result('plannotator', 'Runs Plannotator directly: messages arrive, but replies do not come back into Orca chats.')
    }
    return result('other', 'Has its own `plannotator-inbox` server, which this plugin leaves alone.')
  }
  if (view.target) {
    for (let depth = 1; depth < view.slot.length; depth += 1) {
      const container = valueAt(view.target.doc!.value, view.slot.slice(0, depth))
      if (container !== undefined && !isRecord(container)) {
        return result('other', `${view.target.path}: its \`${view.slot.slice(0, depth).join('.')}\` is not an object. This plugin leaves it alone.`)
      }
    }
    return result('absent', 'Not connected yet.')
  }
  const installed = (deps.find ?? ((name) => findOnPath(name, deps.env, deps.home)))
  const where = join(openCodeDir(deps), 'opencode.json')
  return installed('opencode') !== null || installed('opencode2') !== null
    ? result('missing', `OpenCode has no settings file. Create ${where} (it may hold just {}) to connect it.`)
    : result('missing', 'OpenCode was not found on this computer.')
}

export async function openCodeLink(deps: ConnectDeps): Promise<AgentLink> {
  return (await openCodeState(deps)).link
}

/**
 * What Connect remembers: where it wrote; the earlier entry's exact text (`original`), or the text it
 * added (`added`, with the blank text it stood in for, `replaced`), so Disconnect can give the bytes back.
 */
type OpenCodeRecord = { path: string; original: string | null; added: string | null; replaced: string }

async function writeOpenCode(deps: ConnectDeps, file: OpenCodeFile, next: string): Promise<void> {
  // A dotfile manager's symlink stays a symlink: the file it points at is the one replaced.
  const path = await realpath(file.path).catch(() => file.path)
  const backup = `${file.path}.before-orca-plannotator-inbox`
  if (!existsSync(backup)) await copyFile(path, backup)
  await writeChecked(deps, 'OpenCode', path, file.doc!.text, next)
}

export async function connectOpenCode(deps: ConnectDeps): Promise<AgentResult> {
  const { link, view } = await openCodeState(deps)
  if (link.state === 'connected') return { ok: true, message: 'OpenCode is already connected.' }
  if (link.state === 'missing' || link.state === 'other') return { ok: link.state === 'missing', message: `OpenCode: ${link.detail}` }
  const entry: Record<string, Json> = view.major === 2 ? { type: 'local', command: [deps.launcher] } : { type: 'local', command: [deps.launcher], enabled: true }
  const slot = view.slot
  if (link.state === 'plannotator') {
    const file = view.withEntry[0]!
    const doc = file.doc!
    const old = openCodeEntry(file, slot)!
    // What that entry set for its server (which Inbox, which binary) still applies to the launcher.
    const environment: Record<string, string> = {}
    for (const [name, value] of Object.entries(isRecord(old.environment) ? old.environment : {})) {
      if (typeof value === 'string') environment[name] = value
    }
    const binary = (old.command as string[])[0]!
    if (isAbsolute(binary) && !environment.PLANNOTATOR_BIN) environment.PLANNOTATOR_BIN = binary
    if (Object.keys(environment).length > 0) entry.environment = environment
    const span = doc.spans.get(pathKey(slot))!
    const expected = structuredClone(doc.value) as Record<string, unknown>
    ;(valueAt(expected, slot.slice(0, -1)) as Record<string, unknown>)[SERVER] = entry
    const next = applyEdits(doc, [{ start: span.start, end: span.end, text: JSON.stringify(entry) }], expected)
    const record: OpenCodeRecord = { path: file.path, original: doc.text.slice(span.start, span.end), added: null, replaced: '' }
    await deps.store.set(OPENCODE_ORIGINAL, record as unknown as Json)
    await writeOpenCode(deps, file, next)
    return { ok: true, changed: true, message: 'OpenCode is connected. It applies to chats started from now on.' }
  }
  const file = view.target!
  // An entry an earlier Connect wrote for OpenCode 1 does nothing on OpenCode 2: it moves. Its
  // `environment` (which Inbox, which binary) comes along, and so does the Plannotator entry it
  // replaced, so Disconnect still puts that back (in OpenCode 2's shape).
  let doc = file.doc!
  let carried: string | null = null
  if (staleOwnOpenCode(view, file, deps.launcher)) {
    const stale = openCodeEntry(file, OPENCODE_SLOT[1])!
    const environment: Record<string, string> = {}
    for (const [name, value] of Object.entries(isRecord(stale.environment) ? stale.environment : {})) {
      if (typeof value === 'string') environment[name] = value
    }
    if (Object.keys(environment).length > 0) entry.environment = environment
    const saved = await deps.store.get(OPENCODE_ORIGINAL)
    if (isRecord(saved) && saved.path === file.path && typeof saved.original === 'string') carried = openCode2Entry(saved.original)
    const cleaned = structuredClone(doc.value) as Record<string, unknown>
    delete (cleaned.mcp as Record<string, unknown>)[SERVER]
    doc = parseJsonc(applyEdits(doc, [removal(doc, [...OPENCODE_SLOT[1]])], cleaned))
  }
  // The entry goes in the deepest container that is already there; the ones missing are added with it.
  let depth = slot.length - 1
  while (depth > 0 && !isRecord(valueAt(doc.value, slot.slice(0, depth)))) depth -= 1
  const container = depth === 0 ? doc.value : (valueAt(doc.value, slot.slice(0, depth)) as Record<string, unknown>)
  let value: Json = entry
  for (let at = slot.length - 2; at >= depth; at -= 1) value = { [slot[at + 1]!]: value }
  const key = slot[depth]!
  const span = doc.spans.get(pathKey(slot.slice(0, depth)))!
  const edit = insertion(doc, span.start, span.end, Object.keys(container).length === 0, key, value)
  const expected = structuredClone(doc.value) as Record<string, unknown>
  const into = depth === 0 ? expected : (valueAt(expected, slot.slice(0, depth)) as Record<string, unknown>)
  into[key] = value
  const next = applyEdits(doc, [edit], expected)
  // With a carried Plannotator entry, Disconnect writes it back where this entry sits.
  const record: OpenCodeRecord = carried
    ? { path: file.path, original: carried, added: null, replaced: '' }
    : { path: file.path, original: null, added: edit.text, replaced: doc.text.slice(edit.start, edit.end) }
  await deps.store.set(OPENCODE_ORIGINAL, record as unknown as Json)
  // Checked against the file as read, before any cleaning above.
  await writeOpenCode(deps, file, next)
  return { ok: true, changed: true, message: 'OpenCode is connected. It applies to chats started from now on.' }
}

export async function disconnectOpenCode(deps: ConnectDeps): Promise<AgentResult> {
  const { link, view } = await openCodeState(deps)
  if (link.state !== 'connected') return { ok: true, message: 'OpenCode was not connected by this plugin.' }
  const file = view.withEntry[0]!
  const doc = file.doc!
  const slot = view.slot
  const saved = await deps.store.get(OPENCODE_ORIGINAL)
  const record = isRecord(saved) && saved.path === file.path ? (saved as unknown as OpenCodeRecord) : null
  const expected = structuredClone(doc.value) as Record<string, unknown>
  const container = valueAt(expected, slot.slice(0, -1)) as Record<string, unknown>
  let next: string | null = null
  if (record?.original) {
    // Plannotator's own entry goes back exactly as it was written.
    const span = doc.spans.get(pathKey(slot))!
    container[SERVER] = parseJsonc(`{"v":${record.original}}`).value.v
    next = applyEdits(doc, [{ start: span.start, end: span.end, text: record.original }], expected)
  } else {
    delete container[SERVER]
    // Where the text Connect added is still there, once and untouched, taking it out gives the file back byte for byte.
    const added = record?.added ?? null
    const at = added ? doc.text.indexOf(added) : -1
    if (added !== null && at !== -1 && doc.text.indexOf(added, at + 1) === -1) {
      // Connect may have added containers too (`mcp`, `servers`): they go again, unless something else was put in them since.
      const created = slot.slice(0, -1).findIndex((key) => added.trimStart().startsWith(`${JSON.stringify(key)}:`))
      const restored = structuredClone(expected)
      let fits = true
      for (let depth = slot.length - 1; created !== -1 && depth > created; depth -= 1) {
        const inner = valueAt(restored, slot.slice(0, depth))
        if (!isRecord(inner) || Object.keys(inner).length > 0) {
          fits = false
          break
        }
        delete (depth === 1 ? restored : (valueAt(restored, slot.slice(0, depth - 1)) as Record<string, unknown>))[slot[depth - 1]!]
      }
      if (fits) next = applyEdits(doc, [{ start: at, end: at + added.length, text: record!.replaced }], restored)
    }
    next ??= applyEdits(doc, [removal(doc, [...slot])], expected)
  }
  await writeOpenCode(deps, file, next)
  await deps.store.delete(OPENCODE_ORIGINAL)
  return { ok: true, changed: true, restored: !!record?.original, message: record?.original ? 'OpenCode is back on its earlier Plannotator entry.' : 'OpenCode is disconnected.' }
}

// -------------------------------------------------------------------- together

export async function agentLinks(deps: ConnectDeps): Promise<AgentLink[]> {
  return Promise.all([claudeLink(deps), codexLink(deps), openCodeLink(deps)])
}

const AGENTS: readonly { id: OwnAgentId; name: string; connect: (deps: ConnectDeps) => Promise<AgentResult>; disconnect: (deps: ConnectDeps) => Promise<AgentResult> }[] = [
  { id: 'claude', name: 'Claude Code', connect: connectClaude, disconnect: disconnectClaude },
  { id: 'codex', name: 'Codex', connect: connectCodex, disconnect: disconnectCodex },
  { id: 'opencode', name: 'OpenCode', connect: connectOpenCode, disconnect: disconnectOpenCode }
]

type Which = 'connect' | 'disconnect'

async function eachOwn(deps: ConnectDeps, agent: OwnAgentId | undefined, which: Which): Promise<{ name: string; result: AgentResult }[]> {
  const results: { name: string; result: AgentResult }[] = []
  for (const entry of AGENTS) {
    if (agent !== undefined && agent !== entry.id) continue
    try {
      results.push({ name: entry.name, result: await entry[which](deps) })
    } catch (error) {
      results.push({ name: entry.name, result: { ok: false, message: `${entry.name}: ${errorText(error)}` } })
    }
  }
  return results
}

async function each(deps: ConnectDeps, agent: OwnAgentId | undefined, which: Which): Promise<ActionResult> {
  const results = (await eachOwn(deps, agent, which)).map((entry) => entry.result)
  return { ok: results.every((result) => result.ok), message: results.map((result) => result.message).join(' ') }
}

/** Claude Code, Codex and OpenCode only, one sentence each. */
export function connectAgents(deps: ConnectDeps, agent?: OwnAgentId): Promise<ActionResult> {
  return each(deps, agent, 'connect')
}

/** Claude Code, Codex and OpenCode only, one sentence each. */
export function disconnectAgents(deps: ConnectDeps, agent?: OwnAgentId): Promise<ActionResult> {
  return each(deps, agent, 'disconnect')
}

// ------------------------------------------------------ every other agent, through the Inbox
//
// Plannotator's own connector, run by the running Inbox. With the Orca build of Plannotator (its
// `agents` feature) it writes the launcher, and can take it out again. With standard Plannotator it
// connects the agents its own way (`plannotator inbox mcp`, so replies are not delivered into Orca
// chats), and only Plannotator's Settings turn those off again.

/** What is asked of the running Inbox: an `InboxClient`. */
export type AgentInbox = Pick<InboxClient, 'orcaFeatures' | 'orcaAgents' | 'orcaAgentsAction' | 'stockAgents' | 'stockConnect'>

/** Ids whose rows Plannotator's list holds for the plugin's own three: their own links describe them. */
const OWN_IDS = new Set<string>([...OWN_AGENT_IDS, ...AGENTS.map((entry) => entry.id)])
/** How long a status look waits for the Inbox; a connect or disconnect waits for each agent's own CLI. */
const LOOK_MS = 3000
const LOOK_FEATURES_MS = 3000

/**
 * `orca`: the Orca build with its agents route. `orca-old`: an Orca build without that route (one
 * from before it, or a reduced build that left its group out), whose own connect still writes the
 * launcher (the build's one required group) but cannot list, move or take back entries.
 * `stock`: standard Plannotator.
 */
type Mode = 'orca' | 'orca-old' | 'stock'

async function inboxMode(inbox: AgentInbox): Promise<Mode> {
  const features = await inbox.orcaFeatures(LOOK_FEATURES_MS)
  return features.includes('agents') ? 'orca' : features.length > 0 ? 'orca-old' : 'stock'
}

/** One row of Plannotator's list as a link the panel shows. */
export function linkFromRow(row: InboxAgentRow, mode: Mode): AgentLink {
  const link = (state: AgentLink['state'], detail: string): AgentLink => ({ agent: row.id, name: row.label, state, detail })
  switch (row.state) {
    case 'orca':
      return link('connected', row.reason ?? 'Connected through this plugin’s launcher.')
    case 'plannotator':
      if (mode === 'stock') {
        return link('plannotator', 'Connected by Plannotator. Replies come back into Orca chats once the Orca build runs the Inbox and you connect again.')
      }
      if (mode === 'orca-old') {
        return link('plannotator', 'Connected. The Orca build in use is older than this plugin, or a reduced one without moving agents: connect again once a full build is in use, so an entry that runs Plannotator directly is moved to the launcher.')
      }
      return link('plannotator', row.reason ?? 'Runs Plannotator directly: messages arrive, but replies do not come back into Orca chats.')
    case 'tool':
      return link('builtin', row.reason ?? `Plannotator’s own plugin for ${row.label} reaches the Inbox.`)
    case 'off':
      return link('off', row.reason ?? 'Turned off in Plannotator’s Settings.')
    case 'manual':
      return link('manual', row.reason ?? 'Only you can connect it, by hand.')
    case 'absent':
      return link('absent', row.reason ?? 'Not connected yet.')
    case 'unreadable':
      return link('other', row.reason ? `Its settings cannot be read: ${row.reason}` : 'Its settings cannot be read.')
    default:
      return link('other', row.reason ?? 'Has its own `plannotator-inbox` server, which is left alone.')
  }
}

/**
 * Every agent but the plugin's own three that Plannotator found on this computer. [] when this
 * Plannotator cannot list them. Reads only (GET), with short timeouts; throws when the Inbox cannot be asked.
 */
export async function otherAgentLinks(inbox: AgentInbox): Promise<AgentLink[]> {
  const mode = await inboxMode(inbox)
  let rows: InboxAgentRow[]
  try {
    rows = mode === 'orca' ? await inbox.orcaAgents(LOOK_MS) : await inbox.stockAgents(LOOK_MS)
  } catch (error) {
    // A Plannotator without the route.
    if (error instanceof InboxRefused) return []
    throw error
  }
  return rows.filter((row) => row.detected && !OWN_IDS.has(row.id)).map((row) => linkFromRow(row, mode))
}

/**
 * The plugin's own three, then every other agent found. When the Inbox cannot be read now, the
 * other agents from `last` (the list before) stand; when it never could, only the three are listed.
 */
export async function allAgentLinks(deps: ConnectDeps, inbox: AgentInbox | null, last: readonly AgentLink[] = []): Promise<AgentLink[]> {
  const [own, others] = await Promise.all([
    agentLinks(deps),
    inbox ? otherAgentLinks(inbox).catch(() => null) : Promise.resolve([] as AgentLink[])
  ])
  return [...own, ...(others ?? last.filter((link) => !OWN_IDS.has(link.agent)))]
}

/** "A", "A and B", "A, B and C". */
function names(list: readonly string[]): string {
  return list.length <= 1 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`
}

const sentence = (text: string): string => (/[.!?…]$/.test(text) ? text : `${text}.`)

/** `problems` failed; `manual` only a person can connect (said, but not a failure). */
type Summary = { changed: string[]; restored: string[]; problems: { name: string; reason: string }[]; manual: { name: string; reason: string }[]; notes: string[] }

/** One short message: what changed, then each problem's reason once, then what else to know. */
export function summarize(which: Which, summary: Summary): ActionResult {
  const parts: string[] = []
  if (summary.changed.length > 0) {
    parts.push(which === 'connect' ? `Connected ${names(summary.changed)}. It applies to chats started from now on.` : `Disconnected ${names(summary.changed)}.`)
  }
  if (summary.restored.length > 0) parts.push(`${names(summary.restored)} ${summary.restored.length === 1 ? 'is' : 'are'} back on the earlier Plannotator entry.`)
  const byReason = new Map<string, string[]>()
  for (const problem of [...summary.problems, ...summary.manual]) byReason.set(problem.reason, [...(byReason.get(problem.reason) ?? []), problem.name])
  for (const [reason, who] of byReason) parts.push(`${names(who)}: ${sentence(reason)}`)
  parts.push(...summary.notes)
  if (parts.length === 0) parts.push(which === 'connect' ? 'Every agent found is already connected.' : 'Nothing was connected by this plugin.')
  return { ok: summary.problems.length === 0, message: parts.join(' ') }
}

async function everyAgent(
  deps: ConnectDeps,
  inbox: AgentInbox | null,
  which: Which,
  options: { agent?: OwnAgentId; known?: readonly AgentLink[] }
): Promise<ActionResult> {
  const summary: Summary = { changed: [], restored: [], problems: [], manual: [], notes: [] }
  for (const { name, result } of await eachOwn(deps, options.agent, which)) {
    if (!result.ok) summary.problems.push({ name, reason: result.message.startsWith(`${name}: `) ? result.message.slice(name.length + 2) : result.message })
    else if (result.restored) summary.restored.push(name)
    else if (result.changed) summary.changed.push(name)
  }
  if (options.agent !== undefined) return summarize(which, summary)

  const label = new Map<string, string>((options.known ?? []).map((link) => [link.agent, link.name]))
  const nameOf = (id: string): string => label.get(id) ?? id
  const others = (problems: readonly InboxAgentProblem[], into: Summary['problems']): void => {
    for (const problem of problems) if (!OWN_IDS.has(problem.agent)) into.push({ name: nameOf(problem.agent), reason: problem.reason })
  }
  const skipped = (why: 'env' | 'sandbox' | null): void => {
    if (why === 'env') summary.notes.push('Plannotator’s own connecting is switched off (PLANNOTATOR_INBOX_CONNECT=0), so no other agent was changed.')
    if (why === 'sandbox') summary.notes.push('Plannotator changed no other agent: it runs as a test on the real home folder.')
  }
  try {
    if (inbox === null) throw new InboxUnavailable('The Plannotator Inbox is not running.')
    const mode = await inboxMode(inbox)
    if (mode === 'orca') {
      const answer = await inbox.orcaAgentsAction(which, OWN_AGENT_IDS)
      for (const row of answer.agents) label.set(row.id, row.label)
      summary.changed.push(...answer.changed.filter((id) => !OWN_IDS.has(id)).map(nameOf))
      others(answer.problems, summary.problems)
      skipped(answer.skipped)
    } else if (which === 'connect') {
      const report = await inbox.stockConnect()
      const added = report.changed.filter((id) => !OWN_IDS.has(id)).map(nameOf)
      if (added.length > 0 && mode === 'orca-old') {
        // An Orca build's own connect writes the launcher.
        summary.changed.push(...added)
        summary.notes.push('The Orca build in use is older than this plugin, or a reduced one without moving agents: an agent that already ran Plannotator directly is moved to the launcher when you connect again once a full build is in use.')
      } else if (added.length > 0) {
        summary.notes.push(`Plannotator connected ${names(added)} its own way: replies to ${added.length === 1 ? 'it' : 'them'} come back into Orca chats once the Orca build runs the Inbox and you connect again.`)
      }
      others(report.problems, summary.problems)
      others(report.manual, summary.manual)
      skipped(report.skipped)
    } else if ((options.known ?? []).some((link) => !OWN_IDS.has(link.agent) && link.state === 'plannotator')) {
      summary.notes.push(
        mode === 'orca-old'
          ? 'Other agents stay connected: the Orca build in use is older than this plugin, or a reduced one without moving agents. Disconnect again once a full build is in use.'
          : 'Other agents keep the entries standard Plannotator wrote for them; turn those off in Plannotator’s Settings.'
      )
    }
  } catch (error) {
    // A server error (the Orca config cannot be used, say) is a problem to show, not a stopped Inbox.
    if (error instanceof InboxUnavailable && !(error instanceof InboxFailed)) {
      summary.notes.push(
        which === 'connect'
          ? 'The other agents are connected once the Inbox runs: open it, then connect again.'
          : 'Other agents are left as they are while the Inbox is not running.'
      )
    } else {
      summary.problems.push({ name: 'Other agents', reason: errorText(error) })
    }
  }
  return summarize(which, summary)
}

/**
 * "Connect agents": Claude Code, Codex and OpenCode with this file's own writer, then every other
 * agent through the running Inbox (the Orca build's route, or standard Plannotator's own connect).
 * `agent`: only that one of the three. `known`: the links shown now, for the other agents' names.
 */
export function connectAllAgents(deps: ConnectDeps, inbox: AgentInbox | null, options: { agent?: OwnAgentId; known?: readonly AgentLink[] } = {}): Promise<ActionResult> {
  return everyAgent(deps, inbox, 'connect', options)
}

/** "Disconnect": the three, then the Orca build's disconnect when it has one. Standard Plannotator's own entries stay. */
export function disconnectAllAgents(deps: ConnectDeps, inbox: AgentInbox | null, options: { agent?: OwnAgentId; known?: readonly AgentLink[] } = {}): Promise<ActionResult> {
  return everyAgent(deps, inbox, 'disconnect', options)
}
