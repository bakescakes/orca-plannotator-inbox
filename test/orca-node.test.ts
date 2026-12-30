// Which program runs the plugin's scripts, when Orca runs the plugin in Electron and in its Bun engine.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { locateOrcaCli } from '../src/orca-cli'
import { engineResources, orcaNode } from '../src/orca-node'
import { execProgram, orcaAppFolder, tempDir } from './fakes'

const only = (...paths: string[]) => (path: string) => paths.includes(path)

test('in Electron the program is the running one', () => {
  assert.equal(orcaNode({ bun: false, execPath: '/opt/Orca/orca-ide', env: {}, exists: () => false }), '/opt/Orca/orca-ide')
})

test('in the Bun engine the program is the Electron one of the same Orca', () => {
  const mac = '/Applications/Orca.app/Contents'
  const helper = `${mac}/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper`
  const bundled = { bun: true, env: {}, execPath: `${mac}/Resources/runtime/bun-aot/orca-runtime`, platform: 'darwin' as const }
  assert.equal(orcaNode({ ...bundled, exists: only(helper, `${mac}/MacOS/Orca`) }), helper)
  const { bun, ...withoutBunMetadata } = bundled
  assert.equal(orcaNode({ ...withoutBunMetadata, exists: only(helper) }), helper)
  assert.equal(orcaNode({ ...bundled, exists: only(`${mac}/MacOS/Orca`) }), `${mac}/MacOS/Orca`)
  assert.equal(orcaNode({ ...bundled, exists: () => false }), null, 'never the engine itself')

  const linux = { bun: true, execPath: '/opt/Orca/resources/runtime/bun-aot/orca-runtime', platform: 'linux' as const, exists: only('/opt/Orca/orca-ide') }
  assert.equal(orcaNode({ ...linux, env: {} }), '/opt/Orca/orca-ide')

  // A downloaded engine is in the Orca profile; Orca names its resources folder.
  const windows = { bun: true, execPath: 'C:\\Users\\a b\\AppData\\Roaming\\orca\\runtime\\bun-aot\\1.4.319\\orca-runtime.exe', platform: 'win32' as const, exists: only('C:\\Orca\\Orca.exe') }
  assert.equal(orcaNode({ ...windows, env: { ORCA_APP_RESOURCES_PATH: 'C:\\Orca\\resources' } }), 'C:\\Orca\\Orca.exe')
  assert.equal(orcaNode({ ...windows, env: {} }), null)
  assert.equal(orcaNode({ execPath: windows.execPath, platform: 'win32', exists: windows.exists, env: {} }), null)
  assert.equal(engineResources({ ...windows, env: { ORCA_APP_RESOURCES_PATH: 'resources' } }), null, 'a relative folder is not taken')
})

test('in the Bun engine the CLI is the one in the same Orca, run by its Electron program', async () => {
  const root = await tempDir('orca-node-')
  const mac = process.platform === 'darwin'
  const resources = join(root, mac ? 'Resources' : 'resources')
  const program = mac ? join(root, 'MacOS', 'Orca') : join(root, process.platform === 'win32' ? 'Orca.exe' : 'orca-ide')
  const cli = join(resources, 'app.asar.unpacked', 'out', 'cli', 'index.js')
  for (const file of [program, cli]) {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, '')
  }
  assert.deepEqual(locateOrcaCli(undefined, { PATH: '', ORCA_APP_RESOURCES_PATH: resources }, { bun: true }), [program, cli])
})

// The layout of the Orca under test, so an Orca update that moves its programs fails here.
const app = text('ORCA_INAPP_CLI') ? orcaAppFolder(text('ORCA_INAPP_CLI')) : ''
const engine = app ? join(app, ...(process.platform === 'darwin' ? ['Contents', 'Resources'] : ['resources']), 'runtime', 'bun-aot', process.platform === 'win32' ? 'orca-runtime.exe' : 'orca-runtime') : ''
function text(name: string): string {
  return (process.env[name] ?? '').trim()
}

test('the program found from a real Orca’s Bun engine runs a script', { skip: engine && existsSync(engine) ? false : 'set ORCA_INAPP_CLI to the CLI of an Orca with the Bun engine to run' }, async () => {
  const node = orcaNode({ bun: true, execPath: engine, env: {} })
  assert.ok(node, `no program found from ${engine}`)
  const script = join(await tempDir('orca-node-'), 'hello.mjs')
  await writeFile(script, 'process.stdout.write(`ran ${process.argv[2]}`)\n')
  const out = await new Promise<string>((done) => execProgram(node, [script, 'here'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 30_000 }, (error, stdout) => done(String(stdout) || String(error))))
  assert.equal(out, 'ran here')
})
