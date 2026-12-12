import { songEndSec } from '@/core/audible-end'
import { engine } from '@/platform/audio-webaudio/engine'
import { HOT_CUE_COLORS, deckRate } from '@/core/constants'
import { beatJumpTargetSec, loopRollReturnSec, LOOP_BEATS_STEPS } from '@/core/padmodes'
import { bVoiceStarts, enoughSongAfterMix, handoffEndInB, planHandoff } from '@/core/vocal-handoff'
import { swapEntries } from '@/core/vocal-swap-mix'
import { settings } from '@/platform/settings-idb/store'
import { moveHotCue as moveHotCuePure, pickHotCueSlot, shouldTriggerMixEntry } from '@/core/hotcues'
import { useStore } from '@/app/state/store'
import type { DeckId, MixReplay, PadMode } from '@/core/types'
import { activeTransition } from '@/controls/state'
import { pressSamplerPad } from '@/controls/sampler'
import { quantizeIfOn } from '@/controls/beatgrid'
import { syncPhaseDeltaSec } from '@/controls/sync'
import {
  deckHandoffSide,
  refuseTooLateEntry,
  startAutoTransitionOnPhrase,
  startVocalHandoffAt,
  startVocalSwapAt,
} from '@/controls/transition/start'
import { persistCues } from '@/controls/transport'

export function setHotCue(deckId: DeckId, index: number) {
  const deck = engine.decks[deckId]
  if (!deck.hasTrack) return
  const { patchDeck, decks } = useStore.getState()
  const cues = decks[deckId].hotCues
  const existing = cues.find((c) => c.index === index)
  if (existing) {
    // A synced deck that jumps keeps the beat (v0.9.33, the owner, 07/10: the second press of the same "Mix in" pad, on a deck already
    // playing, put its kicks between the other deck's — "two kicks one after the other"). The jump landed wherever the cue was, off the
    // master's beat by up to half a beat, and the SYNC loop pulls a deck back by nudging its speed, a few ms a second: the kicks flammed for
    // seconds. Now it lands at most half a beat from the cue, on the beat — what Quantize does on any DJ deck.
    const onBeat = syncPhaseDeltaSec(deckId, existing.positionSec)
    let target = existing.positionSec + (onBeat ?? 0)
    const beatSec = decks[deckId].beatGrid ? 60 / decks[deckId].beatGrid!.bpm : 0
    // Before the start: the next beat instead, not 0 — 0 is off the beat, the very thing this snap is for. Past the end: the beat before.
    if (onBeat != null && target < 0) target += beatSec
    if (onBeat != null && target > deck.duration) target -= beatSec
    // A cue inside a running loop stays inside it: the snap may not carry the deck out of a loop the owner set.
    const { loopStart, loopEnd } = deck
    if (onBeat != null && loopStart != null && loopEnd != null && existing.positionSec >= loopStart && existing.positionSec < loopEnd) {
      const span = loopEnd - loopStart
      if (target >= loopEnd) target -= span
      if (target < loopStart) target += span
    }
    target = Math.min(Math.max(0, target), deck.duration)
    deck.seek(target)
    patchDeck(deckId, { positionSec: target })
  } else {
    const next = [
      ...cues,
      {
        index,
        positionSec: quantizeIfOn(deckId, deck.position),
        label: `${index + 1}`,
        color: HOT_CUE_COLORS[index % HOT_CUE_COLORS.length],
        createdAt: Date.now(),
      },
    ].sort((a, b) => a.index - b.index)
    patchDeck(deckId, { hotCues: next })
    persistCues(deckId)
  }
}

/**
 * The choke-point entry point for pressing a hot cue pad — UI (`PadGrid.tsx`)
 * and the FLX4's physical pads (`transport-webmidi/manager.ts:dispatch`,
 * `'hotcue'` case) both call this instead of `setHotCue` directly (v0.4.7,
 * fallback fixed v0.4.9).
 *
 * A pad saved by `saveMixEntryHotCue` carries `kind: 'mixEntry'` — pressing it
 * re-runs the *same* automatic transition a first click in
 * `TransitionPointsPanel` would have started, phase-aligned entry and all,
 * instead of just parking the playhead there for the DJ to hit Play by hand
 * (the exact gap the owner asked to close: "I'll give the command, you land
 * it on the right beat"). But only when a transition actually makes sense
 * right now (`shouldTriggerMixEntry`, `core/hotcues.ts`) — this deck isn't
 * already playing, and the other deck is. Outside that window a mix-in pad
 * must never become a dead button that's *worse* than a plain one, so it
 * falls through to the ordinary `setHotCue` seek instead, exactly like every
 * other pad. Once the window check passes, `startAutoTransition`'s own
 * further refusals (no beat grid, a transition already running) still apply
 * and still show their own notice — this only guards the cases where
 * attempting a transition was never the right call in the first place.
 *
 * Every other pad — a plain numbered one, or one manually renamed
 * (`renameHotCue`, v0.5.3) without ever going through `saveMixEntryHotCue` —
 * keeps doing exactly what `setHotCue` always did: jump-or-create. `kind` is
 * what draws that line now, not the label (`core/types.ts`'s own doc comment
 * on `HotCue.kind` says why a label-based check stopped being enough).
 */
export function pressHotCue(deckId: DeckId, index: number) {
  const { decks } = useStore.getState()
  const cue = decks[deckId].hotCues.find((c) => c.index === index)
  const otherDeckId: DeckId = deckId === 'A' ? 'B' : 'A'
  if (shouldTriggerMixEntry(cue, decks[deckId].playing, decks[otherDeckId].playing)) {
    // A handoff or swap pad is judged as its panel row is (`replayMixEntry`) — the plain mix's 24-bar rule below, counted from where B
    // starts, would refuse a handoff whose B starts early in a short song although the row itself runs it.
    if (cue!.mix && replayMixEntry(otherDeckId, deckId, cue!.mix)) return
    if (refuseTooLateEntry(deckId, cue!.positionSec, songEndSec(decks[deckId].audibleEndSec, decks[deckId].durationSec), decks[deckId].beatGrid, 'sync')) return
    // The same start as the panel's click (v0.9.17: on A's next phrase start, not its next bar).
    const before = activeTransition.current
    startAutoTransitionOnPhrase(otherDeckId, deckId, cue!.positionSec)
    // Only when the plain mix did start: a refusal's own notice stays as it is.
    if (cue!.mix && activeTransition.current && activeTransition.current !== before) {
      const was = useStore.getState().notice?.text
      useStore.getState().setNotice({
        text: `הפד נשמר מ${cue!.mix.type === 'swap' ? 'החלפת השירה' : 'מסירת השירה'}, אבל סימוני השירה של דק ${deckId} השתנו ואין יותר שורה כזו — רץ מעבר רגיל במקום.${was ? ` ${was}` : ''}`,
        tone: 'warn',
        source: 'sync',
      })
    }
    return
  }
  setHotCue(deckId, index)
}

/**
 * v0.12.18: an Excellent pad of a vocal handoff or swap runs that same row again, found by its B voice line. `false` when B's marks changed
 * and that line is no longer one — the caller then runs the plain mix and says so, since it is not the mix he rated.
 */
function replayMixEntry(fromDeckId: DeckId, toDeckId: DeckId, mix: MixReplay): boolean {
  const b = deckHandoffSide(toDeckId)
  if ('missing' in b) return false
  if (mix.type === 'swap') {
    const e = swapEntries(b).entries.find((x) => Math.abs(x.voiceSec - mix.voiceSec) < 0.5)
    if (e) startVocalSwapAt(fromDeckId, toDeckId, e)
    return !!e
  }
  const v = bVoiceStarts(b).find((x) => Math.abs(x.voiceSec - mix.voiceSec) < 0.5)
  if (!v) return false
  // The panel's own length check (v0.9.23), which `startVocalHandoffAt` does not repeat: B must not end before the mix does.
  const a = deckHandoffSide(fromDeckId)
  const plan = 'missing' in a ? null : planHandoff(a, engine.decks[fromDeckId].position, b, v)
  if (plan && !enoughSongAfterMix(b.durationSec, b.grid, handoffEndInB(plan))) {
    useStore.getState().setNotice({ text: `מסירת השירה של הפד לא התחילה: השיר בדק ${toDeckId} ייגמר מוקדם מדי אחרי המיקס.`, tone: 'warn', source: 'sync' })
    return true
  }
  startVocalHandoffAt(fromDeckId, toDeckId, v)
  return true
}

export function deleteHotCue(deckId: DeckId, index: number) {
  const { patchDeck, decks } = useStore.getState()
  patchDeck(deckId, {
    hotCues: decks[deckId].hotCues.filter((c) => c.index !== index),
  })
  persistCues(deckId)
}

/**
 * Drag a hot cue pad onto another pad — relocate onto an empty one, swap with
 * an occupied one (v0.4.0, `PadGrid.tsx`). Pure logic lives in
 * `core/hotcues.ts`; this is the choke-point wrapper that patches the store
 * and persists, same shape as `setHotCue`/`deleteHotCue`.
 */
export function moveHotCue(deckId: DeckId, fromIndex: number, toIndex: number) {
  const { patchDeck, decks } = useStore.getState()
  const cues = decks[deckId].hotCues
  const next = moveHotCuePure(cues, fromIndex, toIndex)
  if (next === cues) return
  patchDeck(deckId, { hotCues: next })
  persistCues(deckId)
}

/**
 * Save a mix-in point as a hot cue (v0.4.7). Since v0.8.14 only from
 * `rateMixTransition`'s "Excellent" — Shalom (23/09): a pad per click filled
 * the grid with points that never proved themselves; only a mix he rated
 * excellent earns one. Uses the first empty pad, or evicts the pad with the
 * oldest `createdAt` when all 8 are full (`pickHotCueSlot`, `core/hotcues.ts`)
 * — always a visible overwrite in the Pad Grid, never a silent one.
 */
export function saveMixEntryHotCue(deckId: DeckId, positionSec: number, label: string, mix?: MixReplay) {
  const deck = engine.decks[deckId]
  if (!deck.hasTrack) return
  const { patchDeck, decks } = useStore.getState()
  const cues = decks[deckId].hotCues
  const index = pickHotCueSlot(cues)
  const next = [
    ...cues.filter((c) => c.index !== index),
    {
      index,
      positionSec,
      label,
      color: HOT_CUE_COLORS[index % HOT_CUE_COLORS.length],
      createdAt: Date.now(),
      kind: 'mixEntry' as const,
      ...(mix ? { mix } : {}),
    },
  ].sort((a, b) => a.index - b.index)
  patchDeck(deckId, { hotCues: next })
  persistCues(deckId)
}

/**
 * Manual rename (v0.5.3, `PadGrid.tsx`'s Alt-click): the label is whatever
 * `PadGrid.tsx` already composed (custom text plus the cue's own position,
 * same "caller formats, this just stores" split `saveMixEntryHotCue` above
 * already uses). `kind` is deliberately left untouched either way — renaming
 * a mix-entry pad doesn't turn it into a plain one, and renaming a plain pad
 * doesn't turn it into a mix-entry trigger; only `saveMixEntryHotCue` ever
 * sets that.
 */
export function renameHotCue(deckId: DeckId, index: number, label: string) {
  const { patchDeck, decks } = useStore.getState()
  const cues = decks[deckId].hotCues
  if (!cues.some((c) => c.index === index)) return
  patchDeck(deckId, { hotCues: cues.map((c) => (c.index === index ? { ...c, label } : c)) })
  persistCues(deckId)
}

/**
 * The only two doors to the engine's loop. The waveform draws the loop from
 * `loopRange` in the store, so a loop set straight on the engine (Loop Roll
 * never touches `loopActive`) would play with nothing on screen — the same
 * "audible but invisible" gap the project refuses everywhere else.
 */
export function startLoop(deckId: DeckId, startSec: number, endSec: number) {
  engine.decks[deckId].setLoop(startSec, endSec)
  useStore.getState().patchDeck(deckId, { loopRange: { startSec, endSec } })
}

export function stopLoop(deckId: DeckId) {
  engine.decks[deckId].clearLoop()
  useStore.getState().patchDeck(deckId, { loopRange: null })
}

export function toggleLoop(deckId: DeckId) {
  const deck = engine.decks[deckId]
  if (!deck.hasTrack) return
  const { patchDeck, decks } = useStore.getState()
  const st = decks[deckId]
  if (st.loopActive) {
    stopLoop(deckId)
    patchDeck(deckId, { loopActive: false })
  } else {
    const bpm = st.bpm ?? 120
    const beatSec = 60 / bpm
    const start = quantizeIfOn(deckId, deck.position)
    startLoop(deckId, start, start + beatSec * st.loopBeats)
    patchDeck(deckId, { loopActive: true })
  }
}

export function setLoopBeats(deckId: DeckId, beats: number) {
  const b = Math.max(0.25, Math.min(32, beats))
  const { patchDeck, decks } = useStore.getState()
  const st = decks[deckId]
  patchDeck(deckId, { loopBeats: b })
  if (st.loopActive && st.bpm) {
    const deck = engine.decks[deckId]
    const beatSec = 60 / st.bpm
    const start = deck.loopStart ?? deck.position
    startLoop(deckId, start, start + beatSec * b)
  }
}

// ————————————————————————————————————————————————————————————————
// Pad modes (v0.5.0) — the pad grid does more than hot cues. `padMode` is
// per-deck (`DeckState`); `shiftHeld` is global — the FLX4 has one physical
// SHIFT button for the whole controller, not one per side. `pressPad` is
// the one choke-point entry both the UI (`PadGrid.tsx`) and MIDI
// (`transport-webmidi/manager.ts`'s `dispatch`) call — it interprets the
// same 8 physical pads differently depending on `decks[deckId].padMode`,
// the same way `pressHotCue` already interprets a plain vs. mix-entry cue.
// It always returns a release closure (a no-op outside Loop Roll) so
// callers never need to know which pad presses are hold gestures.
// ————————————————————————————————————————————————————————————————

/** Loop Roll in progress per deck — transient, not store state (same reasoning as `activeTransition`): nothing here is serializable or needs to trigger a render on its own. */
const loopRollByDeck: Partial<Record<DeckId, { entrySec: number; startedAtSec: number }>> = {}

/** Release an in-progress Loop Roll on this deck, if any — the track "catches up" to where it would be had it never looped. A safe no-op when there is none, so `setPadMode` and a plain pad release can both call it unconditionally. */
function releaseLoopRoll(deckId: DeckId) {
  const roll = loopRollByDeck[deckId]
  if (!roll) return
  delete loopRollByDeck[deckId]
  const deck = engine.decks[deckId]
  const { tempo, baseRate } = useStore.getState().decks[deckId]
  const rate = deckRate(baseRate, tempo, settings.values.tempoRange)
  const elapsedSec = (engine.currentTime - roll.startedAtSec) * rate
  const target = loopRollReturnSec(roll.entrySec, elapsedSec, deck.duration)
  stopLoop(deckId)
  deck.seek(target)
  // A roll pressed over a normal loop replaced it in the engine; leaving `loopActive`
  // on would light the LOOP button with no loop behind it.
  useStore.getState().patchDeck(deckId, { positionSec: target, loopActive: false })
}

/**
 * Switch a deck's pad-grid mode. A loop left running under Loop mode is
 * stopped, with a visible notice, before leaving it — a loop that keeps
 * playing behind a grid that no longer shows it is exactly the "changed
 * without being surfaced" failure CLAUDE.md's central rule forbids. An
 * in-progress Loop Roll is released the same way a normal release would.
 */
export function setPadMode(deckId: DeckId, mode: PadMode) {
  const { decks, patchDeck, setNotice } = useStore.getState()
  const st = decks[deckId]
  // Re-selecting the mode that's already active is a no-op — in particular,
  // it must never cut a Loop Roll short. A duplicate press can genuinely
  // arrive this way (a bouncing MIDI note, a stray click on the already-
  // active tab), and `releaseLoopRoll` below would otherwise fire on every
  // one of them even though the deck never actually left Loop mode.
  if (st.padMode === mode) return
  releaseLoopRoll(deckId)
  if (st.padMode === 'loop' && mode !== 'loop' && st.loopActive) {
    stopLoop(deckId)
    patchDeck(deckId, { loopActive: false })
    setNotice({
      text: `Loop stopped on deck ${deckId} — switched away from Loop mode.`,
      tone: 'warn',
      source: 'padMode',
    })
  }
  patchDeck(deckId, { padMode: mode })
}

/** The global SHIFT layer for pad presses — held down changes what a pad does (see `pressPad`). */
export function setShiftHeld(down: boolean) {
  useStore.setState({ shiftHeld: down })
}

/** Loop mode, no SHIFT: start/stop a plain loop at this pad's beat length — same mechanics as `toggleLoop`, a fixed length per pad instead of the current stepper value. */
export function pressLoopPad(deckId: DeckId, beats: number) {
  const deck = engine.decks[deckId]
  const { patchDeck, decks } = useStore.getState()
  const st = decks[deckId]
  if (st.loopActive && st.loopBeats === beats) {
    stopLoop(deckId)
    patchDeck(deckId, { loopActive: false })
    return
  }
  const bpm = st.bpm ?? 120
  const start = quantizeIfOn(deckId, deck.position)
  startLoop(deckId, start, start + (60 / bpm) * beats)
  patchDeck(deckId, { loopActive: true, loopBeats: beats })
}

/** Loop mode, SHIFT+press: Loop Roll — loops while held, catches up to the natural position on release. Returns the release closure. */
function pressLoopRollPad(deckId: DeckId, beats: number): () => void {
  const deck = engine.decks[deckId]
  const bpm = useStore.getState().decks[deckId].bpm ?? 120
  const entrySec = quantizeIfOn(deckId, deck.position)
  loopRollByDeck[deckId] = { entrySec, startedAtSec: engine.currentTime }
  startLoop(deckId, entrySec, entrySec + (60 / bpm) * beats)
  return () => releaseLoopRoll(deckId)
}

/** Beat Jump mode: jump forward, or backward with SHIFT, by this pad's beat distance. Refuses (with a notice, not a silent no-op) when there's no tempo to jump by — same shape as `syncDeck`'s "no tempo yet" guard. */
function pressBeatJumpPad(deckId: DeckId, beats: number, backward: boolean) {
  const deck = engine.decks[deckId]
  const { decks, setNotice, patchDeck } = useStore.getState()
  const st = decks[deckId]
  if (!st.bpm) {
    setNotice({
      text: `Deck ${deckId} has no tempo yet — Beat Jump needs one.`,
      tone: 'warn',
      source: 'padMode',
    })
    return
  }
  const target = beatJumpTargetSec(deck.position, st.bpm, beats, backward ? -1 : 1, deck.duration)
  deck.seek(target)
  patchDeck(deckId, { positionSec: target })
}

/**
 * The choke-point entry for every pad press, regardless of source — the
 * UI's `onMouseDown`/`onClick` and the FLX4's physical pads via
 * `manager.ts`'s `dispatch` both call this instead of a mode-specific
 * function directly. Always returns a release closure (a no-op for every
 * mode except Loop mode's SHIFT+press) so callers never need to know in
 * advance which pad presses are hold gestures and which are plain clicks.
 */
export function pressPad(deckId: DeckId, index: number): () => void {
  const { decks, shiftHeld } = useStore.getState()
  const mode = decks[deckId].padMode
  // Sampler is the one mode not gated on this deck holding a track — it
  // reaches the global bank (`core/sampler.ts`), not this deck's own player.
  if (mode === 'sampler') return pressSamplerPad(index + (shiftHeld ? 8 : 0))
  if (!engine.decks[deckId].hasTrack) return () => {}
  const beats = LOOP_BEATS_STEPS[index] ?? 1
  switch (mode) {
    case 'hotcue':
      // SHIFT + a set pad deletes, from the FLX4 exactly as from Shift+click
      // (v0.8.24, owner's decision): the pads say "× delete" whenever SHIFT
      // is held, from either source, and a label that promises a delete the
      // controller doesn't do is the silent mismatch this version removed.
      if (shiftHeld && decks[deckId].hotCues.some((c) => c.index === index)) {
        deleteHotCue(deckId, index)
        return () => {}
      }
      pressHotCue(deckId, index)
      return () => {}
    case 'loop':
      if (shiftHeld) return pressLoopRollPad(deckId, beats)
      pressLoopPad(deckId, beats)
      return () => {}
    case 'beatJump':
      pressBeatJumpPad(deckId, beats, shiftHeld)
      return () => {}
    default:
      return () => {}
  }
}
