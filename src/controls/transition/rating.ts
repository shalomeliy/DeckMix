import { mixEntryVerdict } from '@/core/mix-entry-target'
import { markExcellent } from '@/platform/mix-ratings-idb/store'
import { markExcellentPair, removeExcellentNear } from '@/platform/mix-pairs-idb/store'
import { SAME_BAD_WINDOW_SEC } from '@/core/bad-mixes'
import { clearBadMixes, markBadMix } from '@/platform/mix-bad-idb/store'
import { mixEntryLabel, mixEntryNear } from '@/core/hotcues'
import { useStore, type AppState } from '@/app/state/store'
import type { DeckId } from '@/core/types'
import { mixLogRun } from '@/controls/state'
import { saveMixEntryHotCue } from '@/controls/pads'
import { formatMinSec } from '@/controls/transition/finish'
import { persistCues } from '@/controls/transport'

/**
 * The rating prompt's own three buttons (v0.5.4, `App.tsx`). Only
 * `'excellent'` is persisted (`platform/mix-ratings-idb/store.ts`'s own doc
 * comment says why 'bad'/'needs-work' aren't) — clears the prompt either way,
 * since "not now" and "rated" both mean there's nothing left to ask about
 * this transition. A missing `contentHash` (hash failed at load) degrades to
 * "can't remember this one" rather than throwing — the same "not yet
 * identified" treatment `loadTrackToDeck` already gives it everywhere else.
 * If the rated track is still loaded on the same deck, its live
 * `excellentMixPoints` is patched too, so the exit-point indicator picks up
 * the mark immediately without waiting for a reload.
 */
export function rateMixTransition(rating: 'bad' | 'needs-work' | 'excellent' | 'keep' | 'remove-excellent') {
  const { pendingMixRating, decks, patchDeck } = useStore.getState()
  if (!pendingMixRating) return
  // v0.13.0: every answer is logged, 'needs-work' included (it is saved nowhere else); flushed first so the knobs end on their true values.
  if (mixLogRun.current) {
    mixLogRun.current.logger.flush()
    mixLogRun.current.logger.event({ k: 'rate', rating })
  }
  useStore.setState({ pendingMixRating: null })
  // v0.12.15: the answers of a mix whose point is already Excellent. 'keep' changes nothing; 'remove-excellent' is the only way the rating goes.
  // 'keep' (v0.12.18): a pad saved before it knew its mix learns it now — the one way to fix an old pad without rating again.
  if (rating === 'keep') {
    if (pendingMixRating.mix) saveExcellentMixEntryPad(pendingMixRating, true)
    return
  }
  if (rating === 'remove-excellent') {
    const { contentHash: from, toContentHash: to, entrySec } = pendingMixRating
    if (!from || !to) return
    void removeExcellentNear(from, to, entrySec, SAME_BAD_WINDOW_SEC)
      .then(() => {
        useStore.setState((s) => ({ excellentPairsRev: s.excellentPairsRev + 1 }))
        useStore.getState().setNotice({ text: `דירוג Excellent של נקודת הכניסה ${formatMinSec(entrySec)} הוסר.`, tone: 'info', source: 'mixRating' })
      })
      .catch((err) => {
        console.error('removeExcellentNear failed', err)
        useStore.getState().setNotice({ text: 'הסרת ה-Excellent לא נשמרה.', tone: 'warn', source: 'mixRating' })
      })
    return
  }
  if (rating === 'bad') {
    saveBadMix(pendingMixRating)
    return
  }
  if (rating !== 'excellent') return
  saveExcellentMixEntryPad(pendingMixRating)
  if (!pendingMixRating.contentHash) return
  void markExcellent(pendingMixRating.contentHash, pendingMixRating.exitPointSec).catch((err) => {
    console.error('markExcellent failed', err)
  })
  // v0.8.14: the pair only saves when both tracks are already identified —
  // the incoming track's hash can still be missing this soon after it took
  // over (analysis may still be running), and there is no later trigger that
  // would fill it in for this specific transition, so the gap is surfaced
  // rather than silently dropped.
  if (pendingMixRating.toContentHash) {
    void markExcellentPair(
      pendingMixRating.contentHash,
      pendingMixRating.toContentHash,
      pendingMixRating.entrySec,
      pendingMixRating.joinedFromSec,
      pendingMixRating.toTrackId,
    )
      .then(({ dropped }) => {
        useStore.setState((s) => ({ excellentPairsRev: s.excellentPairsRev + 1 }))
        // the cap pushed the oldest remembered point of this pair out — said, not skipped
        if (dropped) {
          useStore.getState().setNotice({
            text: 'This pair already held 12 saved mix-in points; the oldest one was removed to make room.',
            tone: 'info',
            source: 'mixRating',
          })
        }
      })
      .catch((err) => {
        console.error('markExcellentPair failed', err)
      })
  } else {
    useStore.getState().setNotice({
      text: "Pair not saved — the other track hasn't finished analyzing yet.",
      tone: 'info',
      source: 'mixRating',
    })
  }
  const deck = decks[pendingMixRating.fromDeckId]
  if (deck.track?.contentHash === pendingMixRating.contentHash) {
    const rounded = Math.round(pendingMixRating.exitPointSec)
    if (!deck.excellentMixPoints.includes(rounded)) {
      patchDeck(pendingMixRating.fromDeckId, { excellentMixPoints: [...deck.excellentMixPoints, rounded] })
    }
  }
}

/**
 * v0.12.14, the owner (21/10): a mix rated Bad must stop coming back, and another one be offered. The pair + the incoming song's entry second
 * is remembered (`mix-bad-idb`); Mix Assist's panel then leaves those rows out and says how many (`TransitionPointsPanel`), so the other
 * rows of the same pair are the alternative. An Excellent saved at the same point is NOT removed (owner, 21/10): the panel keeps it, first and marked, whatever a later Bad says. A hash still missing
 * (analysis not done) is said, not skipped, same as the Excellent pair.
 */
function saveBadMix(r: NonNullable<AppState['pendingMixRating']>) {
  const { setNotice } = useStore.getState()
  if (!r.contentHash || !r.toContentHash) {
    setNotice({ text: 'המיקס לא נזכר כרע — אחד השירים עוד לא סיים להיות מזוהה (ניתוח).', tone: 'info', source: 'mixRating' })
    return
  }
  const { contentHash: from, toContentHash: to, entrySec } = r
  void markBadMix(from, to, entrySec)
    .then(() => {
      useStore.setState((s) => ({ badMixesRev: s.badMixesRev + 1, excellentPairsRev: s.excellentPairsRev + 1 }))
      setNotice({
        text: `המיקס סומן כרע — נקודת הכניסה ${formatMinSec(entrySec)} של השיר הנכנס לא תוצע שוב אחרי השיר הזה. השורות האחרות בחלון Mix Assist נשארו.`,
        tone: 'info',
        source: 'mixRating',
      })
    })
    .catch((err) => {
      console.error('markBadMix failed', err)
      setNotice({ text: 'הדירוג "רע" לא נשמר — המיקס עלול להופיע שוב.', tone: 'warn', source: 'mixRating' })
    })
}

/** The panel's "show again" (v0.12.14): forgets every Bad rating of this pair. */
export function restoreBadMixes(fromHash: string, toHash: string) {
  void clearBadMixes(fromHash, toHash)
    .then(() => useStore.setState((s) => ({ badMixesRev: s.badMixesRev + 1 })))
    .catch((err) => {
      console.error('clearBadMixes failed', err)
      useStore.getState().setNotice({ text: 'לא הצלחתי להחזיר את המיקסים שסומנו כרעים.', tone: 'warn', source: 'mixRating' })
    })
}

/**
 * The "Mix in" pad for an excellent-rated mix (v0.8.14) goes on the incoming
 * track — the deck that took over. Only if that exact track is still there:
 * the rating prompt can sit unanswered while the DJ loads something else,
 * and a pad lands on whatever track is loaded (`persistCues`). Anything that
 * stops the save is said, not skipped.
 */
function saveExcellentMixEntryPad(r: NonNullable<AppState['pendingMixRating']>, onlyUpdate = false) {
  const toDeckId: DeckId = r.fromDeckId === 'A' ? 'B' : 'A'
  const st = useStore.getState().decks[toDeckId]
  const verdict = mixEntryVerdict(r, st.track)
  if (verdict !== 'ok') {
    useStore.getState().setNotice({
      text:
        verdict === 'no-hash'
          ? `Mix-in pad not saved — deck ${toDeckId}'s track has no fingerprint yet, so there is nothing to save the pad under.`
          : `Mix-in pad not saved — deck ${toDeckId} no longer holds the track this mix went into.`,
      tone: 'info',
      source: 'mixRating',
    })
    return
  }
  const near = mixEntryNear(st.hotCues, r.entrySec)
  if (near) {
    // The same point rated again after a different kind of mix (a plain one included): the pad follows the latest one he rated. A 'keep'
    // only ever adds a mix (`onlyUpdate`), never clears one.
    if ((r.mix || !onlyUpdate) && (near.mix?.type !== r.mix?.type || near.mix?.voiceSec !== r.mix?.voiceSec)) {
      const { mix: _old, ...rest } = near
      useStore.getState().patchDeck(toDeckId, { hotCues: st.hotCues.map((c) => (c === near ? { ...rest, ...(r.mix ? { mix: r.mix } : {}) } : c)) })
      persistCues(toDeckId)
    }
    return
  }
  if (onlyUpdate) return
  saveMixEntryHotCue(toDeckId, r.entrySec, mixEntryLabel(r.entrySec), r.mix)
}
