// The real Orca build of Plannotator, inside a real Orca. A second, windowless Orca with its own
// throwaway profile and home installs this plugin from a folder, as in-app.test.ts does; the Orca
// build comes from a release server on 127.0.0.1 (test/release-fakes.mjs). Then, in order:
//
//  1. The installed worker writes the bridge files, and the Orca build is installed from the
//     release server and recorded in `<shared>/plannotator/current.json`.
//  2. A real native chat sends through the launcher with no PLANNOTATOR_BIN: the Inbox that starts
//     is the Orca build in Orca mode, and a person's reply reaches the chat's Orca mailbox.
//
// Starting, stopping and opening agents as Orca chats from the Inbox is Plannotator's own from
// 0.29.9 (Settings → Agents → Start new agents in → Orca); the Orca build no longer changes it, so
// this test no longer covers it.
//
// Runs only when ORCA_INAPP_CLI names the CLI inside the Orca to start (macOS or Linux),
// ORCA_BUILD_E2E_BIN an Orca build of Plannotator for this computer, and `claude` is installed (Orca
// needs an agent program to open a chat). It never touches the default Orca profile, the real Inbox
// or any agent's settings; the chat's agent has no one's account, and its model is a local
// stand-in that turns every turn away.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, cp, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { isRecord } from '../src/util'
import { chatAgentScript, findClaude, mcpClient, refusingModel, serveInApp, systemEnv, tempDir, until } from './fakes'
import { stopProcessesIn } from './own-processes'
// @ts-expect-error a plain module without types, shared with the updater's own tests
import { releaseServer } from './release-fakes.mjs'

const text = (name: string): string => (process.env[name] ?? '').trim()
const CLI = text('ORCA_INAPP_CLI')
const BUILD = text('ORCA_BUILD_E2E_BIN')
const CLAUDE = findClaude(text('PATH'))
const PLUGIN = fileURLToPath(new URL('..', import.meta.url))
const CHAT_VARIABLES = ['ORCA_AGENT_SESSION_ID', 'ORCA_STRUCTURED_SESSION', 'ORCA_AGENT_SESSION_SPAWN_TOKEN', 'ORCA_USER_DATA_PATH', 'ORCA_CLI_COMMAND', 'ORCA_TERMINAL_HANDLE']
const skip =
  !CLI || !BUILD ? 'set ORCA_INAPP_CLI and ORCA_BUILD_E2E_BIN to run' : !CLAUDE ? 'needs `claude` on PATH' : process.platform === 'win32' ? 'not run on Windows yet' : false

type Answer = { ok: boolean; result?: Record<string, unknown>; error?: { code?: string; message?: string; data?: Record<string, unknown> } }
type Mail = { from_handle?: string; body?: string; delivered_at?: string | null }
type Json = Record<string, unknown>

function note(line: string): void {
  process.stderr.write(`[in-app-build] ${line}\n`)
}

function versionOf(binary: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(binary, ['--version'], { env, timeout: 30_000 }, (error, stdout) => {
      const version = /\d+\.\d+\.\d+/.exec(String(stdout))?.[0]
      if (error || !version) reject(new Error(`the Orca build did not say its version: ${error?.message ?? stdout}`))
      else resolve(version)
    })
  )
}

test('inside a real Orca with the Orca build: installed by the worker, and a chat’s reply delivered', { skip, timeout: 900_000 }, async () => {
  const root = await realpath(await tempDir('orca-plannotator-inapp-build-'))
  const profile = join(root, 'profile')
  const home = join(profile, 'home')
  const bin = join(home, '.local', 'bin')
  const project = join(root, 'project')
  const copy = join(root, 'plugin')
  const dataDir = join(home, '.plannotator')
  const shared = join(home, '.orca-plannotator-inbox')
  await mkdir(bin, { recursive: true })
  await mkdir(project, { recursive: true })
  await mkdir(copy, { recursive: true })
  const version = await versionOf(BUILD, { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: process.env.TMPDIR, PLANNOTATOR_DATA_DIR: dataDir })
  const releases = await releaseServer([{ version, build: 'orca.1', bytes: readFileSync(BUILD) }])
  const chatEnvDir = join(root, 'chat-env')
  await mkdir(chatEnvDir, { recursive: true })
  const quoted = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`
  // The chat's agent, as Orca starts it: note the chat's Orca variables, then be the real program, with
  // no one's account and a model on this computer that turns every turn away (fakes.ts says why).
  const model = await refusingModel()
  await writeFile(
    join(bin, 'claude'),
    chatAgentScript({ claude: await realpath(CLAUDE!), chatEnvDir, configDir: join(root, 'claude-config'), modelUrl: model.url, variables: CHAT_VARIABLES })
  )
  await chmod(join(bin, 'claude'), 0o755)
  // Orca asks a login shell for PATH and that shell's order wins: it lists the system folders first
  // (Homebrew's among them, where an installed `claude` may be), then what it inherited. So this
  // folder is put first the way a person would do it, in the shell's own profile.
  for (const name of ['.zprofile', '.zshrc', '.bash_profile', '.profile']) await writeFile(join(home, name), `export PATH=${quoted(bin)}:"$PATH"\n`)
  for (const name of ['orca-plugin.json', 'package.json', 'README.md', 'src', 'bin']) await cp(join(PLUGIN, name), join(copy, name), { recursive: true })

  // Orca gives a plugin's worker only a short list of variables (PATH, HOME, TMPDIR, …), so a release
  // server named here does not reach the worker's updater. The worker's routine check is marked as
  // just done, so it does not look on GitHub while this test runs; the build is installed below by
  // the same updater the worker and the Inbox's Update button run.
  await mkdir(join(shared, 'plannotator'), { recursive: true, mode: 0o700 })
  await writeFile(join(shared, 'plannotator', 'check.json'), JSON.stringify({ v: 1, lastAttempt: Date.now(), failures: 0, lastError: null, lastErrorAt: 0, latestKnown: null }), { mode: 0o600 })

  const env = {
    PATH: [bin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter),
    HOME: home,
    USER: process.env.USER,
    TMPDIR: process.env.TMPDIR,
    ...systemEnv(),
    ...serveInApp(),
    ORCA_E2E_USER_DATA_DIR: profile,
    ORCA_USER_DATA_PATH: profile,
    ORCA_E2E_HEADLESS: '1',
    ORCA_PLANNOTATOR_RELEASES: releases.base
  } as NodeJS.ProcessEnv
  const plannotatorEnv = { ...env, PLANNOTATOR_DATA_DIR: dataDir, PLANNOTATOR_INBOX_CONNECT: '0', PLANNOTATOR_UPDATE_CHECK: '0', PLANNOTATOR_AUTO_UPDATE: '0', PLANNOTATOR_BROWSER: 'none' }
  const run = (file: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number } = {}): Promise<{ code: number; stdout: string; stderr: string }> =>
    new Promise((resolve) =>
      execFile(file, args, { env: options.env ?? env, cwd: options.cwd ?? root, timeout: options.timeoutMs ?? 90_000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) =>
        resolve({ code: error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0, stdout: String(stdout), stderr: String(stderr) })
      )
    )
  const orca = async (...args: string[]): Promise<Answer> => {
    const out = (await run(CLI, [...args, '--json'])).stdout
    try {
      return JSON.parse(out) as Answer
    } catch {
      throw new Error(`orca ${args.join(' ')} answered: ${out.slice(0, 400)}`)
    }
  }

  await run('git', ['init', '-q', '-b', 'trial', project])
  await run('git', ['-c', 'user.name=trial', '-c', 'user.email=trial@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: project })

  const mailOf = async (session: string): Promise<Mail[]> => {
    const box = await orca('orchestration', 'inbox', '--terminal', `orca_session_id:${session}`, '--full')
    return ((box.result?.messages as Mail[] | undefined) ?? []).filter((message) => message.from_handle === 'plannotator-inbox')
  }

  const started = Date.now()
  const serve = spawn(CLI, ['serve', '--no-pairing', '--bind', '127.0.0.1', '--json'], { env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
  let serveLog = ''
  serve.stdout.on('data', (chunk: Buffer) => (serveLog += chunk.toString('utf8')))
  serve.stderr.on('data', (chunk: Buffer) => (serveLog += chunk.toString('utf8')))
  let agent: ReturnType<typeof spawn> | null = null
  let agentErr = ''
  try {
    await until(() => serveLog.includes('orca_server_ready'), 'the second Orca to start', 90_000)
    const orcaVersion = ((await orca('status')).result?.runtime as { appVersion?: string } | undefined)?.appVersion
    const asked = await orca('plugin', 'install', copy)
    assert.equal(asked.error?.code, 'approval_required', JSON.stringify(asked).slice(0, 400))
    const installed = await orca('plugin', 'install', copy, '--approve', String(asked.error?.data?.approvalFingerprint))
    assert.equal(installed.ok, true, JSON.stringify(installed).slice(0, 600))
    assert.equal((await orca('repo', 'add', '--path', project, '--kind', 'git')).ok, true)

    // ---------------------------------------------------------------------------------------
    // 1. The worker: delivering, the bridge files, and the Orca build installed.
    const state = async (): Promise<{ at: number; delivering: boolean } | null> => (existsSync(join(shared, 'state.json')) ? JSON.parse(await readFile(join(shared, 'state.json'), 'utf8')) : null)
    await until(async () => { const now = await state(); return now !== null && now.at >= started && now.delivering === true }, 'the installed worker to say it delivers', 60_000)
    const bridgeDir = join(shared, 'bridge')
    await until(() => existsSync(join(bridgeDir, 'config.json')) && existsSync(join(bridgeDir, 'navigation.json')) && existsSync(join(bridgeDir, 'link-key')), 'the bridge files', 30_000)
    const config = JSON.parse(await readFile(join(bridgeDir, 'config.json'), 'utf8')) as { canonicalDataDir: string; mcpCommand: string[]; upgradeCommand: string[] }
    assert.equal(config.canonicalDataDir, dataDir)
    assert.deepEqual(config.mcpCommand, [join(shared, 'inbox-mcp')])
    assert.ok(config.upgradeCommand.length === 1 && existsSync(config.upgradeCommand[0]!), JSON.stringify(config))
    assert.equal(releases.downloads(), 0, 'the worker did not reach the release server through Orca')
    // The updater exactly as the Inbox's Update button starts it (config.json's upgradeCommand).
    const updated = await run(config.upgradeCommand[0]!, ['--version', version], { env: { PATH: env.PATH, HOME: home, TMPDIR: env.TMPDIR, ORCA_PLANNOTATOR_RELEASES: releases.base } as NodeJS.ProcessEnv, timeoutMs: 300_000 })
    const said = JSON.parse(updated.stdout.trim().split('\n').pop() ?? '{}') as { ok?: boolean; detail?: string }
    assert.equal(said.ok, true, `${updated.stdout}\n${updated.stderr}`)
    assert.equal(releases.downloads(), 1)
    const current = JSON.parse(await readFile(join(shared, 'plannotator', 'current.json'), 'utf8')) as { version: string; build: string }
    assert.equal(current.version, version)
    assert.equal(current.build, 'orca.1')
    {
      // Orca gives its plugin worker only PATH, HOME, TMPDIR and a few more: the one process of this
      // Orca without the release address is the worker's host.
      const all = (await run('/bin/ps', ['-A', '-ww', '-E', '-o', 'pid=,command='])).stdout.split('\n').filter((line) => line.includes(`HOME=${home}`))
      const without = all.filter((line) => !line.includes('ORCA_PLANNOTATOR_RELEASES='))
      note(`processes of this Orca: ${all.length}; without the release address: ${JSON.stringify(without.map((line) => (line.includes('plugin-host-entry') ? 'the plugin worker host' : line.slice(0, 200))))}`)
    }
    note(`1: worker delivering, bridge files written, Orca build ${version} (orca.1) installed`)

    // ---------------------------------------------------------------------------------------
    // 2. A real native chat sends through the launcher, with no PLANNOTATOR_BIN.
    // From 0.29.1 the Inbox is off, with no tools for any chat, until a person runs `plannotator inbox` once. The
    // person does it here as the panel's Open Inbox (and Connect) does: the installed build's `inbox --open`, in Orca mode.
    const installedBuild = (JSON.parse(await readFile(join(shared, 'plannotator', 'current.json'), 'utf8')) as { path: string }).path
    const on = await run(installedBuild, ['inbox', '--open'], {
      env: { ...plannotatorEnv, PLANNOTATOR_ORCA_MODE: '1', PLANNOTATOR_ORCA_CONFIG: join(bridgeDir, 'config.json') } as NodeJS.ProcessEnv
    })
    assert.equal(on.code, 0, on.stderr)
    const launched = await orca('agent', 'launch', '--agent', 'claude', '--worktree', `path:${project}`, '--surface', 'chat', '--prompt', 'Automated test: no action needed.')
    const outcome = launched.result?.outcome
    assert.ok(isRecord(outcome) && outcome.kind === 'structured' && typeof outcome.sessionId === 'string', JSON.stringify(launched).slice(0, 600))
    const asker = outcome.sessionId as string
    await until(() => existsSync(join(chatEnvDir, asker)), 'Orca to start the chat’s agent', 60_000)
    const chatEnv: Record<string, string> = {}
    for (const line of (await readFile(join(chatEnvDir, asker), 'utf8')).split('\n')) {
      const at = line.indexOf('=')
      if (at > 0 && line.slice(at + 1) !== '') chatEnv[line.slice(0, at)] = line.slice(at + 1)
    }
    assert.equal(chatEnv.ORCA_AGENT_SESSION_ID, asker)
    agent = spawn(join(shared, 'inbox-mcp'), [], { cwd: project, env: { ...plannotatorEnv, ...chatEnv }, stdio: ['pipe', 'pipe', 'pipe'] })
    agent.stderr!.on('data', (chunk: Buffer) => (agentErr += chunk.toString('utf8')))
    const mcp = mcpClient(agent as never)
    const hello = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'orca-plannotator-inapp-build', version: '0' } })
    assert.match(String(hello.instructions), /In this Orca chat you are already connected/)
    mcp.notify('notifications/initialized')
    await mcp.request('tools/list')
    const sent = JSON.stringify(await mcp.request('tools/call', { name: 'send_message', arguments: { subject: `In-app build trial ${asker}`, body: 'Trial question: reply with any word.', agent_host: 'claude-code', agent_name: 'Claude' } }))
    const messageId = /msg_[A-Za-z0-9_]+/.exec(sent)?.[0]
    assert.ok(messageId, sent)

    const registry = JSON.parse(await readFile(join(dataDir, 'inbox', 'inbox.json'), 'utf8')) as { port: number; token: string }
    const origin = `http://127.0.0.1:${registry.port}`
    const same = { 'content-type': 'application/json', origin }
    const inbox = async (path: string, body?: Json): Promise<{ status: number; body: Json }> => {
      const response = await fetch(`${origin}${path}`, { method: body ? 'POST' : 'GET', headers: same, ...(body ? { body: JSON.stringify(body) } : {}) })
      const raw = await response.text()
      let parsed: Json = {}
      try {
        parsed = JSON.parse(raw) as Json
      } catch {
        parsed = { raw: raw.slice(0, 600) }
      }
      return { status: response.status, body: parsed }
    }
    const card = (await inbox('/api/inbox/orca')).body as { mode?: string; features?: string[] }
    assert.equal(card.mode, 'orca', JSON.stringify(card))
    const health = (await inbox('/api/inbox/health')).body as { serverSession: string; version: string }
    assert.equal(health.version, version, 'the Inbox that started is the installed Orca build')
    const serverSession = health.serverSession
    const answered = await inbox(`/api/inbox/messages/${messageId}/reply`, { serverSession, idempotency_key: `inapp-build-${asker}`, words: 'Pineapple.' })
    assert.equal(answered.status, 200, JSON.stringify(answered.body))
    let mail: Mail[] = []
    await until(async () => { mail = await mailOf(asker); return mail.length > 0 && Boolean(mail[0]?.delivered_at) }, 'the reply in the chat’s Orca mailbox', 90_000)
    assert.equal(mail.length, 1)
    assert.match(mail[0]!.body!, /Pineapple\./)
    note(`2: the Inbox is the Orca build ${health.version} in Orca mode; the reply reached ${asker}`)

    process.stderr.write(`in-app-build passed: Orca ${orcaVersion}, Orca build of Plannotator ${version}\n`)
  } catch (error) {
    const logs = await run(CLI, ['plugin', 'logs', 'local.plannotator-inbox', '--json'])
    process.stderr.write(`second Orca said:\n${serveLog.slice(-3000)}\nthe plugin logged:\n${logs.stdout.slice(-6000)}\nlauncher stderr:\n${agentErr.slice(-3000)}\n`)
    const logDir = join(dataDir, 'inbox')
    for (const name of existsSync(logDir) ? await readdir(logDir) : []) {
      if (name.endsWith('.log')) process.stderr.write(`--- ${name}\n${(await readFile(join(logDir, name), 'utf8')).slice(-4000)}\n`)
    }
    throw error
  } finally {
    agent?.stdin?.end()
    await run(BUILD, ['inbox', 'stop'], { env: plannotatorEnv })
    const gone = new Promise<void>((resolve) => serve.once('exit', () => resolve()))
    serve.kill('SIGINT')
    await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 20_000))])
    if (serve.exitCode === null && serve.signalCode === null) serve.kill('SIGKILL')
    // Something Orca started (a catalog fetch, its crash reporter) can outlive it and hold these
    // pipes open, which would keep this test file running after it passed.
    serve.stdout?.destroy()
    serve.stderr?.destroy()
    agent?.stdout?.destroy()
    agent?.stderr?.destroy()
    // The second Orca, its helpers and its crash reporter, which stopping the CLI leaves running: exactly
    // the processes started for this throwaway profile, never another Orca.
    await stopProcessesIn(root)
    await releases.close()
    await model.close()
  }
})
