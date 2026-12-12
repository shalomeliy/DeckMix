import { engine } from '@/platform/audio-webaudio/engine'
import type { RecorderTap } from '@/platform/audio-webaudio/recorder-tap'
import { estimateSecondsRemaining, mergeChunks, SAMPLER_CAPTURE_MAX_SEC } from '@/core/recording'
import { encodeWav } from '@/core/wav'
import { deckRate } from '@/core/constants'
import { readTrackData } from '@/platform/source-fsaccess/library'
import { hashBytes } from '@/platform/source-fsaccess/hash'
import { isSamplerMode, isSamplerSlotOccupied, samplerSyncRate, SAMPLER_SLOT_COUNT, type SamplerMode } from '@/core/sampler'
import { deleteRecordingBlob, getRecordingBlob, saveRecordingBlob } from '@/platform/sampler-recordings-idb/store'
import {
  exportSamplerBankToFile,
  getSamplerBank,
  importSamplerBankFromFile,
  saveSamplerBank,
  type StoredSamplerBank,
} from '@/platform/sampler-idb/store'
import { exportSamplerBankWithRecordings, importSamplerBankWithRecordings } from '@/platform/sampler-bank-fsaccess/store'
import { useStore } from '@/app/state/store'
import type { Track } from '@/core/types'
import { cfg } from '@/controls/state'
import { ensureSyncLoop } from '@/controls/sync'
import { initAudio } from '@/controls/engine'

// ————————————————————————————————————————————————————————————————
// Sampler bank (v0.6.0) — one global 16-slot bank, reached from either
// deck's pad grid in Sampler mode (`pressPad` in `controls/pads.ts` resolves the physical
// pad + SHIFT into an absolute slot index and calls `pressSamplerPad`).
// Loading is drag-and-drop from the library (`PadGrid.tsx`, same
// `application/x-soundgrid-track` payload `Deck.tsx`'s own drop zone
// reads) — recording a slot from the master bus is ROADMAP.md's other
// v0.6.0 load path and is deliberately not built here; see HANDOFF.md.
// ————————————————————————————————————————————————————————————————

let persistBankTimer = 0
/** Debounced — a gain knob drag fires many times a second, and a write per tick would hammer IndexedDB for no benefit over the value it settles on. */
function schedulePersistSamplerBank() {
  window.clearTimeout(persistBankTimer)
  persistBankTimer = window.setTimeout(() => void persistSamplerBank(), 400)
}

export async function persistSamplerBank(): Promise<void> {
  const { sampler, setNotice } = useStore.getState()
  const bank: StoredSamplerBank = sampler.slots.map((s) =>
    s.contentHash || s.recordingId
      ? {
          contentHash: s.contentHash,
          recordingId: s.recordingId,
          trackName: s.trackName ?? '',
          bpm: s.bpm,
          mode: s.mode,
          gain: s.gain,
          syncEnabled: s.syncEnabled,
        }
      : null,
  )
  try {
    await saveSamplerBank(bank)
  } catch (err) {
    console.error('sampler bank save failed', err)
    setNotice({
      text: `Sampler bank didn't save — ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'sampler',
    })
  }
}

// `initAudio()` only runs on the first user gesture (loading a deck,
// pressing a pad, the output picker) — but the library's own boot-time
// folder restore (`Library.tsx`) runs unattended, no gesture needed, and
// used to call `resolveSamplerSlots` before this had ever run. Every saved
// slot still had no `contentHash` to match against, so the whole bank came
// back silently empty on a plain page reload: no error, no notice, exactly
// the silent skip this project forbids. Guarded here (not at each call
// site) so `resolveSamplerSlots` can simply require it finished, from
// *either* trigger, without caring which one got there first.
let samplerBankMetaRestored: Promise<void> | null = null

/** Boot-time restore, metadata only (v0.6.0) — sets every saved slot's name/mode/gain/sync/bpm immediately so the bank looks right before the library has even scanned. The actual audio for each slot is loaded separately by `resolveSamplerSlots`, once tracks exist to match against. Idempotent: safe to call from both `initAudio()` and `resolveSamplerSlots()` — the second call is a no-op. */
export function restoreSamplerBankMeta(): Promise<void> {
  if (!samplerBankMetaRestored) {
    samplerBankMetaRestored = (async () => {
      const bank = await getSamplerBank()
      if (!bank.length) return
      const { patchSamplerSlot } = useStore.getState()
      bank.forEach((s, i) => {
        if (!s) return
        patchSamplerSlot(i, {
          trackName: s.trackName,
          contentHash: s.contentHash,
          recordingId: s.recordingId,
          bpm: s.bpm,
          mode: s.mode,
          gain: s.gain,
          syncEnabled: s.syncEnabled,
        })
        engine.sampler.setGain(i, s.gain)
      })
    })()
  }
  return samplerBankMetaRestored
}

/**
 * Re-resolves every saved-but-not-yet-loaded slot (`contentHash` set,
 * `trackId` still null) against the tracks currently on screen. Called
 * repeatedly during a scan (`Library.tsx`) as more tracks get an identity —
 * right after the synchronous scan, again on every analysis patch that
 * carries a fresh `contentHash`, and once more after the whole tag+analysis
 * pass settles — the same "post-scan enrichment pass" shape
 * `applyGenreOverrides` already uses, just repeated instead of one-shot.
 *
 * `silent` exists because most of those calls happen *before* the library
 * has finished getting identities: a slot with no match yet almost always
 * just means its track hasn't been hashed by the analysis queue yet, not
 * that it is genuinely missing. Reporting "couldn't be matched" on every
 * early call would flash a scary, wrong warning on every real scan (found
 * live: the exact "couldn't be matched" notice fired the instant a saved
 * bank existed, self-corrected a few seconds later, and read exactly like
 * the bug this function exists to fix). A slot that stays unresolved is
 * still always named in a notice — from the one call each scan makes with
 * `silent: false`, once every track that could get an identity has one.
 */
/**
 * Slots with a resolve load in flight. `Library.tsx` fires several resolves
 * during one boot scan without waiting (after the scan, per analysis patch,
 * at the end), and since v0.12.1 they no longer queue behind the first touch —
 * so without this each one read, hashed and decoded the same whole track at
 * once, and a late duplicate `loadSlot` cut off a pad already playing.
 */
const samplerSlotLoads = new Set<number>()

export async function resolveSamplerSlots(opts: { silent?: boolean } = {}): Promise<void> {
  // Metadata (`contentHash`/`recordingId` per slot) has to be in the store
  // before this can match anything — see `restoreSamplerBankMeta`'s doc
  // comment. A no-op once it has already run, from here or from `initAudio()`.
  await restoreSamplerBankMeta()
  const { sampler, library, setNotice } = useStore.getState()
  let unresolved = 0
  let recordingFailed = 0
  for (let i = 0; i < sampler.slots.length; i++) {
    const slot = sampler.slots[i]
    if (slot.trackId || engine.sampler.hasBuffer(i) || samplerSlotLoads.has(i)) continue
    // A recorded slot (v0.7.5) resolves from its own stored blob, not from
    // the library scan this function otherwise exists for — it has no
    // `contentHash` to match against, and doesn't need one.
    if (slot.recordingId) {
      samplerSlotLoads.add(i)
      try {
        if (!(await loadSamplerSlotRecording(i, slot.recordingId))) recordingFailed++
      } finally {
        samplerSlotLoads.delete(i)
      }
      continue
    }
    if (!slot.contentHash) continue
    const track = library.tracks.find((t) => t.contentHash === slot.contentHash)
    if (!track) {
      unresolved++
      continue
    }
    samplerSlotLoads.add(i)
    try {
      await loadSamplerSlotAudio(i, track, { keepSavedSettings: true })
    } finally {
      samplerSlotLoads.delete(i)
    }
  }
  if (!opts.silent && (unresolved > 0 || recordingFailed > 0)) {
    const parts: string[] = []
    if (unresolved > 0) {
      parts.push(
        `${unresolved} sampler slot${unresolved === 1 ? '' : 's'} from your saved bank couldn't be matched to a file in this library — they'll fill in once the right folder is scanned.`,
      )
    }
    if (recordingFailed > 0) {
      parts.push(
        `${recordingFailed} sampler recording${recordingFailed === 1 ? '' : 's'} couldn't be loaded — the saved audio is missing or unreadable.`,
      )
    }
    setNotice({ text: parts.join(' '), tone: 'warn', source: 'sampler' })
  }
}

/**
 * Resolves a live-recorded slot (v0.7.5) from its stored WAV blob —
 * independent of library scanning, unlike `loadSamplerSlotAudio`'s
 * `contentHash`-matched path. Returns `false` rather than throwing on a
 * missing/corrupt blob so the caller can count and name the failure,
 * per this project's central rule.
 */
async function loadSamplerSlotRecording(index: number, recordingId: string): Promise<boolean> {
  // No `initAudio()` here — see the note in `loadSamplerSlotAudio`.
  const blob = await getRecordingBlob(recordingId)
  if (!blob) return false
  try {
    const data = await blob.arrayBuffer()
    const buffer = await engine.decode(data)
    engine.sampler.loadSlot(index, buffer)
    engine.sampler.setGain(index, useStore.getState().sampler.slots[index].gain)
    return true
  } catch (err) {
    console.error('sampler recording decode failed', err)
    return false
  }
}

/** Decode + load one slot's audio, shared by a fresh drag-drop load and a saved-bank resolve. `keepSavedSettings` is only true from `resolveSamplerSlots`: the saved mode/gain/sync/bpm are already on the slot from `restoreSamplerBankMeta` and must not be clobbered by the freshly re-scanned track's own tag values. */
async function loadSamplerSlotAudio(
  index: number,
  track: Track,
  opts: { keepSavedSettings: boolean } = { keepSavedSettings: false },
): Promise<void> {
  // Only a fresh load waits for the engine. A saved-bank resolve runs at boot,
  // before anyone has touched the page, and Chrome holds `resume()` until the
  // first touch — so awaiting it here parked `resolveSamplerSlots` on slot 1
  // and every slot after it stayed empty until a click (debt since 23/09,
  // reproduced by scripts/verify-sampler-no-gesture.mjs). Decoding and
  // handing a slot its buffer work on a suspended context; only playing needs
  // it running, and `pressSamplerPad` starts the engine before it plays.
  if (!opts.keepSavedSettings) await initAudio()
  const { patchSamplerSlot, setNotice, clearNotice } = useStore.getState()
  clearNotice('sampler')
  // Dropping a library track onto a slot that held a live recording (v0.7.5)
  // replaces it — the old blob is now unreachable from any slot, so it's
  // deleted rather than left as an orphan in IndexedDB.
  const previousRecordingId = useStore.getState().sampler.slots[index].recordingId
  if (previousRecordingId) void deleteRecordingBlob(previousRecordingId)
  let buffer: AudioBuffer
  let contentHash: string | undefined
  try {
    const data = await readTrackData(track)
    // Hashed before decode — `decodeAudioData` neuters its input buffer per
    // spec, same ordering `loadTrackToDeck` uses and for the same reason.
    try {
      contentHash = await hashBytes(data)
    } catch (hashErr) {
      console.error('sampler slot hash failed', hashErr)
    }
    buffer = await engine.decode(data)
  } catch (err) {
    console.error('sampler slot load failed', err)
    setNotice({
      text: `"${track.name}" didn't load into sampler slot ${index + 1} — ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'sampler',
    })
    return
  }
  engine.sampler.loadSlot(index, buffer)
  // A fresh `GainNode` defaults to 1.0, not this slot's own fader value —
  // without this, a brand-new drag-and-drop load plays at full volume while
  // the on-screen knob still reads its actual (often lower) value, until the
  // owner happens to nudge it once. Re-applying the slot's current gain
  // (whatever it already was — `clearSamplerSlot` deliberately preserves it
  // across a reload) is what keeps the engine and the store in agreement.
  engine.sampler.setGain(index, useStore.getState().sampler.slots[index].gain)
  patchSamplerSlot(index, {
    trackId: track.id,
    contentHash,
    recordingId: undefined,
    // A resolve-from-saved-bank must not clobber the name — `restoreSamplerBankMeta`
    // already put the saved (possibly renamed) `trackName` on this slot, and
    // overwriting it here with the track's own title would silently undo a
    // rename on every reload. A genuinely fresh drag-and-drop load has no
    // saved name to protect, so it takes the track's own title as before.
    ...(opts.keepSavedSettings ? {} : { trackName: track.title ?? track.name, bpm: track.bpm ?? undefined }),
    playing: false,
  })
  if (!opts.keepSavedSettings) schedulePersistSamplerBank()
}

/** Drag a library track onto a sampler pad — the only load path this version builds (see the section banner above). Replaces whatever was in the slot, same as dropping a track onto a deck. */
export async function loadSamplerSlot(index: number, track: Track): Promise<void> {
  await loadSamplerSlotAudio(index, track)
}

/**
 * Alt+click rename (`PadGrid.tsx`'s `SamplerPads`, same gesture
 * `renameHotCue` already uses) — the owner's own request. Unlike a hot cue,
 * a sample carries no position to re-append, so a blank save just falls
 * back to the loaded track's own title rather than leaving the pad unlabeled.
 */
export function renameSamplerSlot(index: number, name: string) {
  const { sampler, library, patchSamplerSlot } = useStore.getState()
  const slot = sampler.slots[index]
  if (!isSamplerSlotOccupied(slot)) return
  const trimmed = name.trim()
  const track = library.tracks.find((t) => t.id === slot.trackId)
  const fallback = (track && (track.title ?? track.name)) || slot.trackName || `Slot ${index + 1}`
  patchSamplerSlot(index, { trackName: trimmed || fallback })
  schedulePersistSamplerBank()
}

/** Empties a slot. The slot's own gain/mode/sync survive — a fader position on real gear doesn't reset when you eject the sample. A recorded slot's blob is deleted from IndexedDB too (v0.7.5) — otherwise it just sits there forever, an orphan nothing ever points to again. */
export function clearSamplerSlot(index: number) {
  engine.sampler.unloadSlot(index)
  const slot = useStore.getState().sampler.slots[index]
  if (slot.recordingId) void deleteRecordingBlob(slot.recordingId)
  useStore.getState().patchSamplerSlot(index, {
    trackId: null,
    trackName: null,
    contentHash: undefined,
    recordingId: undefined,
    bpm: undefined,
    playing: false,
  })
  schedulePersistSamplerBank()
}

/**
 * Live-record a free slot from the master bus (v0.7.5) — a second load path
 * alongside drag-and-drop, sharing the same `masterPostFx` tap the master
 * recording uses. Keyed by slot index so several slots (and a master
 * recording) can capture at once, each with its own tap and no shared state.
 */
const samplerCaptures = new Map<number, { tap: RecorderTap; chunks: Float32Array[][]; sampleRate: number }>()

/** No-op on an occupied slot or one already capturing — the spec's "never overwrite, empty slots only" rule, enforced here rather than trusted to the UI that calls it. */
export async function startSamplerCapture(index: number): Promise<void> {
  const slot = useStore.getState().sampler.slots[index]
  if (isSamplerSlotOccupied(slot) || samplerCaptures.has(index)) return
  await initAudio()
  const sampleRate = engine.ctx.sampleRate
  const tap = await engine.createMasterTap()
  const chunks: Float32Array[][] = []
  let frames = 0
  tap.onChunk = (chunk) => {
    chunks.push(chunk.channels)
    frames += chunk.frameCount
    // Same named-not-crashed cap as the master recording — a forgotten
    // "Stop" must not quietly turn a pad into an unbounded in-memory
    // buffer (found missing here, though present for master recording, in
    // change-reviewer's pass on this version).
    const bytesRecorded = frames * 2 * 2
    if (estimateSecondsRemaining(bytesRecorded, SAMPLER_CAPTURE_MAX_SEC, sampleRate, 2) <= 0) {
      void stopSamplerCapture(index)
      useStore.getState().setNotice({
        text: `Recording on sampler slot ${index + 1} stopped automatically after reaching the ${Math.round(SAMPLER_CAPTURE_MAX_SEC / 60)}-minute limit.`,
        tone: 'warn',
        source: 'sampler',
      })
    }
  }
  samplerCaptures.set(index, { tap, chunks, sampleRate })
  useStore.getState().patchSampler({ armedSlot: index })
}

/**
 * Stops the capture, loads it into the engine immediately (playable within
 * the same set, per spec), and persists the bytes so it survives a reload —
 * `sampler-idb/store.ts`'s existing bank only ever stored a `contentHash`,
 * which a live recording doesn't have.
 */
export async function stopSamplerCapture(index: number): Promise<void> {
  const capture = samplerCaptures.get(index)
  if (!capture) return
  samplerCaptures.delete(index)
  useStore.getState().patchSampler({ armedSlot: null })
  await capture.tap.stop()

  const totalFrames = capture.chunks.reduce((sum, chs) => sum + (chs[0]?.length ?? 0), 0)
  if (totalFrames === 0) return // nothing captured — leave the slot empty, not a zero-length "recording"

  const channels = mergeChunks(capture.chunks)
  const buffer = engine.sampler.buildBuffer(channels, capture.sampleRate)
  engine.sampler.loadSlot(index, buffer)
  engine.sampler.setGain(index, useStore.getState().sampler.slots[index].gain)

  const recordingId = crypto.randomUUID()
  const wavBytes = encodeWav(channels, capture.sampleRate)
  try {
    // Same generic-vs-SharedArrayBuffer strictness gap as
    // `recorder-fsaccess/writer.ts` — `core/wav.ts` always backs this with a
    // plain `ArrayBuffer`, so the cast is safe.
    await saveRecordingBlob(recordingId, new Blob([wavBytes as unknown as BlobPart], { type: 'audio/wav' }))
  } catch (err) {
    // The recording still plays for the rest of this session (already
    // loaded into the engine above) — only persistence failed, so this
    // degrades visibly rather than losing the take outright.
    console.error('sampler recording save failed', err)
    useStore.getState().setNotice({
      text: `Recording on sampler slot ${index + 1} will disappear on reload — it couldn't be saved (${err instanceof Error ? err.message : String(err)}).`,
      tone: 'warn',
      source: 'sampler',
    })
  }

  const existingRecordings = useStore.getState().sampler.slots.filter((s) => s.recordingId).length
  useStore.getState().patchSamplerSlot(index, {
    trackId: null,
    contentHash: undefined,
    recordingId,
    trackName: `Recording ${existingRecordings + 1}`,
    bpm: undefined,
    playing: false,
  })
  // Not the debounced scheduler used elsewhere for rapid UI drags (gain,
  // mode) — a fresh recording is a rare, deliberate, high-value event, and
  // the audio blob above is already durably saved. Persisting the bank
  // metadata immediately, not 400ms later, is what keeps "which slot points
  // to this blob" from being lost if the tab closes right after stopping.
  await persistSamplerBank()
}

export function setSamplerSlotMode(index: number, mode: SamplerMode) {
  const { sampler, patchSamplerSlot, setNotice } = useStore.getState()
  const slot = sampler.slots[index]
  if (slot.mode === mode) return
  // Leaving Loop while it's playing must stop it audibly and say so — the
  // same rule `setPadMode` already applies when a deck leaves Loop mode
  // with a loop running: a mode switch that keeps sounding behind a grid
  // that no longer shows it is exactly the silent-skip this project forbids.
  if (slot.mode === 'loop' && slot.playing) {
    engine.sampler.stopVoice(index)
    setNotice({
      text: `Sampler slot ${index + 1} stopped — switched away from Loop.`,
      tone: 'warn',
      source: 'sampler',
    })
    patchSamplerSlot(index, { mode, playing: false })
  } else {
    patchSamplerSlot(index, { mode })
  }
  schedulePersistSamplerBank()
}

export function setSamplerGain(index: number, v: number) {
  engine.sampler.setGain(index, v)
  useStore.getState().patchSamplerSlot(index, { gain: v })
  schedulePersistSamplerBank()
}

/**
 * Toggling Sync must reach whatever is already sounding, not just the next
 * press — turning it off mid-playback and leaving the voice at its last
 * synced rate would directly contradict `samplerSyncRate`'s own contract
 * ("a slot that cannot compute a real ratio plays at its own natural
 * speed"), and turning it on would otherwise only take effect on the next
 * trigger.
 */
export function setSamplerSyncEnabled(index: number, on: boolean) {
  const { sampler, decks, masterDeckId, patchSamplerSlot } = useStore.getState()
  const slot = sampler.slots[index]
  patchSamplerSlot(index, { syncEnabled: on })
  if (slot.playing) {
    const master = masterDeckId ? decks[masterDeckId] : null
    const masterBpm = master?.bpm ? master.bpm * deckRate(master.baseRate, master.tempo, cfg.current.tempoRange) : null
    engine.sampler.setRate(index, samplerSyncRate(masterBpm, slot.bpm, on))
    if (on && slot.mode === 'loop') ensureSyncLoop()
  }
  schedulePersistSamplerBank()
}

/**
 * The choke-point for every sampler pad press, `index` already resolved to
 * an absolute 0-15 slot by `pressPad`. Always returns a release closure —
 * a no-op for One-shot/Loop, and Gated's actual stop — same shape as
 * `pressPad`'s own contract for Loop Roll.
 */
export function pressSamplerPad(index: number): () => void {
  if (useStore.getState().audioReady) return pressSamplerPadNow(index)
  // Since v0.12.1 a saved slot holds its audio before the engine has ever
  // started (see `loadSamplerSlotAudio`), so a pad can be the very first thing
  // pressed. Triggering into the still-suspended context lit the pad and made
  // no sound, and a one-shot never un-lit (`onSlotEnded` is wired there).
  // Even where the browser lets audio start untouched, the sampler volume had
  // not been applied yet. So the press starts the engine and plays once it
  // runs. If the browser holds the start (no touch on the page yet), the
  // screen says so and points at "Start audio engine" — measured in the test
  // Chromium (scripts/verify-sampler-no-gesture.mjs): a later click elsewhere
  // did NOT release a start the browser already held. And a
  // pad that waited that long does not go off by itself when the engine does
  // start: a sample firing seconds after the press is worse than none.
  let release: (() => void) | null = null
  let released = false
  let waitingShown = false
  const waitText = 'The sound engine is off — press "Start audio engine" at the top, then press the pad again.'
  const waitTimer = window.setTimeout(() => {
    waitingShown = true
    useStore.getState().setNotice({ text: waitText, tone: 'warn', source: 'sampler' })
  }, 400)
  void initAudio().then(() => {
    window.clearTimeout(waitTimer)
    if (waitingShown) {
      // Only our own message — another sampler warning set meanwhile stays.
      const { notice, setNotice } = useStore.getState()
      if (notice?.text === waitText) setNotice(null)
      return
    }
    // Played even if the pad was already let go: a quick tap on a One-shot
    // must still fire. A Gated pad let go before the engine ran plays nothing
    // (triggering it only to stop it at once was an audible blip).
    if (released && useStore.getState().sampler.slots[index].mode === 'gated') return
    const r = pressSamplerPadNow(index)
    if (released) r()
    else release = r
  })
  return () => {
    released = true
    release?.()
  }
}

function pressSamplerPadNow(index: number): () => void {
  const { sampler, decks, masterDeckId, setNotice } = useStore.getState()
  const slot = sampler.slots[index]
  // Occupancy (`trackId` OR `recordingId`, v0.7.5) and the engine actually
  // holding a buffer for this index are set together, in
  // `loadSamplerSlotAudio`/`stopSamplerCapture`, and nowhere else — but
  // trusting that invariant here rather than checking it would let the pad
  // light up "playing" while producing no sound if it were ever violated,
  // exactly the visible-state-doesn't-match-reality failure this project's
  // central rule forbids.
  if (!isSamplerSlotOccupied(slot) || !engine.sampler.hasBuffer(index)) {
    setNotice({
      text: `Sampler slot ${index + 1} is empty — drag a track from the library onto it.`,
      tone: 'info',
      source: 'sampler',
    })
    return () => {}
  }
  const master = masterDeckId ? decks[masterDeckId] : null
  const masterBpm = master?.bpm ? master.bpm * deckRate(master.baseRate, master.tempo, cfg.current.tempoRange) : null
  const rate = samplerSyncRate(masterBpm, slot.bpm, slot.syncEnabled)

  switch (slot.mode) {
    case 'oneShot':
      engine.sampler.trigger(index, false, rate)
      useStore.getState().patchSamplerSlot(index, { playing: true })
      return () => {}
    case 'loop':
      if (slot.playing) {
        engine.sampler.stopVoice(index)
        useStore.getState().patchSamplerSlot(index, { playing: false })
      } else {
        engine.sampler.trigger(index, true, rate)
        useStore.getState().patchSamplerSlot(index, { playing: true })
        if (slot.syncEnabled) ensureSyncLoop()
      }
      return () => {}
    case 'gated':
      engine.sampler.trigger(index, false, rate)
      useStore.getState().patchSamplerSlot(index, { playing: true })
      return () => {
        engine.sampler.stopVoice(index)
        useStore.getState().patchSamplerSlot(index, { playing: false })
      }
    default:
      return () => {}
  }
}

export function setSamplerChannelVolume(v: number) {
  engine.setSamplerVolume(v)
  useStore.getState().patchSamplerChannel({ volume: v })
}

export function toggleSamplerCueMonitor() {
  const on = !useStore.getState().sampler.channel.cueMonitor
  engine.setSamplerCueMonitor(on)
  useStore.getState().patchSamplerChannel({ cueMonitor: on })
}

/** The master deck's *playing* BPM (track BPM adjusted by its tempo fader), same computation `setSamplerSyncEnabled` uses — the app-wide reference tempo for anything beat-synced, FX included. */
export function masterPlayingBpm(): number | null {
  const { decks, masterDeckId } = useStore.getState()
  const master = masterDeckId ? decks[masterDeckId] : null
  return master?.bpm ? master.bpm * deckRate(master.baseRate, master.tempo, cfg.current.tempoRange) : null
}

/** Save-as (ROADMAP.md v0.6.0's "export bank"). `'cancelled'` (the owner closed the dialog) is silent on purpose — everything else, including "this browser can't do this", is a notice. */
export async function exportSamplerBank(): Promise<void> {
  const { sampler, setNotice } = useStore.getState()
  // A recorded slot's actual audio (v0.7.5) lives in this browser's
  // IndexedDB, not in a portable file — including a bare `recordingId` in
  // the export would silently produce a slot no other machine (or a wiped
  // IndexedDB on this one) could ever resolve. Left out and counted,
  // rather than exported as a reference to nothing.
  const recordedCount = sampler.slots.filter((s) => s.recordingId).length
  const bank: StoredSamplerBank = sampler.slots.map((s) =>
    s.contentHash
      ? {
          contentHash: s.contentHash,
          recordingId: undefined,
          trackName: s.trackName ?? '',
          bpm: s.bpm,
          mode: s.mode,
          gain: s.gain,
          syncEnabled: s.syncEnabled,
        }
      : null,
  )
  try {
    const result = await exportSamplerBankToFile(bank)
    if (result === 'ok') {
      setNotice({
        text:
          recordedCount > 0
            ? `Sampler bank saved — ${recordedCount} recorded slot${recordedCount === 1 ? '' : 's'} weren't included (recordings don't travel in this file).`
            : 'Sampler bank saved.',
        tone: recordedCount > 0 ? 'warn' : 'info',
        source: 'sampler',
      })
    }
  } catch (err) {
    console.error('sampler bank export failed', err)
    setNotice({
      text: `Sampler bank export failed — ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'sampler',
    })
  }
}

/**
 * Shared by both import paths (plain JSON and "collect and copy"): clears
 * every slot, drops entries a hand-edited or corrupted file could carry with
 * a `mode` that isn't one of the three real ones (leaving that pad looking
 * loaded but silently doing nothing on press — this project's central rule
 * forbids exactly that), saves, and resolves against the library/recordings.
 * Sanitized before it's saved, not just before it's applied, so a bad entry
 * doesn't survive round-trip through IndexedDB and come back valid-looking
 * on the next boot restore.
 */
async function applyImportedBank(bank: StoredSamplerBank): Promise<{ invalid: number }> {
  const { patchSamplerSlot } = useStore.getState()
  for (let i = 0; i < SAMPLER_SLOT_COUNT; i++) clearSamplerSlot(i)
  let invalid = 0
  const sanitized: StoredSamplerBank = bank.map((s, i) => {
    if (!s) return null
    if (!isSamplerMode(s.mode) || typeof s.gain !== 'number' || !isFinite(s.gain)) {
      invalid++
      return null
    }
    const gain = Math.max(0, Math.min(1, s.gain))
    patchSamplerSlot(i, {
      trackName: s.trackName,
      contentHash: s.contentHash,
      recordingId: s.recordingId,
      bpm: s.bpm,
      mode: s.mode,
      gain,
      syncEnabled: s.syncEnabled === true,
    })
    engine.sampler.setGain(i, gain)
    return { ...s, gain, syncEnabled: s.syncEnabled === true }
  })
  await saveSamplerBank(sanitized)
  await resolveSamplerSlots()
  return { invalid }
}

/** Import (ROADMAP.md v0.6.0's "import bank") — replaces every slot's settings, then resolves what it can against the current library exactly like a fresh boot restore. */
export async function importSamplerBank(): Promise<void> {
  const { setNotice } = useStore.getState()
  try {
    const bank = await importSamplerBankFromFile()
    if (bank === 'cancelled') return
    const { invalid } = await applyImportedBank(bank)
    setNotice({
      text:
        invalid > 0
          ? `Sampler bank imported — ${invalid} slot${invalid === 1 ? '' : 's'} in the file had invalid data and were left empty.`
          : 'Sampler bank imported.',
      tone: invalid > 0 ? 'warn' : 'info',
      source: 'sampler',
    })
  } catch (err) {
    console.error('sampler bank import failed', err)
    setNotice({
      text: `Sampler bank import failed — ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'sampler',
    })
  }
}

/**
 * "Collect and copy" export (v0.8.9) — same JSON as `exportSamplerBank`, but
 * into a folder alongside the actual recorded audio, so a recorded slot
 * travels with the bank instead of being left out and only counted.
 */
export async function exportSamplerBankWithRecordingsToFolder(): Promise<void> {
  const { sampler, setNotice } = useStore.getState()
  const bank: StoredSamplerBank = sampler.slots.map((s) =>
    s.contentHash || s.recordingId
      ? {
          contentHash: s.contentHash,
          recordingId: s.recordingId,
          trackName: s.trackName ?? '',
          bpm: s.bpm,
          mode: s.mode,
          gain: s.gain,
          syncEnabled: s.syncEnabled,
        }
      : null,
  )
  try {
    const result = await exportSamplerBankWithRecordings(bank, getRecordingBlob)
    if (result.kind === 'cancelled') return
    const missing = result.total - result.collected
    setNotice({
      text:
        missing > 0
          ? `Sampler bank saved — ${result.collected} of ${result.total} recordings were collected (${missing} missing from storage).`
          : result.total > 0
            ? `Sampler bank + ${result.total} recording${result.total === 1 ? '' : 's'} saved.`
            : 'Sampler bank saved — no recordings in this bank.',
      tone: missing > 0 ? 'warn' : 'info',
      source: 'sampler',
    })
  } catch (err) {
    console.error('sampler bank + recordings export failed', err)
    setNotice({
      text: `Sampler bank export failed — ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'sampler',
    })
  }
}

/** Inverse of `exportSamplerBankWithRecordingsToFolder` — restores both the bank layout and, for every recording the folder still has, its audio. */
export async function importSamplerBankWithRecordingsFromFolder(): Promise<void> {
  const { setNotice } = useStore.getState()
  try {
    const result = await importSamplerBankWithRecordings(saveRecordingBlob)
    if (result === 'cancelled') return
    const { invalid } = await applyImportedBank(result.bank)
    const parts: string[] = [
      `Sampler bank imported — ${result.recordingsFound} recording${result.recordingsFound === 1 ? '' : 's'} restored.`,
    ]
    if (result.recordingsMissing > 0) {
      parts.push(
        `${result.recordingsMissing} recording${result.recordingsMissing === 1 ? '' : 's'} named in the export weren't in the folder.`,
      )
    }
    if (invalid > 0) parts.push(`${invalid} slot${invalid === 1 ? '' : 's'} had invalid data and were left empty.`)
    setNotice({
      text: parts.join(' '),
      tone: result.recordingsMissing > 0 || invalid > 0 ? 'warn' : 'info',
      source: 'sampler',
    })
  } catch (err) {
    console.error('sampler bank + recordings import failed', err)
    setNotice({
      text: `Sampler bank import failed — ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'sampler',
    })
  }
}
