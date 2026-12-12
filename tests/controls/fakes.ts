/**
 * Stand-ins for the browser, so the control surface can run in Node: an audio engine that only records what it was told, a clock the
 * test ticks by hand, IndexedDB as a Map, and file reading that returns a silent song. Each test file passes these to `vi.mock`.
 */
import { vi } from 'vitest'

export const db = new Map<unknown, unknown>()
export const idb = {
  get: async (k: unknown) => db.get(k),
  set: async (k: unknown, v: unknown) => void db.set(k, v),
  del: async (k: unknown) => void db.delete(k),
  update: async (k: unknown, fn: (v: unknown) => unknown) => void db.set(k, fn(db.get(k))),
  keys: async () => [...db.keys()],
  entries: async () => [...db.entries()],
  values: async () => [...db.values()],
  getMany: async (ks: unknown[]) => ks.map((k) => db.get(k)),
  setMany: async (es: [unknown, unknown][]) => es.forEach(([k, v]) => db.set(k, v)),
  clear: async () => db.clear(),
  createStore: () => undefined,
}

function fakeDeck() {
  const d = {
    position: 0,
    playing: false,
    hasTrack: false,
    loopEnd: null as number | null,
    load: vi.fn(() => {
      d.hasTrack = true
      d.playing = false
      d.position = 0
    }),
    play: vi.fn(() => void (d.playing = true)),
    pause: vi.fn(() => void (d.playing = false)),
    seek: vi.fn((s: number) => void (d.position = s)),
    setTempo: vi.fn(),
    setBaseRate: vi.fn(),
    setKeyShift: vi.fn(),
    setKeyLock: vi.fn(async () => {}),
    setEq: vi.fn(),
    setVolume: vi.fn(),
    setFilter: vi.fn(),
    syncNudge: vi.fn(),
    setLoop: vi.fn(),
    clearLoop: vi.fn(),
    holdBend: vi.fn(),
    releaseBend: vi.fn(),
    keyLock: false,
  }
  return d
}

export const engine = {
  decks: { A: fakeDeck(), B: fakeDeck() },
  currentTime: 0,
  ctx: {},
  scratchAvailable: false,
  scratchError: null,
  fxWorkletAvailable: false,
  fxWorkletError: null,
  onScratchStateChange: null as unknown,
  sampler: { onSlotEnded: null as unknown, setRate: vi.fn(), hasBuffer: () => false },
  fx: [{ setTime: vi.fn() }, { setTime: vi.fn() }],
  ensureKeyLock: vi.fn(async () => true),
  keyLockError: null,
  resume: vi.fn(async () => {}),
  decode: vi.fn(async () => {
    const data = new Float32Array(8000 * 4)
    return { duration: 240, sampleRate: 8000, numberOfChannels: 1, length: data.length, getChannelData: () => data }
  }),
  setMasterVolume: vi.fn(),
  setCueVolume: vi.fn(),
  setCueMix: vi.fn(),
  setCrossfader: vi.fn(),
  setSamplerVolume: vi.fn(),
  setSamplerCueMonitor: vi.fn(),
}

const ticks = new Set<(t: number) => void>()
export const clock = {
  source: 'audio' as const,
  now: () => engine.currentTime,
  subscribe: (fn: (t: number) => void) => {
    ticks.add(fn)
    return () => void ticks.delete(fn)
  },
  schedule: () => () => {},
}

/** Every test starts with both decks empty and stopped, and the audio time at zero. */
export function resetEngine() {
  engine.currentTime = 0
  for (const d of [engine.decks.A, engine.decks.B]) Object.assign(d, { position: 0, playing: false, hasTrack: false, loopEnd: null })
  vi.clearAllMocks()
}

/** Moves audio time to `t`, moves every playing deck with it, and runs one frame. */
export function frameAt(t: number) {
  const step = t - engine.currentTime
  engine.currentTime = t
  for (const d of [engine.decks.A, engine.decks.B]) if (d.playing) d.position += step
  for (const fn of [...ticks]) fn(t)
}

export class KickMeter {
  start() {}
  stop() {
    return { summary: null, windows: [] }
  }
}

export const track = (id: string, bpm = 120) => ({ id, name: `${id}.wav`, bpm, durationSec: 240, analysisState: 'analyzed' })

export const analysisCache = {
  get: vi.fn(async () => ({ bpm: 120, beatGrid: { bpm: 120, offsetSec: 0 }, beatGridConfirmed: true, key: null, peaks: null, bands: null })),
  put: vi.fn(async () => {}),
}
