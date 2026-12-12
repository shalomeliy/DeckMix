import { KickMeter } from '@/platform/audio-webaudio/kick-meter'
import type { BassSwapStyle, EqBand, EqBands } from '@/core/eq-mix'
import type { DeckId, MixReplay } from '@/core/types'

// ————————————————————————————————————————————————————————————————
// Mix Assist (v0.4.6), build step 7 — the autonomous transition itself.
// ROADMAP.md flags this as the riskiest step in the version: it drives the
// live crossfader and a second deck's playback on a timer, unattended. The
// module-level `activeTransition` (`controls/state.ts`) is the imperative half (the running
// rAF-driven fade, the state to cancel back to) — same split as
// `ensureSyncLoop`'s own module-level subscription (`controls/sync.ts`). The store's
// `activeTransition` field is only the serializable half Mixer.tsx reads to
// show its cancel button.
// ————————————————————————————————————————————————————————————————

export interface ActiveTransition {
  fromDeckId: DeckId
  toDeckId: DeckId
  /** what the incoming deck looked like right before this transition touched it — what `cancelTransition` restores. */
  toPreState: { positionSec: number; playing: boolean }
  /** v0.9.22: Mix Assist moved B's key itself (`autoKeySync`); a cancel puts it back, and the key lock as it found it. */
  autoKey?: { lockWasOn: boolean }
  /** The one live clock subscription — the bar-line wait before the join, then the crossfade after it. Swapped at the join, so `cancelTransition` always stops whichever is running. */
  unsubscribe: () => void
  /** v0.5.4: the outgoing deck's own exit point — see `AppState.activeTransition`'s own doc comment. Carried here too so `finishTransition` can raise the rating prompt without recomputing it. Always a number (23/09) — see the fallback at its computation site. */
  exitPointSec: number
  /** v0.8.14: the raw `entrySec` this transition was called with, before `phaseAlignedEntrySec` re-aligns it — carried through to `pendingMixRating` for `markExcellentPair`, same split as `exitPointSec` above. */
  entrySec: number
  /** v0.8.16: the outgoing deck's position at the join, set by `join` — `null` until then. What `markExcellentPair` saves as the pair's exit second. */
  joinedFromSec: number | null
  /**
   * v0.9.18 (v0.9.16 did the MID alone): every transition mixes with the EQ (`core/eq-mix.ts`) — all three knobs on both decks. Where the
   * owner had them at the join — put back on finish and on cancel — and which one he has since turned by hand: from that moment that knob
   * is his, never moved or put back by the transition. `style` is read once at the join, so a change in Settings mid-mix cannot flip it.
   */
  eq?: { own: { from: EqBands; to: EqBands }; byHand: { from: Set<EqBand>; to: Set<EqBand> }; style: BassSwapStyle }
  /**
   * v0.9.75: the kick-gap meter (`core/kick-gap.ts`) — reads both decks' sound for the whole mix and says at the end how far apart their
   * kicks were. `fromTime` (audio clock) is where the windows start to count: after the lock, so a gap the lock was still closing is not
   * reported as the mix's.
   */
  kick?: { meter: KickMeter; fromTime: number }
  /** v0.12.18: set by the handoff and swap rows' starts, carried to the rating so an Excellent pad replays this mix, not the plain fade. */
  replay?: MixReplay
}

export const EQ_KEY = { low: 'eqLow', mid: 'eqMid', high: 'eqHigh' } as const
export const EQ_BANDS: EqBand[] = ['low', 'mid', 'high']
