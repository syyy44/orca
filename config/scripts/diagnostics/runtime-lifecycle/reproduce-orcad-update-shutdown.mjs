/**
 * On macOS or Linux, from the root of this fork's repro/orcad-update-shutdown branch
 * with Orca's dependencies installed, run
 *   bun config/scripts/diagnostics/runtime-lifecycle/reproduce-orcad-update-shutdown.mjs
 *
 * Each run creates a disposable profile. The existing watcher helper delivers a file event
 * before we block its event loop. Chat eviction and resume I/O costs are injected.
 * The slot fixture supplies a fake candidate and launcher. No real agents or installs are used.
 * The original journal alone cannot identify which step blocked the reporter's shutdown.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { compileFunction } from 'node:vm'
import ts from 'typescript-api'

const before = 'd65aae6347e52dc8524449f94ed6c53b96550ea2'
const after = 'd04d36d5b0ea89e97ba111df7694386cead2a54a'
const activation = 'src/main/backend/core-runtime-activation.ts'
const lifecycle = resolve('src/main/orcad/host-lifecycle/orcad-lifecycle.ts')
const updates = resolve('src/cli/runtime/serve/updates')
const watcherRoot = resolve('src/main/filesystem/watcher-process')
const script = import.meta.filename
const noop = () => {}

process.env.ORCA_BACKGROUND_LAUNCH = '1'
process.env.ORCA_USE_RUST_WATCHER = '0'
process.env.BUN_INSTALL_AUTO = 'disable'

// Load the real registration code from each commit with unrelated startup services stubbed.
function registration(revision, ports) {
  const source = execFileSync('git', ['show', `${revision}:${activation}`], {
    encoding: 'utf8',
    timeout: 10000
  })
  const { outputText, diagnostics } = ts.transpileModule(source, {
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true
    }
  })
  assert.equal(diagnostics?.length, 0)
  const entry = {}
  compileFunction(outputText, ['require', 'exports'])(() => ports, entry)
  return entry.activateBackendRuntime
}

async function startStalledWatcher(profile, watcher, dir) {
  await mkdir(dir)
  // Keep the worker bounded even if its parent disappears.
  await writeFile(
    join(profile, 'parcel-watcher-process-entry.js'),
    `
    import {existsSync, writeFileSync} from 'node:fs'
    await import(${JSON.stringify(join(watcherRoot, 'parcel-watcher-process-entry.ts'))})
    const root = process.env.ORCA_USER_DATA_PATH
    const poll = setInterval(() => {
      if (!existsSync(root + '/block')) return
      clearInterval(poll)
      process.on('SIGTERM', () => {})
      writeFileSync(root + '/blocked', String(process.pid))
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 16000)
      process.exit(3)
    }, 10)
  `
  )
  const delivered = Promise.withResolvers()
  await watcher.subscribeViaRuntimeWatcherProcess(
    dir,
    (error, events) => {
      if (error) {
        delivered.reject(error)
      }
      if (events?.some((event) => event.path.endsWith('/hello.txt'))) {
        delivered.resolve()
      }
    },
    {}
  )
  await writeFile(join(dir, 'hello.txt'), 'watched')
  await Promise.race([
    delivered.promise,
    delay(4000).then(() => {
      throw new Error('Missing file event')
    })
  ])
  console.log('Parcel watcher delivered hello.txt')
  await writeFile(join(profile, 'block'), '')
  const blocked = join(profile, 'blocked')
  for (let i = 0; i < 200 && !existsSync(blocked); i++) {
    await delay(10)
  }
  const pid = await readFile(blocked, 'utf8')
  assert.equal(pid, await readFile(process.env.ORCA_WATCHER_CHILD_PID_FILE, 'utf8'))
  assert(Number(pid) > 1)
  return Number(pid)
}

async function chatPhases(mark) {
  const {
    structuredAgentSessionHostTeardownPhases,
    CHILD_EVICTION_TIMEOUT_MS,
    RESUME_MARKER_RECORD_TIMEOUT_MS
  } = await import(
    resolve(
      'src/main/native-chat/agent-session-wire/termination/structured-agent-session-host-teardown.ts'
    )
  )
  assert(CHILD_EVICTION_TIMEOUT_MS > 9000 && RESUME_MARKER_RECORD_TIMEOUT_MS > 1500)
  return structuredAgentSessionHostTeardownPhases({
    idleSweep: { dispose: noop },
    runtimeState: {
      stopLeaseRenewal: noop,
      flushAllEventSinks: noop,
      acquireAborts: { abortAll: noop }
    },
    tasks: { drainAttaches: noop },
    beginResumeMarkers: noop,
    async evictOwnedSessions() {
      mark('chat eviction started')
      await delay(9000)
      mark('chat eviction finished')
    },
    async recordResumeMarkers() {
      await delay(1500)
      mark('resume markers saved')
    },
    logger: console
  })
}

async function runHost(mode) {
  const profile = process.env.ORCA_USER_DATA_PATH
  assert(profile.startsWith(resolve('.cache/update-repro-')))
  process.env.ORCA_WATCHER_CHILD_PID_FILE = join(profile, 'watcher.pid')
  const { setAppEnvironment } = await import(resolve('src/shared/app-lifecycle/app-environment.ts'))
  setAppEnvironment({
    getPath: () => profile,
    getAppPath: () => profile,
    isPackaged: () => false,
    getVersion: () => '1.4.322',
    getAppMetrics: () => [],
    onWillQuit: noop,
    exit: process.exit
  })
  const { installOrcadShutdownSignals, startOrcadWithLifecycle } = await import(lifecycle)
  const { writePendingOrcadActivationIntent } = await import(
    join(updates, 'serve-orcad-pending-intent.ts')
  )
  const watcher = await import(join(watcherRoot, 'parcel-watcher-process.ts'))
  let start
  const mark = (event) => console.log(`${Math.round(performance.now() - start)}ms ${event}`)
  const phases = await chatPhases(mark)
  const dir = join(profile, 'files')
  let pid
  const registered = new Error('Stop startup after the cleanup registrations')
  const activate = registration(mode === 'before' ? before : after, {
    createOrcadStartupTimingForHost: () => ({ time: noop, report: noop }),
    prepareBackendDaemon: async (_login, _time, register) => {
      register(() => mark('daemon disconnected'))
      return { ready: Promise.resolve() }
    },
    installOrcadObservability: () => noop,
    registerRuntimeMetadataCleanup: noop,
    stopOrcadAgentListeners: noop,
    closeRemoteServerUpdater: async () => mark('updater closed'),
    getAppEnvironment: () => {
      throw registered
    },
    async disposeWatcherProcessAndWait() {
      mark('watcher stopping')
      const retiring = watcher.disposeWatcherProcessAndWait()
      await Promise.all(
        [watcher.subscribeViaRuntimeWatcherProcess, watcher.subscribeViaWatcherProcess].map(
          (subscribe) => assert.rejects(async () => subscribe(dir, noop, {}), /disposed/)
        )
      )
      mark('both subscription paths closed')
      await retiring
      assert.throws(
        () => process.kill(pid, 0),
        (error) => error?.code === 'ESRCH'
      )
      mark('watcher exited')
    },
    async stopOrcadStructuredAgentSessions() {
      for (const phase of phases) {
        await phase.run()
      }
      mark('chats stopped')
    }
  })
  const host = await startOrcadWithLifecycle(
    async (register) => {
      await assert.rejects(
        activate({}, register, { finalize: async () => mark('profile finalized') }, noop),
        (e) => e === registered
      )
      register(() => mark('RPC closed'))
      return {}
    },
    async (ok) => mark(`host cleanup ${ok}`)
  )
  await writePendingOrcadActivationIntent(profile, {
    schemaVersion: 1,
    candidateVersion: process.env.REPRO_CANDIDATE,
    candidateAppVersion: '1.4.324',
    buildHash: process.env.REPRO_BUILD,
    fromVersion: '1.4.322',
    requestedAt: new Date().toISOString(),
    incumbentPid: process.pid
  })
  const shutdown = installOrcadShutdownSignals(host.stop, undefined, {
    exit: (code) => {
      mark(`exit ${code}`)
      process.exit(code)
    }
  })
  try {
    pid = await startStalledWatcher(profile, watcher, dir)
    start = performance.now()
    assert(shutdown('remote update'))
    await new Promise(() => {})
  } catch (error) {
    await watcher.disposeWatcherProcessAndWait()
    throw error
  }
}

// Adapt only the fixture's two test-runner hooks. Production cutover modules use their real imports.
async function loadFixture() {
  globalThis.reproCleanups = []
  Bun.plugin({
    name: 'standalone-slot-fixture',
    setup(build) {
      build.onLoad({ filter: /supervised-orcad-profile-fixture\.ts$/ }, async ({ path }) => {
        const source = await readFile(path, 'utf8')
        const hooks = "import { afterEach, expect } from 'vitest'"
        assert(source.includes(hooks))
        const standalone = `import assert from 'node:assert/strict'
          const afterEach = callback => globalThis.reproCleanups.push(callback)
          const expect = value => ({toBe: expected => assert.equal(value,expected)})`
        return { contents: source.replace(hooks, standalone), loader: 'ts' }
      })
    }
  })
  return import(join(updates, 'testing/supervised-orcad-profile-fixture.ts'))
}

async function runIncumbent(mode, fixture, profile) {
  const host = spawn(process.execPath, [script, '--host', mode], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000,
    killSignal: 'SIGKILL',
    env: {
      ...process.env,
      ORCA_USER_DATA_PATH: profile,
      ORCA_USER_DATA: profile,
      TMPDIR: profile,
      REPRO_CANDIDATE: fixture.CANDIDATE,
      REPRO_BUILD: fixture.BUILD_HASH
    }
  })
  let log = ''
  for (const stream of [host.stdout, host.stderr]) {
    stream.on('data', (data) => {
      log += String(data)
      process.stdout.write(data)
    })
  }
  const [code, signal] = await once(host, 'close')
  assert.equal(signal, null)
  assert.equal(code, mode === 'before' ? 1 : 0)
  assert.match(log, /Parcel watcher delivered/)
  assert.match(log, /both subscription paths closed/)
  assert.match(log, /watcher exited/)
  if (mode === 'before') {
    assert.match(log, /shutdown after remote update exceeded 15000ms/)
    assert(log.indexOf('watcher exited') < log.indexOf('chat eviction started'))
  } else {
    assert.match(log, /host cleanup true/)
    assert.match(log, /resume markers saved/)
    assert.match(
      log,
      /chat eviction started[\s\S]*watcher exited[\s\S]*chats stopped[\s\S]*profile finalized[\s\S]*daemon disconnected/
    )
  }
  return { pid: host.pid, code, signal }
}

async function runScenario(mode, health, fixture) {
  const { executeSupervisedOrcadCutover } = await import(join(updates, 'serve-orcad-activation.ts'))
  const { stopServeChildAndWait } = await import(join(updates, 'serve-orcad-candidate-launch.ts'))
  const { ACTIVE, CANDIDATE, HOST, FAKE_LAUNCHER, FAKE_SERVER, createCandidateProfile } = fixture
  const profile = await createCandidateProfile()
  assert(profile.userDataPath.startsWith(`${process.env.TMPDIR}/`))
  await profile.writeRecord({ activeAppVersion: '1.4.322' })
  await writeFile(join(profile.candidateDir, 'orcad-server.js'), FAKE_SERVER)
  await writeFile(join(profile.candidateDir, 'orcad.js'), FAKE_LAUNCHER)
  console.log(`\n${mode}`, health, '1.4.322 -> 1.4.324')
  const exit = await runIncumbent(mode, fixture, profile.userDataPath)
  assert(existsSync(profile.paths.intent))
  const serving = Promise.withResolvers()
  let candidate
  let result
  try {
    result = await executeSupervisedOrcadCutover({
      appRoot: profile.appRoot,
      userDataPath: profile.userDataPath,
      args: { supervise: true },
      baseEnv: { ...process.env, FAKE_CANDIDATE: health },
      exit,
      conn: profile.conn,
      host: HOST,
      readinessTimeoutMs: 12000,
      spawnChild: (spec) => {
        candidate = spawn(spec.program, spec.args ?? [], {
          cwd: spec.cwd,
          env: spec.env,
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
          timeout: 22000,
          killSignal: 'SIGKILL'
        })
        candidate.on('message', (message) => {
          if (message.kind === 'serving') {
            serving.resolve()
          }
        })
        return candidate
      }
    })
    assert(!existsSync(profile.paths.intent))
    assert(!existsSync(profile.paths.fence))
    const current = await profile.record()
    const recordAtServe = join(profile.userDataPath, 'record-when-serving')
    if (mode === 'before' || health === 'unhealthy') {
      assert.equal(result.kind, mode === 'before' ? 'none' : 'rolled-back')
      assert.equal(Boolean(candidate), health === 'unhealthy')
      assert.equal(current.active, ACTIVE)
      assert.equal(current.activeAppVersion, '1.4.322')
      assert(!existsSync(recordAtServe))
    } else {
      assert.equal(result.kind, 'activated')
      assert.equal(current.active, CANDIDATE)
      assert.equal(current.activeAppVersion, '1.4.324')
      assert.equal(current.previous, ACTIVE)
      assert.equal(current.previousAppVersion, '1.4.322')
      await Promise.race([
        serving.promise,
        delay(3000).then(() => {
          throw new Error('Missing serving signal')
        })
      ])
      assert.equal(JSON.parse(await readFile(recordAtServe, 'utf8')).activeAppVersion, '1.4.324')
    }
    console.log('PASS', result.kind, 'active', current.activeAppVersion)
  } finally {
    result?.running?.handoff.release()
    if (candidate) {
      await stopServeChildAndWait(candidate)
    }
  }
}

async function main() {
  assert(['linux', 'darwin'].includes(process.platform))
  if (process.argv[2] === '--host') {
    await runHost(process.argv[3])
    return
  }
  await mkdir('.cache', { recursive: true })
  const root = await mkdtemp(resolve('.cache/update-repro-'))
  Object.assign(process.env, {
    TMPDIR: root,
    HOME: root,
    ORCA_USER_DATA_PATH: root,
    ORCA_USER_DATA: root
  })
  try {
    const fixture = await loadFixture()
    await runScenario('before', 'healthy', fixture)
    await runScenario('after', 'healthy', fixture)
    await runScenario('after', 'unhealthy', fixture)
  } finally {
    try {
      for (const cleanup of globalThis.reproCleanups?.toReversed() ?? []) {
        await cleanup()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
}

try {
  await main()
  process.exit(0)
} catch (error) {
  console.error(error)
  process.exit(1)
}
