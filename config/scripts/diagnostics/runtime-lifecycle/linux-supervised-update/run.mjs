// This runner is for an offline, disposable Linux guest. Destroy it after the run.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

assert.equal(process.platform, 'linux')
assert.equal(process.arch, 'x64')
assert.equal(process.argv[2], '--disposable-guest')
assert.deepEqual(fs.readdirSync('/sys/class/net'), ['lo'], 'Disconnect the guest network first')
const probe = import.meta.dirname
const root = dirname(probe)
const mode = fs.readFileSync(join(probe, 'mode'), 'utf8').trim()
const responsive = process.argv[3] === '--responsive-watcher'
assert.ok(['package', 'before', 'after'].includes(mode))
assert.ok(process.argv.length === 3 || (responsive && process.argv.length === 4))
const expectUpgrade = responsive || mode === 'after'
const launch = join(root, 'release', 'bin', 'orca-ide')
const work = fs.mkdtempSync(join(root, 'scratch-'))
assert.match(work, /^[/a-zA-Z0-9_.-]+$/)
const project = join(work, 'project')
const profile = join(work, 'profile')
const home = join(work, 'home')
const bin = join(work, 'bin')
for (const d of [project, profile, home, bin]) {
  fs.mkdirSync(d)
}
const fixture = join(bin, 'agy')
const marker = join(bin, 'pty')
const trace = join(bin, 'trace')
fs.copyFileSync(join(probe, 'fixture.cjs'), fixture)
fs.chmodSync(fixture, 0o755)
fs.copyFileSync(join(probe, 'options.json'), join(bin, 'options.json'))
fs.writeFileSync(trace, '')
fs.writeFileSync(
  join(profile, 'orca-data.json'),
  JSON.stringify({ settings: { agentCmdOverrides: { antigravity: fixture } } })
)
const readTrace = () => fs.readFileSync(trace, 'utf8')
const settings = {
  PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin', dirname(launch)].join(':'),
  HOME: home,
  SHELL: '/bin/bash',
  TERM: 'dumb',
  LANG: 'C',
  NO_COLOR: '1',
  UV_THREADPOOL_SIZE: '2',
  RAYON_NUM_THREADS: '2',
  ORCA_BACKGROUND_LAUNCH: '1',
  ORCA_USER_DATA: profile,
  ORCA_USER_DATA_PATH: profile,
  ORCA_E2E_USER_DATA_DIR: profile,
  ORCA_TEST_ORCAD_UPDATE_RELEASE_BASE_URL: 'http://127.0.0.1:19166'
}
const git = (...args) => execFileSync('git', args, { env: settings, cwd: project, timeout: 5000 })
git('init', '-q', '-b', 'main')
git(
  '-c',
  'user.name=Fixture',
  '-c',
  'user.email=fixture@example.invalid',
  'commit',
  '--allow-empty',
  '-m',
  'initial'
)
const require = createRequire(import.meta.url)
const {
  chatCapabilities,
  structuredAgentSessionCreateParams,
  parsePairingCode,
  pairedRuntimeConnectionFromOffer,
  RemoteRuntimeRequestConnection,
  subscribeRemoteRuntimeTransport
} = require('./client.cjs')

async function until(fn, label, ms = 10000) {
  const end = performance.now() + ms
  while (!fn()) {
    if (performance.now() >= end) {
      throw new Error(`Timed out waiting for ${label}`)
    }
    await delay(20)
  }
}

const file = (name) => {
  const path = join(profile, '.orca-remote', `orcad-${name}.json`)
  if (fs.existsSync(path)) {
    return JSON.parse(fs.readFileSync(path, 'utf8'))
  }
  return null
}
const active = () => file('active')
const pending = () => file('pending-activation')
const notice = () => file('update-notice')
const release = createServer((req, res) => {
  if (
    ![
      '/download/v1.4.325/orca-server-linux-x64.tar.gz',
      '/download/v1.4.325/orca-server-sha256sums.txt'
    ].includes(req.url)
  ) {
    res.writeHead(404).end()
    return
  }
  const path = join(root, req.url)
  res.writeHead(200, { 'Content-Length': fs.statSync(path).size })
  fs.createReadStream(path).pipe(res)
})

const watcher = 'parcel-watcher-process-entry.js'
const daemon = 'daemon-entry.js'
const incumbent = 'orcad.js'
const entry = (fileName) => join(root, 'release', 'orcad', fileName)
function matches(pid, name) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes(entry(name))
  } catch {
    return false
  }
}
const pids = (name) =>
  fs
    .readdirSync('/proc')
    .filter((n) => /^\d+$/.test(n))
    .map(Number)
    .filter((pid) => matches(pid, name))
for (const name of [watcher, daemon, incumbent]) {
  assert.equal(pids(name).length, 0, 'Release already in use')
}
function child(name) {
  const found = pids(name)
  assert.equal(found.length, 1, `Expected a single ${name}`)
  const pid = found[0]
  const stat = `/proc/${pid}/stat`
  const identity = () => fs.readFileSync(stat, 'utf8').split(') ').at(-1).split(' ')[19]
  const started = identity()
  const exists = () => {
    try {
      return matches(pid, name) && identity() === started
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') {
        return false
      }
      throw error
    }
  }
  let paused = false
  const signal = (sig) => {
    assert.ok(pid > 1 && pid !== process.pid && exists(), 'Unexpected process')
    process.kill(pid, sig)
  }
  return {
    pid,
    exists,
    pause: async () => {
      signal('SIGSTOP')
      paused = true
      await until(
        () => /State:\s+T/.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8')),
        `paused ${name}`
      )
    },
    resume: () => {
      if (paused && exists()) {
        signal('SIGCONT')
        paused = false
      }
    }
  }
}

console.log('Run', mode, responsive ? 'responsive watcher' : 'paused watcher')
release.listen(19166, '127.0.0.1')
await once(release, 'listening')
const server = spawn(
  'script',
  [
    '-qefc',
    'exec ./release/bin/orca-ide serve --supervise --json --port 17665 --bind 127.0.0.1',
    '/dev/null'
  ],
  { cwd: root, env: settings, stdio: 'pipe' }
)
const ended = once(server, 'exit')
let output = ''
const collect = (b) => {
  output += String(b).replaceAll('\r', '')
}
server.stdout.on('data', collect)
server.stderr.on('data', collect)
const readyLine = () =>
  output.split('\n').find((l) => l.includes('orca_server_ready') && l.endsWith('}'))
let conn, stream, watcherChild, terminalDaemon, when
const note = (message) => console.log(`${Date.now() - when} ms`, message)
async function request(method, params) {
  const result = await conn.request(method, params, 10000)
  if (!result.ok) {
    throw new Error(`RPC failed for ${method}`)
  }
  return result.result
}
const status = () => request('updater.getStatus')
async function phase(want) {
  const deadline = performance.now() + 60000
  while (performance.now() < deadline) {
    const snapshot = await status()
    if (snapshot.status.state === want) {
      return snapshot.status
    }
    if (['error', 'not-available'].includes(snapshot.status.state)) {
      throw new Error(`Update failed before ${want}`)
    }
    await delay(400)
  }
  throw new Error(`Timeout waiting for ${want}`)
}

async function openWorkload(pairing) {
  const added = await request('repo.add', { path: project })
  const detected = await request('worktree.detectedList', { repo: `id:${added.repo.id}` })
  const worktree = `id:${detected.worktrees.find((t) => t.repoId === added.repo.id).id}`
  let ready = false,
    seenChange = false
  stream = await subscribeRemoteRuntimeTransport(pairing, 'files.watch', { worktree }, 8000, {
    onResponse(r) {
      if (!r.ok) {
        return
      }
      if (r.result.type === 'ready') {
        ready = true
      }
      if (r.result.type === 'changed' && JSON.stringify(r.result).includes('proof.txt')) {
        seenChange = true
      }
    },
    onError() {}
  })
  await until(() => ready, 'files.watch')
  fs.writeFileSync(join(project, 'proof.txt'), 'test')
  await until(() => seenChange, 'file change')
  watcherChild = child(watcher)
  const shell = await request('terminal.create', {
    worktree,
    command: `${fixture} --pty`,
    presentation: 'background'
  })
  const input = async (text) => {
    const result = await request('terminal.send', {
      terminal: shell.terminal.handle,
      text: `${text}\n`
    })
    assert.ok(result.send.accepted)
    await until(
      () => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').includes(text),
      'PTY input'
    )
  }
  await input('before-update')
  const firstPid = Number(fs.readFileSync(marker, 'utf8').split('\n')[0].split('=')[1])
  assert.ok(firstPid > 1)
  terminalDaemon = child(daemon)
  const sessions = []
  for (let n = 0; n < 4; n++) {
    const sessionId = `antigravity_${randomUUID().replaceAll('-', '_')}`
    sessions.push(sessionId)
    const firstMessage = {
      clientMessageId: randomUUID(),
      body: { kind: 'message', role: 'user', blocks: [{ type: 'text', text: `Test message ${n}` }] }
    }
    const params = structuredAgentSessionCreateParams({
      agent: 'antigravity',
      worktree,
      sessionId,
      randomUuid: randomUUID,
      firstMessage
    })
    const launch = await request('agentSession.create', params)
    assert.ok(launch.ok)
  }
  await until(
    () => readTrace().split('session/prompt').length > sessions.length,
    'active prompts',
    15000
  )
  await delay(250)
  console.log('Verified file delivery, live PTY and four in-progress chats')
  return async () => {
    assert.equal(output.match(/evictedBy: 'host-quit'/g)?.length, 4)
    for (const [n, sessionId] of sessions.entries()) {
      const h = await request('agentSession.history', { sessionId, direction: 'tail', limit: 60 })
      assert.ok(h.ok && JSON.stringify(h.page).includes(`Test message ${n}`))
    }
    assert.ok(fs.existsSync(`/proc/${firstPid}`))
    await input('after-update')
    assert.equal(fs.readFileSync(marker, 'utf8').split('pid=').length, 2)
    console.log('All four prompts persisted. Same terminal process accepted new input.')
  }
}

async function delayFinalCheckpoint() {
  await until(() => readTrace().includes(' EOF'), 'provider stdin closing', 14500)
  try {
    await terminalDaemon.pause()
    note('terminal daemon paused')
    await delay(7400)
  } finally {
    terminalDaemon.resume()
    note('terminal daemon resumed')
  }
}

try {
  await until(() => readyLine() || server.exitCode !== null, 'server startup', 45000)
  assert.ok(readyLine(), 'No server readiness')
  const pairing = pairedRuntimeConnectionFromOffer(
    parsePairingCode(JSON.parse(readyLine()).pairing.url)
  )
  assert.ok(pairing)
  const connect = () => new RemoteRuntimeRequestConnection(pairing, chatCapabilities)
  conn = connect()
  const before = await status()
  assert.equal(before.appVersion, '1.4.324')
  assert.equal(before.support.automatic, true)
  await request('updater.check', { targetTag: 'v1.4.325' })
  await phase('available')
  await request('updater.download')
  assert.equal((await phase('downloaded')).version, '1.4.325')
  const verify = await openWorkload(pairing)
  const old = child(incumbent)
  if (!responsive) {
    await watcherChild.pause()
  }
  const outcome = await request('updater.install', { expectedVersion: '1.4.325' })
  when = Date.now()
  assert.equal(outcome.accepted, true)
  const intent = pending()
  assert.equal(intent.candidateAppVersion, '1.4.325')
  assert.equal(intent.incumbentPid, old.pid)
  await Promise.all([
    delayFinalCheckpoint(),
    until(() => !watcherChild.exists(), 'watcher exit', 18000).then(() => note('watcher exit')),
    until(() => !old.exists(), 'old server exit', 23000).then(() => note('old server exit'))
  ])
  const cancel = readTrace()
    .split('\n')
    .filter((s) => s.endsWith(' session/cancel'))
  assert.equal(cancel.length, 4)
  console.log(
    'First cancellation at',
    Math.min(...cancel.map((row) => Number(row.split(' ')[0]))) - when,
    'ms'
  )
  await until(
    () => active()?.activeAppVersion === '1.4.325' || notice(),
    'activation result',
    45000
  )
  if (expectUpgrade) {
    assert.equal(active()?.activeAppVersion, '1.4.325')
    assert.equal(active()?.active, intent.candidateVersion)
    assert.equal(pending(), null)
    assert.equal(notice(), null)
  } else {
    assert.equal(notice()?.targetVersion, '1.4.325')
    assert.equal(active()?.active ?? null, null)
    assert.ok(output.includes('shutdown after remote update exceeded 15000ms'))
    assert.ok(notice()?.message.includes('exited with code 1'))
  }
  stream.close()
  conn.close()
  let after
  const end = performance.now() + 18000
  while (performance.now() < end) {
    conn = connect()
    try {
      after = await status()
      break
    } catch {
      conn.close()
      await delay(400)
    }
  }
  assert.ok(after, 'Reconnect failed')
  assert.notEqual(after.runtimeId, before.runtimeId)
  assert.equal(after.appVersion, expectUpgrade ? '1.4.325' : '1.4.324')
  assert.equal(after.status.state, expectUpgrade ? 'idle' : 'error')
  await verify()
  console.log('Confirmed on reconnect', after.appVersion, after.status.state)
} finally {
  watcherChild?.resume()
  terminalDaemon?.resume()
  stream?.close()
  conn?.close()
  release.closeAllConnections()
  release.close()
  server.kill('SIGTERM')
  await ended
}
