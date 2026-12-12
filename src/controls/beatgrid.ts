import { engine } from '@/platform/audio-webaudio/engine'
import { BEATGRID_NUDGE_SEC } from '@/core/constants'
import { bpmFromTaps, doubleGrid, halveGrid, quantizeToGrid, setDownbeatAt, shiftGrid } from '@/core/beatgrid'
import { useStore } from '@/app/state/store'
import type { DeckId } from '@/core/types'
import { tempoByHandOnDeck } from '@/controls/state'
import { gridEditAllowed, persistGridCorrection } from '@/controls/load'

// ————————————————————————————————————————————————————————————————
// Manual beat-grid correction (v0.3.0). No FLX4 control is bound to any of
// these: discovering which physical buttons are actually free needs the real
// hardware this remote session doesn't have, so guessing here would risk
// breaking a working mapping for no verifiable benefit. If one is ever
// mapped, it needs a `ControlAction` pair and a case in `dispatch`, the same
// as any other control — nothing here is exempt from the choke point, it is
// just not reachable from it yet.
// ————————————————————————————————————————————————————————————————

/**
 * Mark the grid as looked at, edit or not — clears the "unconfirmed" pill.
 * Saved like an edit (v0.12.4): until then it changed only the screen, and the
 * pill was back at the next load of the same track (debt from v0.8.23). Only
 * an unconfirmed grid is written — closing the panel over a grid detection
 * already trusted would otherwise pin every such grid as the owner's.
 */
export function confirmBeatGrid(deckId: DeckId) {
  const st = useStore.getState().decks[deckId]
  // v0.9.5: closing the panel over an unsure "1" is checking it, as for an unconfirmed grid.
  if (st.beatGridConfirmed && !st.barOneUnsure) return
  // No grid at all: nothing to save — the pill goes, as it always did.
  if (!st.beatGrid) return useStore.getState().patchDeck(deckId, { beatGridConfirmed: true })
  if (!gridEditAllowed(deckId)) return
  useStore.getState().patchDeck(deckId, { beatGridConfirmed: true })
  persistGridCorrection(deckId)
}

export function toggleQuantize() {
  useStore.setState((s) => ({ quantize: !s.quantize }))
}

/**
 * `sec` snapped to `deckId`'s beat grid when quantize is on, unchanged when
 * it's off or the deck has no grid to snap to. The no-grid case is never a
 * silent no-op — the user asked for quantize and didn't get it, so they're
 * told, once, via the notice line (CLAUDE.md's central rule again).
 */
export function quantizeIfOn(deckId: DeckId, sec: number): number {
  const { quantize, decks, setNotice } = useStore.getState()
  if (!quantize) return sec
  const grid = decks[deckId].beatGrid
  if (!grid) {
    setNotice({
      text: `Quantize is on but deck ${deckId} has no beat grid yet — this point was set exactly, not snapped.`,
      tone: 'warn',
      source: 'quantize',
    })
    return sec
  }
  return quantizeToGrid(sec, grid)
}

export function nudgeBeatGrid(deckId: DeckId, deltaSec: number = BEATGRID_NUDGE_SEC) {
  const { patchDeck, decks } = useStore.getState()
  const grid = decks[deckId].beatGrid
  if (!grid) return
  const next = shiftGrid(grid, deltaSec)
  patchDeck(deckId, { beatGrid: next, bpm: next.bpm, beatGridConfirmed: true })
  persistGridCorrection(deckId)
}

/** Corrects an octave-low guess — see core/beatgrid.ts's halveGrid. */
export function halveBeatGrid(deckId: DeckId) {
  const { patchDeck, decks } = useStore.getState()
  const grid = decks[deckId].beatGrid
  if (!grid) return
  const next = halveGrid(grid)
  patchDeck(deckId, { beatGrid: next, bpm: next.bpm, beatGridConfirmed: true })
  tempoByHandOnDeck[deckId] = true
  persistGridCorrection(deckId)
}

/** Corrects an octave-high guess — see core/beatgrid.ts's doubleGrid. */
export function doubleBeatGrid(deckId: DeckId) {
  const { patchDeck, decks } = useStore.getState()
  const grid = decks[deckId].beatGrid
  if (!grid) return
  const next = doubleGrid(grid)
  patchDeck(deckId, { beatGrid: next, bpm: next.bpm, beatGridConfirmed: true })
  tempoByHandOnDeck[deckId] = true
  persistGridCorrection(deckId)
}

/**
 * Beat 0 is wherever the playhead sits right now, at the grid's current bpm
 * (or the plain tag/detected bpm if there was no grid yet at all — this is
 * also how a track with no detectable periodicity gets a first grid).
 */
export function setDownbeatHere(deckId: DeckId): Promise<boolean> {
  const deck = engine.decks[deckId]
  if (!deck.hasTrack) return Promise.resolve(false)
  if (!gridEditAllowed(deckId)) return Promise.resolve(false)
  const { patchDeck, decks } = useStore.getState()
  const bpm = decks[deckId].beatGrid?.bpm ?? decks[deckId].bpm
  if (!bpm) return Promise.resolve(false)
  const next = setDownbeatAt(bpm, deck.position)
  patchDeck(deckId, { beatGrid: next, bpm: next.bpm, beatGridConfirmed: true })
  return persistGridCorrection(deckId)
}

/** Per-deck tap timestamps for tapTempo, seconds since the page loaded. */
const tapTimesSec: Record<DeckId, number[]> = { A: [], B: [] }
/** A gap this long since the last tap starts a fresh tap sequence. */
const TAP_RESET_SEC = 2

/**
 * One call per tap (button press or key). Needs two taps to say anything;
 * every tap after that refines the estimate (core/beatgrid.ts's bpmFromTaps
 * rejects one fat-fingered interval on its own).
 */
export function tapTempo(deckId: DeckId) {
  const deck = engine.decks[deckId]
  if (!deck.hasTrack) return
  if (!gridEditAllowed(deckId)) return
  const now = performance.now() / 1000
  const taps = tapTimesSec[deckId]
  if (taps.length > 0 && now - taps[taps.length - 1] > TAP_RESET_SEC) taps.length = 0
  taps.push(now)
  if (taps.length > 8) taps.shift() // bound memory; recent taps matter most
  const bpm = bpmFromTaps(taps)
  if (bpm == null) return
  const { patchDeck, decks } = useStore.getState()
  // Re-folded into the new, possibly shorter bar: the stored offset is
  // always inside the first bar (`BeatGrid.offsetSec`), and the bar line
  // itself doesn't move.
  const next = setDownbeatAt(bpm, decks[deckId].beatGrid?.offsetSec ?? 0)
  patchDeck(deckId, { beatGrid: next, bpm, beatGridConfirmed: true })
  tempoByHandOnDeck[deckId] = true
  persistGridCorrection(deckId)
}
