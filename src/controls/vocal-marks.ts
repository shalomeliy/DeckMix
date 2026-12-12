import { deckTrackNeeds } from '@/core/analysis-order'
import { saveTagsJson } from '@/platform/history-export-fsaccess/writer'
import {
  MIN_REGION_SEC,
  closeOpenMark,
  drawnBarGrid,
  moveRegionEdge,
  undoLastEnd,
  type VocalManualTag,
} from '@/core/sound/vocal-manual'
import { deleteVocalManual, getAllVocalManual, getVocalManual, putVocalManual } from '@/platform/vocal-manual-idb/store'
import { deleteVocalStrip } from '@/platform/vocal-strip-idb/store'
import { parseVocalMarksFile, vocalMarksExportText } from '@/core/sound/vocal-manual-file'
import { pickJsonFileText } from '@/platform/vocal-marks-file-fsaccess/reader'
import { analyseDeckTrackNow, inBackgroundPass } from '@/platform/source-fsaccess/library'
import { pressFlash } from '@/app/state/flash'
import { useStore } from '@/app/state/store'
import type { DeckId } from '@/core/types'

/**
 * Manual genre pick — the choke point for this action, called from the
 * library table's dropdown. Updates the store immediately so the cell
 * reflects the choice with no round-trip wait, then persists it; a write
 * failure keeps the in-memory value (an edit that silently reverts on the
 * next render is worse than one that silently fails to survive a reload) and
 * surfaces through the existing notice banner rather than a swallowed catch.
 *
 * Persisted by content hash since v0.4.0, not `trackId` (a scan-relative
 * path) — this is what makes the override survive the file turning up in a
 * different genre folder later. Most tracks already have `contentHash` by
 * the time an owner gets around to overriding their genre (the background
 * queue reaches them first); the ones that don't — a pick made right after a
 * fresh scan, before that queue catches up — get a one-off single-file hash
 * here (`hashFile`, the same on-demand path `core/types.ts`'s own doc
 * comment names), and that hash is kept on the track so nothing re-hashes it
 * a second time later.
 */
/**
 * v0.9.10b — the owner's hand-made vocal marks. All three are on the deck's own track, keyed by its content hash.
 * Every refusal says why (the project's "never skip silently"); every save that fails says so.
 */
function vocalNotice(text: string, tone: 'warn' | 'info' = 'warn') {
  useStore.getState().setNotice({ text, tone, source: 'library' })
}

async function saveVocalManual(tag: VocalManualTag): Promise<void> {
  useStore.getState().setVocalManual(tag.contentHash, tag)
  try {
    await putVocalManual(tag)
  } catch (err) {
    vocalNotice(`סימוני השירה נשמרו רק עד סגירת האפליקציה: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function manualTagFor(deckId: DeckId): VocalManualTag | null {
  const s = useStore.getState()
  const track = s.decks[deckId].track
  if (!track?.contentHash) return null
  return (
    s.vocalManual[track.contentHash] ?? {
      schema: 1,
      contentHash: track.contentHash,
      trackId: track.id,
      name: track.name,
      genre: track.genre,
      regions: [],
      finished: false,
      updatedAt: Date.now(),
    }
  )
}

/**
 * Drags or nudges one edge of one of his marks. While a drag is going it only updates what is on screen (`persist` false); the pointer-up, and every
 * wheel notch, saves. A time the mark cannot take (see `moveRegionEdge`) leaves it as it was.
 */
export function setVocalRegionEdge(deckId: DeckId, index: number, edge: 'from' | 'to', sec: number, persist: boolean): void {
  const s = useStore.getState()
  const tag = manualTagFor(deckId)
  const moved = tag ? moveRegionEdge(tag.regions, index, edge, sec, s.decks[deckId].durationSec) : null
  if (!tag || !moved) return
  // the black "vocal ended" opened sits on the old edge; once he moves edges by hand it would paint over the new one
  if (s.vocalMarkOpen[deckId]?.afterVoice) cancelOpenVocalMark(deckId)
  const next = { ...tag, regions: moved, updatedAt: Date.now() }
  if (persist) void saveVocalManual(next)
  else s.setVocalManual(tag.contentHash, next)
}

/**
 * Pressed "vocal started" → opens a mark at the play position; pressed again "vocal ended" → closes it, and the black (no voice) starts right there
 * (the owner, 05/10: "when I press 'vocal ended' I expect the black line to start"). That black stays open until the next "vocal started", which
 * closes it where the new voice begins; so marking a song is one press per change, voice and black taking turns.
 */
export async function toggleVocalMark(deckId: DeckId, kind: 'voice' | 'none' = 'voice'): Promise<void> {
  const s = useStore.getState()
  const deck = s.decks[deckId]
  const tag = manualTagFor(deckId)
  if (!deck.track || !tag) {
    vocalNotice('אי אפשר לסמן שירה: אין שיר טעון בדק הזה (או שעוד לא זוהה הקובץ שלו).')
    return
  }
  const open = s.vocalMarkOpen[deckId]
  if (!open) {
    s.setVocalMarkOpen(deckId, { contentHash: tag.contentHash, startSec: deck.positionSec, kind })
    return
  }
  s.setVocalMarkOpen(deckId, null)
  if (open.contentHash !== tag.contentHash) {
    // another song's black that "vocal ended" opened is not his: dropped, and this press does what it says on this song
    if (open.afterVoice) return toggleVocalMark(deckId, kind)
    vocalNotice('סימון השירה שהיה פתוח היה של שיר אחר ולא נשמר.')
    return
  }
  const grid = drawnBarGrid(deck)
  const voiceStarts = (open.kind ?? 'voice') === 'none' && kind === 'voice'
  const added = closeOpenMark(tag.regions, open, deck.positionSec, deck.durationSec, grid, voiceStarts)
  let regions = tag.regions
  if (added.ok) regions = added.regions
  // A black that "vocal ended" opened and that has no length left is not his mark: nothing he pressed is lost (his "ended" is in the voice mark).
  else if (!(open.afterVoice && added.reason === 'too-short')) {
    vocalNotice(added.reason === 'too-short' ? 'הסימון קצר מחצי שנייה ולא נשמר.' : 'הסימון לא נשמר: זמן לא תקין.')
    if (!voiceStarts) return
  }
  if (regions !== tag.regions) await saveVocalManual({ ...tag, regions, updatedAt: Date.now() })
  if (voiceStarts) {
    s.setVocalMarkOpen(deckId, { contentHash: tag.contentHash, startSec: deck.positionSec, kind: 'voice' })
  } else if (added.ok && (open.kind ?? 'voice') === 'voice') {
    const endSec = regions[regions.length - 1].toSec
    if (deck.durationSec - endSec >= MIN_REGION_SEC) s.setVocalMarkOpen(deckId, { contentHash: tag.contentHash, startSec: endSec, kind: 'none', afterVoice: true })
  }
}

/** Cancels a mark that was opened and not yet closed, without saving anything. */
export function cancelOpenVocalMark(deckId: DeckId) {
  useStore.getState().setVocalMarkOpen(deckId, null)
}

export async function undoVocalMark(deckId: DeckId): Promise<void> {
  const s = useStore.getState()
  const open = s.vocalMarkOpen[deckId]
  // The black that "vocal ended" opened is not a press of his: undo means undoing that "ended", so it goes and the voice mark reopens.
  if (open && !open.afterVoice) return cancelOpenVocalMark(deckId)
  if (open) cancelOpenVocalMark(deckId)
  const tag = manualTagFor(deckId)
  if (!tag || tag.regions.length === 0) {
    vocalNotice('אין סימון לבטל בשיר הזה.', 'info')
    return
  }
  const undone = undoLastEnd(tag.regions, drawnBarGrid(s.decks[deckId]))
  await saveVocalManual({ ...tag, regions: undone.regions, updatedAt: Date.now() })
  // back to "started, not yet ended": a wrong "ended" is fixed by pressing it again where it belongs
  if (undone.reopenStartPressSec != null) s.setVocalMarkOpen(deckId, { contentHash: tag.contentHash, startSec: undone.reopenStartPressSec, kind: undone.reopenKind })
}

/**
 * "I finished marking this song": from now on everything he did not mark is "no voice".
 * A song with no voice at all is a valid answer, not a missing one (the owner, 04/10: a quiet song could not be finished because the button
 * wanted at least one mark; his fix: a "no voice in this song" tick beside it turns it on) — finishing with no purple marks makes the whole song
 * "no voice", and the notice says so.
 * A mark still open is closed first at the play position, as if he had pressed its "ended" — finishing must not drop it.
 */
export async function finishVocalMarks(deckId: DeckId): Promise<void> {
  const open = useStore.getState().vocalMarkOpen[deckId]
  // the black "vocal ended" opened: finishing makes the rest black anyway, so it is simply dropped (closing it could be refused as too short)
  if (open?.afterVoice) cancelOpenVocalMark(deckId)
  else if (open) {
    const before = manualTagFor(deckId)?.regions.length ?? 0
    await toggleVocalMark(deckId, open.kind ?? 'voice')
    // refused (too short, another song's mark): its notice says why, and finishing now would replace that notice — he presses again
    if ((manualTagFor(deckId)?.regions.length ?? 0) === before) return
    // closing a voice opens the black after it; on a finished song the rest is black already
    if (useStore.getState().vocalMarkOpen[deckId]?.afterVoice) cancelOpenVocalMark(deckId)
  }
  const tag = manualTagFor(deckId)
  if (!tag) return
  await saveVocalManual({ ...tag, finished: true, updatedAt: Date.now() })
  if (!tag.regions.some((r) => r.kind !== 'none')) vocalNotice('השיר סומן כשיר בלי שירה בכלל: כולו שחור. טעות? "מחק סימונים וחזור לניחוש" מבטל.', 'info')
}

/**
 * "Teach the computer from this song" (the owner's choice 03/10: the button that used to say "back to the computer's guess"): the song becomes a
 * lesson. His marks are the truth for it, the computer's own guess is forgotten (it was wrong, that is why he marked), and the training scripts take
 * only taught songs. Only a finished song can be taught — an unfinished one has marks for the stretch he looked at and nothing about the rest.
 */
export async function teachFromSong(deckId: DeckId): Promise<void> {
  const tag = manualTagFor(deckId)
  const track = useStore.getState().decks[deckId].track
  if (!tag || !track) return
  if (!tag.finished) {
    vocalNotice('קודם לחץ "סיימתי לסמן את השיר": רק שיר גמור אפשר ללמד ממנו.')
    return
  }
  await saveVocalManual({ ...tag, taught: true, taughtAt: Date.now(), updatedAt: Date.now() })
  try {
    await deleteVocalStrip(tag.contentHash, track.genre ?? '')
  } catch (err) {
    vocalNotice(`הניחוש הישן של המחשב לא נמחק מהזיכרון (לא משפיע על מה שמוצג): ${err instanceof Error ? err.message : String(err)}`)
  }
  const { library, setLibrary } = useStore.getState()
  setLibrary({ tracks: library.tracks.map((t) => (t.id === track.id ? { ...t, vocal: { state: 'manual', timeline: null } } : t)) })
  vocalNotice('השיר נכנס ללימוד. הניחוש הישן של המחשב לשיר הזה נמחק.', 'info')
}

/** Takes a song back out of the lessons: its marks stay, the computer's guess for it is recomputed in the background on the next library load. */
export async function unteachSong(deckId: DeckId): Promise<void> {
  const tag = manualTagFor(deckId)
  const track = useStore.getState().decks[deckId].track
  if (!tag || !track) return
  const { taught: _t, taughtAt: _a, ...rest } = tag
  await saveVocalManual({ ...rest, updatedAt: Date.now() })
  const { library, setLibrary } = useStore.getState()
  setLibrary({
    tracks: library.tracks.map((t) => (t.id === track.id ? { ...t, vocal: { state: 'queued', timeline: null, note: 'הוסר מהלימוד — הניחוש יחושב מחדש בטעינה הבאה של הספרייה' } } : t)),
  })
}

/** Throws his marks away and goes back to the computer's guess. The UI asks twice before calling this. */
export async function clearVocalMarks(deckId: DeckId): Promise<void> {
  const track = useStore.getState().decks[deckId].track
  if (!track?.contentHash) return
  useStore.getState().setVocalManual(track.contentHash, null)
  try {
    await deleteVocalManual(track.contentHash)
  } catch (err) {
    vocalNotice(`הסימונים הוסרו רק עד סגירת האפליקציה: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Every song's hand-made marks to a new file the owner names — a backup that survives clearing the browser's data, and the input for training. */
export async function exportVocalMarks(fromDeck?: DeckId): Promise<void> {
  if (fromDeck) pressFlash(`export:${fromDeck}`)
  const day = new Date().toISOString().slice(0, 10)
  try {
    const all = await getAllVocalManual()
    if (all.length === 0) {
      vocalNotice('אין עדיין סימוני שירה לייצא.', 'info')
      return
    }
    const r = await saveTagsJson(vocalMarksExportText(all, Date.now()), `deckmix-vocal-marks-${day}.json`)
    if (r === 'ok') vocalNotice(`יוצאו סימוני שירה של ${all.length} שירים (${all.filter((t) => t.finished).length} מהם גמורים).`, 'info')
  } catch (err) {
    vocalNotice(`סימוני השירה לא יוצאו: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * Brings a backup back. A song that already has marks here is KEPT as it is and counted as skipped — an import never overwrites his work —
 * and every mark the file refuses is counted too, with the first reason.
 */
export async function importVocalMarks(): Promise<void> {
  try {
    const text = await pickJsonFileText()
    if (text == null) return
    const { tags, rejected } = parseVocalMarksFile(text)
    const have = await getAllVocalManual()
    const haveHashes = new Set(have.map((t) => t.contentHash))
    let added = 0
    let skipped = 0
    for (const t of tags) {
      if (haveHashes.has(t.contentHash)) {
        skipped++
        continue
      }
      await putVocalManual(t)
      useStore.getState().setVocalManual(t.contentHash, t)
      added++
    }
    const parts = [`נוספו ${added} שירים`]
    if (skipped) parts.push(`${skipped} דולגו כי כבר יש להם סימון כאן`)
    if (rejected.length) parts.push(`${rejected.length} נדחו (${rejected[0].name}: ${rejected[0].reason})`)
    vocalNotice(parts.join(' · '), rejected.length ? 'warn' : 'info')
  } catch (err) {
    vocalNotice(`סימוני השירה לא יובאו: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * v0.9.49: a song on a deck gets its vocal strip and its "more like this" fingerprint now, not when the background passes reach it — those
 * only start after the whole library's BPM pass (06/10: deck A read "vocal: not analysed yet" with 239 rows still queued). Read from the
 * live row, after this load's own analysis marked it analysed: a row that already has both costs nothing. A genre change leaves the strip
 * `queued` ("recomputed at the next load"), and this is what makes that note true.
 */
export function jumpDeckTrackQueue(trackId: string) {
  const row = useStore.getState().library.tracks.find((t) => t.id === trackId)
  if (!row || !deckTrackNeeds(row)) return
  // The owner's genre picks are keyed by hash and land on the rows with the hash pass; the strip depends on the genre and is cached under it,
  // so before then it would be worked out — and stored — for the folder's genre instead of his. Waits that pass out (~12s on his library).
  // One waiter per track: reloading the same song while the hash pass runs must not stack them.
  if (!useStore.getState().library.hashesRead) {
    if (waitingForHashes.has(trackId)) return
    waitingForHashes.add(trackId)
    const stop = useStore.subscribe((st) => {
      if (!st.library.hashesRead) return
      stop()
      waitingForHashes.delete(trackId)
      if (st.decks.A.track?.id === trackId || st.decks.B.track?.id === trackId) jumpDeckTrackQueue(trackId)
    })
    return
  }
  const need = deckTrackNeeds(row)
  if (!need) return
  // Already on it in the background (it put the deck track first): a second decode of the same song would only cost memory mid-load.
  const busy = inBackgroundPass(trackId)
  const want = { vocal: need.vocal && !busy, embedding: need.embedding && !busy }
  void analyseDeckTrackNow(row, want, (patch) => {
    const { library, setLibrary } = useStore.getState()
    // The same file only: a rescan in between may have put another track under this id. And a strip only for the genre it was worked out
    // for: a genre changed meanwhile left the row `queued` for the new one, and an old-genre result would read as done (review, 07/10).
    setLibrary({
      tracks: library.tracks.map((t) =>
        t.id === trackId && t.contentHash === row.contentHash && (!patch.vocal || (t.genre ?? '') === (row.genre ?? '')) ? { ...t, ...patch } : t,
      ),
    })
  })
}
const waitingForHashes = new Set<string>()

/** On every load: drop a mark the old track left open (said so), and bring this song's saved marks into memory. */
export async function onTrackLoadedForVocalMarks(deckId: DeckId, contentHash: string | undefined) {
  const s = useStore.getState()
  const open = s.vocalMarkOpen[deckId]
  if (open) {
    s.setVocalMarkOpen(deckId, null)
    if (!open.afterVoice) vocalNotice('סימון שירה שהיה פתוח בדק לא נשמר: נטען שיר אחר.')
  }
  if (!contentHash || s.vocalManual[contentHash]) return
  try {
    const tag = await getVocalManual(contentHash)
    if (tag) useStore.getState().setVocalManual(contentHash, tag)
  } catch (err) {
    vocalNotice(`סימוני השירה של השיר לא נקראו: ${err instanceof Error ? err.message : String(err)}`)
  }
}
