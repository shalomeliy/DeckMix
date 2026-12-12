import { pcmFromAudioBuffer } from '@/platform/analyzer-js/analyze'
import { clipSpectrogram, type Spectrogram } from '@/core/sound/spectrogram'
import { detectVocalTimeline } from '@/core/sound/vocal-presence'
import { analysisCache } from '@/platform/analyze-cache-idb/store'
import { analyzerWorker } from '@/platform/analyzer-worker'
import { engine } from '@/platform/audio-webaudio/engine'
import { saveTagsJson } from '@/platform/history-export-fsaccess/writer'
import { BEATS_PER_BAR, setDownbeatAt } from '@/core/beatgrid'
import { getAllVocalManual } from '@/platform/vocal-manual-idb/store'
import { getGridCorrection, putGridCorrection } from '@/platform/grid-corrections-idb/store'
import { ownerCorrection, reconcileSavedGrid, resolveGridCorrection } from '@/core/grid-corrections'
import { readTagBpm, readTrackData } from '@/platform/source-fsaccess/library'
import { analysisCacheKey } from '@/core/analysis-cache'
import { hashBytes } from '@/platform/source-fsaccess/hash'
import {
  MARK_SCHEMA,
  PLAY_BARS,
  PLAY_LEAD_BARS,
  VOCAL_CLIP_SEC,
  VOCAL_MARKS_SCHEMA,
  VOCAL_REVIEW_SCHEMA,
  VOCAL_SCHEMA,
  dropSpots,
  startGrid,
  startMarkSec,
  tagsExportText,
  vocalSpotsSec,
  type MarkAnswer,
  type MarkTag,
  type ReviewClip,
  type SampleEntry,
  type VocalMarksTag,
  type VocalAnswer,
  type VocalPick,
  vocalRound2Clips,
  vocalExtraSpotsSec,
} from '@/core/tagging'
import {
  getAllTags,
  putDecideTag,
  putFreshTag,
  putMarkTag,
  putVocalMarksTag,
  putVocalReviewTag,
  putVocalTag,
  type AllTags,
} from '@/platform/tagging-idb/store'
import { TagPlayer } from '@/platform/audio-webaudio/tag-player'
import { useStore } from '@/app/state/store'
import type { BeatGrid, DeckId } from '@/core/types'
import { tempoByHandOnDeck } from '@/controls/state'
import { markOwnerChecked } from '@/controls/bar-one-queue'
import { applySavedGridResult, loadGridCorrection } from '@/controls/load'
import { initAudio } from '@/controls/engine'

// ————————————————————————————————————————————————————————————————
// Tagging (v0.9.0; the "1" on the waveform since v0.9.1) — Shalom marks the
// "1" and vocals on a sample the app picks; the answers are what v0.9.5's
// detectors get graded on. Behind
// Settings › Library › Tagging, off by default: the screen covers the decks.
// Its audio goes through `engine.previewBus`, never a deck — nothing on a
// deck moves while he tags.
// ————————————————————————————————————————————————————————————————

let tagPlayer: TagPlayer | null = null
function getTagPlayer(): TagPlayer {
  tagPlayer ??= new TagPlayer(engine.ctx, engine.previewBus)
  return tagPlayer
}

/**
 * Bumped by every `tagPrepare` and by `tagClose`. A prepare takes seconds
 * (read, decode, analyse); one that finishes after a newer one started must
 * not become the current song, or the next answer is saved against a track
 * the screen is not showing (v0.9.0 review — the screen's own guard only hid it).
 */
let tagSeq = 0

/** The song on the tagging screen. Module state, like `activeTransition`: an `AudioBuffer` is not store material. */
let tagCurrent: {
  entry: SampleEntry
  name: string
  contentHash: string
  buffer: AudioBuffer
  detectorGrid: BeatGrid | null
  /** The grid the marker starts on — `startGrid` in core/tagging.ts. */
  shownGrid: BeatGrid | null
  /** The owner's saved phase correction `startGrid` did not start from — a save replaces it. */
  replaced: BeatGrid | null
  /** Where each of the song's vocal clips starts, and how it was chosen — one source for playing and for saving, so they cannot disagree. */
  vocalClips: { atSec: number[]; pick: VocalPick[] }
} | null = null

export interface TagTrackView {
  name: string
  genre: string
  holdout: boolean
  contentHash: string
  /** `null` when neither detection nor the owner has a grid for it — the screen says so and offers only "skip". */
  grid: BeatGrid | null
  /** Where the marker starts for each drop spot, biggest jump in energy first. Empty with no grid. */
  marks: number[]
  durationSec: number
  /** The deck waveform's own data, from the same analysis — `null` for the vocal question, which does not analyse. */
  peaks: Float32Array | null
  bands: Float32Array | null
  /** The song had a phase correction of the owner's that the marker does not start from, and saving will replace. */
  replacesCorrection: boolean
  /** How each vocal clip was chosen; all `random` outside the second round. */
  clipPicks: VocalPick[]
}

function tagFail(text: string): null {
  useStore.getState().setNotice({ text, tone: 'warn', source: 'tagging' })
  return null
}

/** Read, hash and decode one sample track, and find where to play it. `null` means it could not be prepared, with the reason on screen. */
export async function tagPrepare(
  entry: SampleEntry,
  opts: { needGrid: boolean; suspectClips?: boolean; reviewClips?: readonly ReviewClip[]; extraAvoid?: readonly number[] },
): Promise<TagTrackView | null> {
  tagStop()
  tagCurrent = null
  const seq = ++tagSeq
  await initAudio()
  const track = useStore.getState().library.tracks.find((t) => t.id === entry.trackId)
  if (!track) return tagFail(`"${entry.trackId}" is no longer in the library — skipped.`)
  const name = track.title ?? track.name
  let buffer: AudioBuffer
  let contentHash: string
  try {
    const data = await readTrackData(track)
    contentHash = await hashBytes(data) // before decode: decode neuters `data`
    buffer = await engine.decode(data)
  } catch (err) {
    return tagFail(`"${name}" could not be opened for tagging: ${err instanceof Error ? err.message : String(err)}`)
  }
  let detectorGrid: BeatGrid | null = null
  let shownGrid: BeatGrid | null = null
  let marks: number[] = []
  let peaks: Float32Array | null = null
  let bands: Float32Array | null = null
  let replaced: BeatGrid | null = null
  if (opts.needGrid) {
    try {
      const hintBpm = await readTagBpm(track)
      const cacheKey = analysisCacheKey(contentHash, hintBpm)
      let analysis = await analysisCache.get(cacheKey)
      if (!analysis) {
        // Copies, not views: the worker transfers what it is given, and this
        // buffer still has to play.
        const pcm = pcmFromAudioBuffer(buffer)
        analysis = await analyzerWorker.analyze({ ...pcm, channels: pcm.channels.map((c) => c.slice()) }, { hintBpm })
        await analysisCache.put(cacheKey, analysis)
      }
      detectorGrid = analysis.beatGrid
      const saved = applySavedGridResult(await loadGridCorrection(contentHash))
      shownGrid = startGrid(detectorGrid, saved ?? detectorGrid)
      // A saved phase that `startGrid` passed over is said on screen and kept in the tag — saving overwrites it.
      if (saved && shownGrid !== saved && Math.abs(saved.offsetSec - (shownGrid?.offsetSec ?? NaN)) > 1e-6) replaced = saved
      peaks = analysis.peaks
      bands = analysis.bands
      if (shownGrid) {
        const b = analysis.bands
        const energy = new Float32Array(b.length / 3)
        for (let i = 0; i < energy.length; i++) energy[i] = b[3 * i] + b[3 * i + 1] + b[3 * i + 2]
        const g = shownGrid
        const beatSec = 60 / g.bpm
        marks = dropSpots(energy, buffer.duration, g).map((spot) => {
          // Back by whole beats, not clamped — a clamp would leave the marker off the grid.
          let m = startMarkSec(spot, g)
          while (m > buffer.duration) m -= beatSec
          return m
        })
      }
    } catch (err) {
      return tagFail(`"${name}" could not be analysed for tagging: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (seq !== tagSeq) return null // a newer song was asked for meanwhile — this one is dropped, not shown
  let vocalClips = { atSec: vocalSpotsSec(entry.trackId, buffer.duration), pick: [] as VocalPick[] }
  vocalClips.pick = vocalClips.atSec.map(() => 'random' as const)
  if (opts.suspectClips) {
    // Main thread, a few seconds: the same detector the app ships, run once to find where it hears singing. A failure is not hidden —
    // the clips fall back to random spots, are saved as `random`, and the screen shows the count of suspect clips.
    // Let the "opening…" text paint first, and drop a song a newer request already replaced before spending seconds on it.
    await new Promise((res) => setTimeout(res, 0))
    if (seq !== tagSeq) return null
    const r = detectVocalTimeline(pcmFromAudioBuffer(buffer))
    if (r.timeline) vocalClips = vocalRound2Clips(entry.trackId, buffer.duration, r.timeline.cells)
    else {
      vocalClips = vocalRound2Clips(entry.trackId, buffer.duration, null)
      tagFail(`"${name}": גלאי השירה לא החזיר תוצאה (${r.state}), לכן כל הקטעים בשיר הזה אקראיים.`)
    }
  }
  if (opts.extraAvoid) {
    vocalClips = { atSec: vocalExtraSpotsSec(entry.trackId, buffer.duration, opts.extraAvoid), pick: vocalClips.atSec.map(() => 'random' as const) }
  }
  if (opts.reviewClips) {
    // The re-check asks the very clips of the first pass, so the spots are the stored ones, not picked again. A clip that is not
    // inside this decoded file (the file changed, or it is shorter than when it was tagged) is refused out loud: judging
    // different audio under the old clip's name would put a wrong pair into the comparison.
    const bad = opts.reviewClips.find((c) => c.contentHash !== contentHash || c.atSec < 0 || c.atSec + VOCAL_CLIP_SEC > buffer.duration + 0.05)
    if (bad) return tagFail(`"${name}": הקובץ השתנה מאז התיוג הראשון (או שהקטע כבר לא בתוכו), לכן אי אפשר לשאול עליו שוב. השיר דולג.`)
    vocalClips = { atSec: opts.reviewClips.map((c) => c.atSec), pick: opts.reviewClips.map(() => 'random' as const) }
  }
  tagCurrent = { entry, name, contentHash, buffer, detectorGrid, shownGrid, replaced, vocalClips }
  return {
    name,
    genre: entry.genre,
    holdout: entry.holdout,
    contentHash,
    grid: shownGrid,
    marks,
    durationSec: buffer.duration,
    peaks,
    bands,
    replacesCorrection: replaced != null,
    clipPicks: vocalClips.pick,
  }
}

/**
 * "Play from here": two bars before the marker, eight in all, a loud click on
 * every "1" counted from the marker. `false` = nothing played. `accent: false`
 * is the blind tie-break before anything is marked (v0.12.8): an even click on
 * every beat, since a loud one would say where somebody thinks the "1" is.
 */
export function tagPlayFrom(markSec: number, accent = true): boolean {
  const c = tagCurrent
  if (!c) return false
  if (!c.shownGrid) {
    tagFail(`"${c.name}" has no beat grid to play clicks on.`)
    return false
  }
  const beatSec = 60 / c.shownGrid.bpm
  const startSec = Math.max(0, markSec - PLAY_LEAD_BARS * BEATS_PER_BAR * beatSec)
  getTagPlayer().playFrom(c.buffer, startSec, PLAY_BARS * BEATS_PER_BAR * beatSec, beatSec, markSec, accent)
  return true
}

/** Where the tagging sound is in the track right now, or `null` — polled by the screen for its moving line. */
export function tagPlayheadSec(): number | null {
  return tagPlayer?.positionSec() ?? null
}

export function tagPlayVocal(clip: number) {
  const c = tagCurrent
  if (!c) return
  const at = c.vocalClips.atSec[clip]
  if (at == null) return
  getTagPlayer().playClip(c.buffer, at, VOCAL_CLIP_SEC)
}

/**
 * The picture of one vocal clip (v0.9.11), from the song already decoded for it — no second decode. `null` means there is no
 * clip to draw (nothing open, or a clip number the song does not have); a failure inside the maths is named on screen
 * and also returns `null`, and the screen says the picture is missing instead of leaving an empty box.
 */
export function tagClipSpectrogram(clip: number): Spectrogram | null {
  const c = tagCurrent
  const at = c?.vocalClips.atSec[clip]
  if (!c || at == null) return null
  try {
    const b = c.buffer
    const from = Math.max(0, Math.floor(at * b.sampleRate))
    const to = Math.min(b.length, Math.floor((at + VOCAL_CLIP_SEC) * b.sampleRate))
    const mono = new Float32Array(Math.max(0, to - from))
    for (let ch = 0; ch < b.numberOfChannels; ch++) {
      const d = b.getChannelData(ch)
      for (let i = 0; i < mono.length; i++) mono[i] += d[from + i] / b.numberOfChannels
    }
    return clipSpectrogram(mono, b.sampleRate)
  } catch (e) {
    return tagFail(`התמונה של הקטע לא נוצרה (${e instanceof Error ? e.message : String(e)}). אפשר להחליט לפי השמיעה.`)
  }
}

/** Seconds into the vocal clip now playing (0–5), or `null` when it is not playing — the moving line on the picture. */
export function tagClipPlayhead(clip: number): number | null {
  const at = tagCurrent?.vocalClips.atSec[clip]
  const p = tagPlayer?.positionSec()
  if (at == null || p == null) return null
  return Math.max(0, p - at)
}

export function tagStop() {
  tagPlayer?.stop()
}

/** The screen closed: stop, and let the decoded song go — it can be ~100 MB, and the set that follows needs the memory. */
export function tagClose() {
  tagStop()
  tagSeq++
  tagCurrent = null
}

/**
 * The song an answer is for, checked against the one the screen shows. A
 * mismatch is refused out loud: saving it would write a wrong answer, and for
 * the "1" a wrong grid, that nothing on screen would ever reveal.
 */
function tagTarget(shownHash: string): NonNullable<typeof tagCurrent> | null {
  const c = tagCurrent
  if (c && c.contentHash === shownHash) return c
  tagFail('That answer was not saved: the song on screen is no longer the one loaded for tagging. Press Continue to reload it.')
  return null
}

export interface MarkInput {
  answer: MarkAnswer
  /** Required for 'marked'. */
  markSec: number | null
  startMarkSec: number | null
  answerMs: number
  plays: number
  /**
   * Which blind round the answer belongs to, each stored apart: v0.12.8's
   * tie-break (apart from the two answers it settles) or v0.9.5's fresh round.
   * Absent = the waveform round.
   */
  round?: 'decide' | 'fresh'
}

/**
 * Save the "1" as marked on the waveform (v0.9.1). A marked answer is also
 * the owner's grid correction — ROADMAP.md: one store, the tag *is* the fix —
 * and a deck that has this track on it takes the new grid at once. That is
 * also how the three wrong corrections from v0.9.0's first answers get
 * replaced: re-tagging the song overwrites them.
 */
export async function tagSaveMark(shownHash: string, input: MarkInput): Promise<boolean> {
  const c = tagTarget(shownHash)
  if (!c) return false
  const grid = c.shownGrid
  if (input.answer === 'marked' && (!grid || input.markSec == null)) {
    tagFail(`"${c.name}" has no beat grid, so a "1" cannot be saved for it — skip it instead.`)
    return false
  }
  const markSec = input.answer === 'marked' ? input.markSec : null
  const tag: MarkTag = {
    schema: MARK_SCHEMA,
    contentHash: c.contentHash,
    trackId: c.entry.trackId,
    name: c.name,
    genre: c.entry.genre,
    holdout: c.entry.holdout,
    answer: input.answer,
    markSec,
    bpm: grid?.bpm ?? null,
    startMarkSec: input.startMarkSec,
    moved: markSec != null && input.startMarkSec != null && Math.abs(markSec - input.startMarkSec) > 1e-6,
    answerMs: Math.round(input.answerMs),
    plays: input.plays,
    detectorGrid: c.detectorGrid,
    shownGrid: grid,
    replacedCorrection: c.replaced,
    taggedAt: Date.now(),
  }
  try {
    await (input.round === 'decide' ? putDecideTag(tag) : input.round === 'fresh' ? putFreshTag(tag) : putMarkTag(tag))
    if (markSec != null && grid) {
      const next = setDownbeatAt(grid.bpm, markSec)
      // A tempo he set by hand (÷2/×2/Tap) stays his when this answer only moves the "1" on it (v0.9.45).
      const prev = resolveGridCorrection(await getGridCorrection(c.contentHash).catch(() => null))
      const byHand = prev != null && 'grid' in prev && prev.tempoByHand && Math.abs(prev.grid.bpm - next.bpm) < 1e-6
      await putGridCorrection(c.contentHash, ownerCorrection(next, tag.taggedAt, byHand))
      markOwnerChecked(c.contentHash)
      const { decks, patchDeck } = useStore.getState()
      for (const id of ['A', 'B'] as DeckId[]) {
        if (decks[id].track?.contentHash !== c.contentHash) continue
        // The deck takes the new "1", counted as it already was: the answer was about the bar line, and putting the stored octave back on
        // a deck that load had recounted would show the 75 of a song playing at 150 again (v0.9.45 review).
        const deckBpm = decks[id].bpm
        const counted = deckBpm ? reconcileSavedGrid(next, deckBpm).grid : next
        tempoByHandOnDeck[id] = byHand
        patchDeck(id, { beatGrid: counted, bpm: counted.bpm, beatGridConfirmed: true, barOneUnsure: false })
      }
    }
    return true
  } catch (err) {
    tagFail(`Tag for "${c.name}" was not saved: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

export async function tagSaveVocal(shownHash: string, answer: VocalAnswer, clip: number, clipIndexOffset = 0): Promise<boolean> {
  const c = tagTarget(shownHash)
  if (!c) return false
  const at = c.vocalClips.atSec[clip]
  if (at == null) return false
  try {
    await putVocalTag({
      schema: VOCAL_SCHEMA,
      contentHash: c.contentHash,
      trackId: c.entry.trackId,
      name: c.name,
      genre: c.entry.genre,
      holdout: c.entry.holdout,
      clipIndex: clip + clipIndexOffset,
      atSec: at,
      pick: c.vocalClips.pick[clip],
      answer,
      taggedAt: Date.now(),
    })
    return true
  } catch (err) {
    useStore.getState().setNotice({ text: `Vocal tag for "${c.name}" was not saved: ${err instanceof Error ? err.message : String(err)}`, tone: 'warn', source: 'tagging' })
    return false
  }
}

/** The regions the owner drew on one clip's picture, saved whole (the list as it is now, empty included) beside — never inside — his answer. */
export async function tagSaveVocalMarks(
  shownHash: string,
  clipIndex: number,
  clip: number,
  marks: VocalMarksTag['marks'],
  view: 'voices' | 'all',
): Promise<boolean> {
  const c = tagTarget(shownHash)
  const at = c?.vocalClips.atSec[clip]
  if (!c || at == null) return false
  try {
    await putVocalMarksTag({
      schema: VOCAL_MARKS_SCHEMA,
      contentHash: c.contentHash,
      trackId: c.entry.trackId,
      name: c.name,
      genre: c.entry.genre,
      clipIndex,
      atSec: at,
      marks: [...marks],
      hearsButNoPicture: false, // the button was removed (the owner: he cannot tell, so it answers nothing); the field stays for files already exported
      view,
      taggedAt: Date.now(),
    })
    return true
  } catch (err) {
    useStore.getState().setNotice({ text: `Voice regions for "${c.name}" were not saved: ${err instanceof Error ? err.message : String(err)}`, tone: 'warn', source: 'tagging' })
    return false
  }
}

/** The re-check answer for one clip of the song on screen — beside the first pass, never over it. */
export async function tagSaveVocalReview(shownHash: string, answer: VocalAnswer, rc: ReviewClip): Promise<boolean> {
  const c = tagTarget(shownHash)
  if (!c) return false
  try {
    await putVocalReviewTag({
      schema: VOCAL_REVIEW_SCHEMA,
      contentHash: c.contentHash,
      trackId: c.entry.trackId,
      name: c.name,
      genre: c.entry.genre,
      clipIndex: rc.clipIndex,
      atSec: rc.atSec,
      group: rc.group,
      previousAnswer: rc.previousAnswer,
      answer,
      taggedAt: Date.now(),
    })
    return true
  } catch (err) {
    useStore.getState().setNotice({ text: `Re-check answer for "${c.name}" was not saved: ${err instanceof Error ? err.message : String(err)}`, tone: 'warn', source: 'tagging' })
    return false
  }
}

/** Every tag so far, or `null` with the reason on screen — never an empty list standing in for "could not read". */
export async function tagLoadAll(): Promise<AllTags | null> {
  try {
    return await getAllTags()
  } catch (err) {
    return tagFail(`Saved tags could not be read: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export async function tagExport(): Promise<void> {
  const all = await tagLoadAll()
  if (!all) return
  const { setNotice } = useStore.getState()
  const day = new Date().toISOString().slice(0, 10)
  try {
    const manual = await getAllVocalManual() // throws on a blocked IndexedDB: an empty list there would read as "no marks"
    const r = await saveTagsJson(tagsExportText(all.bar, all.mark, all.vocal, Date.now(), all.decide, all.fresh, all.vocalReview, all.vocalMarks, manual), `deckmix-tags-${day}.json`)
    if (r === 'ok')
      setNotice({
        text: `Exported ${all.mark.length} waveform "1" tags, ${all.bar.length} earlier 4-button "1" tags, ${all.decide.length} tie-break answers, ${all.fresh.length} new-round answers and ${all.vocal.length} vocal tags and ${all.vocalReview.length} vocal re-check answers and ${all.vocalMarks.length} clips with voice regions drawn, and ${manual.length} songs with vocals marked by hand.`,
        tone: 'info',
        source: 'tagging',
      })
  } catch (err) {
    setNotice({ text: `Tags were not exported: ${err instanceof Error ? err.message : String(err)}`, tone: 'warn', source: 'tagging' })
  }
}
