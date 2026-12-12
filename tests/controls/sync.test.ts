import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db, engine, frameAt, track, resetEngine } from './fakes'
import { useStore } from '@/app/state/store'
import * as ctl from '@/controls'
import { midi } from '@/platform/transport-webmidi/manager'
import { LONG_PRESS_MS } from '@/core/constants'
import { settings } from '@/platform/settings-idb/store'

vi.mock('idb-keyval', async () => (await import('./fakes')).idb)
vi.mock('@/platform/audio-webaudio/engine', async () => ({ engine: (await import('./fakes')).engine }))
vi.mock('@/platform/audio-webaudio/kick-meter', async () => ({ KickMeter: (await import('./fakes')).KickMeter }))
vi.mock('@/platform/clock-audio', async () => ({ clock: (await import('./fakes')).clock }))
vi.mock('@/platform/analyze-cache-idb/store', async () => ({ analysisCache: (await import('./fakes')).analysisCache, getAllDetectedGrids: async () => [] }))
vi.mock('@/platform/source-fsaccess/hash', () => ({ hashBytes: async (b: ArrayBuffer) => `hash-${new Uint8Array(b)[0]}`, hashFile: async () => 'x' }))
vi.mock('@/platform/source-fsaccess/library', async (orig) => ({
  ...(await orig<typeof import('@/platform/source-fsaccess/library')>()),
  readTrackData: async (t: { id: string }) => new Uint8Array([t.id.charCodeAt(0)]).buffer,
  readTagBpm: async (t: { bpm?: number }) => t.bpm ?? null,
}))

const initial = useStore.getState()
beforeEach(() => {
  db.clear()
  resetEngine()
  useStore.setState(initial, true)
})

async function bothPlaying() {
  // off, so that Play does not sync by itself and the press under test is the only SYNC
  await settings.set('autoSyncGlide', false)
  await ctl.loadTrackToDeck('A', track('a', 120) as never)
  await ctl.loadTrackToDeck('B', track('b', 120) as never)
  ctl.play('A')
  ctl.play('B')
}

describe('SYNC', () => {
  it('locks the deck to the master deck in phase', async () => {
    await bothPlaying()
    useStore.setState({ masterDeckId: 'A' })
    engine.decks.A.position = 10
    engine.decks.B.position = 10.1
    ctl.syncDeck('B')
    expect(useStore.getState().decks.B.syncActive).toBe(true)
    engine.decks.B.syncNudge.mockClear()
    frameAt(1.5)
    // B is 0.1 s ahead at 120 BPM, so it is nudged back by that much
    expect(engine.decks.B.syncNudge).toHaveBeenCalledTimes(1)
    expect(engine.decks.B.syncNudge.mock.calls[0][0]).toBeCloseTo(-0.1, 5)
  })

  it('makes the deck the master on a long press, and only syncs on a tap', async () => {
    await bothPlaying()
    useStore.setState({ masterDeckId: 'A' })
    const press = (velocity: number) =>
      (midi as unknown as { handle(e: { data: Uint8Array }): void }).handle({ data: new Uint8Array([0x91, 0x58, velocity]) })
    const now = vi.spyOn(performance, 'now')
    now.mockReturnValue(1000)
    press(127)
    now.mockReturnValue(1000 + LONG_PRESS_MS - 1)
    press(0)
    expect(useStore.getState().masterDeckId).toBe('A')
    expect(useStore.getState().decks.B.syncActive).toBe(true)
    now.mockReturnValue(5000)
    press(127)
    now.mockReturnValue(5000 + LONG_PRESS_MS)
    press(0)
    expect(useStore.getState().masterDeckId).toBe('B')
    now.mockRestore()
  })
})
