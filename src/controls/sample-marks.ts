import { engine } from '@/platform/audio-webaudio/engine'
import { encodeWav } from '@/core/wav'
import { saveTagsJson } from '@/platform/history-export-fsaccess/writer'
import { drawnBarGrid } from '@/core/sound/vocal-manual'
import {
  addSampleRegion,
  addSuggestionRegion,
  createBandFrames,
  fillBandFrames,
  parseSampleMarksFile,
  rankCandidates,
  removeLastSample,
  sampleMarksExportText,
  type BandFrames,
  type SampleCandidate,
  type SampleKind,
  type SampleMarkTag,
} from '@/core/sound/sample-marks'
import { deleteSampleMarks, getAllSampleMarks, getSampleMarks, putSampleMarks } from '@/platform/sample-marks-idb/store'
import { pickJsonFileText } from '@/platform/vocal-marks-file-fsaccess/reader'
import { readTrackData } from '@/platform/source-fsaccess/library'
import { isSamplerSlotOccupied } from '@/core/sampler'
import { deleteRecordingBlob, saveRecordingBlob } from '@/platform/sampler-recordings-idb/store'
import { useStore } from '@/app/state/store'
import type { DeckId } from '@/core/types'
import { cfg } from '@/controls/state'
import { persistSamplerBank, setSamplerSlotMode } from '@/controls/sampler'
import { startLoop, stopLoop } from '@/controls/pads'
import { play, seekDeck } from '@/controls/transport'
import { initAudio } from '@/controls/engine'

// ───────── v0.9.30 stage 1 experiment: sample marks ─────────
// The owner marks loops and hits by hand; next to them the app shows its own candidates (core/sound/sample-marks.ts) so the two can be
// compared on the same songs. The band frames are computed once per loaded song, only while the setting is on, in short chunks so the
// screen keeps moving; the decoded buffer is not kept.
const sampleFrames: Record<DeckId, { contentHash: string; frames: BandFrames } | null> = { A: null, B: null }
const sampleToken: Record<DeckId, number> = { A: 0, B: 0 }
/** Songs whose saved marks could not be read: marking them is refused, because the first save would replace the unread record. */
const sampleReadFailed = new Set<string>()

export function sampleNotice(text: string, tone: 'warn' | 'info' = 'warn') {
  useStore.getState().setNotice({ text, tone, source: 'library' })
}

export async function onTrackLoadedForSampleMarks(deckId: DeckId, contentHash: string | undefined, buffer: AudioBuffer) {
  const token = ++sampleToken[deckId]
  sampleFrames[deckId] = null
  const s = useStore.getState()
  s.setSampleFramesFor(deckId, null)
  s.setSampleFramesFailed(deckId, null)
  const open = s.sampleMarkOpen[deckId]
  if (open) {
    s.setSampleMarkOpen(deckId, null)
    sampleNotice('סימון קטע שהיה פתוח בדק לא נשמר: נטען שיר אחר.')
  }
  if (!contentHash) return
  // Always read the saved record, even with the setting off: a mark made later builds on it, and building on an empty one would overwrite his work.
  if (!useStore.getState().sampleMarks[contentHash]) {
    try {
      const tag = await getSampleMarks(contentHash)
      if (tag && !useStore.getState().sampleMarks[contentHash]) useStore.getState().setSampleMarks(contentHash, tag)
      sampleReadFailed.delete(contentHash)
    } catch (err) {
      sampleReadFailed.add(contentHash)
      sampleNotice(`סימוני הקטעים של השיר לא נקראו, אז סימון חדש בשיר הזה חסום כדי לא לדרוס אותם: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (!cfg.current.sampleMarking) return
  try {
    const mono = new Float32Array(buffer.length)
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
      const d = buffer.getChannelData(ch)
      for (let i = 0; i < mono.length; i++) mono[i] += d[i] / buffer.numberOfChannels
    }
    const frames = createBandFrames(mono.length, buffer.sampleRate)
    for (let f = 0; f < frames.frames; f += 150) {
      if (token !== sampleToken[deckId]) return
      fillBandFrames(mono, frames, f, f + 150)
      await new Promise((r) => setTimeout(r, 0))
    }
    if (token !== sampleToken[deckId] || useStore.getState().decks[deckId].track?.contentHash !== contentHash) return
    sampleFrames[deckId] = { contentHash, frames }
    useStore.getState().setSampleFramesFor(deckId, contentHash)
  } catch (err) {
    useStore.getState().setSampleFramesFailed(deckId, contentHash)
    sampleNotice(`ההצעות של המחשב לקטעים לא חושבו (${err instanceof Error ? err.message : String(err)}). אפשר לסמן ביד בלעדיהן.`)
  }
}

/** The computer's candidates for the song on this deck, or `null` while they cannot be had (no frames yet, or the song has no grid). */
export function sampleCandidatesFor(deckId: DeckId, bars: number): SampleCandidate[] | null {
  const deck = useStore.getState().decks[deckId]
  const f = sampleFrames[deckId]
  const grid = drawnBarGrid(deck)
  if (!f || !grid || f.contentHash !== deck.track?.contentHash) return null
  return rankCandidates(f.frames, grid, deck.durationSec, bars)
}

async function saveSampleMarks(tag: SampleMarkTag): Promise<void> {
  useStore.getState().setSampleMarks(tag.contentHash, tag)
  try {
    await putSampleMarks(tag)
  } catch (err) {
    sampleNotice(`סימוני הקטעים נשמרו רק עד סגירת האפליקציה: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function sampleTagFor(deckId: DeckId): SampleMarkTag | null {
  const s = useStore.getState()
  const track = s.decks[deckId].track
  if (!track?.contentHash) return null
  return (
    s.sampleMarks[track.contentHash] ?? {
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

/** First press opens a mark at the play position, the second closes it. Loops snap to the yellow lines, hits keep the presses. */
export async function toggleSampleMark(deckId: DeckId, kind: SampleKind): Promise<void> {
  const s = useStore.getState()
  const deck = s.decks[deckId]
  const tag = sampleTagFor(deckId)
  if (!deck.track || !tag) {
    sampleNotice('אי אפשר לסמן קטע: אין שיר טעון בדק הזה (או שעוד לא זוהה הקובץ שלו).')
    return
  }
  if (sampleReadFailed.has(tag.contentHash)) {
    sampleNotice('אי אפשר לסמן קטעים בשיר הזה: הסימונים השמורים שלו לא נקראו, וסימון חדש היה דורס אותם. טען את השיר שוב.')
    return
  }
  const open = s.sampleMarkOpen[deckId]
  if (!open) {
    s.setSampleMarkOpen(deckId, { contentHash: tag.contentHash, startSec: deck.positionSec, kind })
    return
  }
  s.setSampleMarkOpen(deckId, null)
  if (open.contentHash !== tag.contentHash) {
    sampleNotice('סימון הקטע שהיה פתוח היה של שיר אחר ולא נשמר.')
    return
  }
  const added = addSampleRegion(tag.regions, open.kind, open.startSec, deck.positionSec, deck.durationSec, drawnBarGrid(deck))
  if (!added.ok) {
    sampleNotice(added.reason === 'too-short' ? 'הסימון קצר מדי ולא נשמר.' : 'הסימון לא נשמר: זמן לא תקין.')
    return
  }
  const grid = drawnBarGrid(deck)
  await saveSampleMarks({ ...tag, regions: added.regions, gridBpm: grid?.bpm, gridOffsetSec: grid?.offsetSec, updatedAt: Date.now() })
}

export async function undoSampleMark(deckId: DeckId): Promise<void> {
  const s = useStore.getState()
  if (s.sampleMarkOpen[deckId]) {
    s.setSampleMarkOpen(deckId, null)
    return
  }
  const tag = sampleTagFor(deckId)
  if (!tag || tag.regions.length === 0) {
    sampleNotice('אין סימון קטע לבטל בשיר הזה.', 'info')
    return
  }
  await saveSampleMarks({ ...tag, regions: removeLastSample(tag.regions), updatedAt: Date.now() })
}

/**
 * "I listened to the whole song": from now on what he did not mark counts as "not worth keeping". What the app showed him (its top guesses for
 * 2, 4 and 8 bars) is written into the song's record at this moment, so the comparison afterwards needs no audio. If the guesses are not there
 * (no grid, frames not ready) the record says so by having none, and the notice says it too.
 */
export async function finishSampleMarks(deckId: DeckId): Promise<void> {
  const s = useStore.getState()
  if (s.sampleMarkOpen[deckId]) s.setSampleMarkOpen(deckId, null)
  const tag = sampleTagFor(deckId)
  if (!tag) return
  if (sampleReadFailed.has(tag.contentHash)) {
    sampleNotice('אי אפשר לסיים את השיר: הסימונים השמורים שלו לא נקראו. טען את השיר שוב.')
    return
  }
  const shown = [2, 4, 8].flatMap((bars) => sampleCandidatesFor(deckId, bars) ?? [])
  const grid = drawnBarGrid(s.decks[deckId])
  await saveSampleMarks({ ...tag, finished: true, shown, gridBpm: grid?.bpm, gridOffsetSec: grid?.offsetSec, updatedAt: Date.now() })
  if (shown.length === 0) sampleNotice('השיר סומן כגמור, אבל למחשב לא היו הצעות לשיר הזה (אין רשת או שהחישוב לא הסתיים). הסימונים שלך נשמרו.')
}

export async function reopenSampleMarks(deckId: DeckId): Promise<void> {
  const tag = sampleTagFor(deckId)
  if (tag) await saveSampleMarks({ ...tag, finished: false, updatedAt: Date.now() })
}

export async function clearSampleMarks(deckId: DeckId): Promise<void> {
  const tag = sampleTagFor(deckId)
  if (!tag) return
  useStore.getState().setSampleMarks(tag.contentHash, null)
  useStore.getState().setSampleMarkOpen(deckId, null)
  try {
    await deleteSampleMarks(tag.contentHash)
  } catch (err) {
    sampleNotice(`הסימונים הוסרו רק עד סגירת האפליקציה: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** The "save" button on one of the computer's candidates: stores it as a loop marked as coming from the computer, so the owner's own marks stay a clean test of it. */
export async function saveSampleCandidate(deckId: DeckId, cand: SampleCandidate): Promise<void> {
  const tag = sampleTagFor(deckId)
  if (!tag) {
    sampleNotice('אי אפשר לשמור קטע: אין שיר טעון בדק הזה (או שעוד לא זוהה הקובץ שלו).')
    return
  }
  if (sampleReadFailed.has(tag.contentHash)) {
    sampleNotice('אי אפשר לשמור: הסימונים השמורים של השיר לא נקראו, ושמירה הייתה דורסת אותם. טען את השיר שוב.')
    return
  }
  const added = addSuggestionRegion(tag.regions, cand)
  if (!added.ok) {
    sampleNotice('ההצעה הזאת כבר שמורה.', 'info')
    return
  }
  const grid = drawnBarGrid(useStore.getState().decks[deckId])
  await saveSampleMarks({ ...tag, regions: added.regions, gridBpm: grid?.bpm, gridOffsetSec: grid?.offsetSec, updatedAt: Date.now() })
}

/**
 * Plays a saved clip on its own deck so he can hear what was stored: a loop repeats between its two edges (the deck's own loop, drawn on the
 * waveform like any other), a hit plays from its start with no loop. Pressing the same loop again stops it.
 */
export function playSampleRegion(deckId: DeckId, index: number): void {
  const s = useStore.getState()
  const tag = sampleTagFor(deckId)
  const r = tag?.regions[index]
  if (!r) return
  const st = s.decks[deckId]
  if (r.kind === 'loop') {
    if (st.loopActive && st.loopRange && Math.abs(st.loopRange.startSec - r.fromSec) < 1e-3 && Math.abs(st.loopRange.endSec - r.toSec) < 1e-3) {
      stopLoop(deckId)
      s.patchDeck(deckId, { loopActive: false })
      return
    }
    seekDeck(deckId, r.fromSec)
    startLoop(deckId, r.fromSec, r.toSec)
    s.patchDeck(deckId, { loopActive: true })
  } else {
    if (st.loopActive) {
      stopLoop(deckId)
      s.patchDeck(deckId, { loopActive: false })
    }
    seekDeck(deckId, r.fromSec)
  }
  play(deckId)
}

/**
 * Puts a saved clip on the first empty sampler pad, as its own recording: the clip's samples are cut from the song (decoded again from the file,
 * the deck's own buffer is not kept) and stored the way a live recording is, so the pad keeps working after a reload and never depends on the
 * song staying in the library. A loop goes in as a looping pad, a hit as a one-shot. Never overwrites an occupied pad; with all 16 full it says so.
 */
let sendingToPad = false

export async function sendSampleToPad(deckId: DeckId, index: number): Promise<void> {
  const s = useStore.getState()
  const track = s.decks[deckId].track
  const r = sampleTagFor(deckId)?.regions[index]
  if (!track || !r) {
    sampleNotice('אי אפשר לשלוח לפד: אין שיר טעון או שהקטע כבר לא קיים.')
    return
  }
  // One at a time: two presses would pick the same empty pad while the first still decodes.
  if (sendingToPad) {
    sampleNotice('קטע אחר עדיין עובר לפד. המתן רגע ונסה שוב.', 'info')
    return
  }
  sendingToPad = true
  useStore.getState().clearNotice('sampler')
  let recordingId: string | null = null
  try {
    await initAudio()
    const buffer = await engine.decode(await readTrackData(track))
    const sr = buffer.sampleRate
    const from = Math.max(0, Math.floor(r.fromSec * sr))
    const to = Math.min(buffer.length, Math.ceil(r.toSec * sr))
    if (to - from < 1) throw new Error('הקטע ריק')
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, ch) => buffer.getChannelData(ch).slice(from, to))
    const clip = engine.sampler.buildBuffer(channels, sr)
    // The pad is chosen only now, after the slow decode, and taken in the same step: nothing awaits between the check and the patch.
    const slotIndex = useStore.getState().sampler.slots.findIndex((sl) => !isSamplerSlotOccupied(sl))
    if (slotIndex < 0) {
      sampleNotice('כל 16 הפדים של הסמפלר תפוסים. רוקן פד ונסה שוב.')
      return
    }
    engine.sampler.loadSlot(slotIndex, clip)
    engine.sampler.setGain(slotIndex, useStore.getState().sampler.slots[slotIndex].gain)
    recordingId = crypto.randomUUID()
    const m = Math.floor(r.fromSec / 60)
    // Set even if the save below fails, as a live recording does: the pad stays visibly occupied and playable for this session.
    useStore.getState().patchSamplerSlot(slotIndex, {
      trackId: null,
      contentHash: undefined,
      recordingId,
      trackName: `${track.title ?? track.name} ${m}:${String(Math.floor(r.fromSec % 60)).padStart(2, '0')}`,
      bpm: track.bpm ?? undefined,
      syncEnabled: false,
      playing: false,
    })
    setSamplerSlotMode(slotIndex, r.kind === 'loop' ? 'loop' : 'oneShot')
    let saved = true
    try {
      await saveRecordingBlob(recordingId, new Blob([encodeWav(channels, sr) as unknown as BlobPart], { type: 'audio/wav' }))
    } catch (err) {
      saved = false
      console.error('sample to pad: recording save failed', err)
      useStore.getState().setNotice({
        text: `הקטע בפד ${slotIndex + 1} ינוגן עד סגירת האפליקציה בלבד, הוא לא נשמר (${err instanceof Error ? err.message : String(err)}).`,
        tone: 'warn',
        source: 'sampler',
      })
    }
    await persistSamplerBank()
    if (saved) sampleNotice(`הקטע נשמר בפד ${slotIndex + 1} של הסמפלר (SMPL).`, 'info')
  } catch (err) {
    console.error('sample to pad failed', err)
    if (recordingId) void deleteRecordingBlob(recordingId)
    sampleNotice(`הקטע לא הועבר לפד: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    sendingToPad = false
  }
}

/** Deletes one saved clip (the owner's button on its row). */
export async function removeSampleRegion(deckId: DeckId, index: number): Promise<void> {
  const tag = sampleTagFor(deckId)
  if (!tag || !tag.regions[index]) return
  if (sampleReadFailed.has(tag.contentHash)) {
    sampleNotice('אי אפשר למחוק: הסימונים השמורים של השיר לא נקראו. טען את השיר שוב.')
    return
  }
  await saveSampleMarks({ ...tag, regions: tag.regions.filter((_, i) => i !== index), updatedAt: Date.now() })
}

/** Jumps to the computer's next candidate after the playhead (wrapping to the first), so he can listen to what it picked. */
export function seekNextSampleCandidate(deckId: DeckId, bars: number): void {
  const c = sampleCandidatesFor(deckId, bars)
  if (!c || c.length === 0) {
    sampleNotice('אין הצעות של המחשב לשיר הזה (חסרה רשת פעימות, או שהחישוב עוד לא הסתיים).', 'info')
    return
  }
  const pos = useStore.getState().decks[deckId].positionSec
  seekDeck(deckId, (c.find((x) => x.fromSec > pos + 0.2) ?? c[0]).fromSec)
}

/** Brings a backup back. A song that already has marks here is KEPT as it is and counted as skipped; every mark the file refuses is counted too, with the first reason. */
export async function importSampleMarks(): Promise<void> {
  try {
    const text = await pickJsonFileText()
    if (text == null) return
    const { tags, rejected } = parseSampleMarksFile(text)
    const haveHashes = new Set((await getAllSampleMarks()).map((t) => t.contentHash))
    let added = 0
    let skipped = 0
    for (const t of tags) {
      if (haveHashes.has(t.contentHash)) {
        skipped++
        continue
      }
      await putSampleMarks(t)
      useStore.getState().setSampleMarks(t.contentHash, t)
      added++
    }
    const parts = [`נוספו ${added} שירים`]
    if (skipped) parts.push(`${skipped} דולגו כי כבר יש להם סימון כאן`)
    if (rejected.length) parts.push(`${rejected.length} נדחו (${rejected[0].name}: ${rejected[0].reason})`)
    sampleNotice(parts.join(' · '), rejected.length ? 'warn' : 'info')
  } catch (err) {
    sampleNotice(`סימוני הקטעים לא יובאו: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export async function exportSampleMarks(): Promise<void> {
  const day = new Date().toISOString().slice(0, 10)
  try {
    const all = await getAllSampleMarks()
    if (all.length === 0) {
      sampleNotice('אין עדיין סימוני קטעים לייצא.', 'info')
      return
    }
    const r = await saveTagsJson(sampleMarksExportText(all, Date.now()), `deckmix-sample-marks-${day}.json`)
    if (r === 'ok') sampleNotice(`יוצאו סימוני קטעים של ${all.length} שירים (${all.filter((t) => t.finished).length} מהם גמורים).`, 'info')
  } catch (err) {
    sampleNotice(`סימוני הקטעים לא יוצאו: ${err instanceof Error ? err.message : String(err)}`)
  }
}
