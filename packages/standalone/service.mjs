import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import { createModelRuntime, createRuntimeStores } from '../../src/core/runtime.js'
import { ROUTE_MAIN, ROUTE_REGION } from '../../src/adapter.js'
import { modelAvailability } from '../../src/model-test.js'
import { STATE } from '../../src/probe.js'
import { buildModelVisibility, isModelHidden, recordGatewayUsage } from '../../src/store.js'
import { qualityGateEnabled, isQualityBlocked } from '../../src/model-quality.js'
import { buildAutoFreeRoster, comboLaneKey } from '../../src/combos.js'
import { openAiMediaRows, publicModelRows as publicCoreModelRows } from '../../src/core/completion.js'
import { createEacMultimodal } from '../../src/multimodal.js'
import { createAudioHttp } from '../../src/audio-http.js'
import { normalizeLocalBaseUrl } from '../../src/local-models.js'
import { generateKey, rankLanAddresses, startForwardServer, startLanRelay } from '../../src/forward.js'
import { createEmbeddingsForward } from './embeddings-forward.mjs'
import { setEacAccessReader, visibleModelRows } from '../../src/aggregate.js'
import { isLoopbackHost } from '../../src/trust.js'
import { setFreeLaneProxies, setFreeLaneMaxTries, startEgressRelay, egressOutlet } from '../../src/egress.js'
import { setEacSettingsReader } from '../../src/eac.js'
import { createManagement } from './management.mjs'
import { createStandaloneEac } from './eac.mjs'
import { createChannelRuntime } from './channels/runtime.mjs'
import { createSubscriptions } from '../../src/subscriptions.js'
import { createSubscriptionRuntime } from '../../src/subscription-completion.js'
import { createMagpieEngine, findAgentCli } from '../../src/magpie-engine.js'
import { createExtensionRuntime } from '../../src/extensions.js'
import { resolveProductionMode } from '../../src/plugin-platform/production-config.mjs'
import { startNativeChannelSnapshot } from '../../src/plugin-platform/channel-snapshot.mjs'
import { authenticateGatewayKey, gatewayKeyAllows } from '../../src/gateway-keys.js'
import { createGatewayLimiter } from '../../src/gateway-limits.js'
import { readTraeMaxContextPreference, withTraeMaxContextPreference } from '../../src/trae-max-context.mjs'
import {
  CANDIDATE_CAPABILITIES, prepareCandidateDirectory, openCandidateHost, createProductionNativeCandidate,
  createNativeProductModels, createUsageReadModel, createOptionalWorkbench, openMarketStats,
} from '../../src/plugin-platform/dist/host.mjs'
import { builtinDescriptors } from '../../src/plugins.js'
import { combineSubscriptionRuntimes, createMagpieModels } from '../../src/magpie-models.js'
import { createRuntimeHostPorts } from '../local-hub/shared/runtime-ports.mjs'
import { createLocalHub, pausedHubForStorageError } from '../local-hub/index.mjs'
import { createGateway as createLocalGateway } from '../local-hub/gateway.mjs'
import { createMediaGateway } from '../local-hub/media/gateway.mjs'
import { createEacAudioPort } from '../local-hub/shared/providers.mjs'
import { createManagedAgentPorts } from '../local-hub/shared/agent-host.mjs'
import { createHubApi, sendHubError } from '../local-hub/api.mjs'
import { LocalHubError } from '../local-hub/contracts.mjs'
import { createLeaderboard } from '../../src/leaderboard/service.mjs'

const PRODUCT = 'our-free-model-standalone'
const VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

function localOptimizeConfig(section) {
  const config = section ?? {}
  const enabled = config.enabled !== false
  if (!enabled) return null
  const out = { enabled: true }
  for (const kind of ['quota', 'prefix', 'title', 'suggestion', 'filepath']) out[kind] = config[kind] !== false
  return out
}

export function resolveStandaloneDataDir(env = process.env, home = os.homedir()) {
  const configured = typeof env.OFM_HOME === 'string' ? env.OFM_HOME.trim() : ''
  return configured === '' ? path.join(home, '.our-free-model') : path.resolve(configured)
}

/** 内核自动释放的互斥端点，串行化同一数据目录的锁检查与回收。 */
async function acquireProcessGuard(dataDir) {
  // 其他平台保留原来的保守文件锁行为，不使用会遗留文件的 Unix Socket。
  if (process.platform !== 'win32' && process.platform !== 'linux') return null
  let canonical = fs.realpathSync.native(dataDir)
  if (process.platform === 'win32') canonical = canonical.toLowerCase()
  const id = crypto.createHash('sha256').update(canonical).digest('hex')
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\ofm-service-lock-${id}` : `\0ofm-service-lock-${id}`
  const server = net.createServer(socket => socket.destroy())
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(address, resolve)
    })
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      throw Object.assign(new Error('数据目录已被服务占用'), { code: 'EEXIST', cause: error })
    }
    throw error
  }
  server.unref()
  return () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}

async function acquireServiceLock(dataDir) {
  const releaseGuard = await acquireProcessGuard(dataDir)
  const lockFile = path.join(dataDir, 'service.lock')
  const token = crypto.randomUUID()
  let lock
  let ownedStat
  const removeOwnedLock = () => {
    try {
      const current = fs.lstatSync(lockFile)
      if (current.isFile() && current.dev === ownedStat.dev && current.ino === ownedStat.ino) {
        fs.unlinkSync(lockFile)
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  try {
    try { lock = fs.openSync(lockFile, 'wx', 0o600) }
    catch (error) {
      if (error.code !== 'EEXIST' || !releaseGuard) throw error
      const previousStat = fs.lstatSync(lockFile)
      if (!previousStat.isFile()) throw error
      const previous = fs.readFileSync(lockFile, 'utf8')
      let owner
      try { owner = JSON.parse(previous) } catch { throw error }
      if (owner?.product !== PRODUCT || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw error
      // 只有 ESRCH 能证明进程已经退出；无权限、PID 复用等情况均保留原锁。
      let exited = false
      try { process.kill(owner.pid, 0) }
      catch (probeError) { exited = probeError.code === 'ESRCH' }
      if (!exited) throw error
      const current = fs.lstatSync(lockFile)
      if (current.dev !== previousStat.dev || current.ino !== previousStat.ino ||
          fs.readFileSync(lockFile, 'utf8') !== previous) throw error
      fs.unlinkSync(lockFile)
      lock = fs.openSync(lockFile, 'wx', 0o600)
    }
    ownedStat = fs.fstatSync(lock)
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, product: PRODUCT, token }))
  } catch (error) {
    try {
      if (lock !== undefined) {
        fs.closeSync(lock)
        if (ownedStat) removeOwnedLock()
      }
    } finally { await releaseGuard?.() }
    throw error
  }
  return async () => {
    try {
      // 在关闭文件句柄前核对归属，避免异常替换的锁被本实例清理。
      const current = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
      if (current?.token === token && current.pid === process.pid && current.product === PRODUCT) removeOwnedLock()
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
    } finally {
      try { fs.closeSync(lock) } finally { await releaseGuard?.() }
    }
  }
}

/** Run cleanup steps in order; a rejected or throwing step never skips later steps. */
export async function runCleanupSteps(steps) {
  const errors = []
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      errors.push(error)
    }
  }
  return errors
}

/** 直接创建核心和 HTTP 服务，不加载插件入口、Cordis 或 DSH 凭据。 */
export async function startStandalone({
  dataDir = resolveStandaloneDataDir(), host = '127.0.0.1', port,
  logger = console, refresh = true, probe, lanEnabled, lanPort,
  startRelay = startLanRelay,
  workbenchOptions, subscriptionOptions,
  // The desktop updater judges the host it runs on (`win32` + `x64` only). It
  // already takes `platform`/`arch` at its own boundary, so they are threaded
  // through here rather than re-derived: a test runner is never a Windows x64
  // host, and the update flow has to be exercisable where CI actually runs.
  desktopPlatform = process.platform, desktopArch = process.arch,
  nativeCandidate, optionalWorkbenchOptions, c10, localHubOptions, isolateHubStorageFailure = false, backgroundLocalHub = false,
  eacAccess: eacAccessOverride, onStartupStage,
} = {}) {
  if (!isLoopbackHost(host)) throw new TypeError('the standalone service binds a loopback address only')
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new TypeError('dataDir must be an absolute path')
  // `auto` is an explicit opt-in for the sibling extension checkout. It keeps
  // the native product path independent from the optional Magpie workspace.
  let nativeDirectory = dataDir
  const productionMode = resolveProductionMode({ nativeCandidate, env: process.env })
  // `auto` reads and verifies every built-in artifact before the store opens:
  // seconds warm, minutes cold. Awaiting it here delayed the management
  // listener itself, so the desktop window had no market page to say "starting"
  // on. The candidate therefore resolves in the background and every consumer
  // receives the promise, not the result.
  let nativeCandidateOptions
  let nativeCandidatePurpose
  let explicitSnapshot
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new TypeError('port must be an integer between 0 and 65535')
  }
  if (lanEnabled !== undefined && typeof lanEnabled !== 'boolean') throw new TypeError('lanEnabled must be a boolean')
  if (lanPort !== undefined && (!Number.isInteger(lanPort) || lanPort < 0 || lanPort > 65535)) {
    throw new TypeError('lanPort must be an integer between 0 and 65535')
  }
  if (typeof desktopPlatform !== 'string' || desktopPlatform === '') throw new TypeError('desktopPlatform must be a non-empty string')
  if (typeof desktopArch !== 'string' || desktopArch === '') throw new TypeError('desktopArch must be a non-empty string')
  // Report phase names only. Standalone callers still receive the original
  // errors and the desktop host never needs to parse their localized messages.
  onStartupStage?.('DATA_DIRECTORY_CREATE')
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  onStartupStage?.('DATA_DIRECTORY_LOCK')
  const releaseLock = await acquireServiceLock(dataDir)
  const startup = new AbortController()
  let stores
  let runtime
  let media
  let localHub
  let localGateway
  let listener
  let management
  let leaderboard
  let channels
  let subscriptions
  let magpieEngine
  let optionalWorkbench
  let extensions
  let marketStatsClient
  let nativeCandidateReady
  let nativeModels
  let publishedTraeScan
  let requestedTraeMaxContext
  const readNativeTraeMaxContext = () => readTraeMaxContextPreference(dataDir)
  const refreshNativeModelsForTraePreference = async () => {
    if (stopped || !nativeModels) return
    const preference = readNativeTraeMaxContext()
    if (requestedTraeMaxContext !== undefined) {
      requestedTraeMaxContext = preference
      return
    }
    if (preference === publishedTraeScan?.preference) return
    requestedTraeMaxContext = preference
    try {
      // Retry once if a refresh reused an older scan or all TRAE listings failed.
      let attempts = 0
      while (!stopped && attempts < 2) {
        if (publishedTraeScan?.preference === requestedTraeMaxContext && !publishedTraeScan.failed) return
        const requested = requestedTraeMaxContext
        await nativeModels.refresh()
        attempts = requested === requestedTraeMaxContext ? attempts + 1 : 0
      }
    } finally {
      requestedTraeMaxContext = undefined
    }
  }
  let magpieModels
  let eac
  let releaseEacSettings
  let egressRelay
  let egressFingerprint = ''
  let egressChanges = Promise.resolve()
  // The management server and both inference listeners share a synchronous
  // view. A directory read must not trigger a network request.
  const readAccess = c10?.mode === 'demo' && typeof c10.catalogStatus === 'function' ? c10.catalogStatus : () => eac?.cached()
  function reconcileEgress() {
    const change = egressChanges.then(async () => {
      const value = stores.settings.get().egress ?? {}
      const enabled = value.enabled === true
      const mode = value.mode === 'client' ? 'client' : 'subscription'
      const url = String(value.url ?? '').trim()
      const fingerprint = `${mode}\n${url}\n${String(value.mihomoPath ?? '').trim()}\n${value.subscriptionIntervalSeconds ?? 86400}`
      if (egressRelay && enabled && mode === 'subscription' && egressFingerprint === fingerprint && !egressRelay.dead) return
      if (egressRelay) {
        const closing = egressRelay
        egressRelay = undefined
        egressFingerprint = ''
        await closing.close().catch(() => {})
      }
      if (stopped || !enabled || mode === 'client' || url === '' || egressOutlet() !== null) return
      try {
        const relayHandle = await startEgressRelay({
          config: () => value,
          dataDir,
          log: message => logger.info?.(`our-free-model standalone egress: ${message}`),
        })
        if (stopped) await relayHandle.close().catch(() => {})
        else {
          egressRelay = relayHandle
          egressFingerprint = fingerprint
        }
      } catch {
        logger.warn?.('our-free-model standalone: EAC subscription outlet could not start')
      }
    })
    egressChanges = change.catch(() => {})
    return change
  }
  const visibleRows = () => visibleModelRows(runtime.publicModelRows(), readAccess(), runtime.state().catalog)
  let releaseEacAccess
  let timer
  let registryTimer
  let refreshInFlight
  let closing
  let stopped = false
  let relay
  let relayTarget
  let relayRequestedPort
  let relayError = null
  let relayChanges = Promise.resolve()
  const lanState = () => {
    const value = stores.settings.get()
    const addresses = rankLanAddresses(os.networkInterfaces())
    return {
      enabled: value.standaloneLanEnabled === true,
      running: relay !== undefined,
      host: relay?.host ?? '0.0.0.0',
      requestedPort: value.standaloneLanPort ?? 0,
      port: relay?.port ?? null,
      addresses,
      baseUrls: relay ? addresses.map(address => `http://${address}:${relay.port}/v1`) : [],
      error: relayError,
    }
  }
  async function closeRelay() {
    const current = relay
    const target = relayTarget
    relay = undefined
    relayTarget = undefined
    relayRequestedPort = undefined
    await Promise.all([current?.close(), target?.close()])
  }
  // NIC-bound loopback exits: one CONNECT proxy per configured source address,
  // so the free lane's per-IP quota spreads across the machine's public egress
  // IPs instead of only the default route. Each server lives with this service
  // (reconciled from settings, closed on stop) and its loopback URL joins the
  // lane's exit pool automatically.
  const nicExitServers = []
  let nicExitUrls = []
  function stopNicExits() {
    for (const server of nicExitServers.splice(0)) {
      try { server.closeAllConnections?.() } catch { /* best-effort teardown */ }
      try { server.close() } catch { /* already closed */ }
    }
    nicExitUrls = []
  }
  async function reconcileNicExits() {
    stopNicExits()
    const rows = stores.settings.get().freeLane?.nicExits
    if (!Array.isArray(rows)) return
    for (const row of rows) {
      const localAddress = String(row?.localAddress ?? '').trim()
      if (localAddress === '' || net.isIP(localAddress) === 0) continue
      const server = http.createServer((req, res) => {
        // Plain http forward for absolute-URI requests; the lane dials CONNECT.
        let target
        try { target = new URL(req.url) } catch { res.writeHead(400).end(); return }
        if (target.protocol !== 'http:') { res.writeHead(400).end(); return }
        const out = http.request({
          host: target.hostname,
          port: Number(target.port) || 80,
          path: `${target.pathname}${target.search}`,
          method: req.method,
          headers: { ...req.headers, host: target.host },
          localAddress,
        }, up => { res.writeHead(up.statusCode ?? 502, up.headers); up.pipe(res) })
        out.on('error', () => { try { res.writeHead(502).end() } catch { /* already gone */ } })
        req.pipe(out)
      })
      server.on('connect', (req, client, head) => {
        const idx = req.url.lastIndexOf(':')
        const dialHost = req.url.slice(0, idx)
        const dialPort = Number(req.url.slice(idx + 1)) || 443
        // TLS targets only: this exit exists to carry the inference lane.
        if (dialPort !== 443) { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return }
        const socket = net.connect({ host: dialHost, port: dialPort, localAddress })
        socket.on('connect', () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (head.length > 0) socket.write(head)
          client.pipe(socket)
          socket.pipe(client)
        })
        const kill = () => { client.destroy(); socket.destroy() }
        socket.on('error', kill)
        client.on('error', kill)
        client.on('close', () => socket.destroy())
        socket.on('close', () => client.destroy())
      })
      const listen = Number(row?.listen) || 0
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject)
          server.listen(listen, '127.0.0.1', () => { server.removeListener('error', reject); resolve() })
        })
        nicExitServers.push(server)
        const address = server.address()
        if (address !== null) nicExitUrls.push(`http://127.0.0.1:${address.port}`)
      } catch (error) {
        logger.warn?.(`our-free-model standalone: NIC exit on ${localAddress} could not listen (${error?.message ?? error}); skipped`)
        try { server.close() } catch { /* nothing to close */ }
      }
    }
  }
  /**
   * Apply the stored exit pool to the egress layer.
   *
   * The pool is module-level state in `src/egress.js`, not a store this service
   * owns, so it has to be pushed after every settings write and once at startup.
   * A stored entry that no longer parses is dropped rather than failing the boot:
   * the lane then falls back to the global outlet.
   */
  function applyFreeLaneExits() {
    const lane = stores.settings.get().freeLane ?? {}
    const proxies = Array.isArray(lane.proxies) ? lane.proxies : []
    const legacy = String(lane.proxyUrl ?? '').trim()
    // The NIC exits join whatever the user configured: setFreeLaneProxies
    // deduplicates on the dial URL, so an overlap collapses to one exit.
    const base = proxies.length > 0 ? proxies : (legacy === '' ? [] : [legacy])
    const effective = [...base, ...nicExitUrls]
    try {
      setFreeLaneProxies(effective)
      setFreeLaneMaxTries(lane.maxTries)
    } catch (error) {
      logger.warn?.(`our-free-model standalone: a lane exit address is invalid (${error?.message ?? error}); the lane keeps its current exits`)
      try { setFreeLaneProxies([]) } catch { /* nothing left to clear */ }
    }
  }
  function reconcileRelay() {
    const change = relayChanges.then(async () => {
      const value = stores.settings.get()
      const wantedPort = value.standaloneLanPort ?? 0
      relayError = null
      if (stopped || value.enabled === false || value.standaloneLanEnabled !== true) {
        await closeRelay()
        return
      }
      if (relay && relayRequestedPort === wantedPort) return
      await closeRelay()
      if (stopped) return
      try {
        if (typeof value.standaloneLanKey !== 'string' || value.standaloneLanKey === '' ||
            value.standaloneLanKey === value.forwardKey) {
          settingsPersist({ standaloneLanKey: generateKey() })
        }
        // The shared relay targets IPv4 loopback. An IPv6 management bind needs
        // a separate inference-only loopback target, with no management handler.
        if (listener.server.address().address !== '127.0.0.1') {
          relayTarget = await startForwardServer({
            config: () => ({
              host: '127.0.0.1', port: 0,
              enabled: !stopped && stores.settings.get().enabled !== false,
              key: stores.settings.get().forwardKey,
            }),
            complete: runtime.complete, modelRows: runtime.publicModelRows, media,
          })
        }
        if (stopped) { await closeRelay(); return }
        const targetPort = relayTarget?.port ?? listener.port
        const started = await startRelay({
          config: () => ({
            enabled: !stopped && stores.settings.get().enabled !== false && stores.settings.get().standaloneLanEnabled === true,
            host: '0.0.0.0', port: wantedPort, targetPort,
            lanKey: stores.settings.get().standaloneLanKey,
            localKey: stores.settings.get().forwardKey,
          }),
          log: message => logger.warn?.(`our-free-model standalone LAN: ${message}`),
        })
        relay = started
        relayRequestedPort = wantedPort
        if (stopped || stores.settings.get().enabled === false || stores.settings.get().standaloneLanEnabled !== true) await closeRelay()
      } catch (error) {
        await closeRelay()
        relayError = `LAN relay could not start (${/^[A-Z0-9_]+$/.test(error.code ?? '') ? error.code : 'START_FAILED'})`
        logger.warn?.(relayError)
      }
    })
    relayChanges = change.catch(() => {})
    return change
  }
  function settingsPersist(patch) {
    const previous = stores.settings.get()
    stores.settings.update(patch)
    stores.settings.flush()
    if (stores.settings.writeFailed) {
      stores.settings.value = previous
      throw new Error('could not persist the standalone LAN settings')
    }
  }
  function createAsyncLocalHub({ dataDir, logger, gateway, localHubOptions, workbench, library, agentOrigin, onReady, onStartupStage }) {
    const ports = localHubOptions?.ports
    const startup = new AbortController()
    let active, ready, closing, restored
    async function restore(hub) {
      if (startup.signal.aborted || !agentOrigin()) return
      restored ??= Promise.resolve(hub.restoreAgentBindings()).catch(error => {
        restored = undefined
        throw error
      })
      return restored
    }
    async function open() {
      const hub = await createLocalHub({
        ...localHubOptions, dataDir, logger, onStartupStage, startupSignal: startup.signal,
        ports: {
          ...ports, gateway, agentOrigin,
          providers: {
            ...createRuntimeHostPorts({ runtime, candidateReady: nativeCandidateReady }),
            ...ports?.providers,
            eacAudio: createEacAudioPort(),
          },
          agents: ports?.agents ?? createManagedAgentPorts({
            dataDir, workbench, library, nativeSelection: localHubOptions?.nativeAgentSelection,
          }),
        },
      })
      try {
        await restore(hub)
        startup.signal.throwIfAborted()
        onReady?.(hub)
        active = hub
        return hub
      } catch (error) {
        await hub.close()
        throw error
      }
    }
    return Object.freeze({
      get current() { return active },
      start() {
        if (startup.signal.aborted) return Promise.reject(new LocalHubError('LH_CLOSED', 503))
        if (!ready) {
          ready = open()
          void ready.catch(() => { if (!startup.signal.aborted) logger.warn?.('LH_NOT_READY') })
        }
        return ready
      },
      async restoreAgentBindings() {
        if (!ready) return
        const hub = await ready
        if (hub) await restore(hub)
      },
      handleRequest(req, res, admission) {
        if (active) return active.handleRequest(req, res, admission)
        if (!admission.authenticated) sendHubError(req, res, new LocalHubError('LH_UNAUTHORIZED', 401))
        else if (!admission.privileged) sendHubError(req, res, new LocalHubError('LH_FORBIDDEN', 403))
        else sendHubError(req, res, new LocalHubError(closing ? 'LH_CLOSED' : backgroundLocalHub ? 'LH_STARTING' : 'LH_NOT_READY', 503))
        return true
      },
      handleAgentRequest(req, res) {
        if (active) return active.handleAgentRequest(req, res)
        if (!new URL(req.url, 'http://127.0.0.1').pathname.startsWith('/api/local-hub-agents/')) return false
        sendHubError(req, res, new LocalHubError(closing ? 'LH_CLOSED' : 'LH_NOT_READY', 503))
        return true
      },
      close() {
        if (closing) return closing
        startup.abort()
        active = undefined
        closing = (async () => {
          const hub = await ready?.catch(() => null)
          await restored?.catch(() => {})
          if (hub) await hub.close()
          else gateway.close()
        })()
        return closing
      },
    })
  }
  try {
    onStartupStage?.('SERVICE_STORAGE')
    if (productionMode.enabled) {
      nativeDirectory = path.join(dataDir, 'native-product')
      nativeCandidateOptions = createProductionNativeCandidate({ ...productionMode.candidateOptions, dataDir: nativeDirectory, logger, signal: startup.signal })
      // Source builds supply the snapshot required by the extension runtime's constructor.
      if (productionMode.candidateOptions.extensionsRoot !== undefined) explicitSnapshot = (await nativeCandidateOptions).snapshot
    } else if (nativeCandidate) {
      explicitSnapshot = nativeCandidate.snapshot
      nativeCandidateOptions = Promise.resolve(nativeCandidate)
    }
    if (nativeCandidateOptions) {
      nativeCandidateOptions = nativeCandidateOptions.then(options => {
        nativeCandidatePurpose = options.purpose
        if (options.purpose === 'product') nativeDirectory = path.join(dataDir, 'native-product')
        prepareCandidateDirectory(nativeDirectory, options)
        return { ...options, dataDir: nativeDirectory }
      })
      void nativeCandidateOptions.catch(() => {})
    }
    stores = createRuntimeStores({ dataDir, logger })
    marketStatsClient = await openMarketStats({ dataDir })
    try { leaderboard = createLeaderboard({ dataDir, stats: stores.stats, logger }) }
    catch (error) { logger.warn?.(`our-free-model leaderboard: disabled (${error?.code ?? 'INIT_FAILED'})`) }
    const { settings } = stores
    const savedPort = settings.get().standalonePort
    const requestedPort = port ?? (Number.isInteger(savedPort) && savedPort >= 0 && savedPort <= 65535 ? savedPort : 18900)
    const existingKey = settings.get().forwardKey
    const key = typeof existingKey === 'string' && existingKey !== '' ? existingKey : generateKey()
    const savedLanPort = settings.get().standaloneLanPort
    settings.update({
      forwardKey: key,
      managementKey: typeof settings.get().managementKey === 'string' && settings.get().managementKey !== ''
        && settings.get().managementKey !== key ? settings.get().managementKey : generateKey(),
      standaloneLanEnabled: lanEnabled ?? settings.get().standaloneLanEnabled === true,
      standaloneLanPort: lanPort ?? (Number.isInteger(savedLanPort) && savedLanPort >= 0 && savedLanPort <= 65535 ? savedLanPort : 0),
      ...probe === undefined ? {} : { standaloneProbe: probe === true },
    })
    settings.flush()
    if (settings.writeFailed) throw new Error('could not persist the standalone API key')
    releaseEacSettings = setEacSettingsReader(() => settings.get())
    onStartupStage?.('RUNTIME_INIT')
    eac = createStandaloneEac({
      dataDir,
      ...process.env.OFM_TEST_UPSTREAM ? { openExternal: async () => false } : {},
      onSaved: () => { void runtime?.refreshSealedLane().catch(error => logger.warn?.(`EAC 清单刷新失败：${error.message}`)) },
    })
    const eacAccess = typeof eacAccessOverride === 'function' ? eacAccessOverride : () => eac.status()
    releaseEacAccess = setEacAccessReader(eacAccess)
    subscriptions = createSubscriptions({ dataDir, ...subscriptionOptions })
    const subscriptionRuntime = createSubscriptionRuntime({ subscriptions, stats: stores.stats, logger })
    // The model workspace: the same embedded engine the plugin's settings page
    // uses, so both products answer "which providers, which models" the same way.
    magpieEngine = createMagpieEngine({ dataDir, logger })
    optionalWorkbench = createOptionalWorkbench({ dataDir, logger, managerOptions: { timeoutMs: 600000, ...optionalWorkbenchOptions } })
    // The extension runtime is created just below; the lazy reference gives the
    // magpie lane the enhancement-hook seam without reordering boot.
    let extensionHookRuntime = null
    magpieModels = createMagpieModels({
      engine: magpieEngine, stats: stores.stats, logger,
      onChanged: () => runtime?.syncAggregateCatalog?.(),
      extensionRuntime: () => extensionHookRuntime,
    })
    // The OFM extension platform, same as the plugin's: the marketplace client,
    // the sandboxed channel host, and the lane they contribute.
    extensions = createExtensionRuntime({
      dataDir, logger, hostVersion: VERSION,
      // A product candidate installs its built-ins through the store and carries
      // no snapshot; only a source-built candidate still restores one.
      ...(nativeCandidateOptions ? { nativeHost: CANDIDATE_CAPABILITIES, ...(explicitSnapshot ? { nativeSnapshot: explicitSnapshot } : {}) } : {}),
      onCatalogChanged: () => { try { runtime?.syncExtensionCatalog?.() } catch { /* boot ordering */ } },
    })
    extensionHookRuntime = extensions
    // Built-ins register through the same kernel a third-party plugin uses.
    for (const descriptor of builtinDescriptors()) extensions.registerBuiltin(descriptor)
    if (nativeCandidateOptions) {
      nativeCandidateReady = nativeCandidateOptions.then(options => {
        startup.signal.throwIfAborted()
        // Bound before the store opens: its provider surfaces read usage through
        // this port from their first request.
        options.bindUsageReadModel?.(createUsageReadModel({ stats: stores.stats, catalog: () => runtime?.catalog ?? [] }))
        return openCandidateHost({ directory: options.dataDir, options, extensions, ready: extensions.init(), hostVersion: VERSION })
      })
      nativeCandidateReady.then(async candidate => {
        if (nativeCandidatePurpose !== 'product' || stopped) return
        // Scopes come from the live runtime: a store install or disable changes
        // the provider set while the service is up.
        let scan
        const productCandidate = withTraeMaxContextPreference(candidate, method => {
          if (method !== 'models.list') return readNativeTraeMaxContext()
          scan.attempted = true
          return scan.preference
        }, () => { scan.listed = true })
        nativeModels = createNativeProductModels({
          candidate: productCandidate, stats: stores.stats, logger,
          scopesOf: () => {
            // Consume the preference once for this whole scan, even if no TRAE account is ready.
            scan = { preference: readNativeTraeMaxContext(), attempted: false, listed: false }
            return candidate.providerScopes()
          },
          onRefreshed: () => {
            publishedTraeScan = { preference: scan.preference, failed: scan.attempted && !scan.listed }
          },
          onChanged: () => { if (!stopped) runtime?.syncAggregateCatalog() },
        })
        await nativeModels.refresh()
      }).catch(error => logger.warn?.(`our-free-model standalone: native candidate unavailable (${error?.code ?? 'CANDIDATE_FAILED'})`))
    }
    // The catalog may not have a native runtime yet; the delegation makes the
    // combined subscription lane read it when it lands instead of capturing it
    // undefined at boot.
    const nativeSubscriptionRuntime = {
      handles: id => nativeModels?.handles?.(id) === true,
      catalog: () => nativeModels?.catalog?.() ?? [],
      routingQuota: () => nativeModels?.routingQuota?.() ?? {},
      complete: (request, onChunk) => {
        if (!nativeModels) throw Object.assign(new Error('Native model not found'), { code: 'NOT_FOUND', statusCode: 404 })
        return nativeModels.complete(request, onChunk)
      },
    }
    const combinedSubscriptionRuntime = combineSubscriptionRuntimes(nativeSubscriptionRuntime, magpieModels, subscriptionRuntime)
    localGateway = createLocalGateway({ settings, onChanged: () => { if (!stopped) runtime?.syncAggregateCatalog?.() } })
    // Initialize account channels before the runtime materializes combo
    // catalogs: combo members are resolved against the catalog at build time,
    // so a later channel catalog would leave account models out of the chain.
    onStartupStage?.('CHANNEL_INIT')
    channels = await createChannelRuntime({
      dataDir, logger, stats: stores.stats,
      onCatalogChanged: () => {
        runtime?.syncAggregateCatalog()
        void refreshNativeModelsForTraePreference().catch(error => logger.warn?.(`our-free-model standalone: native TRAE model catalog refresh failed (${error?.code ?? 'CATALOG_FAILED'})`))
      },
    })
    runtime = createModelRuntime({
      ...stores, settings: localGateway.runtimeSettings, logger, attributionUserAgent: `${PRODUCT}/${VERSION}`,
      sealedCredential: eac.credential,
      subscriptionRuntime: combinedSubscriptionRuntime,
      extensionRuntime: extensions,
      eacAccess,
      routingLive: () => comboKeeperLiveIds,
      readCatalogAccess: readAccess,
      accountChannelRuntime: {
        catalog: () => channels?.publicModelRows() ?? [],
        state: () => channels?.state(),
        refresh: () => channels?.refresh(),
        complete: (request, onChunk) => channels.complete(request, onChunk),
      },
    })
    onStartupStage?.('RUNTIME_INIT')
    const core = runtime
    const channelRows = () => channels.publicModelRows()
    core.syncAggregateCatalog()
    const completeState = () => {
      const base = core.state()
      const accountRows = channelRows()
      const catalog = [...base.catalog.filter(row => !row.accountChannel), ...accountRows]
      const bridgeIds = new Map(base.catalog.filter(row => row.accountChannel).map(row => [row.accountModelId, row.id]))
      const modelTestIds = new Map(accountRows.map(row => [row, bridgeIds.get(row.id)]))
      // Keep raw native rows and their identity-collision evidence for the
      // existing direct API. Combo dispatch and management tests use the
      // source-qualified bridge IDs to distinguish the native provider.
      const familyKeysById = new Map(base.visibility.familyKeysById)
      for (const row of accountRows) familyKeysById.set(row.id, null)
      const visibility = buildModelVisibility(base.settings, familyKeysById)
      const available = stores.availability.get()
      const settings = base.settings
      const expose = settings?.exposeRegionModels !== false
      const verdictOf = entry => modelAvailability(modelTestIds.get(entry) ?? entry.id, available, Boolean(entry.channel)).availability
      const probeable = catalog.filter(entry => !entry.channel)
      const refusedAll = probeable.length > 0 && probeable.every(entry => verdictOf(entry) === STATE.unavailable)
      const usable = refusedAll ? catalog : catalog.filter(entry => verdictOf(entry) !== STATE.unavailable)
      const main = []
      const region = []
      for (const entry of usable) {
        if (entry.needsReauth === true) continue
        if (isModelHidden(entry, settings, visibility)) continue
        if (verdictOf(entry) !== STATE.regionBlocked) main.push(entry)
        else if (expose) region.push(entry)
      }
      const routableRows = new Set([...main, ...region])
      const membership = {}
      if (main.length > 0) membership[ROUTE_MAIN] = [...new Set(main.map(entry => entry.id))]
      if (region.length > 0) membership[ROUTE_REGION] = [...new Set(region.map(entry => entry.id))]
      return { ...base, catalog, visibility, membership, routableRows, modelTestIds }
    }
    const publicRows = () => {
      const snapshot = completeState()
      const coreRoutable = core.catalog.filter(row => snapshot.routableRows.has(row))
      const coreMembership = { [ROUTE_MAIN]: [...new Set(coreRoutable.map(row => row.id))] }
      return [
        ...publicCoreModelRows({ ...snapshot, catalog: coreRoutable, membership: coreMembership }),
        ...channelRows().filter(row => snapshot.routableRows.has(row)),
      ]
    }
    runtime = {
      ...core,
      get egress() { return core.egress },
      get gatewayLatency() { return core.gatewayLatency },
      // Routing editors use source-qualified account refs, while state() and
      // publicModelRows() retain the established native direct-model surface.
      get catalog() { return core.catalog },
      state: completeState,
      publicModelRows: publicRows,
      complete: (request, onChunk) => channels.handles(request.model) ? channels.complete(request, onChunk) : core.complete(request, onChunk),
      async refreshCatalog(options) {
        if (stopped) return
        const [result, channelResult] = await Promise.all([core.refreshCatalog(options), channels.refresh(options).catch(error => { if (!stopped) throw error })])
        if (options?.report) return { ...result, sources: { ...result.sources, ...channelResult?.sources } }
      },
    }
    const eacModels = createEacMultimodal()
    const defaultLocalBaseUrls = c10?.mode === 'demo' ? Object.fromEntries(
      Object.entries(c10.defaultLocalBaseUrls ?? {}).map(([provider, value]) => {
        const url = normalizeLocalBaseUrl(value)
        if (!['127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new TypeError('demo runners must be on loopback')
        return [provider, url]
      }),
    ) : undefined
    media = {
      combos: () => settings.get().combos,
      mode: c10?.mode === 'demo' ? 'demo' : 'live', eacModels, defaultLocalBaseUrls,
      audio: createAudioHttp({ service: eacModels }),
      // The main listener and the IPv4 target for IPv6 management share this service's access reader.
      embeddings: createEmbeddingsForward({
        aggregate: () => settings.get().aggregate ?? {},
        catalog: () => runtime.publicModelRows(),
        access: eacAccess,
        log: logger,
      }),
      listedModelRows: visibleRows,
      openAiModelRows: () => visibleModelRows(openAiMediaRows(runtime.publicModelRows(), runtime.state(), eacModels), readAccess(), runtime.state().catalog),
    }
    let unavailableHub
    let localHubReady
    localHub = createAsyncLocalHub({
      dataDir, logger, gateway: localGateway, localHubOptions,
      workbench: () => management?.workbench, library: () => management?.library,
      agentOrigin: () => listener ? `http://${host === '::1' ? '[::1]' : host}:${listener.port}` : null,
      onReady: hub => {
        media.audio = createAudioHttp({ service: hub.createAudioAdapter(eacModels) })
        const mediaModule = hub.registry?.module?.('media')
        if (mediaModule) media.images = createMediaGateway(mediaModule).images
      },
      onStartupStage: backgroundLocalHub ? undefined : onStartupStage,
    })
    onStartupStage?.('MANAGEMENT_INIT')
    const managementCandidate = nativeCandidateReady?.then(candidate => withTraeMaxContextPreference(candidate, readNativeTraeMaxContext))
    managementCandidate?.catch(() => {})
    const nativeChannelSnapshot = managementCandidate
      ? startNativeChannelSnapshot(managementCandidate, { logger })
      : undefined
    management = createManagement({
      stores, runtime, channels, eac, leaderboard, readAccess, subscriptions, workbenchOptions, extensions, marketStatsClient,
      nativeCandidate: managementCandidate, nativeChannels: () => nativeChannelSnapshot?.list() ?? [],
      magpieEngine, magpieModels, optionalWorkbench, media,
      localHub: {
        async handleRequest(req, res, admission) {
          if (isolateHubStorageFailure && !backgroundLocalHub && !localHub.current && !unavailableHub) {
            await localHubReady?.catch?.(() => {})
          }
          const hub = localHub.current ?? unavailableHub
          return hub ? hub.handleRequest(req, res, admission) : localHub.handleRequest(req, res, admission)
        },
      },
      desktopPlatform, desktopArch,
      onEngineStarted: () => { settings.update({ magpieEnabled: true }); settings.flush() },
      onSubscriptionsChanged: () => runtime?.syncAggregateCatalog?.(),
      info: () => ({
        product: PRODUCT, version: VERSION, dataDir,
        baseUrl: `http://${host === '::1' ? '[::1]' : host}:${listener?.port ?? requestedPort}`,
        automaticRefresh: refresh,
        networkMode: process.env.OFM_TEST_UPSTREAM ? 'fixture' : 'live',
        capabilities: { anonymous: true, kilo: true, eac: true, accountChannels: true, webUi: true, lan: true, modelWorkspace: true },
        lan: lanState(),
      }),
      onSettingsChanged: async () => {
        // The free lane's exit pool is module-level state in the egress layer, so
        // it has to be re-applied after every write — the settings route only
        // validates and stores.
        await reconcileNicExits()
        applyFreeLaneExits()
        if (!refreshInFlight) scheduleRefresh()
        await Promise.all([reconcileRelay(), reconcileEgress()])
      },
    })
    onStartupStage?.('PORT_BIND')
    const gatewayLimiter = createGatewayLimiter()
    const forwardComplete = (request, onChunk) => runtime.complete(request, onChunk)
    forwardComplete.nextAttempt = autoComboNextAttempt
    listener = await startForwardServer({
      config: () => ({ host, port: requestedPort, enabled: settings.get().enabled !== false, key: settings.get().forwardKey }),
      complete: forwardComplete,
      modelRows: runtime.publicModelRows, media,
      authenticate: key => {
        try { return authenticateGatewayKey(settings.get().gatewayKeys ?? [], key) } catch { return null }
      },
      authorize: ({ principal, scope, model }) => gatewayKeyAllows(principal, { scope, model }),
      gatewayAdmit: ({ principal, estimateTokens }) => gatewayLimiter.admit(principal, { estimateTokens }),
      gatewaySettle: ({ principal, estimatedTokens, actualTokens }) => gatewayLimiter.settle(principal, { estimatedTokens, actualTokens }),
      onGatewayUsage: event => {
        try { recordGatewayUsage(stores.stats, event.principal?.id, { tokens: event.tokens, estimatedTokens: event.estimatedTokens, status: event.status }) } catch { /* telemetry never blocks inference */ }
      },
      optimize: () => localOptimizeConfig(settings.get().localOptimize),
      health: () => ({
        ok: true, service: PRODUCT, product: 'standalone', version: VERSION,
        capabilities: { anonymous: true, kilo: true, eac: true, accountChannels: true, webUi: true },
      }),
      handleRequest: async (req, res) => await localHub?.handleAgentRequest(req, res) || management.handleRequest(req, res),
      log: message => logger.warn?.(`our-free-model standalone: ${message}`),
    })
    onStartupStage?.('SERVICE_FINALIZE')
    management.setPort(listener.port)
    leaderboard?.start()
    localHubReady = localHub.start().catch(error => {
      if (stopped || (!isolateHubStorageFailure && !backgroundLocalHub)) throw error
      unavailableHub = pausedHubForStorageError(error)
      if (!unavailableHub && backgroundLocalHub) {
        // Do not forward module messages, paths or arbitrary error codes.
        const code = 'LH_OPERATION_FAILED'
        unavailableHub = Object.freeze({ code, handleRequest: createHubApi({ unavailable: code }) })
      }
      if (!unavailableHub) throw error
      localGateway.close()
      logger.warn?.(`our-free-model standalone: Local Studio paused (${unavailableHub.code})`)
      return unavailableHub
    })
    void localHubReady.catch(() => {})
    void localHub.restoreAgentBindings().catch(() => {})
    if (isolateHubStorageFailure && !backgroundLocalHub) await localHubReady
    settings.update({ standalonePort: listener.port })
    settings.flush()
    // Resume the workspace only when it was running at the last shutdown: the
    // engine is a child process, and starting one nobody asked for would spend
    // memory on every launch.
    if (!optionalWorkbench && settings.get().magpieEnabled === true) {
      void magpieEngine.start().then(() => magpieModels.refresh()).catch(() => {
        logger.warn?.('our-free-model standalone: model workspace could not resume')
      })
      // Same readiness warning as the plugin: the engine connects Claude through
      // the locally installed Claude Code CLI.
      if (findAgentCli('claude') === undefined) {
        logger.warn?.('our-free-model standalone: 未检测到 Claude Code CLI —— 在模型工作台连接 Claude 前请先安装（npm i -g @anthropic-ai/claude-code）。(Claude Code CLI not found; install it before connecting Claude)')
      }
    }
    void (nativeCandidateReady ?? extensions.init()).catch(error => {
      logger.warn?.(`our-free-model standalone: extension mount failed (${error?.message ?? error})`)
    })
    if (!process.env.OFM_TEST_UPSTREAM) extensions.startWatching({ intervalMs: 2000 })
    void extensions.refreshRegistry().catch(() => {})
    // The marketplace index refreshes on its own cadence too: an update that
    // lands upstream should reach the Installed tab without the user opening
    // the market first. The TTL cache keeps ticks cheap; failures are silent.
    registryTimer = setInterval(() => {
      void extensions.refreshRegistry().catch(() => {})
      // Same contract as the plugin side: the automatic updater rides the
      // registry tick and only ever installs a soaked, still-enabled update.
      if (settings.get().autoUpdateExtensions === true) void extensions.autoUpdate().catch(() => {})
    }, 6 * 60 * 60 * 1000)
    registryTimer.unref?.()
    await reconcileNicExits()
    applyFreeLaneExits()
    await reconcileRelay()
    void reconcileEgress()

    // --- combo:auto-free emergency recovery keeper ---
    let comboKeeperRun = null
    let comboKeeperRunMode = null
    let comboKeeperEpoch = 0
    let comboKeeperTimer = null
    let comboKeeperRecoveryAt = 0
    let comboKeeperPromotionWaiters = []
    let comboKeeperUrgentTriggeredAt = 0
    // Seed with the last confirmed-live head of the roster; the first keeper
    // sweep replaces it with fresh evidence within 30s.
    const accountPrefixes = new Set(['loomy', 'minimax', 'minimaxintl', 'qodercn', 'qoder', 'trae', 'lobsterai', 'cline', 'raccoon', 'zcode', 'gemini'])
    const comboMemberId = id => accountPrefixes.has(String(id).split('/')[0]) ? `account:${id}` : id
    const comboGroupKey = comboLaneKey
    // Group-level cooldown prevents re-probing a whole provider class that just
    // rate-limited/failed, which was wasting the sweep budget on same-class models.
    const comboGroupCooldownUntil = new Map()
    const comboGroupCooldownMs = (status) => {
      if (status === '429') return 90_000
      if (status === '402') return 10 * 60_000
      if (status === 'ERR' || status === 'TIMEOUT') return 60_000
      return 30_000
    }
    let comboKeeperLiveIds = new Set(((settings.get().combos ?? []).find(row => row?.id === 'combo:auto-free')?.models?.slice(0, 6) ?? []).map(comboMemberId))
    const COMBO_KEEPER_TOTAL_WINDOW_MS = Number(process.env.OFM_COMBO_RECOVERY_WINDOW_MS) > 0
      ? Number(process.env.OFM_COMBO_RECOVERY_WINDOW_MS) : 145_000
    const COMBO_KEEPER_SINGLE_ROUND_CAP_MS = Math.min(45_000, Math.max(5_000, Math.floor(COMBO_KEEPER_TOTAL_WINDOW_MS / 2)))
    const comboRecoveryTurnStart = new WeakMap()

    function scheduleComboKeeper(first = false) {
      if (comboKeeperTimer) { clearTimeout(comboKeeperTimer); comboKeeperTimer = null }
      if (stopped || !refresh) return
      const minutes = Number(settings.get().probeIntervalMinutes)
      const interval = Math.max(15, Number.isFinite(minutes) && minutes > 0 ? minutes * 2 : 30)
      comboKeeperTimer = setTimeout(() => { void runComboKeeper('periodic') }, first ? 30_000 : interval * 60_000)
      comboKeeperTimer.unref?.()
    }

    function writeAutoComboModels(models) {
      const live = [...new Set((Array.isArray(models) ? models : [])
        .filter(id => typeof id === 'string' && id.trim() !== '')
        .map(comboMemberId))]
      const seen = new Set(live)
      comboKeeperLiveIds = seen
      // Keep a standby tail covering every registered channel plus verified live
      // free models, so one lane's quota wall cannot leave the chain with a
      // single upstream. Smart ordering pushes failing standbys to the end.
      // Keep a bounded standby tail across registered independent channels.
      // Adding all 120 catalog rows would make chain exhaustion walk dozens of
      // dead candidates and time out before reaching a recovered lane.
      const standbys = runtime.state().catalog
        .map(row => row.id)
        .filter(id => !id.startsWith('combo:') && !id.startsWith('loomy/seedance')
          && !(qualityGateEnabled() && isQualityBlocked(id))
          && !isModelHidden({ id }, settings.get(), runtime.state().visibility)
          && ((id.startsWith('loomy/'))
            || id.startsWith('eac-managed/') || id.startsWith('ofm-')
            || id.startsWith('qwen/') || id.startsWith('z-ai/')
            || id.startsWith('thinkingmachines/') || id.startsWith('poolside/')
            || id.startsWith('minimax/') || id.startsWith('minimaxintl/')
            || id.startsWith('kilo-auto/') || id.startsWith('upstage/')
            || id.startsWith('recursive/') || id.startsWith('~recursive/')
            || id.startsWith('liquid/') || id.startsWith('particle-ai/')
            || id.startsWith('nvidia/') || id.startsWith('openrouter/')
            || id.startsWith('reflection/') || id.startsWith('stealth/')))
        .filter(id => !seen.has(id))
        .map(comboMemberId)
      // Only ever grow: keep the previous roster so a single 429/quota round
      // cannot empty the chain, then append newly live models and standby tail.
      const previousRoster = (settings.get().combos ?? []).find(row => row?.id === 'combo:auto-free')?.models ?? []
      // Independent OFM patch: a quality-blocked model is removed from the
      // stored roster as well as from the standby tail, so a 200-but-empty or
      // tiny model cannot be re-promoted by a later keeper sweep.
      const clean = id => !(qualityGateEnabled() && isQualityBlocked(id))
        && !isModelHidden({ id }, settings.get(), runtime.state().visibility)
      // Dedupe, normalize the stored ids the same way as live models, keep the
      // confirmed-live tier first, interleave lanes and cap the tail (measured
      // 11,639 entries for 54 unique ids before this bound).
      const normalize = id => comboMemberId(id)
      const liveClean = live.map(normalize).filter(clean)
      const previousClean = previousRoster.map(normalize).filter(clean)
      const standbyClean = standbys.map(normalize).filter(clean)
      const roster = buildAutoFreeRoster({ live: liveClean, previous: previousClean, standbys: standbyClean })
      const saved = settings.get().combos ?? []
      settings.update({
        combos: saved.map(row => row?.id === 'combo:auto-free'
          ? { ...row, models: roster, strategy: 'smart', stickyLimit: 3, enabled: true }
          : row),
      })
      settings.flush()
      runtime.syncAggregateCatalog()
    }

    function notifyComboRecovery() {
      comboKeeperRecoveryAt = Date.now()
      const waiters = comboKeeperPromotionWaiters
      comboKeeperPromotionWaiters = []
      for (const resolve of waiters) resolve(true)
    }

    function runComboKeeper(mode = 'periodic') {
      if (stopped) return Promise.resolve(false)
      if (comboKeeperRun) {
        if (mode === 'urgent' && comboKeeperRunMode === 'periodic') {
          logger.log?.('our-free-model: auto-combo urgent sweep preempting the in-flight periodic sweep')
          comboKeeperEpoch += 1
          comboKeeperRun = null
          comboKeeperRunMode = null
        } else {
          if (mode === 'urgent') logger.log?.('our-free-model: auto-combo urgent check sharing the in-flight urgent sweep')
          return comboKeeperRun
        }
      }
      const epoch = ++comboKeeperEpoch
      const startedAt = Date.now()
      const previousIds = (settings.get().combos ?? []).find(row => row?.id === 'combo:auto-free')?.models ?? []
      const previousSet = new Set(previousIds)
      const catalogIds = runtime.state().catalog
        .map(row => row.id)
        .filter(id => !id.startsWith('combo:') && !id.startsWith('loomy/seedance'))
      const timeoutMs = mode === 'urgent' ? 10_000 : 20_000
      const gapMs = mode === 'urgent' ? 800 : 1200
      const now = Date.now()
      // Skip whole provider groups whose last verdict was a rate/quota/transport
      // failure: re-probing every member of a class that just answered is what
      // burned the sweep budget. Only previously-live models of those groups are
      // kept as "class may be back" candidates.
      const candidates = catalogIds.filter(id => {
        const until = comboGroupCooldownUntil.get(comboGroupKey(id)) ?? 0
        if (until <= now) return true
        return previousSet.has(id)
      })
      // Urgent recovery looks outside the failed roster first: models that just
      // failed in this chain rarely recover within the next few seconds.
      const models = mode === 'urgent'
        ? [
            ...candidates.filter(id => !previousSet.has(id)),
            ...candidates.filter(id => previousSet.has(id)),
          ]
        : candidates

      const task = (async () => {
        const ok = []
        const key = settings.get().forwardKey
        const base = `http://127.0.0.1:${listener.port}/v1/chat/completions`
        let promoted = false
        // Probe per provider class, not per model: rows of one class share the
        // same upstream quota and fail together, so a class is classified by
        // two consecutive failures and one success ends the class probe. A dead
        // class therefore costs two requests instead of one per model.
        const classRows = new Map()
        for (const model of models) {
          const group = comboGroupKey(model)
          if (!classRows.has(group)) classRows.set(group, [])
          classRows.get(group).push(model)
        }
        // A class that was answering recently is the one most likely to have
        // recovered, so it is probed first.
        const orderedClasses = [...classRows.entries()].sort((a, b) => {
          const aLive = a[1].some(id => comboKeeperLiveIds.has(id)) ? 0 : 1
          const bLive = b[1].some(id => comboKeeperLiveIds.has(id)) ? 0 : 1
          return aLive - bLive || a[0].localeCompare(b[0])
        })
        const MAX_CLASS_FAILURES = 2
        for (const [group, rows] of orderedClasses) {
          if (stopped || epoch !== comboKeeperEpoch) return false
          const cooledUntil = comboGroupCooldownUntil.get(group) ?? 0
          if (cooledUntil > Date.now() && !rows.some(id => comboKeeperLiveIds.has(id))) continue
          let classFailures = 0
          let classLive = 0
          // Probe the class's previously-live row first: it is the one whose
          // recovery the chain depends on.
          const orderedRows = [...rows].sort((a, b) => {
            const aLive = comboKeeperLiveIds.has(a) ? 0 : 1
            const bLive = comboKeeperLiveIds.has(b) ? 0 : 1
            return aLive - bLive
          })
          for (const model of orderedRows) {
            if (stopped || epoch !== comboKeeperEpoch) return false
            if (classFailures >= MAX_CLASS_FAILURES || classLive > 0) break
            const controller = new AbortController()
            const timeout = setTimeout(() => controller.abort(), timeoutMs)
            let status = 'ERR'
            try {
              const response = await fetch(base, {
                method: 'POST',
                headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
                // Reasoning lanes spend tokens before emitting visible content; 16 truncates them to empty.
                // Independent OFM patch: keep a Chinese question here so a
                // 200-but-garbage / non-Chinese model is not counted as live
                // for the trading workflow; max_tokens raised for reasoning.
                body: JSON.stringify({ model, messages: [{ role: 'user', content: '用中文回答：A股放量涨停次日通常有哪三种走势？各一句话。' }], max_tokens: 1024 }),
                signal: controller.signal,
              })
              status = response.ok ? 'OK' : String(response.status)
              if (response.ok) {
                const payload = await response.json()
                const content = payload?.choices?.[0]?.message?.content
                // Independent OFM patch: an empty reply is not a live lane
                // (reasoning-only responses are common under a small budget).
                if (typeof content === 'string' && content.trim().length > 0) {
                  ok.push(model)
                  classLive = 1
                } else {
                  status = 'EMPTY'
                  classFailures += 1
                }
              } else {
                classFailures += 1
              }
            } catch {
              status = 'TIMEOUT'
              classFailures += 1
              // A refused or timed-out candidate stays out of this round's verdict.
            } finally {
              clearTimeout(timeout)
            }
            if (status === 'OK') comboGroupCooldownUntil.delete(group)
            else if (classFailures >= MAX_CLASS_FAILURES) comboGroupCooldownUntil.set(group, Date.now() + comboGroupCooldownMs(status))
            // Promote fresh live candidates as soon as we have 3 (or 1 after 20s),
            // so a waiting user turn can retry immediately while the sweep continues.
            const elapsed = Date.now() - startedAt
            const readyToPromote = ok.length >= 3 || (ok.length >= 1 && elapsed >= 20_000)
            if (!promoted && epoch === comboKeeperEpoch && mode === 'urgent' && readyToPromote) {
              writeAutoComboModels([...ok])
              promoted = true
              notifyComboRecovery()
              logger.log?.(`our-free-model: auto-combo emergency promoted ${ok.length} early live candidates after ${Math.round(elapsed / 1000)}s (${ok.join(', ')})`)
            }
            await new Promise(resolve => setTimeout(resolve, gapMs))
          }
        }
        if (stopped || epoch !== comboKeeperEpoch) return false
        if (ok.length === 0) {
          logger.warn?.(`our-free-model: auto-combo ${mode} maintenance found no live model; keeping the previous roster`)
          return false
        }
        writeAutoComboModels(ok)
        if (!promoted && mode === 'urgent') notifyComboRecovery()
        logger.log?.(`our-free-model: auto-combo refreshed (${ok.length}/${models.length} live [${mode}]${promoted ? ', emergency promoted' : ''}: ${ok.slice(0, 6).join(', ')})`)
        return true
      })()

      comboKeeperRun = task
      comboKeeperRunMode = mode
      task.finally(() => {
        if (comboKeeperRun === task) {
          comboKeeperRun = null
          comboKeeperRunMode = null
          scheduleComboKeeper()
        }
      }).catch(() => {})
      return task
    }

    function isAutoComboExhaustion(result) {
      if (!result || result.error === undefined) return false
      const message = String(result.error)
      return message.includes('exhausted every candidate') || message.includes('has no model available')
    }

    // Called by forward.js between attempts: performs one bounded round of
    // urgent maintenance in the background, then returns a fast retryable error.
    // Blocking this turn on a full catalog sweep spent up to 45s on dead
    // candidates during a quota wall, which read as a hung request.
    async function autoComboNextAttempt(lastResult, { model, signal } = {}) {
      if (model !== 'combo:auto-free' || !isAutoComboExhaustion(lastResult) || signal?.aborted) return null
      const now = Date.now()
      if (now - comboKeeperUrgentTriggeredAt >= 20_000) {
        comboKeeperUrgentTriggeredAt = now
        logger.warn?.('our-free-model: combo:auto-free exhausted; triggering background emergency availability sweep')
        void runComboKeeper('urgent')
      }
      return null
    }
    // --- end combo:auto-free emergency recovery keeper ---

    function scheduleRefresh() {
      clearTimeout(timer)
      if (stopped || !refresh) return
      const minutes = Number(settings.get().probeIntervalMinutes)
      timer = setTimeout(() => { void refreshModels(true) }, (Number.isFinite(minutes) && minutes > 0 ? Math.max(1, minutes) : 15) * 60_000)
      timer.unref?.()
    }
    function refreshModels(periodic = false) {
      if (refreshInFlight) return refreshInFlight
      // Automatic availability probing is disabled by owner policy: periodic and
      // boot refreshes only reload the listing. The management "probe" action
      // still asks for an explicit probe through the runtime API.
      refreshInFlight = runtime.refreshCatalog({ probe: false, force: false, periodic })
        .catch(error => {
          if (!stopped) logger.warn?.(`our-free-model standalone: catalog refresh failed (${error?.message ?? error})`)
        })
        .finally(() => { refreshInFlight = undefined; scheduleRefresh() })
      return refreshInFlight
    }
    // 启动与周期刷新只更新清单，不自动探测；手动“探测可用性”仍走运行时 API。
    scheduleComboKeeper(true)
    if (refresh) runtime.startSealedRefresh()
    const ready = Promise.all([channels.ready, refresh ? refreshModels() : Promise.resolve(), localHubReady])
    void ready.catch(() => {})
    // Combo entries are materialized from the catalog at build time; the
    // account-channel catalog becomes ready after the runtime is constructed,
    // so rebuild once all lane catalogs have settled.
    ready.then(() => runtime?.syncAggregateCatalog()).catch(() => {})
    return {
      product: PRODUCT, version: VERSION, dataDir,
      url: `http://${host === '::1' ? '[::1]' : host}:${listener.port}`,
      managementUrl: `http://${host === '::1' ? '[::1]' : host}:${listener.port}/${management.bootstrapFragment}`,
      // Available only to an owner holding this in-process service object.
      // HTTP clients still have exactly the existing authentication surface.
      createManagementBootstrap() {
        if (stopped) throw new Error('Standalone service is stopping')
        return `http://${host === '::1' ? '[::1]' : host}:${listener.port}/${management.mintBootstrap()}`
      },
      port: listener.port,
      keyFile: path.join(dataDir, 'settings.json'),
      runtime, channels, get localHub() { return localHub.current ?? unavailableHub }, localHubReady, ready,
      get lan() { return lanState() },
      close() {
        if (closing !== undefined) return closing
        stopped = true
        startup.abort()
        clearTimeout(timer)
        clearTimeout(comboKeeperTimer)
        clearInterval(registryTimer)
        const closers = []
        const start = step => {
          try { closers.push(Promise.resolve(step())) }
          catch (error) { closers.push(Promise.reject(error)) }
        }
        // Start every closer before awaiting so one failure cannot skip the rest.
        start(() => localHub.close())
        start(() => management.dispose())
        start(() => leaderboard?.dispose())
        start(() => closeRelay())
        start(() => stopNicExits())
        start(() => listener.close())
        start(() => channels.close())
        start(() => eac.dispose())
        start(() => magpieModels?.close())
        start(() => nativeModels?.close())
        start(() => nativeChannelSnapshot?.close())
        start(() => magpieEngine?.close())
        start(() => optionalWorkbench?.close())
        start(() => marketStatsClient?.close?.())
        start(() => runtime.dispose())
        const nativeClosing = nativeCandidateReady === undefined
          ? Promise.resolve()
          : nativeCandidateReady.then(candidate => candidate.close()).catch(() => {})
            .then(() => nativeCandidateOptions.then(options => options.close?.())).catch(() => {})
        closers.push(Promise.resolve(nativeClosing).then(() => extensions?.dispose()))
        closers.push((async () => {
          await Promise.allSettled([relayChanges, egressChanges])
          const pending = egressRelay
          egressRelay = undefined
          await pending?.close().catch(() => {})
        })())
        closing = (async () => {
          const errors = []
          try {
            const results = await Promise.allSettled(closers)
            for (const result of results) if (result.status === 'rejected') errors.push(result.reason)
          } finally {
            errors.push(...await runCleanupSteps([
              () => releaseEacAccess?.(),
              () => releaseEacSettings?.(),
              () => stores.dispose(),
              () => releaseLock(),
            ]))
          }
          if (errors.length > 0) throw errors[0]
        })()
        return closing
      },
    }
  } catch (error) {
    stopped = true
    startup.abort()
    clearTimeout(timer)
    clearInterval(registryTimer)
    const cleanupErrors = await runCleanupSteps([
      () => management?.dispose(),
      () => leaderboard?.dispose(),
      () => localHub?.close(),
      () => localGateway?.close(),
      () => nativeModels?.close(),
      () => nativeCandidateReady?.then(candidate => candidate.close()),
      () => nativeCandidateOptions?.then(options => options.close?.()),
      () => eac?.dispose(),
      () => releaseEacAccess?.(),
      () => releaseEacSettings?.(),
      () => magpieModels?.close(),
      () => magpieEngine?.close(),
      () => optionalWorkbench?.close(),
      () => extensions?.dispose(),
      () => marketStatsClient?.close?.(),
      () => runtime?.dispose(),
      () => relayChanges,
      () => egressChanges,
      async () => {
        const pending = egressRelay
        egressRelay = undefined
        await pending?.close().catch(() => {})
      },
      () => closeRelay(),
      () => stopNicExits(),
      () => listener?.close(),
      () => channels?.close(),
      () => stores?.dispose(),
      () => releaseLock(),
    ])
    if (cleanupErrors.length > 0) {
      const reasons = cleanupErrors.map(error => String(error?.code ?? error?.message ?? error)).join('; ').slice(0, 500)
      try { logger.warn?.(`our-free-model standalone: startup cleanup reported ${cleanupErrors.length} error(s): ${reasons}`) } catch { /* keep the original startup error */ }
    }
    throw error
  }
}
