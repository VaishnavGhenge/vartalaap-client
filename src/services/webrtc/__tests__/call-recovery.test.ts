import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/src/services/api/config', () => ({ httpServerUri: 'http://test' }))

import { SfuSession } from '../sfu-session'
import { createTransportHarness } from './support/fake-transport'

const harness = createTransportHarness()

function makeTrack(kind: 'audio' | 'video' = 'video'): MediaStreamTrack {
  return { kind, id: `${kind}-${Math.random()}`, stop: vi.fn(), enabled: true, readyState: 'live' } as unknown as MediaStreamTrack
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
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('call recovery scenarios', () => {
  it('rebuilds publish transport when PC enters failed state and settles on recovery', async () => {
    const onRepair = vi.fn()
    const onRepaired = vi.fn()
    const session = makeSession({ onRepair, onRepaired })

    await session.replaceTrack('audio', makeTrack('audio'))
    const pub1 = harness.instances[0]
    pub1.resolvePush(0, 'cf-pub-1', 'audio-1')
    await Promise.resolve()

    pub1.emitConnectionState('failed')
    await vi.advanceTimersByTimeAsync(2_000)

    expect(pub1.closed).toBe(true)
    expect(harness.instances).toHaveLength(2)
    expect(onRepair).toHaveBeenCalledWith(expect.objectContaining({ stage: 'publish', rung: 2 }))

    harness.instances[1].emitConnectionState('connected')
    expect(onRepaired).toHaveBeenCalledWith(expect.objectContaining({ stage: 'publish', rung: 2 }))
    session.close()
  })

  it('cancels stalled-flow rebuild if media recovers within the grace window', async () => {
    const onRepair = vi.fn()
    const session = makeSession({ onRepair })

    await session.replaceTrack('video', makeTrack('video'))
    harness.instances[0].resolvePush(0, 'cf-pub-1', 'video-1')
    await Promise.resolve()

    session.repairStalledFlow('publish')
    await vi.advanceTimersByTimeAsync(5_000)
    session.settleStalledFlow('publish')
    await vi.advanceTimersByTimeAsync(30_000)

    expect(harness.instances).toHaveLength(1)
    expect(onRepair).not.toHaveBeenCalled()
    session.close()
  })

  it('rebuilds only the stalled remote peer subscribe transport after grace expires', async () => {
    const session = makeSession()
    await session.subscribe('cf-sess-bob', ['video'])
    await session.subscribe('cf-sess-carol', ['video'])
    const bob = harness.instances[0]
    const carol = harness.instances[1]

    bob.resolvePull(0, makeTrack('video'))
    carol.resolvePull(0, makeTrack('video'))
    await Promise.resolve()

    session.repairStalledFlow('subscribe', 'cf-sess-bob')
    await vi.advanceTimersByTimeAsync(25_000)

    expect(bob.closed).toBe(true)
    expect(carol.closed).toBe(false)
    expect(harness.instances).toHaveLength(3)
    session.close()
  })

  it('escalates a dead pull through rung 1 repull to rung 2 session rebuild and delivers track on recovery', async () => {
    const onRemoteTrack = vi.fn()
    const onPullTimeout = vi.fn()
    const onRepaired = vi.fn()
    const session = makeSession({ onRemoteTrack, onPullTimeout, onRepaired })

    await session.subscribe('cf-sess-bob', ['video'])
    expect(harness.instances[0].pullCalls).toHaveLength(1)

    // Rung 1 attempt 1
    await vi.advanceTimersByTimeAsync(15_000)
    expect(onPullTimeout).toHaveBeenCalledWith('cf-sess-bob', 'video')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(harness.instances[0].pullCalls).toHaveLength(2)

    // Track arrives on retry -> repaired!
    const remoteTrack = makeTrack('video')
    harness.instances[0].resolvePull(1, remoteTrack)
    await Promise.resolve()

    expect(onRemoteTrack).toHaveBeenCalledWith(remoteTrack, 'cf-sess-bob', 'video')
    expect(onRepaired).toHaveBeenCalledWith(expect.objectContaining({
      stage: 'subscribe',
      sessionId: 'cf-sess-bob',
      trackName: 'video',
    }))
    session.close()
  })

  it('escalates sustained disconnect to a session rebuild', async () => {
    const onRepair = vi.fn()
    const session = makeSession({ onRepair })

    await session.replaceTrack('audio', makeTrack('audio'))
    const pub1 = harness.instances[0]
    pub1.resolvePush(0, 'cf-pub-1', 'audio-1')
    await Promise.resolve()

    pub1.emitSustainedDisconnect()
    await vi.advanceTimersByTimeAsync(2_000)

    expect(pub1.closed).toBe(true)
    expect(harness.instances).toHaveLength(2)
    expect(onRepair).toHaveBeenCalledWith(expect.objectContaining({ stage: 'publish', rung: 2 }))
    session.close()
  })
})
