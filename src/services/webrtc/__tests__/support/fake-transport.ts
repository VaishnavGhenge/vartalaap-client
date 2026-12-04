import type { CfTransportConfig, PublishedTrackAck, PulledTrackResult } from '../../cf-transport'
import type { PeerTransport } from '../../sfu-session'

export interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

export function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export class FakeRTCPeerConnection {
  connectionState: RTCPeerConnectionState = 'connected'
  configuration: RTCConfiguration
  statsEntries: Record<string, unknown>[] = []
  private senders: RTCRtpSender[] = []

  constructor(iceServers: RTCIceServer[] = []) {
    this.configuration = { iceServers: [...iceServers] }
  }

  getConfiguration(): RTCConfiguration {
    return { ...this.configuration }
  }

  setConfiguration(cfg: RTCConfiguration): void {
    this.configuration = { ...cfg }
  }

  setSenders(senders: RTCRtpSender[]): void {
    this.senders = senders
  }

  getSenders(): RTCRtpSender[] {
    return this.senders
  }

  async getStats(): Promise<RTCStatsReport> {
    const map = new Map<string, Record<string, unknown>>()
    this.statsEntries.forEach((entry, idx) => {
      const id = typeof entry.id === 'string' ? entry.id : `stat-${idx}`
      map.set(id, { id, ...entry })
    })
    return map as unknown as RTCStatsReport
  }
}

export interface PushCall {
  kind: string
  track: MediaStreamTrack
  sendEncodings?: RTCRtpEncodingParameters[]
  deferred: Deferred<PublishedTrackAck>
}

export interface PullCall {
  remoteSessionId: string
  trackName: string
  deferred: Deferred<PulledTrackResult>
}

export class FakePeerTransport implements PeerTransport {
  readonly config: CfTransportConfig
  readonly pc: FakeRTCPeerConnection
  readonly pushCalls: PushCall[] = []
  readonly pullCalls: PullCall[] = []
  readonly closedPulls: Array<{ remoteSessionId: string; trackName: string }> = []
  closed = false
  private sessionId: string | null = null

  constructor(config: CfTransportConfig) {
    this.config = { ...config, iceServers: [...config.iceServers] }
    this.pc = new FakeRTCPeerConnection(config.iceServers)
  }

  get peerConnection(): RTCPeerConnection | null {
    return this.closed ? null : (this.pc as unknown as RTCPeerConnection)
  }

  get currentSessionId(): string | null {
    return this.sessionId
  }

  updateIceServers(iceServers: RTCIceServer[]): void {
    this.config.iceServers = [...iceServers]
    this.pc.setConfiguration({ ...this.pc.getConfiguration(), iceServers })
  }

  pushTrack(
    kind: string,
    track: MediaStreamTrack,
    sendEncodings?: RTCRtpEncodingParameters[],
  ): Promise<PublishedTrackAck> {
    const deferred = createDeferred<PublishedTrackAck>()
    this.pushCalls.push({ kind, track, sendEncodings, deferred })
    return deferred.promise
  }

  pullTrack(remoteSessionId: string, trackName: string): Promise<PulledTrackResult> {
    const deferred = createDeferred<PulledTrackResult>()
    this.pullCalls.push({ remoteSessionId, trackName, deferred })
    return deferred.promise
  }

  async closePulledTrack(remoteSessionId: string, trackName: string): Promise<void> {
    this.closedPulls.push({ remoteSessionId, trackName })
  }

  emitSustainedDisconnect(): void {
    this.pc.connectionState = 'disconnected'
    this.config.onSustainedDisconnect?.()
  }

  close(): void {
    this.closed = true
    this.pc.connectionState = 'closed'
  }

  emitConnectionState(state: RTCPeerConnectionState): void {
    this.pc.connectionState = state
    this.config.onConnectionStateChange?.(state)
  }

  resolvePush(index: number, sessionId: string, trackName: string, mid = `${index}`): void {
    this.sessionId = sessionId
    this.pushCalls[index].deferred.resolve({ sessionId, trackName, mid })
  }

  rejectPush(index: number, err: unknown): void {
    this.pushCalls[index].deferred.reject(err)
  }

  resolvePull(index: number, track: MediaStreamTrack, mid = `${index}`): void {
    this.pullCalls[index].deferred.resolve({ track, mid })
  }

  rejectPull(index: number, err: unknown): void {
    this.pullCalls[index].deferred.reject(err)
  }
}

export function createTransportHarness() {
  const instances: FakePeerTransport[] = []
  const createTransport = (config: CfTransportConfig): PeerTransport => {
    const inst = new FakePeerTransport(config)
    instances.push(inst)
    return inst
  }
  return {
    instances,
    createTransport,
    reset() {
      instances.length = 0
    },
  }
}
