import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { authState } = vi.hoisted(() => ({ authState: { token: 'token-1' } }))
vi.mock('@/src/services/api/fetch', () => ({
  apiBearerHeaders: () => (authState.token ? { Authorization: `Bearer ${authState.token}` } : {}),
}))

import { CloudflarePeerTransport, CfApiError } from '../cf-transport'

class MockRTCPeerConnection extends EventTarget {
  connectionState: RTCPeerConnectionState = 'new'
  signalingState: RTCSignalingState = 'stable'
  localDescription: RTCSessionDescriptionInit | null = null
  remoteDescription: RTCSessionDescriptionInit | null = null
  onconnectionstatechange: (() => void) | null = null
  oniceconnectionstatechange: (() => void) | null = null
  configuration: RTCConfiguration
  private transceivers: Array<{
    mid: string | null
    direction: RTCRtpTransceiverDirection
    sender: { track: MediaStreamTrack | null; replaceTrack: ReturnType<typeof vi.fn>; getParameters: ReturnType<typeof vi.fn>; setParameters: ReturnType<typeof vi.fn> }
    receiver: { track: MediaStreamTrack }
  }> = []

  constructor(cfg: RTCConfiguration = {}) {
    super()
    this.configuration = cfg
  }

  getConfiguration() { return { ...this.configuration } }
  setConfiguration(cfg: RTCConfiguration) { this.configuration = { ...cfg } }

  addTransceiver(track: MediaStreamTrack, init?: RTCRtpTransceiverInit) {
    const mid = String(this.transceivers.length)
    const sender = {
      track: track as MediaStreamTrack | null,
      replaceTrack: vi.fn(async (next: MediaStreamTrack | null) => { sender.track = next }),
      getParameters: vi.fn(() => ({ encodings: [{}] })),
      setParameters: vi.fn(async () => {}),
    }
    const transceiver = {
      mid,
      direction: init?.direction ?? 'sendonly',
      sender,
      receiver: { track },
    }
    this.transceivers.push(transceiver)
    return transceiver as unknown as RTCRtpTransceiver
  }

  getTransceivers() {
    return this.transceivers as unknown as RTCRtpTransceiver[]
  }

  async createOffer(opts?: RTCOfferOptions): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: opts?.iceRestart ? 'v=0 ice-restart' : 'v=0 offer' }
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: 'v=0 answer' }
  }

  async setLocalDescription(desc: RTCSessionDescriptionInit) {
    this.localDescription = desc
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit) {
    this.remoteDescription = desc
    // For pull renegotiation, add a matching receive transceiver if none exists.
    if (desc.type === 'offer' && this.transceivers.length === 0) {
      const track = { kind: 'video', id: 'remote-v1', readyState: 'live', enabled: true } as MediaStreamTrack
      const transceiver = {
        mid: '0',
        direction: 'recvonly' as RTCRtpTransceiverDirection,
        sender: { track: null, replaceTrack: vi.fn(), getParameters: vi.fn(), setParameters: vi.fn() },
        receiver: { track },
      }
      this.transceivers.push(transceiver)
      this.dispatchEvent(Object.assign(new Event('track'), { track, transceiver }))
    }
  }

  close() {
    this.connectionState = 'closed'
  }
}

function makeResponse(status: number, body: unknown, contentType = 'application/json') {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'Content-Type': contentType }),
    text: async () => text,
  }
}

describe('CloudflarePeerTransport', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    authState.token = 'token-1'
    fetchMock.mockReset()
    fetchMock.mockResolvedValue(makeResponse(204, ''))
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('RTCPeerConnection', MockRTCPeerConnection)
    vi.stubGlobal('RTCSessionDescription', class {
      type: RTCSdpType
      sdp: string
      constructor(init: RTCSessionDescriptionInit) {
        this.type = init.type
        this.sdp = init.sdp ?? ''
      }
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('creates a CF session lazily, publishes a track, and reuses replaceTrack on subsequent pushes', async () => {
    fetchMock
      .mockResolvedValueOnce(makeResponse(200, { sessionId: 'cf-pub-1' }))
      .mockResolvedValueOnce(makeResponse(200, {
        sessionDescription: { type: 'answer', sdp: 'v=0 cf-answer' },
        tracks: [{ mid: '0', trackName: 'video-1', location: 'local' }],
      }))

    const transport = new CloudflarePeerTransport({
      prefix: 'http://api.test/sfu',
      extraParams: 'roomId=r1&peerId=p1&kind=publish',
      iceServers: [],
    })

    const track1 = { kind: 'video', id: 'cam-1', readyState: 'live', enabled: true } as MediaStreamTrack
    const ack1 = await transport.pushTrack('video', track1)
    expect(ack1).toEqual({ sessionId: 'cf-pub-1', trackName: 'video-1', mid: '0' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer token-1')

    // Second push for same kind uses replaceTrack — zero HTTP renegotiation.
    const track2 = { kind: 'video', id: 'cam-2', readyState: 'live', enabled: true } as MediaStreamTrack
    const ack2 = await transport.pushTrack('video', track2)
    expect(ack2.sessionId).toBe('cf-pub-1')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    transport.close()
  })

  it('pulls a remote track and completes immediate renegotiation', async () => {
    fetchMock
      .mockResolvedValueOnce(makeResponse(200, { sessionId: 'cf-sub-1' }))
      .mockResolvedValueOnce(makeResponse(200, {
        requiresImmediateRenegotiation: true,
        sessionDescription: { type: 'offer', sdp: 'v=0 cf-offer' },
        tracks: [{ mid: '0', trackName: 'video-1', sessionId: 'cf-pub-remote', location: 'remote' }],
      }))
      .mockResolvedValueOnce(makeResponse(200, {}))

    const transport = new CloudflarePeerTransport({
      prefix: 'http://api.test/sfu',
      extraParams: 'roomId=r1&peerId=p1&kind=subscribe',
      iceServers: [],
    })

    const result = await transport.pullTrack('cf-pub-remote', 'video-1')
    expect(result.mid).toBe('0')
    expect(result.track.kind).toBe('video')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls[2][0]).toContain('/sessions/cf-sub-1/renegotiate')
    transport.close()
  })

  it('handles plain-text server errors cleanly without throwing JSON SyntaxError', async () => {
    fetchMock.mockResolvedValueOnce(makeResponse(401, 'unauthorized', 'text/plain'))

    const transport = new CloudflarePeerTransport({
      prefix: 'http://api.test/sfu',
      extraParams: 'roomId=r1&peerId=p1&kind=publish',
      iceServers: [],
    })

    const track = { kind: 'audio', id: 'mic-1', readyState: 'live', enabled: true } as MediaStreamTrack
    await expect(transport.pushTrack('audio', track)).rejects.toThrow(CfApiError)
    transport.close()
  })

  it('notifies onSustainedDisconnect after 6s of disconnected state, and cancels if connected returns', async () => {
    vi.useFakeTimers()
    fetchMock
      .mockResolvedValueOnce(makeResponse(200, { sessionId: 'cf-pub-1' }))
      .mockResolvedValueOnce(makeResponse(200, {
        sessionDescription: { type: 'answer', sdp: 'v=0 cf-answer' },
        tracks: [{ mid: '0', trackName: 'audio-1', location: 'local' }],
      }))

    const onSustainedDisconnect = vi.fn()
    const transport = new CloudflarePeerTransport({
      prefix: 'http://api.test/sfu',
      extraParams: 'roomId=r1&peerId=p1&kind=publish',
      iceServers: [],
      onSustainedDisconnect,
    })

    await transport.pushTrack('audio', { kind: 'audio', id: 'mic-1', readyState: 'live', enabled: true } as MediaStreamTrack)
    const pc = transport.peerConnection as unknown as MockRTCPeerConnection

    // Brief disconnect that recovers before 6s must not trigger rebuild.
    pc.connectionState = 'disconnected'
    pc.onconnectionstatechange?.()
    await vi.advanceTimersByTimeAsync(3_000)
    pc.connectionState = 'connected'
    pc.onconnectionstatechange?.()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(onSustainedDisconnect).not.toHaveBeenCalled()

    // Sustained disconnect past 6s triggers onSustainedDisconnect.
    pc.connectionState = 'disconnected'
    pc.onconnectionstatechange?.()
    await vi.advanceTimersByTimeAsync(6_500)
    expect(onSustainedDisconnect).toHaveBeenCalledOnce()
    transport.close()
  })
})
