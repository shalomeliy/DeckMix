import { engine } from '@/platform/audio-webaudio/engine'
import { deckRate } from '@/core/constants'
import { getExcellentFollowUps } from '@/platform/mix-pairs-idb/store'
import { entriesOf, hasEntryNear } from '@/core/pair-entries'
import { SAME_BAD_WINDOW_SEC } from '@/core/bad-mixes'
import { settings } from '@/platform/settings-idb/store'
import { useStore } from '@/app/state/store'
import type { DeckId } from '@/core/types'
import { cfg, activeTransition, mixLogRun } from '@/controls/state'
import { clearKeySync, toggleKeyLock } from '@/controls/tempo-key'
import { setMasterDeck, startTempoGlide } from '@/controls/sync'
import { reportKickGap, restoreMixEq } from '@/controls/transition/eq'
import { crossfaderExtremeFor } from '@/controls/transition/start'
import { pause } from '@/controls/transport'

/**
 * For `setTempo`/`syncDeck` only: the seek-then-sync handoff (`transition/start.ts`)
 * calls both of those, but only ever on the *incoming* deck (`syncDeck`
 * internally calls `setTempo` too) — so a guard keyed on the outgoing deck
 * alone can see a manual touch there without ever seeing its own internal
 * calls and self-cancelling.
 */
export function cancelTransitionIfOutgoingDeckTouched(deckId: DeckId) {
  if (activeTransition.current && deckId === activeTransition.current.fromDeckId) cancelTransitionByHand(`deck ${deckId} was touched`)
}

/**
 * v0.8.16: a replay can wait minutes for its exit second, and any touch on
 * either deck or the crossfader cancels it (the ROADMAP rule these callers
 * apply). The red button just vanishing reads as "it didn't mix", so a
 * cancelled *wait* is named. A normal transition is cancelled within a bar
 * of the click, by the hand that is plainly doing it — no notice there, as
 * before.
 */
export function cancelTransitionByHand(what: string) {
  const waitingUntilSec = useStore.getState().activeTransition?.waitingUntilSec
  const handoffSec = useStore.getState().activeTransition?.handoffSec
  const onPhrase = useStore.getState().activeTransition?.onPhrase
  const swap = useStore.getState().activeTransition?.swap
  cancelTransition()
  if (handoffSec != null) {
    // A handoff runs for many bars after its wait, so it is named whether it was still waiting or already mixing.
    useStore.getState().setNotice({ text: `${swap ? 'החלפת השירה' : 'מסירת השירה'} בוטלה — ${what === 'the crossfader was moved' ? 'הזזת את הקרוספיידר' : what.replace(/^deck (\w) was touched$/, 'נגעת בדק $1')}.`, tone: 'info', source: 'sync' })
  } else if (waitingUntilSec != null && onPhrase) {
    useStore.getState().setNotice({ text: `המעבר בוטל — ${what === 'the crossfader was moved' ? 'הזזת את הקרוספיידר' : what.replace(/^deck (\w) was touched$/, 'נגעת בדק $1')} בזמן שחיכה לתחילת הקטע ב-${formatMinSec(waitingUntilSec)}.`, tone: 'info', source: 'sync' })
  } else if (waitingUntilSec != null) {
    useStore.getState().setNotice({
      text: `Excellent-match mix cancelled — ${what} while it was waiting for ${formatMinSec(waitingUntilSec)}.`,
      tone: 'info',
      source: 'mixRating',
    })
  }
}

/**
 * For every other manual action the transition itself never performs on *either*
 * transition deck through these same wrapper functions (`startAutoTransition`
 * drives the incoming deck through the raw engine object directly —
 * `toEngine.seek`/`toEngine.play`, never `ctl.play`/`ctl.togglePlay`) — so
 * both sides can be guarded with no self-cancel risk. ROADMAP.md: "any
 * change to the playing deck before the transition completes — the track
 * stops, or the user touches SYNC/pitch by hand — cancels automatically";
 * this applies it to the *incoming* deck too, since pausing/re-cueing/
 * scratching/bending the deck that's mid-join is just as much "taking the
 * mix back by hand" as doing it to the deck that was already playing.
 */
export function cancelTransitionIfEitherDeckTouched(deckId: DeckId) {
  if (
    activeTransition.current &&
    (deckId === activeTransition.current.fromDeckId || deckId === activeTransition.current.toDeckId)
  ) {
    cancelTransitionByHand(`deck ${deckId} was touched`)
  }
}

/** `3:05` — the same m:ss the deck header shows, so a notice names a second the owner can find on screen. */
/**
 * The countdown on the cancel button (v0.9.33, the owner, 07/10): how long until the incoming deck comes in (`'join'`, while the mix is
 * waiting for A to reach its line) or until the mix is over (`'end'`), in wall seconds — A's seconds divided by its playback rate, since a
 * deck playing at +6% gets there sooner. `null` when there is nothing honest to count to: a plain transition waiting for its next bar line
 * (under one bar) or a transition no longer running.
 */
export function transitionCountdown(): { to: 'join' | 'end'; sec: number } | null {
  const t = useStore.getState().activeTransition
  if (!t) return null
  const from = useStore.getState().decks[t.fromDeckId]
  const rate = deckRate(from.baseRate, from.tempo, settings.values.tempoRange) || 1
  const pos = engine.decks[t.fromDeckId].position
  if (t.waitingForBar) return t.waitingUntilSec != null ? { to: 'join', sec: Math.max(0, (t.waitingUntilSec - pos) / rate) } : null
  if (t.endSec != null) return { to: 'end', sec: Math.max(0, (t.endSec - pos) / rate) }
  if (t.endAtClock != null) return { to: 'end', sec: Math.max(0, t.endAtClock - engine.currentTime) }
  return null
}

export function formatMinSec(sec: number): string {
  const whole = Math.max(0, Math.floor(sec))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

/**
 * Crossfade reached 100% (ROADMAP.md): the incoming deck becomes
 * master-sync automatically, and the cancel button disappearing (via
 * `activeTransition` clearing) is the only signal the transition ended.
 *
 * v0.5.4: also raises the rating prompt (`App.tsx`'s `TransitionRatingPrompt`)
 * for the exit point this transition actually used, when the outgoing track
 * carries a `contentHash` to key a rating against (`exitPointSec` is always a
 * number since 23/09 — see its computation in `startAutoTransition`). A
 * cancelled transition (`cancelTransition` below) never reaches here, so
 * backing out of a mix never triggers a rating for one that didn't happen.
 *
 * 23/09 (Shalom, running app): the outgoing deck used to keep "playing"
 * silently at the crossfader's extreme — audibly gone, but still marked
 * playing, so nothing on screen said which deck was actually live. `pause`
 * is the same function PAUSE calls by hand; called after the transition's
 * own guards (`activeTransition`/`blockStopOfOutgoingDeck`) are already
 * cleared above, so it runs as a plain pause, not a cancel.
 */
export function finishTransition() {
  const t = activeTransition.current
  if (!t) return
  activeTransition.current = null
  t.unsubscribe()
  // A is paused below; its knobs go back to where he had them, so the next song on that deck does not start with its bass killed. B's are
  // there already (the swaps end before the fade does); restored too, so a frame skipped at the very end cannot leave one short.
  restoreMixEq(t)
  useStore.setState({ activeTransition: null })
  setMasterDeck(t.toDeckId)
  pause(t.fromDeckId)
  if (cfg.current.autoSyncGlide) startTempoGlide(t.toDeckId)
  reportKickGap(t)

  const fromTrack = useStore.getState().decks[t.fromDeckId].track
  if (fromTrack) {
    const toTrack = useStore.getState().decks[t.toDeckId].track
    useStore.setState({
      pendingMixRating: {
        fromDeckId: t.fromDeckId,
        contentHash: fromTrack.contentHash,
        trackName: fromTrack.name,
        exitPointSec: t.exitPointSec,
        toContentHash: toTrack?.contentHash,
        toTrackId: toTrack?.id,
        entrySec: t.entrySec,
        // `join` always runs before the fade that reaches here, so this is set;
        // the fallback only keeps the type honest.
        joinedFromSec: t.joinedFromSec ?? t.exitPointSec,
        ...(t.replay ? { mix: t.replay } : {}),
      },
    })
    // v0.12.15 (owner, 21/10): a point already saved as Excellent is not asked about again. The lookup is async, so the prompt opens
    // normally and switches when it lands — only if it is still this same prompt.
    const pending = useStore.getState().pendingMixRating
    if (pending?.contentHash && pending.toContentHash) {
      const { contentHash: from, toContentHash: to, entrySec } = pending
      void getExcellentFollowUps(from).then((f) => {
        const pair = f.find((p) => p.toHash === to)
        const cur = useStore.getState().pendingMixRating
        if (pair && cur === pending && hasEntryNear(entriesOf(pair), entrySec, SAME_BAD_WINDOW_SEC)) {
          useStore.setState({ pendingMixRating: { ...pending, alreadyExcellent: true } })
        }
      })
    }
  }
}

/**
 * The cancel button (Mixer.tsx): fixed, prominent, no confirmation dialog.
 * Both decks return to exactly their pre-transition state — the outgoing
 * deck's playback was never touched by this code, so only the EQ knobs the
 * mix turned (v0.9.18: on both decks), the crossfader (back to fully on
 * it) and the incoming deck (paused, seeked back) need restoring —
 * and no further automatic correction fires afterward: clearing
 * `syncActive` here is what keeps `runSyncCorrection`'s loop from touching
 * the incoming deck again once it is silent and paused.
 */
export function cancelTransition() {
  const t = activeTransition.current
  if (!t) return
  if (mixLogRun.current) mixLogRun.current.cancelled = true
  activeTransition.current = null
  t.unsubscribe()
  t.kick?.meter.stop()
  restoreMixEq(t)
  useStore.setState({ activeTransition: null })

  const toEngine = engine.decks[t.toDeckId]
  toEngine.pause()
  if (t.autoKey) {
    clearKeySync(t.toDeckId)
    if (!t.autoKey.lockWasOn) void toggleKeyLock(t.toDeckId)
  }
  toEngine.seek(t.toPreState.positionSec)
  useStore.getState().patchDeck(t.toDeckId, {
    playing: t.toPreState.playing,
    positionSec: t.toPreState.positionSec,
    syncActive: false,
  })

  const x = crossfaderExtremeFor(t.fromDeckId)
  engine.setCrossfader(x)
  useStore.getState().patchMixer({ crossfader: x })
}
