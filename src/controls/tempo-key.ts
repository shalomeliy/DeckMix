import { engine } from '@/platform/audio-webaudio/engine'
import { centreBpm, deckRate } from '@/core/constants'
import { setPlayRate } from '@/platform/track-meta-idb/store'
import { settings } from '@/platform/settings-idb/store'
import { heardSemitones, KEY_SYNC_AUTO_MAX_SEMITONES, KEY_SYNC_MAX_SEMITONES, planKeySync, shiftCamelot } from '@/core/key-sync'
import { pressFlash } from '@/app/state/flash'
import { useStore, type AppState } from '@/app/state/store'
import type { DeckId } from '@/core/types'
import { activeTransition, tempoGlides } from '@/controls/state'
import { masterPlayingBpm } from '@/controls/sampler'
import { cancelTempoGlide, followGlidingMaster } from '@/controls/sync'
import type { ActiveTransition } from '@/controls/transition/types'
import { cancelTransitionIfOutgoingDeckTouched } from '@/controls/transition/finish'
import { withPlayRate } from '@/controls/load'

/**
 * v0.9.20: key lock on one deck. The first press builds the stretch (`engine.ensureKeyLock`); when that fails the button stays off and the
 * notice says why — never a lit button over unchanged sound.
 */
let keyLockLoading = false
export async function toggleKeyLock(deckId: DeckId) {
  // A second press while the first one is still loading the stretch: `on` was read before the wait, so it would have ended "on" too.
  if (keyLockLoading) return
  const on = !engine.decks[deckId].keyLock
  if (on) {
    keyLockLoading = true
    const ok = await engine.ensureKeyLock().finally(() => (keyLockLoading = false))
    if (!ok) {
      useStore.getState().setNotice({ text: `Key lock is not available: ${engine.keyLockError ?? 'unknown reason'}.`, tone: 'warn', source: 'keylock' })
      return
    }
    useStore.getState().clearNotice('keylock')
  }
  engine.decks[deckId].setKeyLock(on)
  // Key sync rides on the key lock: with the stretch out of the path the move is not heard, so a lit "Key +2" would be a lie.
  useStore.getState().patchDeck(deckId, { keyLock: on })
  if (!on) clearKeySync(deckId)
}

/**
 * v0.9.21: key sync. Moves this deck by whole semitones (`planKeySync`, ±6 at most) to the nearest key that fits the other deck as it is
 * heard right now, turning the key lock on first — the move needs the stretch. Pressed again, it puts the deck back on its own key and
 * leaves the key lock as it is. Either deck without a song or a key: nothing moves and the notice names the deck.
 */
export async function toggleKeySync(deckId: DeckId) {
  if (useStore.getState().decks[deckId].keySyncShift != null) {
    clearKeySync(deckId)
    useStore.getState().clearNotice('keylock')
    return
  }
  const said = await keySync(deckId, KEY_SYNC_MAX_SEMITONES)
  if (said) useStore.getState().setNotice({ ...said, source: 'keylock' })
}

/**
 * v0.9.22: Mix Assist keys the incoming deck itself (the owner, 05/10: "I want this to happen automatically when I press Mix Assist").
 * Two semitones at most, or what Settings says (1, or off) — past that a voice starts to sound processed, and the owner asked first whether moving a key hurts the song;
 * a bigger gap leaves the song in its own key and says so. A key sync the owner already set on that deck is his and is left alone.
 * The key lock goes on even when no move is needed: SYNC is about to put B on A's tempo, and without it that alone moves B's pitch off
 * the key it was just matched on. The result joins the transition's own notice rather than replacing it (`notice` has one slot).
 */
export async function autoKeySync(t: ActiveTransition, noticeBefore: AppState['notice']) {
  const deckId = t.toDeckId
  const max = Math.min(settings.values.mixAssistKeySync, KEY_SYNC_AUTO_MAX_SEMITONES)
  // Off in Settings: nothing moves, and nothing is said — the owner turned it off himself, the transition's own notice is unchanged.
  if (!(max > 0) || useStore.getState().decks[deckId].keySyncShift != null) return
  const lockWasOn = engine.decks[deckId].keyLock
  const said = await keySync(deckId, max, () =>
    activeTransition.current !== t
      ? 'המעבר לא רץ יותר, אז הסולם לא הותאם.'
      // The first key lock load finished after B came in: switching the stretch in now is a jump in a song already fading up.
      : engine.decks[deckId].playing
        ? 'Key lock נטען רק אחרי שהשיר נכנס, אז הסולם לא הותאם הפעם. במעבר הבא זה כבר יעבוד.'
        : null,
  )
  if (activeTransition.current === t && useStore.getState().decks[deckId].keySyncShift != null) t.autoKey = { lockWasOn }
  if (!said) return
  // Anything put up since the transition started is this transition's — its own warning, a cancel, a give-up — and gets the key result
  // added to it. What was up before is someone else's, and is replaced rather than mixed into.
  const { notice, setNotice } = useStore.getState()
  if (notice && notice !== noticeBefore) {
    setNotice({ text: `${notice.text} · ${said.text}`, tone: notice.tone === 'warn' || said.tone === 'warn' ? 'warn' : 'info', source: notice.source })
  } else setNotice({ ...said, source: 'keylock' })
}

/**
 * The move itself, for the button and for Mix Assist. The key lock goes on even at a move of 0, so the deck's own tempo — SYNC putting it
 * on the other deck's — cannot pull it off the key it was matched on. Returns what to tell the owner; null only when a notice is already up.
 */
async function keySync(deckId: DeckId, maxShift: number, stillWanted: () => string | null = () => null): Promise<{ text: string; tone: 'info' | 'warn' } | null> {
  const { decks } = useStore.getState()
  const otherId: DeckId = deckId === 'A' ? 'B' : 'A'
  const mine = decks[deckId].track
  const other = decks[otherId].track
  const empty = [!mine && deckId, !other && otherId].filter(Boolean)
  if (empty.length) {
    return { text: `Key sync צריך שיר בשני הדקים — ${empty.length === 2 ? 'שני הדקים ריקים' : `בדק ${empty[0]} אין שיר`}.`, tone: 'warn' }
  }
  const otherDeck = engine.decks[otherId]
  const otherRate = deckRate(decks[otherId].baseRate, decks[otherId].tempo, settings.values.tempoRange)
  const plan = planKeySync(mine!.camelot, other!.camelot, heardSemitones(otherRate, otherDeck.keyLock, otherDeck.keyShift))
  if (!plan) {
    // a code that is there but is not Camelot counts as no key, and is named the same way
    const missing = [!shiftCamelot(mine!.camelot ?? '', 0) && deckId, !shiftCamelot(other!.camelot ?? '', 0) && otherId].filter(Boolean)
    return { text: `Key sync לא זז: לשיר ב${missing.length === 2 ? 'שני הדקים' : `דק ${missing[0]}`} אין סולם.`, tone: 'warn' }
  }
  if (Math.abs(plan.shift) > maxShift) {
    return {
      text: `הסולמות לא מתאימים (${plan.from} מול ${plan.target}): צריך להזיז ${Math.abs(plan.shift)} חצאי טון, יותר מ-${maxShift}, אז השיר בדק ${deckId} נשאר בסולם שלו.`,
      tone: 'warn',
    }
  }
  if (!engine.decks[deckId].keyLock) {
    // Loaded here rather than through `toggleKeyLock`, whose failure notice would replace a transition's own; the reason comes back as text.
    if (!(await engine.ensureKeyLock())) {
      return { text: `Key sync לא זז: Key lock לא זמין (${engine.keyLockError ?? 'סיבה לא ידועה'}).`, tone: 'warn' }
    }
  }
  // Checked after the only wait and before anything is switched: the key lock goes into the path only for a move that is still wanted.
  const unwanted = stillWanted()
  if (unwanted) return { text: unwanted, tone: 'warn' }
  if (!engine.decks[deckId].keyLock) {
    await toggleKeyLock(deckId)
    if (!engine.decks[deckId].keyLock) return { text: 'Key lock עדיין נטען — לחץ שוב על Key sync.', tone: 'info' }
  }
  // The first key lock load is awaited above: a song loaded onto either deck meanwhile makes this plan one for songs no longer there.
  const now = useStore.getState().decks
  if (now[deckId].track?.id !== mine!.id || now[otherId].track?.id !== other!.id) {
    return { text: 'Key sync לא זז: שיר הוחלף באמצע. לחץ שוב.', tone: 'warn' }
  }
  engine.decks[deckId].setKeyShift(plan.shift)
  useStore.getState().patchDeck(deckId, { keySyncShift: plan.shift })
  keySyncBasis[deckId] = { mine: mine!.id, mineKey: mine!.camelot ?? null, other: other!.id, otherKey: other!.camelot ?? null }
  const moved = plan.shift === 0 ? `${plan.from} כבר מתאים` : `${plan.from} זז ${plan.shift > 0 ? '+' : ''}${plan.shift} ל-${plan.to}, מתאים`
  const between = plan.targetOffBy != null
    ? ` (דק ${otherId} מנגן בלי Key lock והטמפו שם אותו בין שני סולמות; נלקח הקרוב, ${plan.target})`
    : ''
  return { text: `דק ${deckId}: ${moved} לדק ${otherId} (${plan.target})${between}.`, tone: plan.targetOffBy != null ? 'warn' : 'info' }
}

export function clearKeySync(deckId: DeckId) {
  engine.decks[deckId].setKeyShift(0)
  keySyncBasis[deckId] = null
  useStore.getState().patchDeck(deckId, { keySyncShift: null })
}

/**
 * What a key sync was planned against. When either song or either key changes afterwards — the other deck loads a song, a late
 * detection or the owner's correction reaches a deck (`core/tag-merge.ts`) — the move no longer fits what it says it fits, so it is
 * taken off and the notice says why, rather than a lit "Key +1" over a mix that now clashes.
 */
const keySyncBasis: Record<DeckId, { mine: string; mineKey: string | null; other: string; otherKey: string | null } | null> = { A: null, B: null }
useStore.subscribe((s) => {
  for (const deckId of ['A', 'B'] as const) {
    const basis = keySyncBasis[deckId]
    if (!basis || s.decks[deckId].keySyncShift == null) continue
    const otherId: DeckId = deckId === 'A' ? 'B' : 'A'
    const mine = s.decks[deckId].track
    const other = s.decks[otherId].track
    const why =
      mine?.id !== basis.mine ? null // this deck's own load or eject clears it itself
        : other?.id !== basis.other ? `דק ${otherId} החליף שיר`
          : (mine?.camelot ?? null) !== basis.mineKey ? `הסולם של השיר בדק ${deckId} השתנה`
            : (other?.camelot ?? null) !== basis.otherKey ? `הסולם של השיר בדק ${otherId} השתנה`
              : undefined
    if (why === undefined) continue
    // A deck on air keeps its move: after a Mix Assist A→B, B is the song playing and loading the next one on A is the very next step —
    // clearing it then jumped the live song up to two semitones mid-play (independent review, 05/10). The button still says how far it
    // was moved; it just no longer claims to fit a song that is gone. Only a deck that is not playing is put back on its own key.
    if (s.decks[deckId].playing) {
      keySyncBasis[deckId] = null
      continue
    }
    clearKeySync(deckId)
    if (why) s.setNotice({ text: `Key sync בדק ${deckId} כובה: ${why}. לחץ שוב כדי להתאים מחדש.`, tone: 'info', source: 'keylock' })
  }
})

/**
 * Touching the tempo fader breaks an active phase-lock (v0.3.0) — matches
 * real hardware, where grabbing the fader is how a DJ takes tempo back from
 * SYNC. `syncDeck`/`setMasterDeck` call this to *set* the matched tempo and
 * then set `syncActive: true` themselves right after, so that path is not
 * affected — only a caller that patches `tempo` alone, i.e. a manual touch.
 */
export function setTempo(deckId: DeckId, tempo: number, opts: { byHand?: boolean } = {}) {
  // Safe against this same function's own internal callers (syncDeck /
  // setMasterDeck, re-matching the *incoming* or *outgoing* deck's tempo):
  // during an active transition those only ever target `toDeckId`, and by
  // the time `finishTransition` re-matches `fromDeckId` through
  // `setMasterDeck`, `activeTransition` is already cleared — so this only
  // ever fires for a genuine manual touch of the tempo fader.
  cancelTransitionIfOutgoingDeckTouched(deckId)
  // A hand on the fader (or SYNC, which comes through here) outranks the glide.
  cancelTempoGlide(deckId)
  const t = Math.max(-1, Math.min(1, tempo))
  engine.decks[deckId].setTempo(t)
  // Only a hand's number is offered to "Save tempo" (v0.9.46): SYNC's, a mix's and a glide's belong to the pairing.
  useStore.getState().patchDeck(deckId, { tempo: t, syncActive: false, tempoByHand: opts.byHand !== false })
  if (useStore.getState().masterDeckId === deckId) refreshFxTimeForMasterTempo()
  // Nothing is remembered from here (v0.9.46): a speed is kept only when the owner presses "Save tempo" (`saveDeckTempo`).
}

/**
 * "Save tempo" (v0.9.47): the speed the deck plays at now becomes this track's own — the fader goes back to the middle at the same
 * speed, the deck and the row show the new BPM, and SYNC and the glide back count from it. Shalom (06/10): "the tempo should stay fixed if
 * I decided that's its tempo", after v0.9.46 kept the fader down and the row at the file's 150. Only what a hand set (`tempoByHand`):
 * SYNC's, a mix's and a glide's numbers belong to the pairing (the 20/09 bug). "Forget tempo" goes back to the file's speed. Said on screen.
 */
export async function saveDeckTempo(deckId: DeckId, opts: { forget?: boolean } = {}): Promise<void> {
  const { decks, setNotice } = useStore.getState()
  const deck = decks[deckId]
  const track = deck.track
  if (!track) return
  const name = track.title ?? track.name
  const hash = track.contentHash
  if (!opts.forget && (deck.syncActive || tempoGlides[deckId] || !deck.tempoByHand)) {
    setNotice({ text: `Deck ${deckId}'s tempo came from ${deck.syncActive ? 'SYNC' : tempoGlides[deckId] ? 'a glide back' : 'SYNC or the mix'} — it is the mix's, not "${name}"'s, so it was not saved.`, tone: 'warn', source: 'tempo' })
    return
  }
  if (!hash) {
    setNotice({ text: `"${name}" has no identity yet, so its tempo cannot be saved — try again once it has finished loading.`, tone: 'warn', source: 'tempo' })
    return
  }
  pressFlash(`deck:${deckId}`)
  const rate = opts.forget ? 1 : deckRate(deck.baseRate, deck.tempo, settings.values.tempoRange)
  const isFile = Math.abs(rate - 1) < 1e-4
  try {
    await setPlayRate(hash, isFile ? null : rate, track.id)
  } catch (err) {
    setNotice({ text: `Tempo for "${name}" wasn't saved: ${err instanceof Error ? err.message : String(err)}`, tone: 'warn', source: 'tempo' })
    return
  }
  const now = useStore.getState()
  const { library, setLibrary, patchDeck } = now
  setLibrary({ tracks: library.tracks.map((t) => (t.contentHash === hash ? withPlayRate(t, isFile ? null : rate) : t)) })
  if (now.decks[deckId].track?.contentHash === hash) {
    // Fader to the middle and the new centre in one tick: the speed heard does not change on Save (Forget is the one that moves it).
    // Forget moves it, so it ends a mix this deck is leaving, exactly like a hand on the fader would.
    if (opts.forget) cancelTransitionIfOutgoingDeckTouched(deckId)
    cancelTempoGlide(deckId)
    engine.decks[deckId].setTempo(0)
    engine.decks[deckId].setBaseRate(isFile ? 1 : rate)
    patchDeck(deckId, { tempo: 0, baseRate: isFile ? 1 : rate, tempoByHand: false })
    if (now.masterDeckId === deckId) {
      refreshFxTimeForMasterTempo()
      // Forget changes the speed heard: a deck synced to this one keeps up, as it does with a glide (Save changes nothing, so this no-ops).
      followGlidingMaster(deckId)
    }
  }
  const bpm = deck.bpm ? ` (${Number(centreBpm(deck.bpm, isFile ? 1 : rate).toFixed(1))} BPM)` : ''
  setNotice({
    text: isFile ? `"${name}" plays at the file's own speed again${bpm}.` : `"${name}" now plays at this speed every time${bpm} — the tempo fader's middle.`,
    tone: 'info',
    source: 'tempo',
  })
}

/**
 * Re-applies both racks' stored beat-time so a beat-synced Delay/Echo/Filter
 * follows the master deck's tempo instead of staying locked to the BPM it
 * happened to compute at when the time was last set — the product decision
 * recorded in `workshop-output/FEATURE_SPEC.md`. Originally wired only to
 * `setTempo` touching the current master deck, named here as a known gap
 * (HANDOFF.md): SYNC engaging on the very first press (no master existed
 * yet to read a BPM from) and the master deck being reassigned
 * (`setMasterDeck`) both change what `masterPlayingBpm()` returns just as
 * much as the tempo fader does, and neither called this. v0.8.6 wires both
 * — as an added call at the point each already changes `masterDeckId`, not
 * a change to the SYNC/transition logic itself, which is what the original
 * "risks regression" note was about.
 */
export function refreshFxTimeForMasterTempo() {
  const { fx } = useStore.getState()
  const bpm = masterPlayingBpm()
  fx.forEach((rack, i) => engine.fx[i as 0 | 1].setTime(rack.time, bpm))
}
