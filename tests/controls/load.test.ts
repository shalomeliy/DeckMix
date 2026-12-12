import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db, engine, track, resetEngine } from './fakes'
import { useStore } from '@/app/state/store'
import * as ctl from '@/controls'
import { activeTransition, tempoGlides } from '@/controls/state'
import { ownerCorrection } from '@/core/grid-corrections'
import { putGridCorrection } from '@/platform/grid-corrections-idb/store'
import { setPlayRate } from '@/platform/track-meta-idb/store'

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

// hashBytes above gives 'hash-<first letter of the id>'
const HASH = 'hash-97'
const initial = useStore.getState()

beforeEach(() => {
  db.clear()
  resetEngine()
  useStore.setState(initial, true)
  activeTransition.current = null
})

describe('loadTrackToDeck', () => {
  it('applies the beat grid the owner corrected', async () => {
    await putGridCorrection(HASH, ownerCorrection({ bpm: 124, offsetSec: 0.25 }, 0, true))
    await ctl.loadTrackToDeck('A', track('a') as never)
    const deck = useStore.getState().decks.A
    expect(deck.beatGrid).toEqual({ bpm: 124, offsetSec: 0.25 })
    expect(deck.beatGridConfirmed).toBe(true)
  })

  it('restores the saved play rate', async () => {
    await setPlayRate(HASH, 0.92, 'a')
    await ctl.loadTrackToDeck('A', track('a') as never)
    expect(useStore.getState().decks.A.baseRate).toBe(0.92)
    expect(engine.decks.A.setBaseRate).toHaveBeenLastCalledWith(0.92)
  })

  it('cancels a tempo glide still running on that deck', async () => {
    tempoGlides.A = { from: 3, startSec: 0 }
    await ctl.loadTrackToDeck('A', track('a') as never)
    expect(tempoGlides.A).toBeUndefined()
  })

  it('cancels a transition that uses the target deck', async () => {
    await ctl.loadTrackToDeck('A', track('a') as never)
    await ctl.loadTrackToDeck('B', track('b') as never)
    ctl.play('A')
    ctl.startAutoTransition('A', 'B', 0)
    expect(activeTransition.current).not.toBeNull()
    await ctl.loadTrackToDeck('B', track('c') as never)
    expect(activeTransition.current).toBeNull()
    expect(useStore.getState().activeTransition).toBeNull()
  })
})
