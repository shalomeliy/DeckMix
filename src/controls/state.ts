import { type Settings, DEFAULTS } from '@/core/settings'
import type { DeckId, Track } from '@/core/types'
import { MixLogger, type DeckLetter } from '@/core/mix-log'
import type { ActiveTransition } from '@/controls/transition/types'
import type { StructureMark } from '@/core/song-structure'

/**
 * State of the control surface that more than one of its files reads or writes (v0.12.19). Each is an object its users mutate:
 * an imported `let` cannot be assigned to, and an importer would not see it reassigned.
 */

/**
 * The user's settings, held in a plain local and refreshed on change.
 *
 * **Not read from the store per call, and that is a performance decision with
 * a scar behind it.** The FLX4 sends ~670 jog messages a second and every one
 * lands in `jogTurn`; the first version of the jog readout did per-message work
 * and could plausibly have starved the render loop that draws the playhead.
 * A subscription costs one assignment per *change* instead of a lookup per
 * *tick*, and the port is documented to be used exactly this way.
 */
export const cfg = { current: DEFAULTS as Settings }

/**
 * Which deck's own analysis is still running, by track id. A grid set in
 * that window is built on the tag's rounded bpm and no detected phase; saved
 * as the owner's, it would then beat the real analysis on every later load,
 * marked as checked (v0.8.23 review). So those edits are refused, out loud.
 */
export const deckAnalysisPending: Record<DeckId, string | null> = { A: null, B: null }

/**
 * Whether the saved grid now on each deck had its tempo set by hand (`GridCorrection.tempoByHand`). Read at load, set by ÷2/×2/Tap, and
 * written back with every later save from that deck — a nudge after a ÷2 must not quietly turn the ÷2 into "not by hand".
 */
export const tempoByHandOnDeck: Record<DeckId, boolean> = { A: false, B: false }

export interface MixLogRun {
  logger: MixLogger
  id: string
  startedAt: number
  savedUpTo: number
  chunk: number
  lastChunkAt: number
  lastPosAt: number
  timer: number
  prev: { playing: Record<DeckLetter, boolean>; hash: Record<DeckLetter, string | null>; mix: boolean }
  /** Set by `cancelTransition` so the next "transition gone" is logged as a cancel and not as a normal end. */
  cancelled: boolean
  failed: boolean
}

export const mixLogRun = { current: null as MixLogRun | null }

/** Transient like `activeTransition` — nothing here is serializable. */
export const tempoGlides: Partial<Record<DeckId, { from: number; startSec: number }>> = {}

export const activeTransition = { current: null as ActiveTransition | null }

export const predecodeTimer = { current: null as ReturnType<typeof setTimeout> | null }

/** What the selection is now: asked again by an in-flight decode so one nobody wants any more is dropped, not stored. */
export const predecodeWanted = { current: null as string | null }

/**
 * v0.9.71: the "check the 1" queue. Songs whose "1" he has not checked (no owner grid record yet) are loaded one after another onto a
 * stopped deck and played from a bar line; one press says the yellow line is right, moves it to the playhead, or skips. Every answer
 * but a skip is written the way a hand edit is (`persistGridCorrection`), so it is what the next load of that song uses.
 * A skip is counted on screen and the song stays unchecked for the next run.
 */
export const barOneQ = {
  order: [] as Track[],
  visited: new Set<string>(),
  checked: new Set<string>(),
  /** The run whose advance is in flight (0 = none): a stopped run's late loop must not block the next run. */
  busyRun: 0,
  run: 0,
  deckId: 'A' as DeckId,
  current: null as Track | null,
  doneCount: 0,
  skipped: 0,
  /** Why songs were skipped without an answer (no grid), kept for the closing message: a single notice slot would otherwise lose it. */
  noGrid: [] as string[],
  /** Songs found already checked only once loaded (identified late, or under another file name): counted, never silently dropped. */
  alreadyChecked: 0,
  /** A start or an answer is in flight: a second click while it runs must not repeat it. */
  working: false,
}

/**
 * v0.9.40 experiment: the "mark intro/outro" queue. Songs of the three genres whose "1" he checked and that carry no mark yet are loaded
 * one after another onto a stopped deck. It plays from the start and asks where the intro ends, then from near the end and asks where
 * the outro starts; each press moves to the nearest bar line. The computer's guess (`structureHintV2` since 25/10) is saved with the mark and never
 * shown, so the later comparison is not his press measured against a line he was looking at.
 */
export const structQ = {
  order: [] as Track[],
  visited: new Set<string>(),
  marked: new Set<string>(),
  /** Songs marked under the current guess: the count on the bar and the target of 20 are this round's, not the first round's. */
  roundMarked: 0,
  /** Copies of a song already marked, met in the queue (same content under another file name). */
  sameContent: 0,
  busyRun: 0,
  run: 0,
  deckId: 'A' as DeckId,
  current: null as Track | null,
  hint: { introEndSec: null, outroStartSec: null } as StructureMark['hint'],
  /** His intro answer for the current song, held until the outro answer saves both. undefined = not answered yet. */
  intro: undefined as number | null | undefined,
  /** v0.9.40b: where his own finished vocal marks put the first and last singing, for the "At singing start/end" shortcut. */
  singing: null as { startSec: number | null; endSec: number | null } | null,
  introFromSinging: false,
  /**
   * The outro question appears where the intro button was, so a double-click on "Intro ends here" or "No intro" would answer it with a
   * press he never meant, and quietly spoil the score. Outro answers before this time are ignored.
   */
  outroArmedAt: 0,
  skipped: 0,
  noGrid: [] as string[],
  working: false,
}
