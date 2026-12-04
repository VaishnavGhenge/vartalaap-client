/**
 * Real-call end-to-end verification suite (zero WebRTC / SFU mocks).
 *
 * Runs real Chromium browser contexts against the real Next.js frontend,
 * real Go signaling/SFU-proxy server, and real Cloudflare Realtime SFU.
 *
 * Every test asserts all three layers of media truth:
 *   1. Wire:    getStats() inbound RTP bytes, packets, and decoded frames grow
 *   2. Video:   <video> is visible, muted, and renders changing non-black pixels
 *   3. Audio:   AudioContext RMS exceeds the noise floor
 *
 * Plus strict zero-regression invariants:
 *   - No unhandled page errors
 *   - No unexpected SFU session rebuilds during camera-off / mic-muted periods
 */

import { type BrowserContext, type Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { createCallContexts, freshAuthState, joinRoomWithMedia } from './helpers/call'
import {
  expectInboundMediaFlowing,
  expectRemoteAudioAudible,
  expectRemoteVideoLive,
  installPeerConnectionTracker,
} from './helpers/webrtc'

const ROOM_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'

function randomDirectRoomCode(): string {
  const pick = (n: number) =>
    Array.from({ length: n }, () => ROOM_ALPHABET[Math.floor(Math.random() * ROOM_ALPHABET.length)]).join('')
  return `${pick(3)}-${pick(4)}-${pick(3)}`
}

async function expectFullMedia(page: Page, timeoutMs = 30_000) {
  await Promise.all([
    expectInboundMediaFlowing(page, 'video', { timeoutMs }),
    expectInboundMediaFlowing(page, 'audio', { timeoutMs }),
    expectRemoteVideoLive(page, undefined, { timeoutMs }),
    expectRemoteAudioAudible(page, undefined, { timeoutMs }),
    expect(page.getByText('Waiting for video…')).toHaveCount(0, { timeout: timeoutMs }),
  ])
}

function trackPageErrors(page: Page): string[] {
  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`))
  return errors
}

test.describe('real call verification (no mocks)', () => {
  let contexts: BrowserContext[] = []

  test.beforeEach(async () => {
    contexts = []
  })

  test.afterEach(async () => {
    await Promise.all(contexts.map((c) => c.close().catch(() => {})))
    contexts = []
  })

  test('direct instant room URL connects with live bidirectional audio and video', async ({ browser }) => {
    test.setTimeout(90_000)
    const { ctx1, ctx2 } = await createCallContexts(browser)
    contexts.push(ctx1, ctx2)

    const alice = await ctx1.newPage()
    const bob = await ctx2.newPage()
    const aliceErrors = trackPageErrors(alice)
    const bobErrors = trackPageErrors(bob)

    // Deliberately bypass POST /meets/new to verify direct room URLs auto-create on join.
    const room = randomDirectRoomCode()

    await joinRoomWithMedia(alice, room, 'Alice')
    await joinRoomWithMedia(bob, room, 'Bob')

    await Promise.all([
      expect(alice.getByText('2 participants', { exact: true })).toBeVisible({ timeout: 20_000 }),
      expect(bob.getByText('2 participants', { exact: true })).toBeVisible({ timeout: 20_000 }),
    ])

    await Promise.all([expectFullMedia(alice), expectFullMedia(bob)])

    // Every <video> element must be muted (audio is played exclusively by <audio>)
    // so Safari/mobile autoplay policies cannot deadlock video visibility.
    for (const page of [alice, bob]) {
      const allMuted = await page.evaluate(() =>
        Array.from(document.querySelectorAll('video')).every((v) => v.muted),
      )
      expect(allMuted).toBe(true)
    }

    expect(aliceErrors).toEqual([])
    expect(bobErrors).toEqual([])
  })

  test('camera off and mic mute do not trigger false stall teardowns over 30s', async ({ browser }) => {
    test.setTimeout(150_000)
    const { ctx1, ctx2 } = await createCallContexts(browser)
    contexts.push(ctx1, ctx2)

    const alice = await ctx1.newPage()
    const bob = await ctx2.newPage()
    const aliceErrors = trackPageErrors(alice)
    const bobErrors = trackPageErrors(bob)

    const room = randomDirectRoomCode()
    await joinRoomWithMedia(alice, room, 'Alice')
    await joinRoomWithMedia(bob, room, 'Bob')
    await Promise.all([expectFullMedia(alice), expectFullMedia(bob)])

    // Count any new SFU publish sessions created after the call is established.
    let alicePubSessionRebuilds = 0
    alice.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/sfu/sessions/new') && req.url().includes('kind=publish')) {
        alicePubSessionRebuilds++
      }
    })

    // 1. Alice turns camera OFF for 30s (longer than 6s stall + 20s grace).
    await alice.getByRole('button', { name: /turn camera off/i }).click()
    await expect(alice.getByRole('button', { name: /turn camera on/i })).toBeVisible()

    for (let i = 0; i < 3; i++) {
      await alice.waitForTimeout(10_000)
      await expectInboundMediaFlowing(bob, 'audio', { sampleMs: 1_500, timeoutMs: 8_000 })
      await expectRemoteAudioAudible(bob, undefined, { timeoutMs: 8_000 })
    }
    expect(alicePubSessionRebuilds).toBe(0)

    // 2. Alice turns camera back ON — Bob must receive live video again.
    await alice.getByRole('button', { name: /turn camera on/i }).click()
    await expect(alice.getByRole('button', { name: /turn camera off/i })).toBeVisible()
    await expectFullMedia(bob, 25_000)

    // 3. Alice mutes mic for 30s — video must stay flowing with zero publish rebuilds.
    await alice.getByRole('button', { name: /mute/i }).click()
    await expect(alice.getByRole('button', { name: /unmute/i })).toBeVisible()

    for (let i = 0; i < 3; i++) {
      await alice.waitForTimeout(10_000)
      await expectInboundMediaFlowing(bob, 'video', { sampleMs: 1_500, timeoutMs: 8_000 })
    }
    expect(alicePubSessionRebuilds).toBe(0)

    expect(aliceErrors).toEqual([])
    expect(bobErrors).toEqual([])
  })

  test('3-peer call isolates subscriptions and survives peer join/leave', async ({ browser }) => {
    test.setTimeout(120_000)
    const { ctx1, ctx2 } = await createCallContexts(browser)
    const state3 = await freshAuthState()
    const ctx3 = await browser.newContext({
      permissions: ['camera', 'microphone'],
      baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3000',
      storageState: state3,
    })
    await ctx3.addInitScript(installPeerConnectionTracker)
    contexts.push(ctx1, ctx2, ctx3)

    const alice = await ctx1.newPage()
    const bob = await ctx2.newPage()
    const carol = await ctx3.newPage()
    const room = randomDirectRoomCode()

    await joinRoomWithMedia(alice, room, 'Alice')
    await joinRoomWithMedia(bob, room, 'Bob')
    await Promise.all([expectFullMedia(alice), expectFullMedia(bob)])

    // 3rd peer joins active call.
    await joinRoomWithMedia(carol, room, 'Carol')
    await Promise.all([
      expect(alice.getByText('3 participants', { exact: true })).toBeVisible({ timeout: 20_000 }),
      expect(bob.getByText('3 participants', { exact: true })).toBeVisible({ timeout: 20_000 }),
      expect(carol.getByText('3 participants', { exact: true })).toBeVisible({ timeout: 20_000 }),
    ])
    await Promise.all([expectFullMedia(alice), expectFullMedia(bob), expectFullMedia(carol)])

    // 3rd peer leaves — Alice and Bob stay healthy.
    await carol.getByRole('button', { name: /leave call/i }).click()
    await Promise.all([
      expect(alice.getByText('2 participants', { exact: true })).toBeVisible({ timeout: 20_000 }),
      expect(bob.getByText('2 participants', { exact: true })).toBeVisible({ timeout: 20_000 }),
    ])
    await Promise.all([expectFullMedia(alice), expectFullMedia(bob)])
  })

  test('recovers bidirectional media after network drop and after leave/rejoin', async ({ browser }) => {
    test.setTimeout(150_000)
    const { ctx1, ctx2 } = await createCallContexts(browser)
    contexts.push(ctx1, ctx2)

    const alice = await ctx1.newPage()
    const bob = await ctx2.newPage()
    const room = randomDirectRoomCode()

    await joinRoomWithMedia(alice, room, 'Alice')
    await joinRoomWithMedia(bob, room, 'Bob')
    await Promise.all([expectFullMedia(alice), expectFullMedia(bob)])

    // Simulate a 4-second network drop on Bob.
    await ctx2.setOffline(true)
    await bob.waitForTimeout(4_000)
    await ctx2.setOffline(false)

    await expect(bob.getByText('2 participants', { exact: true })).toBeVisible({ timeout: 30_000 })
    await Promise.all([expectFullMedia(alice, 45_000), expectFullMedia(bob, 45_000)])

    // Bob leaves and rejoins the same room.
    await bob.getByRole('button', { name: /leave call/i }).click()
    await expect(alice.getByText('1 participant', { exact: true })).toBeVisible({ timeout: 15_000 })
    await bob.getByRole('button', { name: /rejoin call/i }).click()
    await joinRoomWithMedia(bob, room, 'Bob')

    await Promise.all([
      expect(alice.getByText('2 participants', { exact: true })).toBeVisible({ timeout: 20_000 }),
      expect(bob.getByText('2 participants', { exact: true })).toBeVisible({ timeout: 20_000 }),
    ])
    await Promise.all([expectFullMedia(alice, 35_000), expectFullMedia(bob, 35_000)])
  })
})
