import { songEndSec } from '@/core/audible-end'
import { engine } from '@/platform/audio-webaudio/engine'
import { KickMeter } from '@/platform/audio-webaudio/kick-meter'
import { centreBpm, deckRate, syncMultiplier, TRANSITION_CROSSFADE_SEC } from '@/core/constants'
import { barLineCrossed, BEATS_PER_BAR } from '@/core/beatgrid'
import { exitWaitStatus, phaseAlignedEntrySec } from '@/core/transition'
import {
  catchUpFactor,
  kickLockStep,
  KICK_LOCK_MAX_BARS,
  KICK_LOCK_SEC,
  KICK_LOCK_SETTLE_SEC,
  KICK_LOCK_KEEP_START_SEC,
  KICK_LOCK_NUDGE_SEC,
  KICK_LOCK_PLAIN_SHIFT_BARS,
} from '@/core/kick-lock'
import { AUTO_MIX_CROSSFADER_CURVE, eqMixFrame, incomingUnderA, plainEqMixPlan, type EqMixPlan } from '@/core/eq-mix'
import { energyProfileOf, joinWithoutCut, riseCutByQuietEntry } from '@/core/rise-guard'
import {
  HANDOFF_NEEDS_STRAIGHT_SYNC,
  MIN_BARS_AFTER_MIX,
  enoughSongAfterMix,
  firstVoiceInSec,
  handoffSide,
  nextPhraseStartSec,
  planHandoff,
  plainMixEndInB,
  type BVoiceStart,
  type HandoffPlan,
  type HandoffSide,
} from '@/core/vocal-handoff'
import {
  SWAP_CROSSFADER_CURVE,
  planVocalSwap,
  swapIncoming,
  vocalSwapFrame,
  type SwapEntry,
  type VocalSwapPlan,
} from '@/core/vocal-swap-mix'
import { findTransitionCandidates, resolveExitPointSec } from '@/core/structure'
import { barLineAtOrBeforeSec } from '@/core/sound/vocal-manual'
import { clock } from '@/platform/clock-audio'
import { settings } from '@/platform/settings-idb/store'
import { pressFlash } from '@/app/state/flash'
import { useStore } from '@/app/state/store'
import type { BeatGrid, DeckId, MixReplay, Track } from '@/core/types'
import { cfg, activeTransition } from '@/controls/state'
import { autoKeySync } from '@/controls/tempo-key'
import { syncDeck, syncPhaseDeltaSec } from '@/controls/sync'
import type { ActiveTransition } from '@/controls/transition/types'
import { applyMixEq, channelEq, KICK_METER_SETTLE_SEC } from '@/controls/transition/eq'
import { cancelTransition, finishTransition, formatMinSec } from '@/controls/transition/finish'
import { loadTrackToDeck } from '@/controls/load'

/**
 * v0.8.14: a click on the "Excellent matches" strip (`Library.tsx`) — unlike
 * `loadSuggestionToDeck` (`controls/load.ts`), this doesn't just load the track, it replays
 * the whole mix that was rated excellent last time: load, seek to the entry
 * point that worked, then `startAutoTransition` immediately. Composes three
 * already-existing pieces rather than new async infrastructure:
 * `loadSuggestionToDeck`'s free-deck check, `loadTrackToDeck`'s own in-line
 * await of analysis (so its promise resolving already means "beatGrid is
 * ready or failed"), and `startAutoTransition` unchanged.
 *
 * Shalom's explicit call (22/09): starts on click (since 23/09, on the
 * outgoing deck's next yellow line — `startAutoTransition`), no waiting for
 * the live outgoing deck to reach the exit point it used last time — only the
 * *entry* point is replayed, the exit point is still `startAutoTransition`'s
 * own live "next candidate ahead" heuristic, same as a manual transition.
 *
 * `fromHashAtClick` guards the one gap `startAutoTransition`'s own
 * preconditions don't cover: loading + analyzing the incoming track can take
 * a second or two, and nothing else here checks *which* track is still on
 * the outgoing deck by the time that finishes. Without this check, swapping
 * the outgoing deck's track mid-load would still fire the transition, using
 * an entry point calibrated for a pairing that's no longer playing.
 * `phaseAlignedEntrySec` (inside `startAutoTransition`) would keep that
 * technically safe — no bad seek — but the *pairing* itself would be wrong,
 * and Shalom chose to refuse and say so rather than proceed regardless.
 */
export async function startExcellentPairTransition(
  fromDeckId: DeckId,
  fromHashAtClick: string,
  toTrack: Track,
  toHash: string,
  entrySec: number,
  exitSec: number | undefined,
) {
  const target: DeckId = fromDeckId === 'A' ? 'B' : 'A'
  const { decks, setNotice } = useStore.getState()
  // v0.8.16: past the remembered second, Shalom chose "do nothing" — checked
  // before loading too, so a refused mix doesn't leave a track sitting on
  // the other deck. `startAutoTransition` checks again after the load.
  const fromGrid = decks[fromDeckId].beatGrid
  if (
    exitSec != null &&
    fromGrid &&
    exitWaitStatus(engine.decks[fromDeckId].position, exitSec, barSecOf(fromGrid)) === 'passed'
  ) {
    setNotice({ text: passedExitText(fromDeckId, exitSec), tone: 'warn', source: 'mixRating' })
    return
  }
  // v0.9.26: checked before the load too, so a pair that can only be refused does not leave its track on the other deck. Leniently: the
  // library's BPM is the tag's (or the owner's), which can be half the grid's — read as is, it would double the bars and refuse a pair the
  // deck accepts. So double it (and 240 with none): this one refuses only what no reading saves. The real rule is the check after the load.
  // (The file's length, not the song's end: the end is measured at load. The check after the load below uses it and is the real one.)
  if (refuseTooLateEntry(target, entrySec, toTrack.durationSec ?? 0, { bpm: toTrack.bpm ? toTrack.bpm * 2 : 240 }, 'mixRating')) return
  // v0.8.17 (Shalom): a loaded but idle track on the other deck is replaced —
  // it's a less-fitting pick, and the strip exists to swap in the better one.
  // A *playing* track is still refused: replacing it cuts live music.
  if (decks[target].playing) {
    setNotice({
      text: `Deck ${target} is playing — an excellent-match mix can't replace a track that's live. Pause it or let it finish first.`,
      tone: 'warn',
      source: 'mixRating',
    })
    return
  }
  if (decks[target].loading) {
    setNotice({
      text: `Deck ${target} is still loading a track — try again in a moment.`,
      tone: 'warn',
      source: 'mixRating',
    })
    return
  }
  // Already on the target deck (paused): reloading it would only re-decode
  // the same file and drop its cues-in-progress for nothing.
  const alreadyThere = !!toTrack.contentHash && decks[target].track?.contentHash === toTrack.contentHash
  if (!alreadyThere) await loadTrackToDeck(target, toTrack)
  // The strip can match a not-yet-identified track by its path (v0.8.17), so
  // the identity is only certain now that the load hashed it.
  const loadedHash = useStore.getState().decks[target].track?.contentHash
  if (loadedHash !== toHash) {
    useStore.getState().setNotice({
      text: loadedHash
        ? `${toTrack.title ?? toTrack.name} is not the same file that was rated Excellent (it changed or was replaced) — mix not started.`
        : `${toTrack.title ?? toTrack.name} couldn't be identified after loading — mix not started.`,
      tone: 'warn',
      source: 'mixRating',
    })
    return
  }
  if (useStore.getState().decks[fromDeckId].track?.contentHash !== fromHashAtClick) {
    useStore.getState().setNotice({
      text: `Deck ${fromDeckId} is playing a different track now — mix not started.`,
      tone: 'warn',
      source: 'mixRating',
    })
    return
  }
  const loaded = useStore.getState().decks[target]
  if (refuseTooLateEntry(target, entrySec, songEndSec(loaded.audibleEndSec, loaded.durationSec), loaded.beatGrid, 'mixRating')) return
  // A pair rated before v0.8.16 never saved where the outgoing deck was —
  // mixing on the next bar is the old behaviour, named rather than silent.
  const oldPairNote =
    exitSec == null
      ? 'This pair was saved before exit points were remembered — mixing on the next bar. Rate it Excellent again to save where it mixed.'
      : null
  // v0.12.13 (owner, 19/10): an excellent pair mixes where it was saved, singing or not — v0.9.63's move off A's voice is gone with its rule.
  startAutoTransition(fromDeckId, target, entrySec, exitSec ?? null, oldPairNote)
}

/**
 * Seek-then-sync (ROADMAP.md v0.4.6): the incoming deck is aligned and
 * started while the crossfader still sits fully on the outgoing deck (so the
 * join is inaudible; the vocal swap's B is the exception — it starts on its
 * voice line and is heard from that moment), then handed to the existing `syncDeck`/`ensureSyncLoop`
 * for continuous correction exactly like a manually-pressed SYNC would be.
 * From there a `clock`-driven loop (the same shared rAF source
 * `ensureSyncLoop` itself subscribes to) drives the EQ and the crossfader
 * through `core/eq-mix.ts`'s `eqMixFrame` (v0.9.18 — a plain transition on
 * `plainEqMixPlan` over `TRANSITION_CROSSFADE_SEC`, a handoff on its plan),
 * via `engine.setCrossfader`. Since v0.9.33 every automatic mix runs on
 * `full-middle` (`core/fx.ts`; `AUTO_MIX_CROSSFADER_CURVE`, and the vocal
 * swap's `SWAP_CROSSFADER_CURVE`): both decks at full level in the middle,
 * because each is EQ'd down to the part of a song the other lacks. On the
 * hand crossfader's equal-power curve the mix sat about 2–3 dB under the
 * two songs for half its length — the drop the owner heard (07/10).
 *
 * Refuses (with a notice, never a silent no-op) rather than start a
 * transition it cannot phase-align or that would land on a deck that is not
 * cleanly available — a deck already mid-load, or already playing.
 */
/** `engine.setCrossfader`'s domain is -1 (A only) .. +1 (B only) — the extreme fully on `fromDeckId`. */
export function crossfaderExtremeFor(fromDeckId: DeckId): number {
  return fromDeckId === 'A' ? -1 : 1
}

/**
 * `waitUntilSec` (v0.8.16): an excellent-pair replay — hold the join until the
 * outgoing deck reaches the second it mixed out at last time
 * (`exitWaitStatus`), then take the first bar line there. Shalom's calls
 * (23/09): before that second, load and wait; past it, don't mix at all and
 * say so. Omitted, the join takes the next bar line, as before.
 */
export function startAutoTransition(
  fromDeckId: DeckId,
  toDeckId: DeckId,
  entrySec: number,
  waitUntilSec: number | null = null,
  /**
   * A caller's own note about this start (v0.8.16: "old pair, no exit
   * second"). `notice` has one slot, so it is folded into this function's own
   * unconfirmed-grid warning instead of being set before the call and
   * overwritten by it. Dropped only by a refusal, which matters more.
   */
  leadNote: string | null = null,
  /**
   * v0.9.15, Mix Assist by sound: a vocal handoff (`core/vocal-handoff.ts`). `waitUntilSec` is then the plan's join line; instead of the fixed
   * fade from the join, the crossfader follows A's own play position — B up to the middle after the join, the bass swap on `handoffSec`, A
   * down to nothing by `fadeEndSec`. Since v0.12.13 the join is under A's last lines and B's voice comes in on `handoffSec`, the end of A's transition.
   */
  handoff: { handoffSec: number; fadeEndSec: number } | null = null,
  /** v0.9.17: `waitUntilSec` is a phrase start of A (`startAutoTransitionOnPhrase`), not a saved exit second — only the "passed" text differs. */
  waitIsPhrase = false,
  /**
   * The vocal swap (`core/vocal-swap-mix.ts`): rides on `handoff` (A's position drives it, from the join line to the end), and only the
   * knobs differ — B starts with everything but its LOW, on the `full-middle` crossfader curve, and the frames are `vocalSwapFrame`'s instead of the EQ mix's.
   */
  vocalSwap: VocalSwapPlan | null = null,
) {
  const { decks, setNotice, notice: noticeBefore } = useStore.getState()
  if (activeTransition.current) {
    setNotice({ text: 'A transition is already running — cancel it before starting another.', tone: 'warn', source: 'sync' })
    return
  }
  const from = decks[fromDeckId]
  const to = decks[toDeckId]
  if (!from.playing || !to.track || to.playing || to.loading) {
    setNotice({
      text: `Can't start that transition — deck ${fromDeckId} isn't playing, or deck ${toDeckId} isn't a loaded, paused track.`,
      tone: 'warn',
      source: 'sync',
    })
    return
  }
  if (!from.beatGrid || !to.beatGrid) {
    setNotice({
      text: `Can't phase-align this transition — deck ${!from.beatGrid ? fromDeckId : toDeckId} has no beat grid yet.`,
      tone: 'warn',
      source: 'sync',
    })
    return
  }
  // After the refusals above: the Mix panel lights only for a transition that actually starts.
  pressFlash('mix')
  // v0.4.10: an unconfirmed grid is a guess, not a refusal reason — Shalom's
  // call (05/09): "like a blinking yellow light: it's a risk, but I'm doing
  // it" rather than blocking mid-set. Named explicitly so the DJ knows which
  // side to listen to, same as every other notice this function already
  // raises.
  const unconfirmed: DeckId[] = []
  if (!from.beatGridConfirmed) unconfirmed.push(fromDeckId)
  if (!to.beatGridConfirmed) unconfirmed.push(toDeckId)
  const unconfirmedText =
    unconfirmed.length > 0
      ? `Phase-aligning against an unconfirmed beat grid on deck ${unconfirmed.join(' and ')} — the join may drift more than usual until SYNC catches it up.`
      : null

  const fromEngine = engine.decks[fromDeckId]
  const toEngine = engine.decks[toDeckId]

  /** What the owner sees this mix called in every notice: a handoff and a vocal swap share the machinery, not the name. */
  const mixName = vocalSwap ? 'החלפת השירה' : 'מסירת השירה'
  const passedText = (sec: number) =>
    handoff
      ? passedHandoffText(fromDeckId, sec, mixName)
      : waitIsPhrase
        ? `דק ${fromDeckId} עבר את ${formatMinSec(sec)}, תחילת הקטע ש-${toDeckId} חיכה לה — המעבר לא התחיל. בחר שוב בחלון של Mix Assist.`
        : passedExitText(fromDeckId, sec)
  if (waitUntilSec != null && exitWaitStatus(fromEngine.position, waitUntilSec, barSecOf(from.beatGrid)) === 'passed') {
    setNotice({ text: passedText(waitUntilSec), tone: 'warn', source: 'sync' })
    return
  }
  if (unconfirmedText) {
    setNotice({ text: leadNote ? `${leadNote} Also: ${unconfirmedText}` : unconfirmedText, tone: 'warn', source: 'sync' })
  } else if (leadNote) {
    setNotice({ text: leadNote, tone: 'info', source: 'mixRating' })
  }

  // Establish the join point explicitly rather than trust whatever the live
  // crossfader already happens to read — ROADMAP.md requires the incoming
  // deck to start while the crossfader "still sits fully" on the outgoing
  // one, and a manual nudge earlier (while only one deck was playing) could
  // otherwise leave it short of that extreme.
  const startExtreme = crossfaderExtremeFor(fromDeckId)
  engine.setCrossfader(startExtreme)
  // v0.8.16: the store follows now, not at the join — a replay can wait
  // minutes, and the on-screen fader must not sit somewhere the audio isn't.
  useStore.getState().patchMixer({ crossfader: startExtreme })

  // v0.8.14 (owner review 23/09): the join waits for the outgoing deck's next
  // yellow (bar) line instead of firing on the click — a DJ drops the new
  // track "on the one", and a join at an arbitrary beat of the bar is
  // audibly wrong even when every beat matches. Up to one bar of wait (~2s
  // at 120 BPM). The transition is already "active" during the wait, so the
  // Cancel button is there from the click and `Mixer.tsx` says it's waiting.
  // v0.5.4: the outgoing deck's own next candidate point, shown as a
  // suggested exit (`resolveExitPointSec`, `core/structure.ts` — its own doc
  // comment has the 23/09 fix: this used to be able to fall back to `null`,
  // which silently skipped the rating prompt too).
  // The file's length maps bands to seconds; the song's end (v0.9.70) only drops exits that sit in a silent tail.
  const fromEnd = songEndSec(from.audibleEndSec, from.durationSec)
  const exitCandidates = from.bands ? findTransitionCandidates(from.bands, from.durationSec, from.beatGrid).filter((c) => c.sec < fromEnd) : []
  const exitPointSec = resolveExitPointSec(exitCandidates, fromEngine.position)

  const join = (fromGrid: BeatGrid, toGrid: BeatGrid) => {
    // v0.4.10: `fromEngine.position` is read as late as possible — right next
    // to the seek it feeds — with no store write between the two. A `patchMixer`/
    // `patchDeck` call here is a synchronous Zustand notify to every listening
    // React component, at a cost that varies with whatever's on screen; with
    // `enterSec` computed *before* that write (the old order), `fromDeckId` kept
    // playing through the unpredictable delay and the join landed on a phase
    // that had already moved on. Measured on the real library (v0.4.6): 65.85ms
    // average, 280ms worst-case. The store writes below move after the seek/play
    // that actually needs the fresh position — `engine.setCrossfader` stays
    // before them, audio-graph-only, so the incoming deck is still silent when
    // it lands. The frame this runs on is a few ms past the bar line;
    // `phaseAlignedEntrySec` is bar-phase math, so the incoming deck lands
    // exactly that same fraction past its own yellow line.
    // v0.9.18: B's knobs go to their "under A" places (LOW killed, MID cut) before it makes a sound. Here, before the position is read:
    // these are store writes, and nothing may sit between that read and the seek (above). A refusal below puts them back (`cancelTransition`).
    if (activeTransition.current) {
      const own = { from: channelEq(fromDeckId), to: channelEq(toDeckId) }
      activeTransition.current.eq = { own, byHand: { from: new Set(), to: new Set() }, style: cfg.current.bassSwap }
      applyMixEq(activeTransition.current, 'to', vocalSwap ? swapIncoming(own.to) : incomingUnderA(own.to))
    }
    const joinedFromSec = fromEngine.position
    const joinedAtTime = engine.currentTime
    // The wait joins on the first yellow line crossed in a window up to a bar after `waitUntilSec` (`exitWaitStatus`). For a handoff that
    // would be a bar late against a plan whose swap and fade are fixed seconds of A — B's voice a bar before A is out, the run-in a bar
    // short. Not started instead, and said.
    if (handoff && waitUntilSec != null && joinedFromSec > waitUntilSec + barSecOf(fromGrid) / 4) {
      giveUp(`${mixName} לא התחילה — דק ${fromDeckId} עבר את ${formatMinSec(waitUntilSec)} לפני ש-${toDeckId} נכנס. בחר שוב בחלון של Mix Assist.`)
      return
    }
    const enterSec = phaseAlignedEntrySec(entrySec, toGrid, joinedFromSec, fromGrid)
    toEngine.seek(enterSec)
    toEngine.play()
    if (activeTransition.current) activeTransition.current.joinedFromSec = joinedFromSec
    useStore.getState().patchMixer({ crossfader: startExtreme })
    useStore.getState().patchDeck(toDeckId, { playing: true, positionSec: enterSec })
    // The reference this transition is built on is `fromDeckId`, regardless of
    // whatever `masterDeckId` happened to hold before — asserted explicitly so
    // `syncDeck`'s "already master" no-op branch (only reachable if `toDeckId`
    // happened to be a stale master from something it played earlier) can
    // never silently skip the handoff and leave phase drift uncorrected for
    // the rest of the fade.
    if (useStore.getState().masterDeckId !== fromDeckId) {
      useStore.setState({ masterDeckId: fromDeckId })
    }
    // `syncDeck` is a toggle: on a deck whose SYNC was already on it would switch it OFF, and B would drift against A for the whole join —
    // for a handoff, up to 16 bars of drift under bar maths that assume the two are locked.
    if (!useStore.getState().decks[toDeckId].syncActive) syncDeck(toDeckId)
    const barSecFrom = barSecOf(fromGrid)
    // A handoff runs on A's own seconds, from the join to the plan's fade end, the bass swap on the handoff. A plain transition runs on the
    // wall clock (as before v0.9.18: `TRANSITION_CROSSFADE_SEC`), so its bar is A's bar at A's current tempo.
    const barWallFrom = barSecFrom / deckRate(useStore.getState().decks[fromDeckId].baseRate, useStore.getState().decks[fromDeckId].tempo, cfg.current.tempoRange)
    if (activeTransition.current) {
      const meter = new KickMeter(fromEngine, toEngine, engine.ctx, (barWallFrom / BEATS_PER_BAR) * 1000)
      meter.start()
      activeTransition.current.kick = { meter, fromTime: joinedAtTime + KICK_METER_SETTLE_SEC }
    }
    const mixPlan: EqMixPlan = handoff
      ? { joinSec: joinedFromSec, swapSec: handoff.handoffSec, fadeEndSec: handoff.fadeEndSec }
      : plainEqMixPlan(TRANSITION_CROSSFADE_SEC, barWallFrom)

    // v0.9.18: the plain transition's clock starts on A's yellow line, not here — the seek, the store writes and `syncDeck` above take tens of
    // ms on a full UI (v0.4.6 measured up to 280), and the bass swap counts whole bars from this moment, so it would land that late.
    // More than half a bar past a line is not a late frame (the wait joins on the frame that crosses one): then no correction at all.
    const pastLineSec = joinedFromSec - barLineAtOrBeforeSec(joinedFromSec, fromGrid)
    let startedAtSec = joinedAtTime - (pastLineSec >= 0 && pastLineSec < barSecFrom / 2 ? pastLineSec * (barWallFrom / barSecFrom) : 0)
    let lastFromPos = joinedFromSec
    // v0.9.33 (the owner, 07/10): B stays at zero on the crossfader until its kicks sit on A's (`core/kick-lock.ts`) — the join's own
    // alignment is worked out before the seek reaches the audio thread, and that residue used to be heard while B was already rising.
    // The vocal swap is not held: B is meant to be heard from its voice line on, A's voice going down on the same bars (the frames would
    // jump if skipped), and B's LOW — its kick — is killed until the swap anyway.
    let rising = !!vocalSwap
    let lockedAt = joinedAtTime
    let plainShifted = false
    let lastNudgeAt = -Infinity
    const unsubscribeFade = clock.subscribe((t) => {
      // A handoff's crossfader follows A's position, so A must keep moving forward: a loop (or anything that sends A back) would hold the
      // crossfader short of the handoff while B walks into its voice — a voice over a voice, and a transition that never finishes.
      if (handoff) {
        const pos = fromEngine.position
        const looped = useStore.getState().decks[fromDeckId].loopActive
        if (looped || pos < lastFromPos - 0.25) {
          cancelTransition()
          useStore.getState().setNotice({
            text: `${mixName} בוטלה — דק ${fromDeckId} ${looped ? 'נכנס ללופ' : 'חזר אחורה'}, והמיקס תלוי בזה שהוא ממשיך קדימה.`,
            tone: 'warn',
            source: 'sync',
          })
          return
        }
        lastFromPos = pos
      }
      const tr = activeTransition.current
      if (!tr?.eq) return
      if (!rising) {
        // A plain transition first waits up to `KICK_LOCK_KEEP_START_SEC` past its own start; after that its start is a bar later, and the
        // wait runs to that line — checked every frame up to it, so a gap that opens again after a lock is nudged again, not heard.
        const holdUntil = handoff ? joinedAtTime + KICK_LOCK_MAX_BARS * barWallFrom : plainShifted ? startedAtSec : startedAtSec + KICK_LOCK_KEEP_START_SEC
        const step = kickLockStep(t - joinedAtTime, syncPhaseDeltaSec(toDeckId, toEngine.position), t - lastNudgeAt, holdUntil - joinedAtTime)
        if (step.kind === 'wait') return
        if (step.kind === 'nudge') {
          toEngine.syncNudge(step.deltaSec, KICK_LOCK_NUDGE_SEC)
          lastNudgeAt = t
          return
        }
        if (step.kind === 'timeout' && !handoff && !plainShifted) {
          plainShifted = true
          startedAtSec += KICK_LOCK_PLAIN_SHIFT_BARS * barWallFrom
          return
        }
        if (step.kind === 'locked' && plainShifted && t < startedAtSec) return
        rising = true
        lockedAt = t
        if (tr.kick) tr.kick.fromTime = t + KICK_METER_SETTLE_SEC
        const endAt = startedAtSec + TRANSITION_CROSSFADE_SEC
        useStore.setState((s) => ({
          activeTransition: s.activeTransition ? { ...s.activeTransition, aligning: false, endAtClock: handoff ? null : endAt } : null,
        }))
        // Never silently: a mix that went on without the lock says so, and why — next to whatever this transition already said (an
        // unconfirmed grid, the key sync), not over it.
        const said =
          step.kind === 'timeout'
            ? `הקיקים של דק ${toDeckId} לא התיישרו לגמרי בזמן (עדיין ${Math.round(Math.abs(step.deltaSec) * 1000)} אלפיות שנייה) — המעבר ממשיך, ו-SYNC ממשיך לתקן.`
            : step.kind === 'unmeasured'
              ? `לא הצלחתי למדוד אם הקיקים של דק ${toDeckId} יושבים על של דק ${fromDeckId} (SYNC כבוי?) — המעבר ממשיך בלי לחכות.`
              : null
        if (said) {
          const cur = useStore.getState().notice
          useStore.getState().setNotice({ text: cur && cur !== noticeBefore ? `${cur.text} · ${said}` : said, tone: 'warn', source: 'sync' })
        }
      }
      // v0.9.67d: a bass-hold swap runs for many bars before B's bass returns, with B's kick killed and never gated by the lock above (the plain
      // swap is 3 bars). B's phase is checked every frame until the swap and a gap is nudged out while B's LOW is still down, so the bass that
      // comes in sits on A's — the same lock the other mixes wait for, done here while B plays its voice.
      if (vocalSwap?.bassHold && fromEngine.position < vocalSwap.swapSec && t - joinedAtTime >= KICK_LOCK_SETTLE_SEC && t - lastNudgeAt >= KICK_LOCK_NUDGE_SEC) {
        const gap = syncPhaseDeltaSec(toDeckId, toEngine.position)
        if (gap != null && Math.abs(gap) >= KICK_LOCK_SEC) {
          toEngine.syncNudge(gap, KICK_LOCK_NUDGE_SEC)
          lastNudgeAt = t
        }
      }
      const frame = vocalSwap
        ? vocalSwapFrame(vocalSwap, fromEngine.position, barSecFrom, { a: tr.eq.own.from, b: tr.eq.own.to }, cfg.current.eqDb)
        : eqMixFrame(
            mixPlan,
            handoff ? fromEngine.position : t - startedAtSec,
            handoff ? barSecFrom : barWallFrom,
            { a: tr.eq.own.from, b: tr.eq.own.to },
            tr.eq.style,
            cfg.current.eqDb,
          )
      applyMixEq(tr, 'from', frame.a)
      applyMixEq(tr, 'to', frame.b)
      // A handoff kept moving on A's seconds during the wait: B catches up over a beat instead of jumping to where the plan has got to.
      const progress = handoff && !vocalSwap ? frame.progress * catchUpFactor(t - lockedAt, barWallFrom / BEATS_PER_BAR) : frame.progress
      // engine.setCrossfader's own domain is -1 (A only) .. +1 (B only); this
      // maps `progress` onto whichever half of that range moves *away* from
      // `fromDeckId`, in either direction.
      const x = fromDeckId === 'A' ? -1 + 2 * progress : 1 - 2 * progress
      engine.setCrossfader(x, vocalSwap ? SWAP_CROSSFADER_CURVE : AUTO_MIX_CROSSFADER_CURVE)
      useStore.getState().patchMixer({ crossfader: x })
      if (frame.progress >= 1) finishTransition()
    })
    if (activeTransition.current) activeTransition.current.unsubscribe = unsubscribeFade
    useStore.setState({
      activeTransition: {
        fromDeckId,
        toDeckId,
        exitPointSec,
        waitingForBar: false,
        waitingUntilSec: null,
        handoffSec: handoff?.handoffSec ?? null,
        onPhrase: waitIsPhrase,
        swap: !!vocalSwap,
        endSec: handoff?.fadeEndSec ?? null,
        endAtClock: null,
        aligning: !vocalSwap,
      },
    })
  }

  const giveUp = (text: string) => {
    cancelTransition()
    useStore.getState().setNotice({ text, tone: 'warn', source: 'sync' })
  }
  let lastPos = fromEngine.position
  let waitStartedAt = engine.currentTime
  let loopNoticeShown = false
  const unsubscribeWait = clock.subscribe((t) => {
    // Grids read fresh every frame, not captured at the click: a grid nudge
    // or "set downbeat here" during the wait moves the yellow lines, and
    // the join must land on the lines the owner is looking at now.
    const { decks: now } = useStore.getState()
    const fromGrid = now[fromDeckId].beatGrid
    const toGrid = now[toDeckId].beatGrid
    if (!fromGrid || !toGrid) {
      giveUp(`Deck ${!fromGrid ? fromDeckId : toDeckId} lost its beat grid — transition not started.`)
      return
    }
    if (!fromEngine.playing) {
      giveUp(`Deck ${fromDeckId} stopped before its next bar line — transition not started.`)
      return
    }
    const pos = fromEngine.position
    const crossed = barLineCrossed(lastPos, pos, fromGrid)
    lastPos = pos
    if (waitUntilSec != null) {
      const status = exitWaitStatus(pos, waitUntilSec, barSecOf(fromGrid))
      if (status === 'passed') {
        giveUp(passedText(waitUntilSec))
        return
      }
      if (status === 'early') {
        // A wait of minutes is the point here, so the two-bar "never reached
        // a bar line" guard below only starts counting once the exit is due.
        waitStartedAt = t
        // A loop closing before the exit second holds the deck in 'early'
        // for as long as it runs. Not a reason to cancel — a DJ may be
        // stretching the song on purpose — but the wait must not look stuck.
        const loopEnd = fromEngine.loopEnd
        const loopHolds = loopEnd != null && now[fromDeckId].loopActive && loopEnd < waitUntilSec
        if (loopHolds && !loopNoticeShown) {
          loopNoticeShown = true
          useStore.getState().setNotice({
            text: handoff
              ? `דק ${fromDeckId} בלופ לפני ${formatMinSec(waitUntilSec)} — ${mixName} מחכה עד שהלופ ישוחרר.`
              : waitIsPhrase
                ? `דק ${fromDeckId} בלופ לפני ${formatMinSec(waitUntilSec)} — דק ${toDeckId} מחכה לתחילת הקטע עד שהלופ ישוחרר.`
                : `Deck ${fromDeckId} is looping before ${formatMinSec(waitUntilSec)} — the excellent mix waits until the loop is released.`,
            tone: 'info',
            source: 'sync',
          })
        } else if (!loopHolds) {
          loopNoticeShown = false
        }
        return
      }
    }
    if (!crossed) {
      // A loop shorter than a bar that holds no yellow line never crosses
      // one. Two bars of waiting (at the tempo the grid says) is past any
      // real wait, so it's that — say so instead of waiting forever.
      if (t - waitStartedAt > 2 * BEATS_PER_BAR * (60 / fromGrid.bpm)) {
        giveUp(`Deck ${fromDeckId} never reached a bar line (a loop without one?) — transition not started.`)
      }
      return
    }
    unsubscribeWait()
    join(fromGrid, toGrid)
  })

  activeTransition.current = {
    fromDeckId,
    toDeckId,
    toPreState: { positionSec: to.positionSec, playing: to.playing },
    unsubscribe: unsubscribeWait,
    exitPointSec,
    entrySec,
    joinedFromSec: null,
  }
  // v0.9.22: the incoming song moves to a key that fits A while it is still silent. If the key lock's first load outlasts the wait for the
  // bar line, B is already in and fading up — then nothing is switched, and the notice says so (`autoKeySync`).
  void autoKeySync(activeTransition.current, noticeBefore)
  useStore.setState({
    activeTransition: { fromDeckId, toDeckId, exitPointSec, waitingForBar: true, waitingUntilSec: waitUntilSec, handoffSec: handoff?.handoffSec ?? null, onPhrase: waitIsPhrase, swap: !!vocalSwap, endSec: handoff?.fadeEndSec ?? null, endAtClock: null },
  })
}

/**
 * Mix Assist by sound (v0.9.15): one click on a handoff row. B waits paused until the plan's join line on A — since v0.12.13 a few bars
 * before A's last line ends — enters in its own stretch with no voice, sings where A's transition ends, and A goes down after. Everything else —
 * refusals, the bar alignment, cancel, the rating — is `startAutoTransition`'s, unchanged.
 */
export function startVocalHandoff(fromDeckId: DeckId, toDeckId: DeckId, plan: HandoffPlan) {
  startAutoTransition(fromDeckId, toDeckId, plan.entrySec, plan.joinSec, null, { handoffSec: plan.handoffSec, fadeEndSec: plan.fadeEndSec })
}

/**
 * A vocal-swap row of the Mix Assist panel was clicked (`core/vocal-swap-mix.ts`). Planned again from the live position, as the handoff is.
 * B waits paused until A's voice-end line, starts there on its own voice line (heard at once), and the knobs and the crossfader do the rest.
 */
export function startVocalSwapAt(fromDeckId: DeckId, toDeckId: DeckId, entry: SwapEntry) {
  if (handoffSyncMultiplier(fromDeckId, toDeckId) !== 1) {
    useStore.getState().setNotice({ text: 'החלפת שירה: הדקים יסונכרנו בחצי או בכפול קצב — המיקס מחושב רק לקצב ישר', tone: 'warn', source: 'sync' })
    return
  }
  const a = deckHandoffSide(fromDeckId)
  const b = deckHandoffSide(toDeckId)
  const plan = 'missing' in a || 'missing' in b ? null : planVocalSwap(a, engine.decks[fromDeckId].position, b, entry)
  if (!plan) {
    useStore.getState().setNotice({ text: 'החלפת השירה כבר לא אפשרית מהמקום הזה — בחר שורה אחרת בחלון של Mix Assist.', tone: 'warn', source: 'sync' })
    return
  }
  const before = activeTransition.current
  startAutoTransition(fromDeckId, toDeckId, plan.entrySec, plan.joinSec, null, { handoffSec: plan.voiceSec, fadeEndSec: plan.endSec }, false, plan)
  markReplay(before, { type: 'swap', voiceSec: entry.voiceSec })
}

/**
 * The transition this row just started is tagged with its mix, for an Excellent pad. Only a NEW one: a refused start ("already running")
 * leaves the old transition in place, and tagging that would give a plain mix's pad a handoff he never heard.
 */
function markReplay(before: ActiveTransition | null, replay: MixReplay) {
  if (activeTransition.current && activeTransition.current !== before) activeTransition.current.replay = replay
}

/**
 * How SYNC will read the incoming deck against the playing one — straight (1), half- or double-time — computed exactly as `syncDeck` does,
 * from the playing deck's playing BPM. A handoff is planned only for 1 (`core/vocal-handoff.ts`), and the plain transition's vocal line
 * uses it to run B's seconds at the right speed.
 */
export function handoffSyncMultiplier(fromDeckId: DeckId, toDeckId: DeckId): 0.5 | 1 | 2 {
  const { decks } = useStore.getState()
  const from = decks[fromDeckId]
  const to = decks[toDeckId]
  if (!from.bpm || !to.bpm) return 1
  return syncMultiplier(from.bpm * deckRate(from.baseRate, from.tempo, settings.values.tempoRange), centreBpm(to.bpm, to.baseRate), settings.values.tempoRange)
}

/** One deck's voice + grid for a handoff, read from the store the way the deck's vocal strip reads it. */
export function deckHandoffSide(deckId: DeckId): HandoffSide | { missing: string } {
  const s = useStore.getState()
  const deck = s.decks[deckId]
  if (!deck.track) return { missing: 'אין שיר בדק' }
  const vocal = s.library.tracks.find((t) => t.id === deck.track?.id)?.vocal
  const tag = deck.track.contentHash ? s.vocalManual[deck.track.contentHash] : undefined
  // The song's own end, not the file's: a long silent tail is not room for a mix (v0.9.70).
  const side = handoffSide(vocal, tag, deck.beatGrid, songEndSec(deck.audibleEndSec, deck.durationSec))
  return 'missing' in side ? side : { ...side, bands: deck.bands }
}

/**
 * The panel's handoff row was clicked. The panel planned on a position floored to the second; the plan that runs is made again here from the
 * live position, so a join line the panel thought was still ahead is never already behind the playhead.
 */
export function startVocalHandoffAt(fromDeckId: DeckId, toDeckId: DeckId, voice: BVoiceStart) {
  if (handoffSyncMultiplier(fromDeckId, toDeckId) !== 1) {
    useStore.getState().setNotice({ text: HANDOFF_NEEDS_STRAIGHT_SYNC, tone: 'warn', source: 'sync' })
    return
  }
  const a = deckHandoffSide(fromDeckId)
  const b = deckHandoffSide(toDeckId)
  const plan = 'missing' in a || 'missing' in b ? null : planHandoff(a, engine.decks[fromDeckId].position, b, voice)
  if (!plan) {
    useStore.getState().setNotice({ text: 'מסירת השירה כבר לא אפשרית מהמקום הזה — בחר שורה אחרת בחלון של Mix Assist.', tone: 'warn', source: 'sync' })
    return
  }
  const before = activeTransition.current
  startVocalHandoff(fromDeckId, toDeckId, plan)
  markReplay(before, { type: 'handoff', voiceSec: voice.voiceSec })
}

/**
 * v0.9.17: an energy point of the Mix Assist panel was clicked. Until now it joined on A's next yellow line (v0.8.14) — the owner (05/10):
 * "you mixed right away instead of waiting for the right moment … you are supposed to know when to come in by where the verses start". It
 * now waits for the next phrase start of A (`nextPhraseStartSec`): counted from where A's voice starts and stops, or, with no voice to count
 * from, from the grid's first yellow line — and the notice says which, so a count he cannot check is never passed off as his verses.
 * The join is `deckPhraseJoin`'s, and the notice says why there.
 */
export function startAutoTransitionOnPhrase(fromDeckId: DeckId, toDeckId: DeckId, entrySec: number) {
  const phrase = deckPhraseJoin(fromDeckId, engine.decks[fromDeckId].position, { toDeckId, sec: entrySec })
  if (!phrase) {
    startAutoTransition(fromDeckId, toDeckId, entrySec) // no grid: refuses, and says why
    return
  }
  // Singing under the mix is allowed since v0.12.13, but still said — never a silent pick.
  const over = phrase.aVoiceSec != null ? ` דק ${fromDeckId} שר ב-${formatMinSec(phrase.aVoiceSec)}, אז המעבר ירוץ על השירה שלו.` : ''
  const rise = phrase.rise === 'unchecked' ? ` לא בדקתי אם הכניסה קוטעת עלייה של דק ${fromDeckId}: אין עדיין ניתוח עוצמה לשני השירים, או שזו תחילת הקטע האחרונה.` : phrase.rise === 'moved' ? ` הזזתי את הכניסה כדי לא לקטוע עלייה של דק ${fromDeckId} עם התחלה שקטה של דק ${toDeckId} (לפי עוצמה, לא לפי מה שמנגן).` : phrase.rise === 'stuck' ? ` שים לב: דק ${fromDeckId} עולה אחרי הכניסה ודק ${toDeckId} מתחיל שקט, ולא מצאתי נקודה טובה יותר — כדאי לבחור נקודת כניסה אחרת (לפי עוצמה, לא לפי מה שמנגן).` : ''
  startAutoTransition(fromDeckId, toDeckId, entrySec, phrase.sec, `דק ${toDeckId} ייכנס כשדק ${fromDeckId} יגיע ל-${formatMinSec(phrase.sec)} — ${phrase.why}.${over}${rise}`, null, true)
}

/**
 * Where an energy point or a Mix-in pad joins, from `positionSec` of the outgoing deck, and why there — in the owner's words. One function
 * for the panel's line and the click, so the two can only differ by the second the panel's position is floored to. Null without a grid.
 *
 * v0.12.13, the owner (19/10): waiting for A to stop singing is only for joining a voice to a voice (the vocal handoff). From v0.9.63 to
 * here this waited for a stretch where A was quiet for the whole mix, so a click could wait past the moment he heard as the way in (his
 * screenshot: a drum break at 3:09–3:11, the mix at 3:15). Back to A's next phrase start (v0.9.17); `aVoiceSec` still names where A sings
 * in the mix, as a fact.
 * With no voice reading for A, the phrase count from the grid, and the words say A's singing is unknown there.
 */
export function deckPhraseJoin(
  deckId: DeckId,
  positionSec: number,
  entry?: { toDeckId: DeckId; sec: number },
): { sec: number; why: string; aVoiceSec: number | null; rise: 'ok' | 'moved' | 'stuck' | 'unchecked' } | null {
  const deck = useStore.getState().decks[deckId]
  if (!deck.beatGrid) return null
  const side = deckHandoffSide(deckId)
  const grid = deck.beatGrid
  const timeline = 'missing' in side ? null : side.timeline
  const end = songEndSec(deck.audibleEndSec, deck.durationSec)
  let phrase = nextPhraseStartSec(grid, timeline, end, positionSec)
  // v0.12.16 (the owner, 21/10): never join in the middle of a rise of A with a quiet start of B (`core/rise-guard.ts`). With no energy reading
  // of either song nothing is checked, and `rise` stays 'none' — the panel and the notice only claim what was measured.
  let rise: 'ok' | 'moved' | 'stuck' | 'unchecked' = 'ok'
  const to = entry ? useStore.getState().decks[entry.toDeckId] : null
  if (entry && to) {
    // Not run means said so (`unchecked`), never a silent "fine": a song still being analysed has no contour, and a join on A's last bars has no later one to move to.
    if (!deck.bands || !to.bands || phrase.by === 'end') rise = 'unchecked'
    else {
      const a = energyProfileOf(deck.bands, deck.durationSec)
      const b = energyProfileOf(to.bands, to.durationSec)
      const mixSec = plainMixNeedSec(deckId, grid)
      const r = joinWithoutCut(
        phrase.sec,
        (after) => {
          const n = nextPhraseStartSec(grid, timeline, end, after)
          return n.by === 'end' ? null : n.sec
        },
        (join) => riseCutByQuietEntry(a, join, b, entry.sec, mixSec),
      )
      if (r.moved) {
        // `by` follows the second that was chosen, not the first one tried: the reason shown must be true for the join shown.
        phrase = nextPhraseStartSec(grid, timeline, end, r.sec - barSecOf(grid) * 0.5)
        rise = 'moved'
      } else if (r.stuck) rise = 'stuck'
    }
  }
  const aVoiceSec = 'missing' in side ? null : firstVoiceInSec(side, phrase.sec, phrase.sec + plainMixNeedSec(deckId, deck.beatGrid))
  const why =
    phrase.by === 'voice'
      ? 'תחילת קטע'
      : phrase.by === 'grid'
      ? `תחילת קטע, לפי ספירת 8 תיבות מתחילת השיר (${'missing' in side ? `${side.missing} — לא ידוע אם הוא שר שם` : 'אין בו שירה'})`
      : 'אין עוד תחילת קטע לפני סוף השיר, אז בתיבה הבאה'
  return { sec: phrase.sec, why, aVoiceSec, rise }
}

/**
 * How much of A a plain mix covers, in A's own seconds: the fade is wall-clock (`TRANSITION_CROSSFADE_SEC`) and A runs at its rate, plus half
 * a bar, since the real entry can move that much to land on a yellow line, plus the bar(s) the v0.9.33 kick lock may push the start back —
 * without them a quiet stretch that just fits would end with A singing over the tail of the fade.
 */
function plainMixNeedSec(deckId: DeckId, grid: BeatGrid): number {
  const deck = useStore.getState().decks[deckId]
  return TRANSITION_CROSSFADE_SEC * deckRate(deck.baseRate, deck.tempo, cfg.current.tempoRange) + barSecOf(grid) * (0.5 + KICK_LOCK_PLAIN_SHIFT_BARS)
}

/** One bar in track seconds — the unit `exitWaitStatus` measures its window in. */
export function barSecOf(grid: BeatGrid): number {
  return BEATS_PER_BAR * (60 / grid.bpm)
}

/**
 * v0.9.26: the 24 bars of v0.9.23 for a mix that starts from a second saved earlier — a "Mix in" pad and an excellent pair. Until then only
 * the panel's own rows were held to it, so a pad saved before v0.9.23 (or a pair rated on a mix that ended near B's end) could still start a
 * mix B could not finish: the owner's 05/10 screenshot, by another door. Refused and said, never started short. True when refused.
 * `durationSec` 0 (not known yet) passes. Only the pair's check before its load can see that, and it checks again after; a pad cannot,
 * since a deck's saved cues are put on it only after the track is decoded.
 */
export function refuseTooLateEntry(toDeckId: DeckId, entrySec: number, durationSec: number, grid: Pick<BeatGrid, 'bpm'> | null, source: 'sync' | 'mixRating'): boolean {
  if (!(durationSec > 0) || enoughSongAfterMix(durationSec, grid, plainMixEndInB(entrySec, grid, TRANSITION_CROSSFADE_SEC))) return false
  useStore.getState().setNotice({
    text: `המעבר לא התחיל — אם דק ${toDeckId} ייכנס מ-${formatMinSec(entrySec)}, השיר שלו ייגמר פחות מ-${MIN_BARS_AFTER_MIX} תיבות אחרי שהמיקס מסתיים.`,
    tone: 'warn',
    source,
  })
  return true
}

function passedHandoffText(fromDeckId: DeckId, joinSec: number, mixName: string): string {
  return `דק ${fromDeckId} כבר עבר את ${formatMinSec(joinSec)}, שם B היה צריך להיכנס — ${mixName} לא התחילה. בחר שוב בחלון של Mix Assist.`
}

function passedExitText(fromDeckId: DeckId, exitSec: number): string {
  return `Deck ${fromDeckId} is already past ${formatMinSec(exitSec)}, where this excellent mix went last time — mix not started.`
}
