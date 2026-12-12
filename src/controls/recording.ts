import { engine } from '@/platform/audio-webaudio/engine'
import type { RecorderTap } from '@/platform/audio-webaudio/recorder-tap'
import {
  buildCueSheet,
  detectRecordingGap,
  estimateSecondsRemaining,
  MASTER_RECORDING_MAX_SEC,
  mergeChunks,
  segmentFileNames,
  splitByTrackBoundaries,
} from '@/core/recording'
import { encodeWav } from '@/core/wav'
import { saveMasterRecording, saveSplitMasterRecording } from '@/platform/recorder-fsaccess/writer'
import { formatSetHistory } from '@/core/set-history'
import { saveSetHistoryText } from '@/platform/history-export-fsaccess/writer'
import { useStore } from '@/app/state/store'
import { initAudio } from '@/controls/engine'

// ————————————————————————————————————————————————————————————————
// Recording (v0.7.5) — tap `masterPostFx`, accumulate PCM, write WAV. This
// first cut (PLAN.md step 4) is deliberately headless: no store, no UI, no
// save dialog — just proof the tap survives a real start-to-stop cycle
// before anything is built on top of it. `saveRecordedMaster`/UI wiring
// land in later steps of the same version.
// ————————————————————————————————————————————————————————————————

let masterRecordingTap: RecorderTap | null = null
/** One entry per delivered chunk, each `[left, right]` — kept as a list of chunks, not one growing array, so a mid-recording allocation failure loses only the newest chunk, not the whole take. */
let masterRecordingChunks: Float32Array[][] = []
let masterRecordingSampleRate = 0
let masterRecordingFrames = 0

export async function startRecordMaster(): Promise<void> {
  if (masterRecordingTap) return
  await initAudio()
  masterRecordingChunks = []
  masterRecordingFrames = 0
  masterRecordingSampleRate = engine.ctx.sampleRate
  const tap = await engine.createMasterTap()
  tap.onChunk = (chunk) => {
    masterRecordingChunks.push(chunk.channels)
    masterRecordingFrames += chunk.frameCount
    const bytesRecorded = masterRecordingFrames * 2 * 2 // stereo, 16-bit — matches what encodeWav will actually write
    useStore.getState().patchRecording({ bytesRecorded })
    // The cap is named, not a crash: hitting it stops the recording exactly
    // like a manual stop, with everything captured so far still there to
    // save. Never guessed at — `core/recording.ts`'s constant is the one
    // source of truth for "how long is too long".
    if (estimateSecondsRemaining(bytesRecorded, MASTER_RECORDING_MAX_SEC, masterRecordingSampleRate, 2) <= 0) {
      void stopRecordMaster()
      useStore.getState().setNotice({
        text: `Recording stopped automatically after reaching the ${Math.round(MASTER_RECORDING_MAX_SEC / 60)}-minute limit — everything up to that point is still here to save.`,
        tone: 'warn',
        source: 'recording',
      })
    }
  }
  masterRecordingTap = tap
  useStore.getState().patchRecording({
    active: 'master',
    startedAt: Date.now(),
    bytesRecorded: 0,
    savedState: 'idle',
    trackBoundariesSec: [],
  })
}

export async function stopRecordMaster(): Promise<void> {
  const tap = masterRecordingTap
  if (!tap) return
  masterRecordingTap = null
  await tap.stop()
  const totalFrames = masterRecordingChunks.reduce((sum, chs) => sum + (chs[0]?.length ?? 0), 0)
  const seconds = masterRecordingSampleRate ? totalFrames / masterRecordingSampleRate : 0
  console.log(
    `[recording] stopped — ${masterRecordingChunks.length} chunks, ${totalFrames} frames @ ${masterRecordingSampleRate}Hz (${seconds.toFixed(2)}s)`,
  )
  // The capture path itself can't tell if the AudioContext was ever
  // suspended (a backgrounded tab, QA risk from v0.7.5 — never reproduced,
  // never ruled out either): `RecorderTap` only ever sees the chunks it was
  // actually handed. Wall-clock time elapsed versus audio-time captured is
  // the one signal that can catch it after the fact, so this is checked on
  // every stop rather than left as a silent maybe.
  const startedAt = useStore.getState().recording.startedAt
  if (startedAt != null) {
    const wallClockSec = (Date.now() - startedAt) / 1000
    const gap = detectRecordingGap(wallClockSec, totalFrames, masterRecordingSampleRate)
    if (gap != null) {
      useStore.getState().setNotice({
        text: `Recording stopped — about ${gap.toFixed(0)}s of audio is missing compared to how long it ran. The browser may have suspended audio while the tab was in the background; check the file before relying on it.`,
        tone: 'warn',
        source: 'recording',
      })
    }
  }
  useStore.getState().patchRecording({ active: null, savedState: totalFrames > 0 ? 'unsaved' : 'idle' })
}

/**
 * Marks a track boundary at the current recording position (v0.7.5's own
 * dedicated control — not the per-deck hot cues, which are per-track and
 * don't span a whole set). Uses the exact frame count captured so far, not
 * wall-clock time, so it lines up exactly with `splitByTrackBoundaries`
 * regardless of any scheduling jitter between "now" and the last chunk.
 */
export function markRecordingTrackBoundary(): void {
  if (useStore.getState().recording.active !== 'master') return
  const sec = masterRecordingSampleRate ? masterRecordingFrames / masterRecordingSampleRate : 0
  useStore.getState().patchRecording({
    trackBoundariesSec: [...useStore.getState().recording.trackBoundariesSec, sec],
  })
}

/**
 * Encodes whatever is in the module-level buffer and opens the save dialog.
 * `'cancelled'` (the owner closed the dialog) leaves the buffer exactly as
 * it was — per the spec, canceling must never silently discard a
 * recording.
 */
export async function saveRecordedMaster(): Promise<'ok' | 'cancelled' | 'empty'> {
  if (masterRecordingChunks.length === 0) return 'empty'
  const channels = mergeChunks(masterRecordingChunks)
  const boundaries = useStore.getState().recording.trackBoundariesSec
  try {
    const result =
      boundaries.length === 0
        ? await saveMasterRecording(
            encodeWav(channels, masterRecordingSampleRate),
            `deckmix-recording-${new Date().toISOString().replace(/[:.]/g, '-')}.wav`,
          )
        : await saveSplitRecording(channels, boundaries)
    if (result === 'ok') {
      masterRecordingChunks = []
      masterRecordingFrames = 0
      useStore.getState().patchRecording({ savedState: 'saved', bytesRecorded: 0, trackBoundariesSec: [] })
      useStore.getState().setNotice({
        text: boundaries.length === 0 ? 'Recording saved.' : `Recording saved — split into ${boundaries.length + 1} tracks.`,
        tone: 'info',
        source: 'recording',
      })
    }
    return result
  } catch (err) {
    console.error('[recording] save failed — recording kept in memory', err)
    useStore.getState().setNotice({
      text: `Recording couldn't be saved — it's still here, try again. (${err instanceof Error ? err.message : String(err)})`,
      tone: 'warn',
      source: 'recording',
    })
    throw err
  }
}

/**
 * Builds the shareable setlist text (v0.8.3) from every track loaded this
 * session and opens the save dialog — same `try`/`catch`/`setNotice` shape
 * as `saveRecordedMaster`. `'empty'` (nothing loaded yet) is checked before
 * the dialog even opens, so canceling and "nothing to export" stay visibly
 * different outcomes.
 */
export async function exportSetHistory(): Promise<'ok' | 'cancelled' | 'empty'> {
  const entries = useStore.getState().history
  if (entries.length === 0) return 'empty'
  const text = formatSetHistory(entries, new Date())
  try {
    const result = await saveSetHistoryText(text, `deckmix-setlist-${new Date().toISOString().slice(0, 10)}.txt`)
    if (result === 'ok') {
      useStore.getState().setNotice({ text: 'Setlist saved.', tone: 'info', source: 'history' })
    }
    return result
  } catch (err) {
    console.error('[history] export failed', err)
    useStore.getState().setNotice({
      text: `Setlist couldn't be saved — try again. (${err instanceof Error ? err.message : String(err)})`,
      tone: 'warn',
      source: 'history',
    })
    throw err
  }
}

/** Slices the merged channels at each track boundary and writes one WAV per segment plus a cue sheet, all named from the same `segmentFileNames` list. */
async function saveSplitRecording(channels: Float32Array[], boundariesSec: number[]): Promise<'ok' | 'cancelled'> {
  const totalFrames = channels[0]?.length ?? 0
  const segments = splitByTrackBoundaries(totalFrames, boundariesSec, masterRecordingSampleRate)
  const names = segmentFileNames(segments.length)
  const files = segments.map((seg, i) => ({
    name: names[i],
    bytes: encodeWav(
      channels.map((ch) => ch.subarray(seg.startFrame, seg.endFrame)),
      masterRecordingSampleRate,
    ),
  }))
  const cueSheetText = buildCueSheet(segments, masterRecordingSampleRate)
  return saveSplitMasterRecording(files, cueSheetText)
}

/** Explicit discard — never called automatically. The owner's own "delete" action on an unsaved recording. */
export function discardRecordedMaster(): void {
  masterRecordingChunks = []
  masterRecordingFrames = 0
  useStore.getState().patchRecording({ savedState: 'idle', bytesRecorded: 0, trackBoundariesSec: [] })
}
