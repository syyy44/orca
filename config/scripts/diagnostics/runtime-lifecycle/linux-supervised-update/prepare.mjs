// Run from a separate v1.4.324 checkout with its Orca dependencies installed.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [mode, inputs, output] = process.argv.slice(2)
assert.ok(
  ['package', 'before', 'after'].includes(mode) && inputs && output,
  'Usage: node prepare.mjs package|before|after DOWNLOADS NEW_DIRECTORY'
)
const digest = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const activation = 'src/main/backend/core-runtime-activation.ts'
assert.equal(
  digest(activation),
  mode === 'after'
    ? 'd35542f7985cd67e5762865b186b075fa007fedcffd1c738ec5e1bb4749e8820'
    : '471503bd1196db1ae0dfcc9b0bb422eb6b6b3ebaeff8e0809988a2d4f74727d0',
  'Use the v1.4.324 source with only the PR patch applied for after'
)

const archive = 'orca-server-linux-x64.tar.gz'
const sums = 'orca-server-sha256sums.txt'
const downloads = resolve(inputs)
const source = join(downloads, 'v1.4.324', archive)
const candidate = join(downloads, 'v1.4.325')
assert.equal(digest(source), 'd7fd0b130f3731cd451f0a308643bd5bbc0cc6eb8107d7c18a18f0240bfec140')
assert.equal(
  digest(join(candidate, archive)),
  '208b4ec94a45d6831477b318241c29d3d7af37f375178a006aef4593f81686c4'
)
assert.equal(
  digest(join(candidate, sums)),
  '7567a9cfa76878143b986175ac9c9ca0833762851a5eb038e0406660fd4fc9d0'
)

const root = resolve(output)
mkdirSync(root)
const probe = join(root, 'probe')
const release = join(root, 'release')
const mirror = join(root, 'download', 'v1.4.325')
mkdirSync(probe)
mkdirSync(release)
mkdirSync(mirror, { recursive: true })
for (const file of [archive, sums]) {
  copyFileSync(join(candidate, file), join(mirror, file))
}
execFileSync('tar', ['-xzf', source, '-C', release, '--strip-components=1'], { timeout: 60000 })

const server = join(release, 'orcad')
const moduleAt = (file) =>
  import(pathToFileURL(resolve('config/scripts/orcad-distribution/server-bundle', file)).href)
const { computeOrcadFullVersion } = await moduleAt('orcad-artifact-version.mjs')
const target = 'linux-x64-glibc'
const agentBrowserFilename = 'agent-browser-linux-x64'
const version = () => computeOrcadFullVersion(server, { target, agentBrowserFilename })
assert.equal(version(), readFileSync(join(server, '.version'), 'utf8').trim())
if (mode !== 'package') {
  const { buildOrcadEntry, buildOrcadBoot, buildOrcadLauncher } =
    await moduleAt('orcad-entry-build.mjs')
  await buildOrcadEntry(join(server, 'orcad-server.js'))
  await buildOrcadBoot(join(server, 'orcad-boot.js'))
  buildOrcadLauncher(join(server, 'orcad.js'))
  const full = version()
  writeFileSync(join(server, '.version'), `${full}\n`)
  const descriptor = join(release, 'VERSION')
  writeFileSync(descriptor, readFileSync(descriptor, 'utf8').replace(/^orcad .*/m, `orcad ${full}`))
}

const requireFromSource = createRequire(resolve('package.json'))
const { build } = requireFromSource('esbuild')
await build({
  stdin: {
    contents: `
export {parsePairingCode} from './src/shared/remote-runtime/pairing/pairing'
export {RemoteRuntimeRequestConnection} from './src/shared/remote-runtime/requests/remote-runtime-request-connection'
export {subscribeRemoteRuntimeTransport} from './src/shared/remote-runtime/requests/remote-runtime-subscription-transport'
export {pairedRuntimeConnectionFromOffer} from './src/shared/remote-runtime/pairing/paired-runtime-connection'
export {structuredAgentSessionCreateParams} from './src/shared/agent-session/lifecycle/operations/structured-agent-session-create'
export {STRUCTURED_AGENT_SESSION_RENDERER_CLIENT_CAPABILITIES as chatCapabilities} from './src/shared/agent-session/capabilities/structured-agent-session-renderer-client-capabilities'
`,
    loader: 'ts',
    resolveDir: process.cwd()
  },
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  outfile: join(probe, 'client.cjs')
})
copyFileSync('src/main/acp/fixtures/antigravity-v1.4.3-options.json', join(probe, 'options.json'))
for (const file of ['fixture.cjs', 'run.mjs']) {
  copyFileSync(join(import.meta.dirname, file), join(probe, file))
}
writeFileSync(join(probe, 'mode'), mode)
console.log('Prepared', mode, version(), 'for an isolated disposable Linux x64 guest')
