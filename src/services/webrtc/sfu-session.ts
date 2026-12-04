'use client'

import { VideoQualityController, videoEncoding, type VideoQuality, type MediaIntent } from './video-quality'
import {
  CloudflarePeerTransport,
  CfApiError,
  type CfTransportConfig,
  type PublishedTrackAck,
  type PulledTrackResult,
} from './cf-transport'
import { httpServerUri } from '@/src/services/api/config'
import type { SfuTracksData } from '@/src/services/signaling/protocol'
import type { FlowKind, StatsSource } from '@/src/services/webrtc/stats-monitor'
import { RepairLoop } from '@/src/services/webrtc/repair-loop'
import { callDebug } from '@/src/lib/call-debug'

export interface PeerTransport {
  readonly peerConnection: RTCPeerConnection | null
  readonly currentSessionId: string | null
  updateIceServers(iceServers: RTCIceServer[]): void
  pushTrack(
    kind: string,
    track: MediaStreamTrack,
    sendEncodings?: RTCRtpEncodingParameters[],
  ): Promise<PublishedTrackAck>
  pullTrack(remoteSessionId: string, trackName: string): Promise<PulledTrackResult>
  closePulledTrack(remoteSessionId: string, trackName: string): Promise<void>
  close(): void
}

export type TransportFactory = (config: CfTransportConfig) => PeerTransport

export interface SfuSessionOptions {
  onVideoQualityChange?: (quality: VideoQuality) => void
  onVideoQualityError?: (error: unknown) => void
  onIceServersError?: (error: unknown) => void
  roomId: string
  peerId: string
  iceServers: RTCIceServer[]
  onRemoteTrack?: (track: MediaStreamTrack, sessionId: string, trackName: string) => void
  onConnectionStateChange?: (state: RTCPeerConnectionState, sessionId?: string) => void
  onPullError?: (sessionId: string, trackName: string, err: unknown) => void
  onPullTimeout?: (sessionId: string, trackName: string) => void
  onLocalTracksChanged?: (announcement: SfuTracksData) => void
  onPublishTimeout?: (kind: string) => void
  onRepair?: (info: RepairInfo) => void
  onRepaired?: (info: RepairInfo) => void
  /** Injectable for tests; defaults to CloudflarePeerTransport. */
  createTransport?: TransportFactory
}

export interface RepairInfo {
  stage: 'publish' | 'subscribe'
  /** 1 = retry in place. 2 = rebuild this direction's CF session. */
  rung: number
  attempt: number
  kind?: string
  sessionId?: string
  trackName?: string
}

const SFU_PULL_REPAIR_AFTER_MS = 15_000
const SFU_PUSH_REPAIR_AFTER_MS = 15_000
const MEDIA_STALL_REPAIR_GRACE_MS = 20_000
const MAX_REPAIR_RUNG = 2

/**
 * Coordinates one participant's Cloudflare Realtime SFU media transport:
 * - One publish PeerTransport (sendonly) carrying outbound audio/video.
 * - One subscribe PeerTransport per remote CF publish sessionId so adding or
 *   renegotiating a 3rd peer never disrupts already-flowing subscriptions.
 *
 * All SDP negotiation, HTTP timeouts, live auth headers, and ICE restarts are
 * owned directly by CloudflarePeerTransport without partytracks or rxjs.
 */
export class SfuSession {
  private readonly setupDurations: number[] = []
  private readonly rebuildAt = new Map<string, number>()
  private readonly deferredRebuilds = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly videoController = new VideoQualityController()
  private videoQuality: VideoQuality = { encodingLevel: 2, videoHeld: false }
  private encodingBusy = false
  private encodingRetryAt = 0
  private encodingFailures = 0

  private readonly createTransport: TransportFactory
  private readonly baseParams: string
  private iceServers: RTCIceServer[]

  private pubTransport: PeerTransport | null = null
  private lastAdaptedPc: RTCPeerConnection | null = null
  private publishGeneration = 0
  private readonly localTracks = new Map<string, MediaStreamTrack>()
  private readonly pushedKinds = new Set<string>()
  private readonly pushRepairs = new Map<string, RepairLoop>()
  private readonly publishedMeta = new Map<string, { sessionId: string; trackName: string }>()
  private lastPubSessionId: string | null = null
  private lastAnnouncedJson = ''
  private readonly pushAckTimers = new Map<string, ReturnType<typeof setTimeout>>()

  private readonly subTransports = new Map<string, PeerTransport>()
  private readonly activePulls = new Set<string>()
  private readonly pullTokens = new Map<string, number>()
  private pullTokenCounter = 0
  private readonly pullTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly pullRepairs = new Map<string, RepairLoop>()
  private readonly pcRepairs = new Map<string, RepairLoop>()
  private readonly mediaFlowRepairs = new Map<string, RepairLoop>()
  private readonly subSessionTracks = new Map<string, Set<string>>()
  private readonly subGenerations = new Map<string, number>()
  private subGenerationCounter = 0

  private destroyed = false
  private readonly opts: SfuSessionOptions

  constructor(opts: SfuSessionOptions) {
    this.opts = opts
    this.iceServers = [...opts.iceServers]
    this.createTransport = opts.createTransport ?? ((config) => new CloudflarePeerTransport(config))
    this.baseParams = `roomId=${encodeURIComponent(opts.roomId)}&peerId=${encodeURIComponent(opts.peerId)}`
  }

  private repairWindow(fallback: number): number {
    const sorted = [...this.setupDurations].sort((a, b) => a - b)
    const p95 = sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0
    return Math.min(60_000, Math.max(fallback, p95 * 2))
  }

  private observeSetup(startedAt: number): void {
    this.setupDurations.push(Date.now() - startedAt)
    if (this.setupDurations.length > 40) this.setupDurations.shift()
  }

  private deferRebuild(key: string, rebuild: () => void): boolean {
    const remaining = (this.rebuildAt.get(key) ?? -Infinity) + 30_000 - Date.now()
    if (remaining <= 0) {
      this.cancelDeferredRebuild(key)
      this.rebuildAt.set(key, Date.now())
      return false
    }
    if (!this.deferredRebuilds.has(key)) {
      this.deferredRebuilds.set(key, setTimeout(() => {
        this.deferredRebuilds.delete(key)
        if (!this.destroyed) rebuild()
      }, remaining))
    }
    return true
  }

  private cancelDeferredRebuild(key: string): void {
    const timer = this.deferredRebuilds.get(key)
    if (timer !== undefined) clearTimeout(timer)
    this.deferredRebuilds.delete(key)
  }

  private getOrCreatePubTransport(): PeerTransport {
    if (!this.pubTransport) {
      this.pubTransport = this.createTransport({
        prefix: `${httpServerUri}/sfu`,
        extraParams: `${this.baseParams}&kind=publish`,
        iceServers: this.iceServers,
        onConnectionStateChange: (state) => {
          this.onPcState('pub', 'pub', 'publish', state, () => this.resetPubTracks())
        },
        onSustainedDisconnect: () => {
          this.pcRepair('pub', 'pub', 'publish', () => this.resetPubTracks()).schedule()
        },
        onIceServersError: (err) => this.opts.onIceServersError?.(err),
      })
    }
    return this.pubTransport
  }

  private getOrCreateSubTransport(sessionId: string): PeerTransport {
    let transport = this.subTransports.get(sessionId)
    if (!transport) {
      transport = this.createTransport({
        prefix: `${httpServerUri}/sfu`,
        extraParams: `${this.baseParams}&kind=subscribe`,
        iceServers: this.iceServers,
        onConnectionStateChange: (state) => {
          this.onPcState(
            `sub:${sessionId}`,
            `sub:${sessionId.slice(0, 8)}`,
            'subscribe',
            state,
            () => this.resetSubSession(sessionId),
          )
        },
        onSustainedDisconnect: () => {
          this.pcRepair(
            `sub:${sessionId}`,
            `sub:${sessionId.slice(0, 8)}`,
            'subscribe',
            () => this.resetSubSession(sessionId),
          ).schedule()
        },
        onIceServersError: (err) => this.opts.onIceServersError?.(err),
      })
      this.subTransports.set(sessionId, transport)
    }
    return transport
  }

  updateIceServers(iceServers: RTCIceServer[]): void {
    if (this.destroyed) return
    this.iceServers = [...iceServers]
    this.pubTransport?.updateIceServers(this.iceServers)
    for (const transport of this.subTransports.values()) {
      transport.updateIceServers(this.iceServers)
    }
  }

  publish(stream: MediaStream): Promise<void> {
    for (const track of stream.getTracks()) {
      this.publishTrack(track)
    }
    return Promise.resolve()
  }

  replaceTrack(_kind: string, track: MediaStreamTrack): Promise<void> {
    this.publishTrack(track)
    return Promise.resolve()
  }

  private publishTrack(track: MediaStreamTrack): void {
    if (this.destroyed) return
    const kind = track.kind
    this.localTracks.set(kind, track)
    if (this.pushedKinds.has(kind) && this.pubTransport) {
      callDebug.sfuPushReplace(kind)
      const generation = this.publishGeneration
      const encodings = kind === 'video' ? [videoEncoding(this.videoQuality)] : undefined
      void this.pubTransport.pushTrack(kind, track, encodings).catch((err) => {
        if (this.destroyed || generation !== this.publishGeneration) return
        console.error(`[sfu] replaceTrack(${kind}) failed`, err)
        callDebug.sfuPushError(kind, err)
        this.pushedKinds.delete(kind)
        if (err instanceof CfApiError && err.isSessionGone) {
          this.resetPubTracks()
        } else {
          this.pushRepair(kind).schedule()
        }
      })
      return
    }
    this.startPush(kind, track)
  }

  private startPush(kind: string, track: MediaStreamTrack): void {
    if (this.destroyed) return
    const generation = this.publishGeneration
    const startedAt = Date.now()
    const transport = this.getOrCreatePubTransport()

    callDebug.sfuPushStart(kind)
    this.clearPushAckTimer(kind)
    const ackTimer = setTimeout(() => {
      if (this.destroyed || generation !== this.publishGeneration) return
      this.pushAckTimers.delete(kind)
      callDebug.sfuPushTimeout(kind)
      this.opts.onPublishTimeout?.(kind)
      this.pushRepair(kind).schedule()
    }, this.repairWindow(SFU_PUSH_REPAIR_AFTER_MS))
    this.pushAckTimers.set(kind, ackTimer)

    this.pushedKinds.add(kind)
    const encodings = kind === 'video' ? [videoEncoding(this.videoQuality)] : undefined

    void transport.pushTrack(kind, track, encodings).then((ack) => {
      if (this.destroyed || generation !== this.publishGeneration) return
      this.clearPushAckTimer(kind)
      if (!ack.sessionId || !ack.trackName) return
      this.observeSetup(startedAt)
      callDebug.sfuPushAcked(kind, ack.sessionId, ack.trackName)
      this.publishedMeta.set(kind, { sessionId: ack.sessionId, trackName: ack.trackName })
      this.lastPubSessionId = ack.sessionId
      this.settlePushRepair(kind)
      this.emitLocalTracksChanged()
    }).catch((err) => {
      if (this.destroyed || generation !== this.publishGeneration) return
      this.clearPushAckTimer(kind)
      console.error(`[sfu] push(${kind}) errored`, err)
      callDebug.sfuPushError(kind, err)
      this.pushedKinds.delete(kind)
      this.publishedMeta.delete(kind)
      if (err instanceof CfApiError && err.isSessionGone) {
        this.resetPubTracks()
      } else {
        this.pushRepair(kind).schedule()
      }
    })
  }

  private pushRepair(kind: string): RepairLoop {
    let loop = this.pushRepairs.get(kind)
    if (!loop) {
      loop = new RepairLoop({
        maxRung: MAX_REPAIR_RUNG,
        repair: (rung, attempt) => {
          if (this.destroyed) return
          this.opts.onRepair?.({ stage: 'publish', rung, attempt, kind })
          callDebug.sfuRepair('publish', rung, attempt, kind)
          if (rung >= 2) this.resetPubTracks()
          else this.repush(kind)
        },
      })
      this.pushRepairs.set(kind, loop)
    }
    return loop
  }

  private settlePushRepair(kind: string): void {
    const loop = this.pushRepairs.get(kind)
    if (!loop?.repairing) return
    this.opts.onRepaired?.({ stage: 'publish', rung: loop.nextRung, attempt: loop.attempts, kind })
    callDebug.sfuRepaired('publish', loop.attempts, kind)
    loop.settle()
    if (this.pushAckTimers.size === 0) this.cancelDeferredRebuild('pub')
  }

  private repush(kind: string): void {
    const track = this.localTracks.get(kind)
    if (!track || track.readyState !== 'live') {
      this.pushRepairs.get(kind)?.reset()
      return
    }
    this.clearPushAckTimer(kind)
    this.pushedKinds.delete(kind)
    this.startPush(kind, track)
  }

  private resetPubTracks(): void {
    if (this.destroyed) return
    if (this.deferRebuild('pub', () => this.resetPubTracks())) return
    callDebug.sfuPubReset()
    this.withdrawLocalTracks()
    this.publishGeneration++
    for (const kind of [...this.pushAckTimers.keys()]) this.clearPushAckTimer(kind)
    this.pushedKinds.clear()
    this.pubTransport?.close()
    this.pubTransport = null
    this.lastAdaptedPc = null
    this.videoController.reset()
    this.publishedMeta.clear()
    this.lastPubSessionId = null

    for (const [kind, track] of this.localTracks) {
      if (track.readyState === 'live') this.startPush(kind, track)
    }
  }

  private withdrawLocalTracks(): void {
    if (!this.lastPubSessionId) return
    const withdrawal: SfuTracksData = { sessionId: this.lastPubSessionId, tracks: [] }
    const json = JSON.stringify(withdrawal)
    if (json === this.lastAnnouncedJson) return
    this.lastAnnouncedJson = json
    this.opts.onLocalTracksChanged?.(withdrawal)
  }

  private clearPushAckTimer(kind: string): void {
    const t = this.pushAckTimers.get(kind)
    if (t) {
      clearTimeout(t)
      this.pushAckTimers.delete(kind)
    }
  }

  getLocalTracksAnnouncement(): SfuTracksData | null {
    if (!this.lastPubSessionId) return null
    const tracks = [...this.publishedMeta.values()]
      .filter((m) => m.sessionId === this.lastPubSessionId)
      .map((m) => ({ trackName: m.trackName }))
      .sort((a, b) => a.trackName.localeCompare(b.trackName))
    if (tracks.length === 0) return null
    return { sessionId: this.lastPubSessionId, tracks }
  }

  private emitLocalTracksChanged(): void {
    const announcement = this.getLocalTracksAnnouncement()
    if (!announcement) return
    const json = JSON.stringify(announcement)
    if (json === this.lastAnnouncedJson) return
    this.lastAnnouncedJson = json
    this.opts.onLocalTracksChanged?.(announcement)
  }

  subscribe(sessionId: string, trackNames: string[]): Promise<void> {
    for (const trackName of trackNames) {
      this.subscribeTrack(sessionId, trackName)
    }
    return Promise.resolve()
  }

  private subscribeTrack(sessionId: string, trackName: string): void {
    if (this.destroyed) return
    const key = `${sessionId}/${trackName}`

    let names = this.subSessionTracks.get(sessionId)
    if (!names) {
      names = new Set()
      this.subSessionTracks.set(sessionId, names)
    }
    names.add(trackName)

    if (this.activePulls.has(key)) {
      callDebug.sfuSubscribeSkipped(sessionId, trackName)
      return
    }

    this.startPull(sessionId, trackName)
  }

  private startPull(sessionId: string, trackName: string): void {
    if (this.destroyed) return
    let generation = this.subGenerations.get(sessionId)
    if (generation === undefined) {
      generation = ++this.subGenerationCounter
      this.subGenerations.set(sessionId, generation)
    }
    const startedAt = Date.now()
    const key = `${sessionId}/${trackName}`
    const token = ++this.pullTokenCounter
    this.pullTokens.set(key, token)
    const transport = this.getOrCreateSubTransport(sessionId)

    callDebug.sfuSubscribeStart(sessionId, trackName)
    this.clearPullTimer(key)
    const deadTrackTimer = setTimeout(() => {
      if (this.destroyed || this.subGenerations.get(sessionId) !== generation || this.pullTokens.get(key) !== token) return
      this.pullTimers.delete(key)
      callDebug.sfuPullTimeout(sessionId, trackName)
      this.opts.onPullTimeout?.(sessionId, trackName)
      this.pullRepair(sessionId, trackName).schedule()
    }, this.repairWindow(SFU_PULL_REPAIR_AFTER_MS))
    this.pullTimers.set(key, deadTrackTimer)

    this.activePulls.add(key)

    void transport.pullTrack(sessionId, trackName).then(({ track }) => {
      if (this.destroyed) return
      const stale = this.subGenerations.get(sessionId) !== generation || this.pullTokens.get(key) !== token
      if (stale) {
        // Track was unsubscribed or session replaced while pull was in flight:
        // close the newly negotiated MID on Cloudflare and never deliver it.
        void transport.closePulledTrack(sessionId, trackName)
        return
      }
      this.observeSetup(startedAt)
      this.clearPullTimer(key)
      callDebug.sfuTrackArrived(sessionId, trackName, track.kind)
      this.settlePullRepair(sessionId, trackName)
      this.opts.onRemoteTrack?.(track, sessionId, trackName)
    }).catch((err) => {
      if (this.destroyed || this.subGenerations.get(sessionId) !== generation || this.pullTokens.get(key) !== token) return
      this.clearPullTimer(key)
      this.activePulls.delete(key)
      console.error(`[sfu] pull(${sessionId}/${trackName}) errored`, err)
      callDebug.sfuPullError(sessionId, trackName, err)
      this.opts.onPullError?.(sessionId, trackName, err)
      if (err instanceof CfApiError && err.isSessionGone) {
        this.resetSubSession(sessionId)
      } else {
        this.pullRepair(sessionId, trackName).schedule()
      }
    })
  }

  private onPcState(
    key: string,
    label: string,
    stage: 'publish' | 'subscribe',
    state: RTCPeerConnectionState,
    rebuild: () => void,
  ): void {
    callDebug.sfuConnState(label, state)
    this.opts.onConnectionStateChange?.(state, stage === 'subscribe' ? key.slice(4) : undefined)
    const loop = this.pcRepairs.get(key)
    if (state === 'connected') {
      if (loop?.repairing) {
        this.opts.onRepaired?.({ stage, rung: 2, attempt: loop.attempts })
        callDebug.sfuRepaired(stage, loop.attempts, label)
        loop.settle()
        this.cancelDeferredRebuild(key)
      }
      return
    }
    if (state !== 'failed') return
    this.pcRepair(key, label, stage, rebuild).schedule()
  }

  private pcRepair(
    key: string,
    label: string,
    stage: 'publish' | 'subscribe',
    rebuild: () => void,
  ): RepairLoop {
    let loop = this.pcRepairs.get(key)
    if (!loop) {
      loop = new RepairLoop({
        maxRung: 1,
        attemptsPerRung: 1,
        repair: (_rung, attempt) => {
          if (this.destroyed) return
          callDebug.sfuPcFailed(label)
          this.opts.onRepair?.({ stage, rung: 2, attempt })
          rebuild()
        },
      })
      this.pcRepairs.set(key, loop)
    }
    return loop
  }

  private pullRepair(sessionId: string, trackName: string): RepairLoop {
    const key = `${sessionId}/${trackName}`
    let loop = this.pullRepairs.get(key)
    if (!loop) {
      loop = new RepairLoop({
        maxRung: MAX_REPAIR_RUNG,
        repair: (rung, attempt) => {
          if (this.destroyed) return
          this.opts.onRepair?.({ stage: 'subscribe', rung, attempt, sessionId, trackName })
          callDebug.sfuRepair('subscribe', rung, attempt, `${sessionId}/${trackName}`)
          if (rung >= 2) this.resetSubSession(sessionId)
          else this.repull(sessionId, trackName)
        },
      })
      this.pullRepairs.set(key, loop)
    }
    return loop
  }

  private settlePullRepair(sessionId: string, trackName: string): void {
    const loop = this.pullRepairs.get(`${sessionId}/${trackName}`)
    if (!loop?.repairing) return
    this.opts.onRepaired?.({ stage: 'subscribe', rung: loop.nextRung, attempt: loop.attempts, sessionId, trackName })
    callDebug.sfuRepaired('subscribe', loop.attempts, `${sessionId}/${trackName}`)
    loop.settle()
    if (![...this.pullTimers.keys()].some((k) => k.startsWith(`${sessionId}/`))) {
      this.cancelDeferredRebuild(`sub:${sessionId}`)
    }
  }

  private repull(sessionId: string, trackName: string): void {
    const key = `${sessionId}/${trackName}`
    this.clearPullTimer(key)
    this.activePulls.delete(key)
    this.startPull(sessionId, trackName)
  }

  private resetSubSession(sessionId: string): void {
    if (this.destroyed) return
    if (this.deferRebuild(`sub:${sessionId}`, () => this.resetSubSession(sessionId))) return
    const names = [...(this.subSessionTracks.get(sessionId) ?? [])]
    callDebug.sfuSubReset(sessionId, names)
    this.subGenerations.set(sessionId, ++this.subGenerationCounter)
    for (const trackName of names) {
      const key = `${sessionId}/${trackName}`
      this.clearPullTimer(key)
      this.activePulls.delete(key)
      this.pullTokens.delete(key)
    }
    this.disposeSubSession(sessionId)
    for (const trackName of names) this.startPull(sessionId, trackName)
  }

  private disposeSubSession(sessionId: string): void {
    this.subTransports.get(sessionId)?.close()
    this.subTransports.delete(sessionId)
  }

  private clearPullTimer(key: string): void {
    const t = this.pullTimers.get(key)
    if (t) {
      clearTimeout(t)
      this.pullTimers.delete(key)
    }
  }

  repairStalledFlow(direction: 'publish' | 'subscribe', sessionId?: string): void {
    if (this.destroyed) return
    if (direction === 'publish') {
      if (!this.pubTransport) return
      this.mediaFlowRepair('pub', 'publish', () => this.resetPubTracks()).schedule()
      return
    }
    if (!sessionId || !this.subTransports.has(sessionId)) return
    this.mediaFlowRepair(
      `sub:${sessionId}`,
      'subscribe',
      () => this.resetSubSession(sessionId),
    ).schedule()
  }

  private mediaFlowRepair(
    key: string,
    stage: 'publish' | 'subscribe',
    rebuild: () => void,
  ): RepairLoop {
    let loop = this.mediaFlowRepairs.get(key)
    if (!loop) {
      loop = new RepairLoop({
        maxRung: 1,
        attemptsPerRung: 1,
        baseDelayMs: MEDIA_STALL_REPAIR_GRACE_MS,
        maxDelayMs: MEDIA_STALL_REPAIR_GRACE_MS,
        repair: (_rung, attempt) => {
          if (this.destroyed) return
          this.opts.onRepair?.({
            stage,
            rung: 2,
            attempt,
            sessionId: stage === 'subscribe' ? key.slice(4) : undefined,
          })
          rebuild()
        },
      })
      this.mediaFlowRepairs.set(key, loop)
    }
    return loop
  }

  settleStalledFlow(direction: 'publish' | 'subscribe', sessionId?: string): void {
    const key = direction === 'publish' ? 'pub' : sessionId ? `sub:${sessionId}` : null
    if (!key) return
    const loop = this.mediaFlowRepairs.get(key)
    if (!loop?.repairing) return
    if (loop.attempts > 0) {
      this.opts.onRepaired?.({ stage: direction, rung: 2, attempt: loop.attempts, sessionId })
      callDebug.sfuRepaired(direction, loop.attempts, key)
    }
    loop.settle()
    this.cancelDeferredRebuild(key)
  }

  unsubscribeTrack(sessionId: string, trackName: string): void {
    const key = `${sessionId}/${trackName}`
    if (!this.activePulls.has(key) && !this.pullTokens.has(key)) return
    callDebug.sfuUnsubscribeTrack(sessionId, trackName)
    this.activePulls.delete(key)
    this.pullTokens.delete(key)
    this.clearPullTimer(key)
    this.pullRepairs.get(key)?.cancel()
    this.pullRepairs.delete(key)
    this.subSessionTracks.get(sessionId)?.delete(trackName)
    void this.subTransports.get(sessionId)?.closePulledTrack(sessionId, trackName)
  }

  unsubscribePeer(sessionId: string): void {
    this.cancelDeferredRebuild(`sub:${sessionId}`)
    this.rebuildAt.delete(`sub:${sessionId}`)
    callDebug.sfuUnsubscribePeer(sessionId)
    for (const key of [...this.activePulls]) {
      if (key.startsWith(`${sessionId}/`)) {
        this.activePulls.delete(key)
        this.clearPullTimer(key)
      }
    }
    for (const key of [...this.pullTokens.keys()]) {
      if (key.startsWith(`${sessionId}/`)) {
        this.pullTokens.delete(key)
      }
    }
    for (const [key, loop] of this.pullRepairs) {
      if (key.startsWith(`${sessionId}/`)) {
        loop.cancel()
        this.pullRepairs.delete(key)
      }
    }
    this.subSessionTracks.delete(sessionId)
    this.pcRepairs.get(`sub:${sessionId}`)?.cancel()
    this.pcRepairs.delete(`sub:${sessionId}`)
    this.mediaFlowRepairs.get(`sub:${sessionId}`)?.cancel()
    this.mediaFlowRepairs.delete(`sub:${sessionId}`)
    this.subGenerations.delete(sessionId)
    this.disposeSubSession(sessionId)
  }

  async collectStats(intent?: MediaIntent): Promise<StatsSource[]> {
    if (this.destroyed) return []
    const targets: Array<{ id: string; direction: 'publish' | 'subscribe'; sessionId?: string; pc: RTCPeerConnection }> = []
    const pubPc = this.pubTransport?.peerConnection ?? null
    if (pubPc) targets.push({ id: 'pub', direction: 'publish', pc: pubPc })
    for (const [sessionId, transport] of this.subTransports) {
      const pc = transport.peerConnection
      if (pc) targets.push({ id: `sub:${sessionId}`, direction: 'subscribe', sessionId, pc })
    }

    const settled = await Promise.all(targets.map(async (t): Promise<StatsSource | null> => {
      if (t.pc.connectionState === 'closed') return null
      try {
        const report = await t.pc.getStats()
        if (intent && t.direction === 'publish') await this.adaptVideo(t.pc, report, intent)
        return {
          id: t.id,
          direction: t.direction,
          sessionId: t.sessionId,
          report,
          liveOutboundKinds: t.direction === 'publish'
            ? liveSenderKinds(t.pc).filter((kind) => {
              // Respect user intent: muted mic / camera-off placeholder tracks
              // stay live to preserve transceivers, so they must never count as
              // expected outbound media or trigger false stall repairs.
              if (kind === 'audio' && intent && !intent.audio) return false
              if (kind === 'video' && ((intent && !intent.video) || this.videoQuality.videoHeld)) return false
              return true
            })
            : [],
        }
      } catch {
        return null
      }
    }))
    return settled.filter((s): s is StatsSource => s !== null)
  }

  private async adaptVideo(pc: RTCPeerConnection, report: RTCStatsReport, intent: MediaIntent): Promise<void> {
    if (pc !== this.lastAdaptedPc) {
      this.videoController.reset()
      this.lastAdaptedPc = pc
    }
    if (this.destroyed || pc !== this.pubTransport?.peerConnection || this.encodingBusy || Date.now() < this.encodingRetryAt) return
    const sender = pc.getSenders().find((s) => s.track?.kind === 'video' && s.track.readyState === 'live')
    if (!sender || pc.connectionState !== 'connected') {
      this.videoController.reset()
      return
    }
    const next = this.videoController.next(report, this.videoQuality, intent)
    this.encodingBusy = true
    try {
      const params = sender.getParameters()
      if (!params.encodings?.length) return
      const encoding = videoEncoding(next)
      if (!params.encodings.every((e) => Object.entries(encoding).every(([key, value]) => e[key as keyof RTCRtpEncodingParameters] === value))) {
        params.encodings = params.encodings.map((e) => ({ ...e, ...encoding }))
        await sender.setParameters(params)
      }
      if (this.destroyed || pc !== this.pubTransport?.peerConnection) return
      this.encodingFailures = 0
      this.encodingRetryAt = 0
      const changed = next.encodingLevel !== this.videoQuality.encodingLevel || next.videoHeld !== this.videoQuality.videoHeld
      this.videoQuality = next
      if (changed) this.opts.onVideoQualityChange?.(next)
    } catch (error) {
      if (this.destroyed || pc !== this.pubTransport?.peerConnection) return
      this.encodingRetryAt = Date.now() + Math.min(30_000, 1_000 * 2 ** this.encodingFailures++) * (0.5 + Math.random() * 0.5)
      this.opts.onVideoQualityError?.(error)
    } finally {
      this.encodingBusy = false
    }
  }

  close(): void {
    if (this.destroyed) return
    callDebug.sfuClose()
    this.destroyed = true
    for (const key of this.deferredRebuilds.keys()) this.cancelDeferredRebuild(key)
    this.rebuildAt.clear()
    for (const t of this.pullTimers.values()) clearTimeout(t)
    for (const t of this.pushAckTimers.values()) clearTimeout(t)
    for (const loop of this.pushRepairs.values()) loop.cancel()
    for (const loop of this.pullRepairs.values()) loop.cancel()
    for (const loop of this.pcRepairs.values()) loop.cancel()
    for (const loop of this.mediaFlowRepairs.values()) loop.cancel()
    this.pubTransport?.close()
    this.pubTransport = null
    this.lastAdaptedPc = null
    for (const transport of this.subTransports.values()) transport.close()
    this.subTransports.clear()
    this.activePulls.clear()
    this.pullTokens.clear()
    this.pushedKinds.clear()
    this.publishedMeta.clear()
    this.pushAckTimers.clear()
    this.pullTimers.clear()
    this.localTracks.clear()
    this.pushRepairs.clear()
    this.pullRepairs.clear()
    this.pcRepairs.clear()
    this.mediaFlowRepairs.clear()
    this.subSessionTracks.clear()
    this.subGenerations.clear()
  }
}

function liveSenderKinds(pc: RTCPeerConnection): FlowKind[] {
  const kinds = new Set<FlowKind>()
  for (const sender of pc.getSenders()) {
    const track = sender.track
    if (!track || !track.enabled || track.readyState !== 'live') continue
    if (track.kind === 'audio' || track.kind === 'video') kinds.add(track.kind)
  }
  return [...kinds]
}
