import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/src/services/api/config', () => ({ httpServerUri: 'http://test' }))

import { SfuSession } from '../sfu-session'
import { CfApiError } from '../cf-transport'
import { createTransportHarness } from './support/fake-transport'

const harness = createTransportHarness()

function makeTrack(kind: 'audio' | 'video' = 'video', id = `${kind}-1`): MediaStreamTrack {
  return { kind, id, stop: vi.fn(), enabled: true, readyState: 'live' } as unknown as MediaStreamTrack
}

function makeSession(over: Partial<ConstructorParameters<typeof SfuSession>[0]> = {}) {
  return new SfuSession({
    roomId: 'room-1',
    peerId: 'peer-alice',
    iceServers: [],
    onRemoteTrack: vi.fn(),
    onConnectionStateChange: vi.fn(),
    createTransport: harness.createTransport,
    ...over,
  })
}

beforeEach(() => {
  harness.reset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('SfuSession — transport lifecycle & isolation', () => {
  it('allocates transports lazily — none in constructor', () => {
    const session = makeSession()
    expect(harness.instances).toHaveLength(0)
    session.close()
  })

  it('subscribing to two remote sessions creates two isolated subscribe transports', async () => {
    const session = makeSession()
    await session.subscribe('cf-sess-bob', ['audio', 'video'])
    await session.subscribe('cf-sess-carol', ['audio'])

    expect(harness.instances).toHaveLength(2)
    expect(harness.instances[0].config.extraParams).toContain('kind=subscribe')
    expect(harness.instances[1].config.extraParams).toContain('kind=subscribe')
    expect(harness.instances[0].pullCalls).toHaveLength(2)
    expect(harness.instances[1].pullCalls).toHaveLength(1)
    session.close()
  })

  it('subscribing to the same (session, track) twice is a no-op', async () => {
    const session = makeSession()
    await session.subscribe('cf-sess-bob', ['audio'])
    await session.subscribe('cf-sess-bob', ['audio'])

    expect(harness.instances).toHaveLength(1)
    expect(harness.instances[0].pullCalls).toHaveLength(1)
    session.close()
  })

  it('applies refreshed ICE servers to live and future transports', async () => {
    const session = makeSession()
    await session.replaceTrack('audio', makeTrack('audio'))
    await session.subscribe('cf-sess-bob', ['audio'])
    const fresh: RTCIceServer[] = [{ urls: ['turn:turn.example.com'], username: 'fresh', credential: 'secret' }]

    session.updateIceServers(fresh)

    expect(harness.instances[0].pc.configuration.iceServers).toEqual(fresh)
    expect(harness.instances[1].pc.configuration.iceServers).toEqual(fresh)

    await session.subscribe('cf-sess-carol', ['audio'])
    expect(harness.instances[2].config.iceServers).toEqual(fresh)
    session.close()
  })

  it('unsubscribePeer closes the remote transport and cancels pending repairs', async () => {
    vi.useFakeTimers()
    const session = makeSession()
    await session.subscribe('cf-sess-bob', ['video'])
    const bob = harness.instances[0]

    session.unsubscribePeer('cf-sess-bob')
    expect(bob.closed).toBe(true)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(harness.instances).toHaveLength(1)
    session.close()
  })

  it('does not deliver a delayed pull that was unsubscribed in flight and closes its MID', async () => {
    const onRemoteTrack = vi.fn()
    const session = makeSession({ onRemoteTrack })
    await session.subscribe('cf-sess-bob', ['video'])
    const bob = harness.instances[0]

    // Unsubscribe while the pull is still pending.
    session.unsubscribeTrack('cf-sess-bob', 'video')
    bob.closedPulls.length = 0

    // Delayed pull now resolves — must not fire onRemoteTrack and must close the MID.
    bob.resolvePull(0, makeTrack('video'))
    await Promise.resolve()

    expect(onRemoteTrack).not.toHaveBeenCalled()
    expect(bob.closedPulls).toEqual([{ remoteSessionId: 'cf-sess-bob', trackName: 'video' }])
    session.close()
  })
})

describe('SfuSession — publish, announcements & repair', () => {
  it('announces published tracks once CF acks and dedupes identical announcements', async () => {
    const onLocalTracksChanged = vi.fn()
    const session = makeSession({ onLocalTracksChanged })

    await session.publish({ getTracks: () => [makeTrack('audio'), makeTrack('video')] } as unknown as MediaStream)
    const pub = harness.instances[0]
    expect(pub.pushCalls).toHaveLength(2)

    pub.resolvePush(0, 'cf-pub-1', 'audio-t1')
    await Promise.resolve()
    pub.resolvePush(1, 'cf-pub-1', 'video-t1')
    await Promise.resolve()

    expect(onLocalTracksChanged).toHaveBeenLastCalledWith({
      sessionId: 'cf-pub-1',
      tracks: [{ trackName: 'audio-t1' }, { trackName: 'video-t1' }],
    })
    expect(session.getLocalTracksAnnouncement()).toEqual({
      sessionId: 'cf-pub-1',
      tracks: [{ trackName: 'audio-t1' }, { trackName: 'video-t1' }],
    })
    session.close()
  })

  it('withdraws obsolete tracks and rebuilds immediately when CF reports session gone', async () => {
    const onLocalTracksChanged = vi.fn()
    const session = makeSession({ onLocalTracksChanged })

    await session.replaceTrack('audio', makeTrack('audio'))
    const pub1 = harness.instances[0]
    pub1.resolvePush(0, 'cf-pub-1', 'audio-1')
    await Promise.resolve()

    // Second track fails with 410 / session_error -> withdraws cf-pub-1 and rebuilds.
    await session.replaceTrack('video', makeTrack('video'))
    pub1.rejectPush(1, new CfApiError('session expired', 410, 'session_error'))
    await Promise.resolve()
    await Promise.resolve()

    expect(pub1.closed).toBe(true)
    expect(onLocalTracksChanged).toHaveBeenCalledWith({ sessionId: 'cf-pub-1', tracks: [] })
    expect(harness.instances).toHaveLength(2)
    expect(harness.instances[1].pushCalls).toHaveLength(2)
    session.close()
  })

  it('re-pushes on ack timeout and escalates to publish rebuild on persistent failure', async () => {
    vi.useFakeTimers()
    const onPublishTimeout = vi.fn()
    const onRepair = vi.fn()
    const session = makeSession({ onPublishTimeout, onRepair })

    await session.replaceTrack('video', makeTrack('video'))
    expect(harness.instances).toHaveLength(1)
    expect(harness.instances[0].pushCalls).toHaveLength(1)

    // Cycle 1 (rung 1 repush)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(onPublishTimeout).toHaveBeenCalledWith('video')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(harness.instances[0].pushCalls).toHaveLength(2)

    // Cycle 2 (rung 1 repush)
    await vi.advanceTimersByTimeAsync(15_000)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(harness.instances[0].pushCalls).toHaveLength(3)

    // Cycle 3 (rung 2 rebuild -> new publish transport)
    await vi.advanceTimersByTimeAsync(15_000)
    await vi.advanceTimersByTimeAsync(8_000)
    expect(harness.instances).toHaveLength(2)
    expect(harness.instances[0].closed).toBe(true)
    session.close()
  })
})

describe('SfuSession — adaptive outbound video & intent-aware stall detection', () => {
  it('excludes muted audio and camera-off placeholder tracks from liveOutboundKinds', async () => {
    const session = makeSession()
    const audioPlaceholder = makeTrack('audio', 'silent-placeholder')
    const videoPlaceholder = makeTrack('video', 'black-canvas-placeholder')
    await session.publish({ getTracks: () => [audioPlaceholder, videoPlaceholder] } as unknown as MediaStream)

    const pc = harness.instances[0].pc
    pc.setSenders([
      { track: audioPlaceholder } as unknown as RTCRtpSender,
      { track: videoPlaceholder } as unknown as RTCRtpSender,
    ])

    // Both off -> zero expected outbound kinds (prevents false stall teardown!).
    const bothOff = await session.collectStats({ audio: false, video: false })
    expect(bothOff[0].liveOutboundKinds).toEqual([])

    // Audio on, camera off -> only audio is expected.
    const audioOnly = await session.collectStats({ audio: true, video: false })
    expect(audioOnly[0].liveOutboundKinds).toEqual(['audio'])

    // Camera on, mic muted -> only video is expected.
    const videoOnly = await session.collectStats({ audio: false, video: true })
    expect(videoOnly[0].liveOutboundKinds).toEqual(['video'])

    session.close()
  })

  it('steps down video encoding under congestion and suppresses video stall when videoHeld', async () => {
    const onVideoQualityChange = vi.fn()
    const session = makeSession({ onVideoQualityChange })
    await session.replaceTrack('video', makeTrack('video'))
    const pc = harness.instances[0].pc

    let parameters = {
      encodings: [{ active: true, maxBitrate: 900_000, scaleResolutionDownBy: 1, maxFramerate: 24 }],
    } as RTCRtpSendParameters
    const setParameters = vi.fn(async (p: RTCRtpSendParameters) => { parameters = p })
    const audioSet = vi.fn()
    pc.setSenders([
      { track: makeTrack('video'), getParameters: () => structuredClone(parameters), setParameters } as unknown as RTCRtpSender,
      { track: makeTrack('audio'), setParameters: audioSet } as unknown as RTCRtpSender,
    ])

    for (let timestamp = 2_000; timestamp <= 24_000; timestamp += 2_000) {
      pc.statsEntries = [{
        type: 'candidate-pair',
        timestamp,
        nominated: true,
        state: 'succeeded',
        currentRoundTripTime: 1.2,
        availableOutgoingBitrate: 100_000,
      }]
      await session.collectStats({ video: true, audio: true })
    }

    expect(parameters.encodings[0]).toMatchObject({ active: false, maxBitrate: 200_000, scaleResolutionDownBy: 2 })
    expect(audioSet).not.toHaveBeenCalled()
    expect(onVideoQualityChange.mock.calls.map(([q]) => q)).toEqual([
      { encodingLevel: 1, videoHeld: false },
      { encodingLevel: 0, videoHeld: false },
      { encodingLevel: 0, videoHeld: true },
    ])

    const sources = await session.collectStats({ video: true, audio: true })
    expect(sources[0].liveOutboundKinds).toEqual(['audio'])

    await session.collectStats({ video: true, audio: false })
    expect(parameters.encodings[0].active).toBe(true)
    session.close()
  })

  it('keeps the last applied quality when setParameters rejects', async () => {
    const onVideoQualityChange = vi.fn()
    const onVideoQualityError = vi.fn()
    const session = makeSession({ onVideoQualityChange, onVideoQualityError })
    await session.replaceTrack('video', makeTrack('video'))
    const pc = harness.instances[0].pc
    const setParameters = vi.fn().mockRejectedValue(new DOMException('negotiation in flight', 'InvalidStateError'))
    pc.setSenders([{ track: makeTrack('video'), getParameters: () => ({ encodings: [{}] }), setParameters } as unknown as RTCRtpSender])

    const samples = await session.collectStats({ video: true, audio: true })
    expect(samples).toHaveLength(1)
    expect(onVideoQualityError).toHaveBeenCalledOnce()
    expect(onVideoQualityChange).not.toHaveBeenCalled()

    await session.collectStats({ video: true, audio: true })
    expect(setParameters).toHaveBeenCalledOnce()
    session.close()
  })
})
