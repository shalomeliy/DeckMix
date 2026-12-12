import { getAllDetectedGrids } from '@/platform/analyze-cache-idb/store'
import { engine } from '@/platform/audio-webaudio/engine'
import { saveTagsJson } from '@/platform/history-export-fsaccess/writer'
import { nextBarLineSec } from '@/core/beatgrid'
import { getVocalManual } from '@/platform/vocal-manual-idb/store'
import { getAllGridCorrections } from '@/platform/grid-corrections-idb/store'
import { compareGrid, gridCheckExportText, type DriftRow } from '@/core/grid-drift'
import { nextInQueue } from '@/core/bar-one-queue'
import {
  STRUCTURE_TARGET,
  currentRoundMarks,
  inStructureGenre,
  singingSpan,
  snapToBar,
  structureHintV2,
  structureMarksExportText,
  structureQueueOrder,
} from '@/core/song-structure'
import { getAllStructureMarks, putStructureMark } from '@/platform/structure-marks-idb/store'
import { resolveGridCorrection } from '@/core/grid-corrections'
import { useStore } from '@/app/state/store'
import type { BeatGrid } from '@/core/types'
import { barOneQ, structQ } from '@/controls/state'
import { ownerCheckedHashes, waitForDeckGrid } from '@/controls/bar-one-queue'
import { sampleNotice } from '@/controls/sample-marks'
import { barSecOf } from '@/controls/transition/start'
import { seekDeck, togglePlay } from '@/controls/transport'
import { loadTrackToDeck } from '@/controls/load'

function structNotice(text: string, tone: 'warn' | 'info' = 'warn') {
  useStore.getState().setNotice({ text, tone, source: 'grid' })
}

function structSet(patch: Partial<NonNullable<ReturnType<typeof useStore.getState>['structureQueue']>>) {
  const q = useStore.getState().structureQueue
  if (q) useStore.getState().setStructureQueue({ ...q, ...patch })
}

function structRemaining(): number {
  return structQ.order.filter((t) => !structQ.visited.has(t.id)).length
}

/** Near the end, where an outro lives: 48 bars before the end (about 90 s at 128 BPM), never before his intro mark. */
function outroListenSec(durationSec: number, grid: BeatGrid, introSec: number | null): number {
  const t = Math.max(introSec ?? 0, durationSec - 48 * barSecOf(grid), 0)
  return nextBarLineSec(t, grid)
}

/** Bars of run-up played before the singing line, so he hears the change into it (or out of it) before he answers. */
const SINGING_LEAD_BARS = 4

/** The singing end is an outro answer only after the intro he gave: an outro has to start after the intro ends. */
function singingEndAfter(introSec: number | null): number | null {
  const end = structQ.singing?.endSec
  return end != null && end > (introSec ?? 0) ? end : null
}

export async function startStructureQueue(): Promise<void> {
  if (useStore.getState().structureQueue || structQ.working) return
  if (useStore.getState().barOneQueue || barOneQ.working) {
    structNotice('"Check the 1" is running. Stop it first, then mark intro/outro.')
    return
  }
  if (structQ.busyRun !== 0) {
    structNotice('The previous run is still finishing its last load. Try again in a moment.')
    return
  }
  if (engine.decks.A.playing || engine.decks.B.playing) {
    structNotice('A deck is playing. Stop both decks first: marking plays each song through the speakers.')
    return
  }
  structQ.working = true
  let checked: Set<string>
  try {
    checked = await ownerCheckedHashes()
    const all = await getAllStructureMarks()
    structQ.marked = new Set(all.map((m) => m.contentHash))
    structQ.roundMarked = currentRoundMarks(all).length
  } catch (err) {
    structNotice(`The saved marks could not be read, so the queue was not started: ${err instanceof Error ? err.message : String(err)}`)
    return
  } finally {
    structQ.working = false
  }
  const tracks = useStore.getState().library.tracks
  structQ.order = structureQueueOrder(tracks, checked, structQ.marked)
  // Songs of the three genres left out, by reason, said at every start: a song missing from the run must never be a silent gap.
  const inGenre = tracks.filter((t) => inStructureGenre(t.genre))
  const unidentified = inGenre.filter((t) => !t.contentHash).length
  const noOne = inGenre.filter((t) => t.contentHash && !checked.has(t.contentHash)).length
  const leftOut = [
    noOne > 0 ? `${noOne} wait for a checked "1" first (use "Check the 1")` : '',
    unidentified > 0 ? `${unidentified} are still being identified` : '',
  ].filter(Boolean)
  structQ.visited = new Set()
  structQ.skipped = 0
  structQ.sameContent = 0
  structQ.noGrid = []
  structQ.intro = undefined
  structQ.run++
  const { decks } = useStore.getState()
  structQ.deckId = decks.A.track == null ? 'A' : decks.B.track == null ? 'B' : 'A'
  if (structQ.order.length === 0) {
    // Say why, by count: a song left out for a missing "1" is not marked, and he has to know that is the reason.
    structNotice(
      inGenre.length === 0
        ? 'No Techno, House or Mizrahi songs in this list.'
        : `Nothing left to mark: ${structQ.marked.size} marked.${leftOut.length > 0 ? ` Of the Techno/House/Mizrahi songs, ${leftOut.join(', ')}.` : ''}`,
      'info',
    )
    return
  }
  structNotice(`${structQ.order.length} songs to mark.${leftOut.length > 0 ? ` Left out for now: ${leftOut.join(', ')}.` : ''}`, 'info')
  useStore.getState().setStructureQueue({ deckId: structQ.deckId, name: '', phase: 'loading', singingSec: null, marked: structQ.roundMarked, skipped: 0, remaining: structQ.order.length })
  await advanceStructure()
}

async function advanceStructure(): Promise<void> {
  const run = structQ.run
  if (structQ.busyRun === run || !useStore.getState().structureQueue) return
  structQ.busyRun = run
  const aborted = () => run !== structQ.run || !useStore.getState().structureQueue
  try {
    for (;;) {
      const track = nextInQueue(structQ.order, structQ.visited)
      const deckId = structQ.deckId
      if (!track) {
        if (engine.decks[deckId].playing) togglePlay(deckId)
        structNotice(`${structSummary()} No more songs to mark.`, structQ.noGrid.length > 0 ? 'warn' : 'info')
        useStore.getState().setStructureQueue(null)
        return
      }
      structQ.visited.add(track.id)
      // A second copy of a song marked earlier in this run (same content, another folder): marks are kept one per content, so marking it
      // again would overwrite the first and count one song twice. Counted in the summary instead of loaded.
      if (track.contentHash && structQ.marked.has(track.contentHash)) {
        structQ.sameContent++
        continue
      }
      structQ.current = track
      structQ.intro = undefined
      if (engine.decks[deckId].playing) togglePlay(deckId)
      structSet({ name: track.title ?? track.name, phase: 'loading', singingSec: null, remaining: structRemaining(), skipped: structQ.skipped })
      await loadTrackToDeck(deckId, track)
      if (aborted()) return
      await waitForDeckGrid(deckId, track.id, aborted)
      if (aborted()) return
      const d = useStore.getState().decks[deckId]
      if (d.track?.id !== track.id) {
        // Something else was loaded on this deck (library, MIDI): loading the next song over it would throw his choice away.
        structNotice(`Another song was loaded on deck ${deckId}, so marking stopped. "${track.title ?? track.name}" stays unmarked.`)
        structQ.run++
        useStore.getState().setStructureQueue(null)
        return
      }
      if (!d.beatGrid) {
        structQ.skipped++
        structQ.noGrid.push(track.title ?? track.name)
        structNotice(`"${track.title ?? track.name}" has no beat grid (it did not load or the analysis found none), so it was skipped.`)
        continue
      }
      // No bands = no guess; the mark is still worth having, and the export says the guess is missing (null) rather than inventing one.
      structQ.hint = d.bands ? structureHintV2(d.bands, d.durationSec, d.beatGrid) : { introEndSec: null, outroStartSec: null }
      structQ.singing = null
      structQ.introFromSinging = false
      if (track.contentHash) {
        try {
          structQ.singing = singingSpan(await getVocalManual(track.contentHash), d.durationSec, d.beatGrid)
        } catch (err) {
          // The shortcut is missing for this song, said once; marking by ear still works.
          structNotice(`Your singing marks for "${track.title ?? track.name}" could not be read, so the "At singing start/end" button is off for it: ${err instanceof Error ? err.message : String(err)}`)
        }
        if (aborted()) return
      }
      const lead = SINGING_LEAD_BARS * barSecOf(d.beatGrid)
      seekDeck(deckId, structQ.singing?.startSec != null ? Math.max(0, structQ.singing.startSec - lead) : 0)
      togglePlay(deckId)
      structSet({ phase: 'intro', remaining: structRemaining(), singingSec: structQ.singing?.startSec ?? null })
      return
    }
  } finally {
    if (structQ.busyRun === run) structQ.busyRun = 0
  }
}

/** 'here' = the mark is where the playhead is now (moved to the nearest bar line); 'none' = the song has no intro / no outro. */
export async function answerStructure(answer: 'here' | 'singing' | 'none' | 'skip'): Promise<void> {
  const q = useStore.getState().structureQueue
  if (!q || q.phase === 'loading' || structQ.working || structQ.busyRun === structQ.run) return
  const deckId = q.deckId
  const st = useStore.getState().decks[deckId]
  const track = structQ.current
  // The mark belongs to the song named on the bar. Another song loaded on this deck meanwhile would get it, so the run ends instead.
  if (!track || st.track?.id !== track.id || !st.beatGrid) {
    structNotice('Another song was loaded on this deck, so the run was stopped and nothing was saved for it.')
    stopStructureQueue()
    return
  }
  if (q.phase === 'outro' && Date.now() < structQ.outroArmedAt) return // the second click of a double-click on the intro button
  if (answer === 'skip') {
    structQ.skipped++
    await advanceStructure()
    return
  }
  if (answer === 'singing' && q.singingSec == null) return
  const grid = st.beatGrid
  // The singing line is snapped again here: a grid fixed after the song loaded would otherwise leave this answer on the old grid's line.
  const at = answer === 'here' ? snapToBar(engine.decks[deckId].position, grid) : answer === 'singing' && q.singingSec != null ? snapToBar(q.singingSec, grid) : null
  if (q.phase === 'intro') {
    structQ.intro = at
    structQ.introFromSinging = answer === 'singing'
    structQ.outroArmedAt = Date.now() + 800
    const end = singingEndAfter(at)
    seekDeck(deckId, end != null ? Math.max(at ?? 0, end - SINGING_LEAD_BARS * barSecOf(grid)) : outroListenSec(st.durationSec, grid, at))
    if (!engine.decks[deckId].playing) togglePlay(deckId)
    structSet({ phase: 'outro', singingSec: end })
    return
  }
  const intro = structQ.intro ?? null
  if (at != null && intro != null && at <= intro) {
    structNotice(`The outro has to start after the intro ends (${Math.floor(intro / 60)}:${String(Math.floor(intro % 60)).padStart(2, '0')}). Press again where the full beat ends.`)
    return
  }
  const hash = st.track?.contentHash
  if (!hash) {
    structNotice('This song is not identified yet, so the mark cannot be saved. Skip it; it comes back next run.')
    return
  }
  structQ.working = true
  structSet({ phase: 'loading' }) // synchronous: a second click finds the buttons off
  try {
    await putStructureMark({
      schema: 1,
      contentHash: hash,
      trackId: track.id,
      name: track.title ?? track.name,
      genre: track.genre,
      introEndSec: intro,
      outroStartSec: at,
      hint: structQ.hint,
      hintVersion: 2,
      barSec: barSecOf(grid),
      fromSinging: { intro: structQ.introFromSinging, outro: answer === 'singing' },
      updatedAt: Date.now(),
    })
  } catch (err) {
    structNotice(`The mark was not saved: ${err instanceof Error ? err.message : String(err)}. Press again or skip.`)
    structSet({ phase: 'outro' })
    return
  } finally {
    structQ.working = false
  }
  structQ.intro = undefined // saved: a Stop from here on must not say this song was left half-marked
  structQ.marked.add(hash)
  structQ.roundMarked++
  structSet({ marked: structQ.roundMarked })
  if (structQ.roundMarked === STRUCTURE_TARGET) structNotice(`${STRUCTURE_TARGET} songs marked. Press "Export" on the bar and send the file; you can also keep going.`, 'info')
  await advanceStructure()
}

/** Moves the playhead by whole bars, so waiting through a long intro or looking back at a missed change takes one press. */
export function jumpStructureBars(bars: number): void {
  const q = useStore.getState().structureQueue
  const grid = q ? useStore.getState().decks[q.deckId].beatGrid : null
  if (!q || !grid || q.phase === 'loading') return
  const d = useStore.getState().decks[q.deckId]
  seekDeck(q.deckId, Math.min(Math.max(0, engine.decks[q.deckId].position + bars * barSecOf(grid)), Math.max(0, d.durationSec - 1)))
}

function structSummary(): string {
  const names = structQ.noGrid.slice(0, 3).map((n) => `"${n}"`).join(', ')
  const noGrid = structQ.noGrid.length > 0 ? ` No beat grid, so not shown: ${names}${structQ.noGrid.length > 3 ? ` and ${structQ.noGrid.length - 3} more` : ''}.` : ''
  const same = structQ.sameContent > 0 ? ` ${structQ.sameContent} copies of a song already marked were passed over.` : ''
  return `Marked ${structQ.roundMarked} this round (${structQ.marked.size} in all), skipped ${structQ.skipped} this run.${same}${noGrid}`
}

export function stopStructureQueue(): void {
  const q = useStore.getState().structureQueue
  if (!q) return
  structQ.run++
  if (engine.decks[q.deckId].playing) togglePlay(q.deckId)
  const half = structQ.working
    ? ' The song you were on was being saved; check the count on the next start.'
    : structQ.intro !== undefined ? ' The song you were on had only its intro marked, so nothing was saved for it.' : ''
  structNotice(`Stopped. ${structSummary()}${half}`, 'info')
  useStore.getState().setStructureQueue(null)
}

export async function exportStructureMarks(): Promise<void> {
  const day = new Date().toISOString().slice(0, 10)
  try {
    const all = await getAllStructureMarks()
    if (all.length === 0) {
      structNotice('No intro/outro marks to export yet.', 'info')
      return
    }
    const r = await saveTagsJson(structureMarksExportText(all, Date.now()), `deckmix-structure-marks-${day}.json`)
    if (r === 'ok') structNotice(`Exported intro/outro marks of ${all.length} songs.`, 'info')
  } catch (err) {
    structNotice(`The intro/outro marks were not exported: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * v0.9.69 experiment: every grid he fixed by hand against what the analyzer detected for the same file. Songs whose record cannot be
 * used are counted in `refused` (with the first reason), never dropped; a corrected song with no current-version detection stays in
 * the rows as `no-detection`.
 */
export async function loadGridCheckRows(): Promise<{ rows: DriftRow[]; refused: number; firstRefusal: string | null; detectorRecords: number }> {
  const [stored, detected] = await Promise.all([getAllGridCorrections(), getAllDetectedGrids()])
  const names = new Map<string, string>()
  for (const t of useStore.getState().library.tracks) if (t.contentHash && !names.has(t.contentHash)) names.set(t.contentHash, t.title ?? t.name)
  const rows: DriftRow[] = []
  let refused = 0
  let firstRefusal: string | null = null
  let detectorRecords = 0
  for (const { contentHash, value } of stored) {
    const source = (value as { source?: string } | null)?.source
    if (source === 'detector') {
      detectorRecords++
      continue
    }
    // Anything that is not a readable owner record is counted as refused (a damaged one that lost `source` included), never skipped.
    const r = resolveGridCorrection(value)
    if (!r || 'refused' in r) {
      refused++
      firstRefusal ??= r ? r.refused : 'empty record'
      continue
    }
    const d = detected.get(contentHash)
    rows.push(
      compareGrid({
        contentHash,
        name: names.get(contentHash) ?? null,
        hand: { ...r.grid, tempoByHand: r.tempoByHand },
        detected: d?.grid ?? null,
        durationSec: d?.durationSec ?? null,
      }),
    )
  }
  return { rows, refused, firstRefusal, detectorRecords }
}

export async function exportGridCheck(): Promise<void> {
  const day = new Date().toISOString().slice(0, 10)
  try {
    const { rows } = await loadGridCheckRows()
    if (rows.length === 0) {
      sampleNotice('אין עדיין רשתות שתיקנת ביד לייצא.', 'info')
      return
    }
    const r = await saveTagsJson(gridCheckExportText(rows, Date.now()), `deckmix-grid-check-${day}.json`)
    if (r === 'ok') sampleNotice(`יוצאה השוואת רשת הקצב של ${rows.length} שירים.`, 'info')
  } catch (err) {
    sampleNotice(`השוואת הרשת לא יוצאה: ${err instanceof Error ? err.message : String(err)}`)
  }
}
