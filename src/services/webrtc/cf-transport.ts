'use client'

import { apiBearerHeaders } from '@/src/services/api/fetch'

const HTTP_TIMEOUT_MS = 12_000
const DISCONNECTED_ICE_RESTART_MS = 4_000

export interface CfTrackObject {
  location?: 'local' | 'remote'
  trackName: string
  mid?: string
  sessionId?: string
  errorCode?: string
  errorDescription?: string
}

interface CfTracksNewResponse {
  sessionDescription?: RTCSessionDescriptionInit
  tracks?: CfTrackObject[]
  requiresImmediateRenegotiation?: boolean
  errorCode?: string
  errorDescription?: string
}

interface CfRenegotiateResponse {
  sessionDescription?: RTCSessionDescriptionInit
  errorCode?: string
  errorDescription?: string
}

export class CfApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly errorCode?: string,
  ) {
    super(message)
    this.name = 'CfApiError'
  }

  get isSessionGone(): boolean {
    return this.status === 404 || this.status === 410 || this.errorCode === 'session_error'
  }
}

export interface CfTransportConfig {
  prefix: string
  extraParams: string
  iceServers: RTCIceServer[]
  onConnectionStateChange?: (state: RTCPeerConnectionState) => void
  onIceRestartFailed?: (err: unknown) => void
  onIceServersError?: (err: unknown) => void
}

export interface PublishedTrackAck {
  sessionId: string
  trackName: string
  mid: string
}

export interface PulledTrackResult {
  track: MediaStreamTrack
  mid: string
}

/**
 * Owns one Cloudflare Realtime SFU session and its RTCPeerConnection.
 *
 * Replaces partytracks + rxjs with a small, serialized state machine:
 * - Every SDP negotiation runs through a single FIFO promise chain so glare
 *   and InvalidStateError cannot happen.
 * - Every HTTP call carries a live Authorization header and a bounded timeout,
 *   and parses errors safely even when a proxy returns non-JSON text.
 * - Transient disconnects attempt an in-place ICE restart before escalating to
 *   a full session rebuild.
 */
export class CloudflarePeerTransport {
  private readonly config: CfTransportConfig
  private iceServers: RTCIceServer[]
  private sessionId: string | null = null
  private pc: RTCPeerConnection | null = null
  private initPromise: Promise<{ sessionId: string; pc: RTCPeerConnection }> | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private readonly transceiversByKind = new Map<string, RTCRtpTransceiver>()
  private readonly publishedNamesByKind = new Map<string, string>()
  private readonly pulledMids = new Map<string, string>()
  private readonly activeControllers = new Set<AbortController>()
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null
  private iceRestartInFlight = false
  private closed = false

  constructor(config: CfTransportConfig) {
    this.config = config
    this.iceServers = [...config.iceServers]
  }

  get peerConnection(): RTCPeerConnection | null {
    return this.pc
  }

  get currentSessionId(): string | null {
    return this.sessionId
  }

  updateIceServers(iceServers: RTCIceServer[]): void {
    this.iceServers = [...iceServers]
    if (!this.pc || this.pc.connectionState === 'closed') return
    try {
      this.pc.setConfiguration({ ...this.pc.getConfiguration(), iceServers: this.iceServers })
    } catch (error) {
      this.config.onIceServersError?.(error)
    }
  }

  /**
   * Publishes or replaces a local track for `kind`.
   * Reuses the existing transceiver via replaceTrack when already published,
   * avoiding unnecessary SDP renegotiation.
   */
  async pushTrack(
    kind: string,
    track: MediaStreamTrack,
    sendEncodings?: RTCRtpEncodingParameters[],
  ): Promise<PublishedTrackAck> {
    if (this.closed) throw new Error('transport closed')

    const existing = this.transceiversByKind.get(kind)
    if (existing && this.pc && this.sessionId && this.pc.connectionState !== 'closed') {
      await existing.sender.replaceTrack(track)
      if (sendEncodings?.length) {
        await applyEncodings(existing.sender, sendEncodings)
      }
      const trackName = this.publishedNamesByKind.get(kind) ?? kind
      return { sessionId: this.sessionId, trackName, mid: existing.mid ?? '' }
    }

    return this.enqueue(async () => {
      if (this.closed) throw new Error('transport closed')
      const { sessionId, pc } = await this.ensureSession()

      const current = this.transceiversByKind.get(kind)
      if (current && pc.connectionState !== 'closed') {
        await current.sender.replaceTrack(track)
        if (sendEncodings?.length) {
          await applyEncodings(current.sender, sendEncodings)
        }
        return {
          sessionId,
          trackName: this.publishedNamesByKind.get(kind) ?? kind,
          mid: current.mid ?? '',
        }
      }

      const trackName = generateTrackName(kind)
      const transceiver = pc.addTransceiver(track, {
        direction: 'sendonly',
        ...(sendEncodings?.length ? { sendEncodings } : {}),
      })

      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)

      const mid = transceiver.mid
      if (!mid) throw new Error(`missing transceiver mid after setLocalDescription (${kind})`)

      const resp = await this.cfFetch<CfTracksNewResponse>(
        `/sessions/${encodeURIComponent(sessionId)}/tracks/new`,
        {
          method: 'POST',
          body: JSON.stringify({
            sessionDescription: { type: 'offer', sdp: pc.localDescription?.sdp ?? offer.sdp },
            tracks: [{ location: 'local', trackName, mid }],
          }),
        },
      )

      if (resp.errorCode) {
        throw new CfApiError(resp.errorDescription || resp.errorCode, 400, resp.errorCode)
      }
      const ackTrack = resp.tracks?.find((t) => t.mid === mid || t.trackName === trackName)
      if (ackTrack?.errorCode) {
        throw new CfApiError(ackTrack.errorDescription || ackTrack.errorCode, 400, ackTrack.errorCode)
      }
      if (!resp.sessionDescription) {
        throw new Error('CF tracks/new response missing sessionDescription')
      }

      await pc.setRemoteDescription(new RTCSessionDescription(resp.sessionDescription))
      await waitForStableSignaling(pc)

      this.transceiversByKind.set(kind, transceiver)
      this.publishedNamesByKind.set(kind, ackTrack?.trackName ?? trackName)

      return {
        sessionId,
        trackName: ackTrack?.trackName ?? trackName,
        mid,
      }
    })
  }

  /**
   * Subscribes to a remote track published under `remoteSessionId`.
   */
  async pullTrack(remoteSessionId: string, trackName: string): Promise<PulledTrackResult> {
    const key = `${remoteSessionId}/${trackName}`
    return this.enqueue(async () => {
      if (this.closed) throw new Error('transport closed')
      const { sessionId, pc } = await this.ensureSession()

      const resp = await this.cfFetch<CfTracksNewResponse>(
        `/sessions/${encodeURIComponent(sessionId)}/tracks/new`,
        {
          method: 'POST',
          body: JSON.stringify({
            tracks: [{ location: 'remote', sessionId: remoteSessionId, trackName }],
          }),
        },
      )

      if (resp.errorCode) {
        throw new CfApiError(resp.errorDescription || resp.errorCode, 400, resp.errorCode)
      }
      const pulled = resp.tracks?.find(
        (t) => t.trackName === trackName && (!t.sessionId || t.sessionId === remoteSessionId),
      )
      if (pulled?.errorCode) {
        throw new CfApiError(pulled.errorDescription || pulled.errorCode, 400, pulled.errorCode)
      }
      const mid = pulled?.mid
      if (!mid) {
        throw new Error(`CF tracks/new did not return a mid for ${key}`)
      }

      const trackPromise = waitForRemoteTrackByMid(pc, mid)

      if (resp.requiresImmediateRenegotiation) {
        if (!resp.sessionDescription) {
          throw new Error('CF tracks/new requested renegotiation without sessionDescription')
        }
        await pc.setRemoteDescription(new RTCSessionDescription(resp.sessionDescription))
        const answer = await pc.createAnswer()
        await pc.setLocalDescription(answer)

        const reneg = await this.cfFetch<CfRenegotiateResponse>(
          `/sessions/${encodeURIComponent(sessionId)}/renegotiate`,
          {
            method: 'PUT',
            body: JSON.stringify({
              sessionDescription: {
                type: 'answer',
                sdp: pc.localDescription?.sdp ?? answer.sdp,
              },
            }),
          },
        )
        if (reneg.errorCode) {
          throw new CfApiError(reneg.errorDescription || reneg.errorCode, 400, reneg.errorCode)
        }
        await waitForStableSignaling(pc)
      }

      const existingAfterSdp = pc.getTransceivers().find((t) => t.mid === mid)?.receiver.track
      const track = existingAfterSdp ?? await trackPromise
      this.pulledMids.set(key, mid)
      return { track, mid }
    })
  }

  /**
   * Stops pulling a single remote track on this session without closing the PC.
   */
  async closePulledTrack(remoteSessionId: string, trackName: string): Promise<void> {
    const key = `${remoteSessionId}/${trackName}`
    const mid = this.pulledMids.get(key)
    if (!mid) return
    this.pulledMids.delete(key)

    await this.enqueue(async () => {
      if (this.closed || !this.pc || !this.sessionId || this.pc.connectionState === 'closed') return
      const pc = this.pc
      const sessionId = this.sessionId
      const transceiver = pc.getTransceivers().find((t) => t.mid === mid)
      if (transceiver) {
        try {
          transceiver.direction = 'inactive'
        } catch {
          // Some browsers throw if transceiver is already stopped.
        }
      }
      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      const resp = await this.cfFetch<CfRenegotiateResponse>(
        `/sessions/${encodeURIComponent(sessionId)}/tracks/close`,
        {
          method: 'PUT',
          body: JSON.stringify({
            sessionDescription: { type: 'offer', sdp: pc.localDescription?.sdp ?? offer.sdp },
            tracks: [{ mid }],
            force: false,
          }),
        },
      )
      if (resp.sessionDescription) {
        await pc.setRemoteDescription(new RTCSessionDescription(resp.sessionDescription))
        await waitForStableSignaling(pc)
      }
    }).catch(() => {
      // Best-effort cleanup on close.
    })
  }

  /**
   * Attempts an in-place ICE restart on the existing Cloudflare session.
   * Recovers Wi-Fi <-> cellular handoffs without tearing down the session.
   */
  async restartIce(): Promise<boolean> {
    if (this.closed || this.iceRestartInFlight) return false
    if (!this.pc || !this.sessionId || this.pc.connectionState === 'closed') return false
    this.iceRestartInFlight = true
    try {
      await this.enqueue(async () => {
        if (this.closed || !this.pc || !this.sessionId || this.pc.connectionState === 'closed') return
        const pc = this.pc
        const sessionId = this.sessionId
        const offer = await pc.createOffer({ iceRestart: true })
        await pc.setLocalDescription(offer)
        const resp = await this.cfFetch<CfRenegotiateResponse>(
          `/sessions/${encodeURIComponent(sessionId)}/renegotiate`,
          {
            method: 'PUT',
            body: JSON.stringify({
              sessionDescription: { type: 'offer', sdp: pc.localDescription?.sdp ?? offer.sdp },
            }),
          },
        )
        if (resp.errorCode) {
          throw new CfApiError(resp.errorDescription || resp.errorCode, 400, resp.errorCode)
        }
        if (resp.sessionDescription) {
          await pc.setRemoteDescription(new RTCSessionDescription(resp.sessionDescription))
          await waitForStableSignaling(pc)
        }
      })
      return true
    } catch (err) {
      this.config.onIceRestartFailed?.(err)
      return false
    } finally {
      this.iceRestartInFlight = false
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.clearDisconnectTimer()
    for (const controller of this.activeControllers) controller.abort()
    this.activeControllers.clear()

    const sessionId = this.sessionId
    this.sessionId = null
    const pc = this.pc
    this.pc = null
    this.initPromise = null
    this.transceiversByKind.clear()
    this.publishedNamesByKind.clear()
    this.pulledMids.clear()

    if (pc) {
      pc.onconnectionstatechange = null
      pc.oniceconnectionstatechange = null
      try {
        pc.close()
      } catch {
        // Already closed.
      }
    }

    if (sessionId) {
      // Fire-and-forget cleanup in the server's SFU registry.
      const url = this.buildUrl(`/sessions/${encodeURIComponent(sessionId)}`)
      void Promise.resolve(fetch(url, { method: 'DELETE', headers: apiBearerHeaders() })).catch(() => {})
    }
  }

  private async ensureSession(): Promise<{ sessionId: string; pc: RTCPeerConnection }> {
    if (this.sessionId && this.pc && this.pc.connectionState !== 'closed') {
      return { sessionId: this.sessionId, pc: this.pc }
    }
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const resp = await this.cfFetch<{ sessionId?: string }>('/sessions/new', {
          method: 'POST',
        })
        if (this.closed) throw new Error('transport closed')
        if (!resp.sessionId) throw new Error('CF sessions/new missing sessionId')

        const pc = new RTCPeerConnection({
          iceServers: this.iceServers,
          bundlePolicy: 'max-bundle',
        })

        pc.onconnectionstatechange = () => {
          if (this.closed || pc !== this.pc) return
          const state = pc.connectionState
          if (state === 'connected') {
            this.clearDisconnectTimer()
          } else if (state === 'disconnected') {
            this.scheduleDisconnectIceRestart()
          } else if (state === 'failed') {
            this.clearDisconnectTimer()
          }
          this.config.onConnectionStateChange?.(state)
        }

        this.sessionId = resp.sessionId
        this.pc = pc
        return { sessionId: resp.sessionId, pc }
      })().catch((err) => {
        this.initPromise = null
        throw err
      })
    }
    return this.initPromise
  }

  private scheduleDisconnectIceRestart(): void {
    if (this.disconnectTimer || this.closed) return
    this.disconnectTimer = setTimeout(() => {
      this.disconnectTimer = null
      if (this.closed || !this.pc) return
      if (this.pc.connectionState === 'disconnected') {
        void this.restartIce()
      }
    }, DISCONNECTED_ICE_RESTART_MS)
  }

  private clearDisconnectTimer(): void {
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer)
      this.disconnectTimer = null
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  private buildUrl(path: string): string {
    return `${this.config.prefix}${path}?${this.config.extraParams}`
  }

  private async cfFetch<T>(path: string, init: RequestInit): Promise<T> {
    if (this.closed) throw new Error('transport closed')
    const controller = new AbortController()
    this.activeControllers.add(controller)
    const timeout = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS)

    try {
      const headers: Record<string, string> = {
        ...apiBearerHeaders(),
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      }
      const res = await fetch(this.buildUrl(path), {
        ...init,
        headers,
        signal: controller.signal,
      })

      const text = await res.text()
      let parsed: Record<string, unknown> | null = null
      if (text) {
        try {
          parsed = JSON.parse(text) as Record<string, unknown>
        } catch {
          parsed = null
        }
      }

      if (!res.ok) {
        const errorCode = typeof parsed?.errorCode === 'string'
          ? parsed.errorCode
          : typeof parsed?.code === 'string'
            ? parsed.code
            : undefined
        const errorMessage = typeof parsed?.errorDescription === 'string'
          ? parsed.errorDescription
          : typeof parsed?.error === 'string'
            ? parsed.error
            : text.trim() || `HTTP ${res.status}`
        throw new CfApiError(errorMessage, res.status, errorCode)
      }

      return (parsed ?? {}) as T
    } finally {
      clearTimeout(timeout)
      this.activeControllers.delete(controller)
    }
  }
}

function generateTrackName(kind: string): string {
  const id = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  return `${kind}-${id}`
}

async function applyEncodings(
  sender: RTCRtpSender,
  encodings: RTCRtpEncodingParameters[],
): Promise<void> {
  try {
    const params = sender.getParameters()
    if (!params.encodings?.length) return
    params.encodings = params.encodings.map((existing, i) => ({
      ...existing,
      ...(encodings[i] ?? encodings[0]),
    }))
    await sender.setParameters(params)
  } catch {
    // Non-fatal: adaptive controller will retry on the next stats poll.
  }
}

async function waitForStableSignaling(pc: RTCPeerConnection, timeoutMs = 5_000): Promise<void> {
  if (pc.signalingState === 'stable') return
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      pc.removeEventListener('signalingstatechange', onChange)
      reject(new Error('signaling state did not stabilize'))
    }, timeoutMs)
    const onChange = () => {
      if (pc.signalingState === 'stable') {
        clearTimeout(timer)
        pc.removeEventListener('signalingstatechange', onChange)
        resolve()
      }
    }
    pc.addEventListener('signalingstatechange', onChange)
  })
}

function waitForRemoteTrackByMid(pc: RTCPeerConnection, mid: string, timeoutMs = 10_000): Promise<MediaStreamTrack> {
  const existing = pc.getTransceivers().find((t) => t.mid === mid)?.receiver.track
  if (existing) return Promise.resolve(existing)

  return new Promise<MediaStreamTrack>((resolve, reject) => {
    const timer = setTimeout(() => {
      pc.removeEventListener('track', onTrack)
      const fallback = pc.getTransceivers().find((t) => t.mid === mid)?.receiver.track
      if (fallback) resolve(fallback)
      else reject(new Error(`remote track for mid ${mid} did not arrive`))
    }, timeoutMs)

    const onTrack = (ev: RTCTrackEvent) => {
      if (ev.transceiver?.mid === mid || pc.getTransceivers().find((t) => t.mid === mid)?.receiver.track === ev.track) {
        clearTimeout(timer)
        pc.removeEventListener('track', onTrack)
        resolve(ev.track)
      }
    }
    pc.addEventListener('track', onTrack)
  })
}
