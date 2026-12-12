import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db, engine, frameAt, track, resetEngine } from './fakes'
import { useStore } from '@/app/state/store'
import * as ctl from '@/controls'
import { activeTransition } from '@/controls/state'
import { refuseTooLateEntry } from '@/controls/transition/start'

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
const knobs = (id: 'A' | 'B') => {
  const c = useStore.getState().mixer.channels[id]
  return { low: c.eqLow, mid: c.eqMid, high: c.eqHigh }
}

/** A playing at its start, B loaded and paused, and a knob on each moved by hand so "restored" means something. */
async function twoDecks() {
  await ctl.loadTrackToDeck('A', track('a') as never)
  await ctl.loadTrackToDeck('B', track('b') as never)
  ctl.setEq('A', 'high', 0.3)
  ctl.setEq('B', 'mid', -0.2)
  ctl.play('A')
  ctl.startAutoTransition('A', 'B', 0)
  expect(activeTransition.current).not.toBeNull()
}
/** Runs frames of 0.1 s up to `sec`. */
const run = (sec: number) => {
  const end = engine.currentTime + sec
  while (engine.currentTime < end) frameAt(engine.currentTime + 0.1)
}

beforeEach(() => {
  db.clear()
  resetEngine()
  useStore.setState(initial, true)
  activeTransition.current = null
})

describe('auto transition', () => {
  it('puts the EQ knobs back when it finishes', async () => {
    await twoDecks()
    const before = { A: knobs('A'), B: knobs('B') }
    run(3)
    expect(engine.decks.B.playing).toBe(true)
    expect({ A: knobs('A'), B: knobs('B') }).not.toEqual(before)
    run(60)
    expect(activeTransition.current).toBeNull()
    expect(engine.decks.A.playing).toBe(false)
    expect({ A: knobs('A'), B: knobs('B') }).toEqual(before)
  })

  it('restores what was there when cancelled half way', async () => {
    await twoDecks()
    const before = { A: knobs('A'), B: knobs('B') }
    run(5)
    expect(engine.decks.B.playing).toBe(true)
    expect({ A: knobs('A'), B: knobs('B') }).not.toEqual(before)
    ctl.cancelTransition()
    expect(activeTransition.current).toBeNull()
    expect({ A: knobs('A'), B: knobs('B') }).toEqual(before)
    expect(engine.decks.A.playing).toBe(true)
    expect(engine.decks.B.playing).toBe(false)
    expect(engine.decks.B.position).toBe(0)
    expect(useStore.getState().mixer.crossfader).toBe(-1)
  })

  it('refuses an entry that leaves too little of the song after the mix', () => {
    expect(refuseTooLateEntry('B', 230, 240, { bpm: 120 }, 'sync')).toBe(true)
    expect(useStore.getState().notice?.tone).toBe('warn')
    expect(refuseTooLateEntry('B', 10, 240, { bpm: 120 }, 'sync')).toBe(false)
  })
})
