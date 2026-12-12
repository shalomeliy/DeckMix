import { audibleEndSec } from '@/core/audible-end'
import { mixEntryVerdict } from '@/core/mix-entry-target'
import { pcmFromAudioBuffer } from '@/platform/analyzer-js/analyze'
import { clearPredecoded, setPredecodeStatus, slotOccupied, takePredecoded } from '@/platform/audio-webaudio/predecode-slot'
import { predecodeKeyFor } from '@/platform/source-fsaccess/predecode'
import { kickEnvelope } from '@/platform/analyzer-js/beat'
import { barOneApplies, chooseBarGrid, detectBarOne } from '@/core/downbeat'
import { analysisCache } from '@/platform/analyze-cache-idb/store'
import { analyzerWorker } from '@/platform/analyzer-worker'
import { engine } from '@/platform/audio-webaudio/engine'
import { RECENTLY_REMOVED_WINDOW_SEC, centreBpm, speedPercent, deckRate, tempoToRate } from '@/core/constants'
import {
  setLastPlayed as persistLastPlayedByHash,
  getPlayRate,
  rememberPlayRatePath,
  setPlayRate,
} from '@/platform/track-meta-idb/store'
import { getCues, putCues } from '@/platform/cues-idb/store'
import { clearTempo, getTempo } from '@/platform/tempo-idb/store'
import { getGridCorrection, putGridCorrection } from '@/platform/grid-corrections-idb/store'
import { ownerCorrection, reconcileSavedGrid, resolveGridCorrection } from '@/core/grid-corrections'
import { getExcellentPoints, markExcellent } from '@/platform/mix-ratings-idb/store'
import { getExcellentFollowUps, markExcellentPair, removeExcellentNear } from '@/platform/mix-pairs-idb/store'
import { entriesOf, hasEntryNear } from '@/core/pair-entries'
import { SAME_BAD_WINDOW_SEC } from '@/core/bad-mixes'
import { clearBadMixes, markBadMix } from '@/platform/mix-bad-idb/store'
import { readTagBpm, readTrackData } from '@/platform/source-fsaccess/library'
import { analysisCacheKey } from '@/core/analysis-cache'
import { detectedKeyFields } from '@/core/key-detect'
import { fillDetectedKey, labelAgrees, withLatestKey } from '@/core/tag-merge'
import { hashBytes } from '@/platform/source-fsaccess/hash'
import { settings } from '@/platform/settings-idb/store'
import { FIELD_BY_KEY, secPerRev } from '@/core/settings'
import { isOrdinalLabel, mixEntryLabel, mixEntryNear } from '@/core/hotcues'
import { pressFlash } from '@/app/state/flash'
import { useStore, type AppState } from '@/app/state/store'
import type { BeatGrid, BpmOrigin, DeckId, Track } from '@/core/types'
import {
  cfg,
  predecodeWanted,
  predecodeTimer,
  activeTransition,
  deckAnalysisPending,
  tempoByHandOnDeck,
  mixLogRun,
} from '@/controls/state'
import { restoreFxBank } from '@/controls/fx'
import { schedulePredecode } from '@/controls/library'
import { markOwnerChecked } from '@/controls/bar-one-queue'
import { onTrackLoadedForSampleMarks } from '@/controls/sample-marks'
import { jumpDeckTrackQueue, onTrackLoadedForVocalMarks } from '@/controls/vocal-marks'
import { resolveSamplerSlots, restoreSamplerBankMeta } from '@/controls/sampler'
import { saveMixEntryHotCue, stopLoop } from '@/controls/pads'
import { quantizeIfOn } from '@/controls/beatgrid'
import { clearKeySync, refreshFxTimeForMasterTempo, toggleKeyLock } from '@/controls/tempo-key'
import { autoSyncOnPlay, cancelTempoGlide, setMasterDeck, startTempoGlide } from '@/controls/sync'
import { reportKickGap, restoreMixEq } from '@/controls/transition/eq'
import { crossfaderExtremeFor } from '@/controls/transition/start'
export * from './controls/ai'
export * from './controls/tagging'
export * from './controls/crates'
export * from './controls/track-meta'
export * from './controls/mix-log'
export * from './controls/recording'
export * from './controls/fx'
export * from './controls/mixer'
export * from './controls/library'
export * from './controls/bar-one-queue'
export * from './controls/structure-queue'
export * from './controls/sample-marks'
export * from './controls/vocal-marks'
export * from './controls/sampler'
export * from './controls/pads'
export * from './controls/beatgrid'
export * from './controls/tempo-key'
export * from './controls/sync'
export * from './controls/transition/types'
export * from './controls/transition/eq'
export * from './controls/transition/start'

/**
 * The control surface shared by the on-screen UI and the MIDI mapping layer.
 * Every user-facing action goes through here so a knob turn and a mouse drag
 * stay in sync.
 */

settings.subscribe((v) => {
  const prev = cfg.current
  cfg.current = v
  // v0.9.66: off frees the slot at once (80–230 MB); on starts from the row already selected.
  if (prev.predecodeNext && !v.predecodeNext) {
    predecodeWanted.current = null
    if (predecodeTimer.current) clearTimeout(predecodeTimer.current)
    predecodeTimer.current = null
    clearPredecoded()
  } else if (!prev.predecodeNext && v.predecodeNext) {
    // An old "not decoded ahead" from before it was switched off is about a song the owner may have left long ago.
    setPredecodeStatus({ state: 'idle' })
    schedulePredecode()
  }
  // Two of these values are baked into an audio node the moment a knob or a
  // fader is moved, so changing them on the screen would otherwise do nothing
  // until the user happened to touch that control again — a setting that
  // appears to apply and does not. Re-apply from the store's current knob
  // positions instead. Only on an actual change: this runs on every write.
  if (v.eqDb !== prev.eqDb || v.tempoRange !== prev.tempoRange) {
    const { decks, mixer } = useStore.getState()
    for (const id of ['A', 'B'] as DeckId[]) {
      const deck = engine.decks[id]
      if (v.eqDb !== prev.eqDb) {
        deck.setEq('low', mixer.channels[id].eqLow)
        deck.setEq('mid', mixer.channels[id].eqMid)
        deck.setEq('high', mixer.channels[id].eqHigh)
      }
      if (v.tempoRange !== prev.tempoRange) deck.setTempo(decks[id].tempo)
    }
  }
})

export async function initAudio() {
  await engine.resume()
  const state = useStore.getState()
  if (!state.audioReady) {
    engine.setMasterVolume(state.mixer.masterVolume)
    engine.setCueVolume(state.mixer.cueVolume)
    engine.setCueMix(state.mixer.cueMix)
    engine.setCrossfader(state.mixer.crossfader)
    ;(['A', 'B'] as DeckId[]).forEach((id) => {
      const ch = state.mixer.channels[id]
      engine.decks[id].setVolume(ch.volume)
    })
    engine.setSamplerVolume(state.sampler.channel.volume)
    engine.setSamplerCueMonitor(state.sampler.channel.cueMonitor)
    engine.sampler.onSlotEnded = (index) => {
      useStore.getState().patchSamplerSlot(index, { playing: false })
    }
    useStore.setState({ audioReady: true })
    syncScratchState()
    syncFxWorkletState()
    void restoreSamplerBankMeta()
    // A recorded slot (v0.7.5) has no library file to wait for — unlike a
    // contentHash-linked slot, it doesn't need `Library.tsx`'s scan to
    // resolve. Firing this here too, silently, means a recording restores
    // on boot even before any scan runs (or when there's no saved library
    // folder at all) — `resolveSamplerSlots` itself is a no-op for anything
    // still unresolved, same `silent: true` shape `Library.tsx`'s own early
    // calls already use.
    void resolveSamplerSlots({ silent: true })
    void restoreFxBank()
  }
}

/** Copy the engine's scratch availability into the store for the TopBar pill. */
function syncScratchState() {
  useStore.setState({
    scratchReady: engine.scratchAvailable,
    scratchError: engine.scratchError,
  })
}

// Subscribed at module scope, deliberately not inside initAudio's first-run
// block. A worklet can die mid-render hours after boot, and anything wired only
// on the first initialisation is not wired at all if audio was already running
// — which is the same one-shot mistake that left the pill dead in the first place.
engine.onScratchStateChange = syncScratchState

/**
 * Copy the engine's Bit Crusher/Roll worklet availability into the store, so
 * `Mixer.tsx`'s FX cycle-button can react to it — a one-shot call after
 * `engine.resume()` (which already awaits `ensureFxWorklet`), not a
 * persistent subscription like `syncScratchState`: no post-boot failure path
 * for this worklet has been identified, so there is nothing later to react to.
 */
function syncFxWorkletState() {
  useStore.setState({
    fxWorkletReady: engine.fxWorkletAvailable,
    fxWorkletError: engine.fxWorkletError,
  })
}

// ————————————————————————————————————————————————————————————————
// Mix Assist (v0.4.6), build step 9 — the 30s "don't suggest it right back"
// window. Module-level like `activeTransition` below, not the store: this is
// bookkeeping for the suggestion list, not UI state anything renders
// directly, and a `Map` with real timestamps has no reason to be
// serializable. Library.tsx reads `recentlyRemovedTrackIds()` on its own
// periodic tick so an id ages back out on its own, without this file having
// to schedule anything.
// ————————————————————————————————————————————————————————————————

const recentlyRemovedAt = new Map<string, number>()

function markRecentlyRemoved(trackId: string) {
  recentlyRemovedAt.set(trackId, Date.now())
}

/** Track ids still inside the window — and a free place to drop anything that's aged out, so the map never grows unbounded. */
export function recentlyRemovedTrackIds(nowMs: number = Date.now()): Set<string> {
  const ids = new Set<string>()
  for (const [id, at] of recentlyRemovedAt) {
    if (nowMs - at < RECENTLY_REMOVED_WINDOW_SEC * 1000) ids.add(id)
    else recentlyRemovedAt.delete(id)
  }
  return ids
}

export async function loadTrackToDeck(deckId: DeckId, track: Track) {
  await initAudio()
  const { patchDeck, setNotice, clearNotice } = useStore.getState()

  // Loading over a deck that is playing cuts a live track mid-set, and the
  // gesture that does it — double-click, or a LOAD button — is one keystroke
  // away from the one that loads the other deck. Refusing is the default, and
  // the refusal is spoken: a load that quietly does nothing looks like a dead
  // button, which is the failure mode this project treats as a bug.
  if (settings.values.lockPlayingDeck && engine.decks[deckId].playing) {
    setNotice({
      // The field's own label, not a copy of it. The first version of this
      // message hard-coded "Lock a playing deck"; the label was then reworded
      // and the message went on pointing at a control that no longer had that
      // name — a direction that sends the user looking for something they will
      // not find is its own small lie. tests/core/settings.test.ts fails if a
      // notice ever names a field that is not in the schema.
      text: `Deck ${deckId} is playing — load refused. Settings › Feel › ${FIELD_BY_KEY.get('lockPlayingDeck')?.label} turns this off.`,
      tone: 'warn',
      source: 'load',
    })
    return
  }
  // The glide belongs to the track that was synced in, not to the deck — a new
  // track landing mid-glide would otherwise be dragged toward the old one's speed.
  cancelTempoGlide(deckId)
  // Only this function's own message is cleared. It used to clear the notice
  // outright, which threw away whatever else was up there — the
  // "your audio device is not connected" warning is set at startup and was
  // wiped by the first track load, before the owner could read it.
  clearNotice('load')
  // A track swap on either side of a running autonomous transition would
  // pull the buffer out from under a live crossfade — `lockPlayingDeck`
  // (when the user has it on) already refuses this for whichever deck is
  // currently `playing`, but a transition can involve a deck this check
  // doesn't cover on its own, so cancel outright rather than let the load
  // proceed underneath it.
  if (activeTransition.current && (deckId === activeTransition.current.fromDeckId || deckId === activeTransition.current.toDeckId)) {
    cancelTransition()
  }
  patchDeck(deckId, { loading: true })
  // v0.9.61: where a deck load spends its time, read by scripts/measure-speed.mjs from `performance.getEntriesByType('mark')`.
  // Marks only: nothing on screen, and a few bytes per load. Measured 08/10 on the owner's PC: 9 s to load B while the
  // background passes ran, 2 s after they finished; this says which step waits.
  const loadMark = (step: string, detail?: object) => performance.mark(`deckload:${deckId}:${step}`, { detail })
  {
    const lib = useStore.getState().library
    loadMark('start', { hashesRead: lib.hashesRead, analysing: lib.tracks.filter((t) => t.analysisState === 'analyzing').length })
  }
  let buffer: AudioBuffer
  let contentHash: string | undefined
  try {
    // v0.9.66: the song may already be decoded (Settings › Decode the next song ahead). Same file, unchanged, same sample rate, or this
    // is a miss and everything below runs as it always did.
    const ahead = slotOccupied() ? takePredecoded(await predecodeKeyFor(track)) : null
    if (ahead) {
      buffer = ahead.buffer
      contentHash = ahead.contentHash
      loadMark('read')
      loadMark('hash')
      loadMark('decode', { predecoded: true })
    } else {
      const data = await readTrackData(track)
      loadMark('read')
      // Hashed from the raw file bytes, *before* decode — `decodeAudioData`
      // neuters its input `ArrayBuffer` per spec (its `byteLength` becomes 0
      // once decoding starts), so hashing `data` after `engine.decode(data)`
      // would silently hash an empty buffer and give every track the same
      // "identity". Caught on its own: a hash failure degrades to "not yet
      // identified" (`contentHash` stays `undefined`) rather than blocking
      // playback — the track still loads either way.
      try {
        contentHash = await hashBytes(data)
      } catch (hashErr) {
        console.error('hash failed', hashErr)
      }
      loadMark('hash')
      buffer = await engine.decode(data)
      loadMark('decode')
    }
  } catch (err) {
    console.error('load failed', err)
    patchDeck(deckId, { loading: false })
    // Every call site fires this with `void` (mouse, keyboard, MIDI) and none
    // attaches its own `.catch` — a decode failure (corrupt file, or a file
    // whose extension matches but Chromium can't actually decode) used to
    // become only an unhandled rejection in the console while the UI looked
    // idle. Surface it the same way setTrackGenre surfaces its own async
    // failure, and stop re-throwing: nothing downstream was ever catching it.
    setNotice({
      text: `"${track.name}" didn't load — ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'load',
    })
    return
  }
  const durationSec = buffer.duration
  // v0.8.0: stamped only once decode succeeded, not right after the hash —
  // a track that hashes fine but fails to decode never actually played.
  // No `contentHash` means no key to stamp against, so that part degrades
  // silently (same as the hash failure above) — but a write failure below
  // is surfaced via the notice banner, same as setTrackGenre/setTrackNote's
  // own async-persist failures: found by independent review that the
  // first version of this only logged to console, which nobody using the
  // app ever sees, and is exactly the silent-skip CLAUDE.md forbids.
  if (contentHash) {
    // Optimistic, same as setTrackGenre/setTrackNote — the Library table's
    // "Last played" column reflects this load immediately rather than only
    // after the next rescan re-merges it from track-meta-idb.
    const stampedAt = Date.now()
    const { library, setLibrary, appendHistoryEntry } = useStore.getState()
    setLibrary({
      tracks: library.tracks.map((t) => (t.id === track.id ? { ...t, lastPlayedAt: stampedAt } : t)),
    })
    // v0.8.3: every successful load — including a quick re-check load —
    // becomes a history entry. Deliberately not deduplicated (Shalom's own
    // decision, 13/09): the list shows everything that was actually loaded,
    // in full, and any trimming before sharing is his own judgment call.
    appendHistoryEntry({
      deckId,
      contentHash,
      name: track.title ?? track.name,
      artist: track.artist ?? null,
      loadedAtMs: stampedAt,
    })
    void persistLastPlayedByHash(contentHash, stampedAt).catch((err) => {
      setNotice({
        text: `"${track.name}" loaded, but its "last played" time wasn't saved: ${err instanceof Error ? err.message : String(err)}`,
        tone: 'warn',
        source: 'library',
      })
    })
  }
  // A hash failure above leaves `contentHash` `undefined` — "not yet
  // identified", same as a track whose analysis hasn't reached it yet. Its
  // cue bank simply isn't found, the same shape as a first-ever load.
  const storedCues = contentHash ? await getCues(contentHash) : null
  // v0.5.3: cues saved before `HotCue.kind` existed never set it — but back
  // then a non-ordinal label had exactly one cause (`saveMixEntryHotCue`),
  // so that's still a reliable one-time signal now that a label alone can't
  // tell a saved mix-in pad apart from a manually renamed plain one.
  // Recomputed on every load rather than rewritten into storage — cheap,
  // deterministic, and no separate migration script needed for one field.
  const hotCues = (storedCues?.hotCues ?? []).map((c) =>
    c.kind == null && !isOrdinalLabel(c) ? { ...c, kind: 'mixEntry' as const } : c,
  )
  const cuePointSec = storedCues?.cuePointSec ?? 0
  // The fader always starts in the middle (20/09: a new track showing the old one's offset never showed its own BPM). Since v0.9.47 the
  // middle is the speed saved for this track ("Save tempo"), else the file's own.
  // `null`: no identity (the hash failed) or the store could not be read. Then the row's own copy, merged at scan time, is used — the row
  // said 138, so the deck must not quietly play 150 — and either way it is said on screen below.
  const savedRate = contentHash ? await loadPlayRate(contentHash, track.id) : null
  const rowCopy = useStore.getState().library.tracks.find((t) => t.id === track.id)?.playRate ?? track.playRate ?? null
  const baseRate = savedRate ?? rowCopy ?? 1
  const rateUnread = savedRate == null && (contentHash != null || rowCopy != null)
  // The row says what the deck plays: a carried-over speed, or one the library's analysis pass has not merged yet, lands on it now.
  if (contentHash && savedRate != null) {
    const lib = useStore.getState().library
    const rowRate = baseRate === 1 ? null : baseRate
    // by id too: a row that took its speed from the path (v0.9.48) has no hash yet, and may hold another file's guess
    const mine = (t: Track) => t.contentHash === contentHash || t.id === track.id
    if (lib.tracks.some((t) => mine(t) && (t.playRate ?? null) !== rowRate)) {
      useStore.getState().setLibrary({ tracks: lib.tracks.map((t) => (mine(t) ? withPlayRate(t, rowRate) : t)) })
    }
  }
  // v0.5.4: same "not yet identified, not an error" treatment as `storedCues`.
  const excellentMixPoints = contentHash ? await getExcellentPoints(contentHash) : []
  // "First cue point" (Settings › Feel › On track load) means this saved CUE
  // point — the one thing `onLoadPlayhead` had nothing to read before this
  // version (core/settings.ts's `pending` note on the field, now resolved).
  const startSec = cfg.current.onLoadPlayhead === 'firstCue' ? cuePointSec : 0
  // Load the deck the moment decode finishes — never wait on analysis to let
  // the owner hear the track (v0.4.0: a not-yet-analyzed or failed-analysis
  // track still plays, per the owner's explicit decision; see
  // workshop-output/FEATURE_SPEC.md). `deck.load` only ever *copies* channel
  // samples out (`copyFromChannel` inside the worklet player), so `buffer`'s
  // own data is still fully intact and readable afterward — this is what
  // makes it safe to hand `buffer` to the deck first and extract PCM for
  // analysis second, below.
  // Mix Assist (v0.4.6): whatever this deck held before is now "just came
  // off a deck" — read before the overwrite below replaces it. Skipped when
  // it's the same track reloading onto itself: that one never left.
  const outgoingId = useStore.getState().decks[deckId].track?.id
  if (outgoingId && outgoingId !== track.id) markRecentlyRemoved(outgoingId)

  engine.decks[deckId].load(buffer)
  // Applied straight to the engine, not through `setTempo` — that function's
  // extra work (cancelling an active transition, rescheduling this same
  // persist, refreshing FX beat-sync time) is for a genuine fader touch, not
  // for re-applying a value that was already this track's saved tempo a
  // moment ago.
  // Again, not only at the top: the awaits above leave a window where the old
  // track, still synced and playing, can have a glide started on it — which
  // would then drag this new track from the old one's tempo (v0.8.39 review).
  cancelTempoGlide(deckId)
  engine.decks[deckId].setTempo(0)
  engine.decks[deckId].setBaseRate(baseRate)
  // The key lock stays on across loads; a key sync move does not — it was planned for the last song. Left in the engine, the new song
  // played shifted under a button that read "Key sync" (independent review, 05/10).
  engine.decks[deckId].setKeyShift(0)
  if (startSec > 0) engine.decks[deckId].seek(startSec)
  patchDeck(deckId, {
    track: { ...track, contentHash, bpm: track.bpm ?? undefined, durationSec },
    loading: false,
    playing: false,
    positionSec: startSec,
    durationSec,
    audibleEndSec: audibleEndSec(pcmFromAudioBuffer(buffer).channels, buffer.sampleRate, durationSec),
    bpm: track.bpm ?? null,
    beatGrid: null,
    beatGridConfirmed: false,
    barOneUnsure: false,
    bpmOrigin: null,
    syncActive: false,
    peaks: null,
    bands: null,
    tempo: 0,
    baseRate,
    tempoByHand: false,
    hotCues,
    cuePointSec,
    excellentMixPoints,
    loopActive: false,
    loopRange: null,
    keySyncShift: null,
  })
  loadMark('ready')
  pressFlash(`deck:${deckId}`)
  // Never silent (v0.9.46): a track that starts off its own speed says so, and says it is his saved choice.
  // Never over a warning already on screen — the first load once wiped the "audio device not connected" one (see the clearNotice above).
  const shown = useStore.getState().notice
  // Over a library warning too: a store that cannot be read also fails the "last played" stamp just before, and the speed heard matters more.
  if (rateUnread && (!shown || shown.tone === 'info' || shown.source === 'load' || shown.source === 'tempo' || shown.source === 'library')) {
    setNotice({
      text:
        rowCopy != null
          ? `The saved speed for "${track.title ?? track.name}" could not be read fresh — it plays at the one the list shows (${speedPercent(rowCopy)} of the file).`
          : `The saved speed for "${track.title ?? track.name}" could not be read — it plays at the file's own speed.`,
      tone: 'warn',
      source: 'tempo',
    })
  } else if (Math.abs(baseRate - 1) > 1e-4 && (!shown || shown.tone === 'info' || shown.source === 'load' || shown.source === 'tempo')) {
    setNotice({
      text: `"${track.title ?? track.name}" plays at the speed you saved for it (${speedPercent(baseRate)} of the file${track.bpm ? `, ${Number(centreBpm(track.bpm, baseRate).toFixed(1))} BPM` : ''}).`,
      tone: 'info',
      source: 'tempo',
    })
  }
  void onTrackLoadedForVocalMarks(deckId, contentHash)
  void onTrackLoadedForSampleMarks(deckId, contentHash, buffer)
  // A (re)load can change this deck's bpm/tempo as much as touching the
  // tempo fader does — found by change-reviewer (v0.8.6): loading a track
  // straight onto the deck that's already master silently left FX beat-sync
  // time computed against the old bpm until the fader or SYNC was next
  // touched. Guarded the same way setTempo already is.
  if (useStore.getState().masterDeckId === deckId) refreshFxTimeForMasterTempo()
  const { library, setLibrary } = useStore.getState()
  setLibrary({
    tracks: library.tracks.map((t) => (t.id === track.id ? { ...t, contentHash, durationSec } : t)),
  })

  // Analysis is best-effort from here: the track is already loaded and
  // playable, so a failure here means "no waveform/grid yet", never "the
  // load failed" — caught on its own, never re-thrown to this function's
  // caller (v0.4.0 acceptance criterion 3).
  // The kick envelope for the "1" (v0.9.5) — read now, while `buffer` is
  // whole: the analysis below may transfer its channels to the worker.
  // Best-effort like the analysis: without it the grid keeps its first-beat "1", marked unsure.
  let kick: ReturnType<typeof kickEnvelope> | null = null
  try {
    kick = kickEnvelope(pcmFromAudioBuffer(buffer))
  } catch (err) {
    console.error('kick envelope failed', err)
  }
  deckAnalysisPending[deckId] = track.id
  try {
    // No hash (a hashing failure above) means "not yet identified" — analysis
    // still runs so this load gets its waveform/grid, it just can't be cached
    // or looked up by identity yet.
    const hintBpm = await readTagBpm(track)
    const cacheKey = contentHash ? analysisCacheKey(contentHash, hintBpm) : null
    let analysis = cacheKey ? await analysisCache.get(cacheKey) : null
    if (!analysis) {
      // `pcmFromAudioBuffer` only now, not before `deck.load` above: the
      // Worker path transfers (detaches) these channel buffers, and nothing
      // else needs to read `buffer` again after this point.
      const pcm = pcmFromAudioBuffer(buffer)
      analysis = await analyzerWorker.analyze(pcm, { hintBpm })
      if (cacheKey) await analysisCache.put(cacheKey, analysis)
    }
    // A fast second load on this same deck may have already replaced the
    // track this analysis was for — don't let a late result clobber it.
    if (useStore.getState().decks[deckId].track?.id !== track.id) return

    // A BPM tag in the file still beats our own bpm guess — v0.1.7 measured
    // tag accuracy at 97% across the user's library, and detection is still
    // autocorrelation on an onset envelope, occasionally an octave off (see
    // core/beatgrid.ts). What v0.3.0 changes: detection is the *only* source
    // of phase (`offsetSec`) — tags carry no phase — so it always runs and its
    // grid is always kept, even when the tag wins on the bpm number itself.
    // Exception (20/09): a tag is usually a rounded label ("100") of a tempo
    // that is really 99.8 or 100.3, and a grid built on the rounded number
    // drifts a whole beat over a song. When our own refined estimate is within
    // 2% of the tag they are the same tempo, and the finer number is the one
    // that stays on the beats; a bigger gap is an octave/detection miss, where
    // the tag still wins as before.
    const detectedBpm = analysis.beatGrid?.bpm ?? null
    const tagAgrees = labelAgrees(track, detectedBpm)
    const bpm = tagAgrees ? detectedBpm : (track.bpm ?? analysis.bpm)
    const detectedGrid: BeatGrid | null = analysis.beatGrid
      ? { bpm: bpm ?? analysis.beatGrid.bpm, offsetSec: analysis.beatGrid.offsetSec }
      : null
    // A grid the owner fixed by hand (v0.8.23) beats anything detection says,
    // bpm included: it is the one answer here a person checked.
    const saved = contentHash ? await loadGridCorrection(contentHash) : null
    if (useStore.getState().decks[deckId].track?.id !== track.id) return
    const savedGrid = saved && 'grid' in saved ? saved.grid : null
    const atLoad = savedGridAtLoad(deckId, track.id, saved, { tag: hintBpm, detected: detectedBpm })
    const corrected = atLoad?.grid ?? null
    // Which beat is the "1" (v0.9.5) — the rules, and why an unsure answer
    // still moves the grid, are in core/downbeat.ts.
    const barOne =
      !corrected && kick && analysis.beatGrid && barOneApplies(detectedGrid, analysis.beatGrid)
        ? detectBarOne(kick.low, kick.framesPerSec, analysis.beatGrid)
        : null
    const { beatGrid, barOneUnsure } = chooseBarGrid(detectedGrid, barOne, corrected)
    const deckBpm = corrected ? corrected.bpm : bpm
    // A key tag always wins (v0.8.27); this only fills a track that has none.
    const detectedKey = analysis.key ? detectedKeyFields(analysis.key) : {}
    patchDeck(deckId, {
      track: fillDetectedKey(
        withLatestKey(
          { ...track, contentHash, analysisState: 'analyzed', bpm: deckBpm ?? undefined, durationSec },
          useStore.getState().library.tracks.find((t) => t.id === track.id),
        ),
        detectedKey,
      ),
      bpm: deckBpm,
      bpmOrigin: bpmOriginOf({ row: useStore.getState().library.tracks.find((t) => t.id === track.id) ?? track, tagBpm: hintBpm, detectedBpm, savedBpm: savedGrid?.bpm ?? null, recountedTo: atLoad?.recountedTo ?? null, tagAgrees }),
      // Unconfirmed whenever detection didn't produce a grid it trusts — never
      // a silently-assumed-fine grid. Cleared only by the user checking or
      // editing it (BeatGridPanel, v0.3.0 sub-step d), or by a saved edit.
      beatGridConfirmed: corrected ? true : analysis.beatGridConfirmed,
      barOneUnsure,
      beatGrid,
      peaks: analysis.peaks,
      bands: analysis.bands,
    })
    // Analysis can settle on a different bpm than the tag-based value the
    // load above already refreshed FX against (e.g. no tag bpm at all) —
    // same guard, same reasoning.
    if (useStore.getState().masterDeckId === deckId) refreshFxTimeForMasterTempo()
    const { library: libAfter, setLibrary: setLibAfter } = useStore.getState()
    setLibAfter({
      tracks: libAfter.tracks.map((t) =>
        t.id === track.id
          ? fillDetectedKey(
              // The owner's typed BPM stays what the row shows (v0.8.38): the deck
              // still plays the refined tempo (the 2% rule above), but a row that
              // said 125 when he typed 125 and then read 124.93 after a load
              // would look like his edit had been quietly changed.
              { ...t, contentHash, analysisState: 'analyzed', bpm: t.bpmSource === 'owner' ? t.bpm : (deckBpm ?? t.bpm) },
              detectedKey,
            )
          : t,
      ),
    })
    jumpDeckTrackQueue(track.id)
  } catch (err) {
    console.error('analysis failed', err)
    if (useStore.getState().decks[deckId].track?.id !== track.id) return
    const message = err instanceof Error ? err.message : String(err)
    // The owner's saved grid needs no analysis to draw (v0.8.23) — without
    // this, a failed analysis hid a correction that was sitting in storage.
    const saved = contentHash ? await loadGridCorrection(contentHash) : null
    if (useStore.getState().decks[deckId].track?.id !== track.id) return
    // No analysis to read a tag or a detection from: the row's BPM (a tag, or the last analysis) is the label left.
    const atLoad = savedGridAtLoad(deckId, track.id, saved, { tag: track.bpm ?? null, detected: null })
    const corrected = atLoad?.grid ?? null
    patchDeck(deckId, {
      track: { ...track, contentHash, analysisState: 'failed', analysisError: message, durationSec },
      ...(corrected ? { beatGrid: corrected, bpm: corrected.bpm, beatGridConfirmed: true } : {}),
      bpmOrigin: bpmOriginOf({
        row: useStore.getState().library.tracks.find((t) => t.id === track.id) ?? track,
        tagBpm: track.bpm ?? null,
        detectedBpm: null,
        savedBpm: saved && 'grid' in saved ? saved.grid.bpm : null,
        recountedTo: atLoad?.recountedTo ?? null,
        tagAgrees: false,
      }),
    })
    const { library: libAfter, setLibrary: setLibAfter } = useStore.getState()
    setLibAfter({
      tracks: libAfter.tracks.map((t) =>
        t.id === track.id ? { ...t, contentHash, analysisState: 'failed', analysisError: message } : t,
      ),
    })
  } finally {
    if (deckAnalysisPending[deckId] === track.id) deckAnalysisPending[deckId] = null
  }
}

/**
 * Mix Assist (v0.4.6): loading a suggested track is stricter than a manual
 * load — it must never land on a deck that already has *any* track on it,
 * even one that's merely paused (`loadTrackToDeck`'s own
 * `lockPlayingDeck` guard only refuses a deck that's actively playing). A
 * thin wrapper rather than a change to `loadTrackToDeck` itself: manual
 * double-click/drag loading keeps behaving exactly as it does today: this
 * only tightens the one new path a suggestion click takes.
 *
 * `awayFromDeck` is the deck the suggestion was matched against (`MixMatch.
 * deck`) — the suggestion belongs on the *other* deck, never on the one
 * already playing the track it was matched to.
 */
export function loadSuggestionToDeck(track: Track, awayFromDeck: DeckId) {
  const target: DeckId = awayFromDeck === 'A' ? 'B' : 'A'
  const { decks, setNotice } = useStore.getState()
  if (decks[target].track) {
    setNotice({
      text: `Deck ${target} already has a track loaded — eject it (⏏ next to its time) before loading a suggestion there.`,
      tone: 'warn',
      source: 'load',
    })
    return
  }
  void loadTrackToDeck(target, track)
}

/**
 * v0.8.17: empty a deck. Until now nothing could — two notices told the
 * owner to "unload" a deck, and the only way was reloading the page.
 *
 * Refuses a playing deck, a deck mid-load, and either deck of a running
 * transition, each with a notice: ejecting any of those cuts live audio or
 * pulls a buffer out from under something still using it. What belongs to
 * the *track* is cleared (grid, cues, waveform, loop); what belongs to the
 * *deck* stays (tempo fader, vinyl mode, pad mode, loop length), since the
 * next track goes into the same physical deck.
 */
export function ejectDeck(deckId: DeckId) {
  const { decks, setNotice, patchDeck, masterDeckId } = useStore.getState()
  const st = decks[deckId]
  if (!st.track) return
  const refuse = (text: string) => setNotice({ text, tone: 'warn', source: 'load' })
  if (st.playing) return refuse(`Deck ${deckId} is playing — pause it before ejecting.`)
  if (st.loading) return refuse(`Deck ${deckId} is still loading — try again in a moment.`)
  if (activeTransition.current && (activeTransition.current.fromDeckId === deckId || activeTransition.current.toDeckId === deckId)) {
    return refuse(`Deck ${deckId} is part of a running transition — cancel it before ejecting.`)
  }
  // Same "just left a deck" treatment `loadTrackToDeck` gives a replaced
  // track, so it doesn't pop straight back up as a suggestion.
  markRecentlyRemoved(st.track.id)
  const deck = engine.decks[deckId]
  stopLoop(deckId)
  deck.unload()
  deck.setKeyShift(0)
  // the saved speed is the track's, not the deck's: the next track brings its own
  deck.setBaseRate(1)
  patchDeck(deckId, {
    track: null,
    keySyncShift: null,
    positionSec: 0,
    durationSec: 0,
    audibleEndSec: 0,
    bpm: null,
    beatGrid: null,
    beatGridConfirmed: true,
    barOneUnsure: false,
    bpmOrigin: null,
    syncActive: false,
    peaks: null,
    bands: null,
    hotCues: [],
    cuePointSec: 0,
    loopActive: false,
    loopRange: null,
    scratching: false,
    excellentMixPoints: [],
    baseRate: 1,
  })
  // A master with no track is a reference to nothing. The other deck's SYNC
  // is switched off with it: left lit, it would claim a lock it no longer
  // has, then start nudging toward whatever gets loaded here next.
  if (masterDeckId === deckId) {
    useStore.setState({ masterDeckId: null })
    const other: DeckId = deckId === 'A' ? 'B' : 'A'
    if (decks[other].syncActive) patchDeck(other, { syncActive: false })
  }
}

/**
 * First deck to start playing becomes master by default (v0.3.0) — the
 * automatic half of "auto + manual override". A no-op once a master already
 * exists, whether set this way or by an explicit long-press. Deliberately not
 * wired to `cuePlayPreview`'s hold-to-preview: a momentary CUE-hold is not
 * "starting to play" in the sense a DJ means it.
 */
function maybeAutoMaster(deckId: DeckId) {
  if (useStore.getState().masterDeckId == null) useStore.setState({ masterDeckId: deckId })
}

/**
 * Stopping the outgoing deck mid-transition used to cancel the transition,
 * and a cancel pauses the incoming deck too — one PAUSE press silenced both
 * decks. Refused instead, and named: CANCEL TRANSITION is the one way back,
 * and it leaves the outgoing deck playing.
 */
function blockStopOfOutgoingDeck(deckId: DeckId): boolean {
  if (!activeTransition.current || deckId !== activeTransition.current.fromDeckId) return false
  const waiting = useStore.getState().activeTransition
  useStore.getState().setNotice({
    text: waiting?.waitingUntilSec != null
      ? `Deck ${deckId} is waiting to mix out at ${formatMinSec(waiting.waitingUntilSec)} — press CANCEL TRANSITION to stop it.`
      : waiting?.waitingForBar
      ? `Deck ${deckId} is about to mix out on its next bar line — press CANCEL TRANSITION to stop it.`
      : `Deck ${deckId} is fading out in a transition — press CANCEL TRANSITION to stop it, or wait for it to finish.`,
    tone: 'warn',
    source: 'sync',
  })
  return true
}

export function togglePlay(deckId: DeckId) {
  const deck = engine.decks[deckId]
  if (!deck.hasTrack) return
  if (deck.playing && blockStopOfOutgoingDeck(deckId)) return
  // Captured before the guard: cancelling pauses+repositions the *incoming*
  // deck by itself (cancelTransition's own restore), and this is a *toggle* —
  // calling deck.togglePlay() afterward would see it now paused and flip it
  // right back to playing, undoing the very pause the user pressed for. The
  // outgoing deck is untouched by a cancel, so its own toggle below still
  // runs normally.
  const wasIncomingDeckOfTransition = activeTransition.current?.toDeckId === deckId
  cancelTransitionIfEitherDeckTouched(deckId)
  if (wasIncomingDeckOfTransition) {
    // The Cancel button just vanished and the deck may still be silent (a
    // play press during the bar-line wait) — say what happened.
    useStore.getState().setNotice({ text: `Transition cancelled — deck ${deckId} was touched by hand.`, tone: 'info', source: 'sync' })
    return
  }
  if (!deck.playing) autoSyncOnPlay(deckId)
  deck.togglePlay()
  useStore.getState().patchDeck(deckId, { playing: deck.playing })
  if (deck.playing) maybeAutoMaster(deckId)
}

export function play(deckId: DeckId) {
  const deck = engine.decks[deckId]
  if (!deck.hasTrack || deck.playing) return
  autoSyncOnPlay(deckId)
  deck.play()
  useStore.getState().patchDeck(deckId, { playing: true })
  maybeAutoMaster(deckId)
}

export function pause(deckId: DeckId) {
  const deck = engine.decks[deckId]
  if (!deck.playing) return
  if (blockStopOfOutgoingDeck(deckId)) return
  cancelTransitionIfEitherDeckTouched(deckId)
  deck.pause()
  useStore.getState().patchDeck(deckId, { playing: false })
}

/**
 * Persist the current cue bank + CUE point for whatever track is on this deck
 * (v0.4.0). A no-op when the track has no `contentHash` yet (hash failed, or
 * hasn't been computed — see `loadTrackToDeck`): the edit still applies on
 * screen, it just isn't identified well enough to save yet. A write failure
 * is surfaced, not swallowed — the central rule this whole project is built
 * around — because a cue that looks set but silently isn't saved is worse
 * than one the user never tried to set.
 */
export function persistCues(deckId: DeckId) {
  const { decks, setNotice } = useStore.getState()
  const st = decks[deckId]
  const hash = st.track?.contentHash
  if (!hash) return
  void putCues(hash, { hotCues: st.hotCues, cuePointSec: st.cuePointSec }).catch((err) => {
    setNotice({
      text: `Cue point set on screen but not saved: ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'cues',
    })
  })
}

/** CUE button: if playing, stop and jump to cue point; if stopped, set cue point here. */
export function cue(deckId: DeckId) {
  const deck = engine.decks[deckId]
  if (!deck.hasTrack) return
  const st = useStore.getState().decks[deckId]
  if (deck.playing) {
    if (blockStopOfOutgoingDeck(deckId)) return
    cancelTransitionIfEitherDeckTouched(deckId)
    deck.pause()
    deck.seek(st.cuePointSec)
    useStore.getState().patchDeck(deckId, { playing: false, positionSec: st.cuePointSec })
  } else if (Math.abs(deck.position - st.cuePointSec) > 0.05) {
    deck.seek(st.cuePointSec)
    useStore.getState().patchDeck(deckId, { positionSec: st.cuePointSec })
  } else {
    useStore.getState().patchDeck(deckId, { cuePointSec: quantizeIfOn(deckId, deck.position) })
    persistCues(deckId)
  }
}

type SavedGridResult = { grid: BeatGrid; tempoByHand: boolean } | { problem: string } | null

/**
 * The owner's saved grid for this track. Reads only — the notice for a
 * record that can't be used is shown by `applySavedGridResult`, after the
 * caller has checked the deck still holds this track, so a warning never
 * lands on the next track instead.
 */
export async function loadGridCorrection(contentHash: string): Promise<SavedGridResult> {
  try {
    const r = resolveGridCorrection(await getGridCorrection(contentHash))
    if (r == null) return null
    if ('refused' in r) return { problem: `Your saved beat grid was not used (${r.refused}) — showing the detected one.` }
    return r
  } catch (err) {
    return {
      problem: `Your saved beat grid could not be read — showing the detected one: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

/** The grid to use, or `null`; a record that couldn't be used is said on screen — never a silent fallback. */
export function applySavedGridResult(r: SavedGridResult): BeatGrid | null {
  if (r == null) return null
  if ('problem' in r) {
    useStore.getState().setNotice({ text: r.problem, tone: 'warn', source: 'grid' })
    return null
  }
  return r.grid
}

/** Which source the deck's BPM came from at load, with what each one said — the grid panel shows it (`DeckState.bpmOrigin`). */
function bpmOriginOf(a: {
  row: Track
  tagBpm: number | null
  detectedBpm: number | null
  savedBpm: number | null
  recountedTo: BpmOrigin['recountedTo']
  tagAgrees: boolean
}): BpmOrigin {
  const owner = a.row.bpmSource === 'owner' ? (a.row.bpm ?? null) : null
  const from = a.savedBpm != null ? 'saved' : a.tagAgrees || a.row.bpm == null ? 'detected' : owner != null ? 'owner' : 'list'
  return { from, recountedTo: a.recountedTo, saved: a.savedBpm, owner, tag: a.tagBpm, detected: a.detectedBpm }
}

/**
 * The saved grid to use at load, counted the way the track is labelled (v0.9.45, `reconcileSavedGrid`). The label is the BPM the owner
 * typed — read from the library's row, not the load's snapshot, since he can type one while the deck loads — else the file tag, else the
 * sound; none of them when the saved tempo was set by hand. Disagreeing with his typed number by more than an octave is said on screen; disagreeing
 * with a tag or a detection is not — there the grid he saved is the better answer, as it always was.
 */
function savedGridAtLoad(
  deckId: DeckId,
  trackId: string,
  r: SavedGridResult,
  label: { tag: number | null; detected: number | null },
): { grid: BeatGrid; recountedTo: BpmOrigin['recountedTo'] } | null {
  const grid = applySavedGridResult(r)
  tempoByHandOnDeck[deckId] = r != null && 'grid' in r && r.tempoByHand
  if (!grid) return null
  // A tempo he set by hand (÷2/×2/Tap) beats every label, his own typed number included: the press is the later, more direct answer.
  if (tempoByHandOnDeck[deckId]) return { grid, recountedTo: null }
  const row = useStore.getState().library.tracks.find((t) => t.id === trackId)
  const owner = row?.bpmSource === 'owner' && row.bpm ? row.bpm : null
  const labelFrom = owner != null ? 'owner' : label.tag != null ? 'tag' : label.detected != null ? 'detected' : null
  const labelBpm = owner ?? label.tag ?? label.detected
  if (!labelBpm || !labelFrom) return { grid, recountedTo: null }
  const out = reconcileSavedGrid(grid, labelBpm)
  if (out.outcome === 'differs' && owner != null) {
    useStore.getState().setNotice({
      text: `"${row?.title ?? row?.name}": you set ${Number(owner.toFixed(1))} BPM, but the beat grid you fixed says ${Number(grid.bpm.toFixed(1))} — the deck plays your grid. Click the deck's BPM to fix the grid.`,
      tone: 'warn',
      source: 'grid',
    })
  }
  return { grid: out.grid, recountedTo: out.outcome === 'recounted' ? labelFrom : null }
}

/**
 * Refuses a grid edit while this deck's analysis is still running (see
 * `deckAnalysisPending`), with a notice. True means "go ahead".
 */
export function gridEditAllowed(deckId: DeckId): boolean {
  if (deckAnalysisPending[deckId] == null) return true
  useStore.getState().setNotice({
    text: `Deck ${deckId} is still analysing this track — edit the beat grid once it appears.`,
    tone: 'warn',
    source: 'grid',
  })
  return false
}

/** Every hand edit to a grid goes through here, so none of them is lost at the next load (v0.8.23). */
export function persistGridCorrection(deckId: DeckId): Promise<boolean> {
  const { decks, setNotice } = useStore.getState()
  const st = decks[deckId]
  const hash = st.track?.contentHash
  if (!st.beatGrid) return Promise.resolve(false)
  // Any edit or check is the owner looking at the grid — the "1" is no longer a guess shown as one.
  if (st.barOneUnsure) useStore.getState().patchDeck(deckId, { barOneUnsure: false })
  // From here the deck's BPM is the grid he just saved; the other sources keep what they said.
  if (st.bpmOrigin) useStore.getState().patchDeck(deckId, { bpmOrigin: { ...st.bpmOrigin, from: 'saved', recountedTo: null, saved: st.beatGrid.bpm } })
  if (!hash) {
    setNotice({
      text: 'Beat grid changed on screen, but this track has no identity yet, so it will not be remembered.',
      tone: 'warn',
      source: 'grid',
    })
    return Promise.resolve(false)
  }
  return putGridCorrection(hash, ownerCorrection(st.beatGrid, Date.now(), tempoByHandOnDeck[deckId])).then(
    () => {
      markOwnerChecked(hash)
      return true
    },
    (err) => {
      setNotice({
        text: `Beat grid changed on screen but not saved: ${err instanceof Error ? err.message : String(err)}`,
        tone: 'warn',
        source: 'grid',
      })
      return false
    },
  )
}

/** Hold CUE to preview from the cue point. Call release() when the button lifts. */
export function cuePlayPreview(deckId: DeckId): () => void {
  const deck = engine.decks[deckId]
  const st = useStore.getState().decks[deckId]
  if (!deck.hasTrack) return () => {}
  cancelTransitionIfEitherDeckTouched(deckId)
  deck.seek(st.cuePointSec)
  deck.play()
  useStore.getState().patchDeck(deckId, { playing: true })
  return () => {
    deck.pause()
    deck.seek(st.cuePointSec)
    useStore.getState().patchDeck(deckId, { playing: false, positionSec: st.cuePointSec })
  }
}

export function seekDeck(deckId: DeckId, sec: number) {
  engine.decks[deckId].seek(sec)
  useStore.getState().patchDeck(deckId, { positionSec: sec })
}

/**
 * Platter grabbed. Both the on-screen platter and a jog-wheel touch land here,
 * which is the point of this module: one path, so a mouse drag and a finger on
 * the FLX4 cannot drift apart.
 */
export function beginScratch(deckId: DeckId) {
  const deck = engine.decks[deckId]
  if (!deck.hasTrack) return
  cancelTransitionIfEitherDeckTouched(deckId)
  deck.beginScratch()
  useStore.getState().patchDeck(deckId, { scratching: true, playing: deck.playing })
}

/** Rate in playback multiples while held: 1 = forward at speed, negative = back. */
export function scratchRate(deckId: DeckId, rate: number) {
  engine.decks[deckId].scratchRate(rate)
}

export function endScratch(deckId: DeckId) {
  const deck = engine.decks[deckId]
  deck.endScratch()
  useStore.getState().patchDeck(deckId, { scratching: false, playing: deck.playing })
}

/**
 * Jog-wheel ticks from a controller.
 *
 * The same wheel does two jobs, decided by whether the platter is being
 * touched — which is why the touch sensor is its own binding. Held: the wheel
 * is the record, and ticks become a scratch rate. Not held: the wheel is the
 * rim of a running deck, and ticks become a pitch bend that decays back.
 *
 * Ticks are converted to a rate over elapsed time rather than used directly,
 * so how fast the wheel is turned decides the rate, not how often the
 * controller happens to report.
 */
const jogState: Record<string, { time: number; rate: number }> = {}

/**
 * Ticks per revolution, smoothing and platter speed all live in Settings now
 * (`jogTicksPerRev`, `jogSmoothing`, `platterRpm`). They were hard-coded here
 * through v0.2.4, and changing one cost a full code -> commit -> push -> pull
 * -> restart round trip on hardware only the owner has. That round trip is what
 * v0.2.5 exists to remove.
 */
const JOG_MAX_RATE = 8
/**
 * Bend strength per tick when the platter is not held.
 *
 * Recalibrated 30/08 after the FLX4's decode was fixed, because this number was
 * silently tuned against the broken one. Every jog message used to arrive as
 * `ticks = 63`, so `63 * 0.012 = 0.756` clamped to the 0.5 ceiling — **every
 * touch of the rim jumped straight to the maximum ±50% bend**. It felt like it
 * worked; it was the bug, at full volume. With one message now correctly worth
 * one tick, the same constant gave 1.2% and the rim felt dead.
 *
 * Deliberately per-tick and not rate-based: `ticks` per message already grows
 * with speed (the FLX4 sends 65/66/67 for 1/2/3 ticks), and a rate would have to
 * divide by `JOG_TICKS_PER_REV`, which is still unmeasured. This value is
 * independent of that one, so it does not move when that number is finally set.
 *
 * It is a **feel** value — the ceiling below is the real safety net. Tune it here.
 *
 * 0.05 -> 0.10 on the owner's verdict after trying it on the FLX4: "very slow".
 * That lands the useful range where the commercial tools sit, because ticks per
 * message already scale with how hard the wheel is turned — the FLX4 sends
 * 65/66/67 for 1/2/3 ticks, so an easy nudge is ~10% and a hard shove ~30%,
 * with the ±0.5 clamp still catching a genuine spin.
 *
 * The default is `BEND_PER_TICK` in `core/constants.ts`; the live value is
 * `cfg.bendPerTick`, and the ±0.5 clamp below stays in code because it is the
 * safety net, not the preference.
 */

/**
 * Say what the jog just did — including when it did nothing, and why.
 *
 * Throttled, and that is not a nicety. The FLX4 sends ~670 jog messages per
 * revolution, so a store write per message is hundreds of React re-renders a
 * second, all of them to retype one line of text in the top bar. The first
 * version of this readout did exactly that and could plausibly have starved the
 * render loop that draws the playhead — a diagnostic that breaks the thing it
 * is diagnosing is worse than none. 10 Hz is faster than anyone reads.
 */
const JOG_REPORT_MS = 100
let lastJogReport = { at: 0, text: '' }

function reportJog(deckId: DeckId, what: string) {
  const text = `${deckId}: ${what}`
  const now = performance.now()
  if (text === lastJogReport.text && now - lastJogReport.at < JOG_REPORT_MS) return
  lastJogReport = { at: now, text }
  useStore.getState().setMidi({ lastJog: text })
}

/**
 * Jog measurement, for the Settings screen's "Measure" button.
 *
 * `JOG_TICKS_PER_REV` is a property of the controller and was never measurable
 * from here: three hand counts on the FLX4 gave 696 / 673 / 669, all lower
 * bounds, because counting revolutions by hand undercounts. This intercepts the
 * tick stream **before** bend and scratch, so a measuring turn moves the number
 * and not the deck — a wheel that scratched while being measured would be
 * counted through a moving track, which is how the earlier counts went wrong.
 */
let jogMeasure: {
  deckId: DeckId
  ticks: number
  onTick: (total: number) => void
  lastPaint: number
} | null = null

export function beginJogMeasure(deckId: DeckId, onTick: (total: number) => void): () => number {
  jogMeasure = { deckId, ticks: 0, onTick, lastPaint: 0 }
  return () => {
    const total = jogMeasure?.ticks ?? 0
    jogMeasure = null
    // The exact count comes from here, not from the throttled readout, so the
    // saved value is never the one a dropped repaint happened to show.
    onTick(total)
    return total
  }
}

export function jogTurn(deckId: DeckId, ticks: number) {
  if (jogMeasure && jogMeasure.deckId === deckId) {
    // Absolute value: a hand that wobbles back a tick mid-turn has still
    // travelled that tick, and signed accumulation would quietly subtract it.
    jogMeasure.ticks += Math.abs(ticks)
    // Throttled for the same reason the jog readout is (see JOG_REPORT_MS): the
    // FLX4 sends ~670 messages a second and each one arrives in its own MIDI
    // event, so an unthrottled setState here is ~670 React renders a second
    // during the one gesture whose smoothness the measurement depends on.
    const now = performance.now()
    if (now - jogMeasure.lastPaint >= JOG_REPORT_MS) {
      jogMeasure.lastPaint = now
      jogMeasure.onTick(jogMeasure.ticks)
    }
    reportJog(deckId, `measuring — ${jogMeasure.ticks} ticks`)
    return
  }

  const deck = engine.decks[deckId]
  if (!deck.hasTrack) {
    reportJog(deckId, 'ignored — no track loaded')
    return
  }
  cancelTransitionIfEitherDeckTouched(deckId)

  if (!deck.scratching) {
    const amount = Math.max(-0.5, Math.min(0.5, ticks * cfg.current.bendPerTick))
    if (!deck.playing) {
      // The decision (30/08, with the owner): a stopped deck does nothing on the
      // rim — there is no speed to bend. It says so rather than looking broken.
      reportJog(deckId, `bend ${(amount * 100).toFixed(0)}% ignored — deck stopped`)
      return
    }
    deck.pitchBend(amount)
    reportJog(deckId, `bend ${amount > 0 ? '+' : ''}${(amount * 100).toFixed(0)}% (${ticks} ticks)`)
    return
  }

  const now = performance.now()
  const prev = jogState[deckId]
  const dt = prev ? (now - prev.time) / 1000 : 0
  if (dt <= 0) {
    jogState[deckId] = { time: now, rate: prev?.rate ?? 0 }
    return
  }
  const revs = ticks / cfg.current.jogTicksPerRev
  const instant = (revs * secPerRev(cfg.current.platterRpm)) / dt
  const smoothed = (prev?.rate ?? 0) + (instant - (prev?.rate ?? 0)) * cfg.current.jogSmoothing
  const rate = Math.max(-JOG_MAX_RATE, Math.min(JOG_MAX_RATE, smoothed))
  jogState[deckId] = { time: now, rate }
  deck.scratchRate(rate)
  reportJog(deckId, `scratch ${rate.toFixed(2)}x`)
}

/** Platter touch sensor: the hand landing on the record, and coming off it. */
export function jogTouch(deckId: DeckId, down: boolean) {
  // The Settings screen promises "the wheel will not move the deck while
  // measuring", and `jogTurn` alone did not keep it: the natural way to turn an
  // FLX4 wheel is by the top plate, which is the capacitive sensor, so a
  // measuring turn entered scratch mode at rate 0 and froze a live track for
  // the whole revolution. The ticks were counted correctly and the audio
  // stopped — the promise on screen has to cover the touch sensor too.
  if (jogMeasure && jogMeasure.deckId === deckId) return
  if (down) {
    jogState[deckId] = { time: performance.now(), rate: 0 }
    beginScratch(deckId)
  } else {
    delete jogState[deckId]
    endScratch(deckId)
  }
}

export function toggleVinylMode(deckId: DeckId) {
  const deck = engine.decks[deckId]
  const on = !deck.vinylMode
  deck.setVinylMode(on)
  useStore.getState().patchDeck(deckId, { vinylMode: on })
}

/**
 * Pitch bend held down and then let go — the keyboard's version of a hand on
 * the rim. Kept separate from `jogTurn`'s bend, which is per-tick and decays on
 * its own because a wheel tick has no release.
 *
 * No FLX4 control is bound to this: on the hardware the jog does the job. If a
 * button is ever mapped to it, it needs a `ControlAction` pair and a case in
 * `dispatch` — down and up, not one message.
 */
export function bendDeck(deckId: DeckId, amount: number) {
  cancelTransitionIfEitherDeckTouched(deckId)
  engine.decks[deckId].holdBend(amount)
}

export function releaseBend(deckId: DeckId) {
  engine.decks[deckId].releaseBend()
}

export function nudgeDeck(deckId: DeckId, deltaSec: number) {
  const deck = engine.decks[deckId]
  seekDeck(deckId, deck.position + deltaSec)
}

/**
 * Whether the mouse may move this deck from the waveform right now (v0.8.28).
 *
 * The owner's choice is a setting, not a rule: `likeJog` (the default) lets the
 * mouse behave exactly like a hand on the platter — it cancels an automatic mix
 * through the same `cancelTransitionIfEitherDeckTouched` the jog uses, so there
 * is one rule to remember. `blocked` refuses while the deck is in SYNC or in an
 * automatic mix, and says so, because a refusal nobody sees looks like a broken
 * waveform.
 */
export function waveformMouseAllowed(deckId: DeckId): boolean {
  if (cfg.current.waveformMouseInSync !== 'blocked') return true
  const { decks, setNotice } = useStore.getState()
  const inMix =
    !!activeTransition.current &&
    (deckId === activeTransition.current.fromDeckId || deckId === activeTransition.current.toDeckId)
  if (!inMix && !decks[deckId].syncActive) return true
  setNotice({
    text: `Deck ${deckId} is ${inMix ? 'in an automatic mix' : 'in SYNC'} — the waveform is locked. Settings → "Mouse on the waveform during SYNC" unlocks it.`,
    tone: 'warn',
    source: 'sync',
  })
  return false
}

export function deckHasTrack(deckId: DeckId): boolean {
  return engine.decks[deckId].hasTrack
}

/**
 * Click-to-jump on the waveform. It obeys the same SYNC setting as drag and
 * wheel (v0.8.28 review): with `blocked` the notice says the waveform is locked,
 * and a click that moved the track anyway would make that notice a lie; with
 * `likeJog` a jump on a deck inside an automatic mix is a hand taking over, the
 * same as the jog, not a mix carrying on over a track that just moved.
 */
export function seekDeckByHand(deckId: DeckId, sec: number) {
  if (!engine.decks[deckId].hasTrack) return
  if (!waveformMouseAllowed(deckId)) return
  cancelTransitionIfEitherDeckTouched(deckId)
  seekDeck(deckId, sec)
}

/**
 * Mouse wheel on the waveform (v0.8.28): move the track by a fraction of a
 * beat — a quarter per notch, a whole beat with Shift (the owner's choice).
 * Measured in the track's own beats (`beatGrid.bpm`), not the tempo-adjusted
 * ones, because the seek is in track seconds.
 */
export function nudgeDeckByBeats(deckId: DeckId, beats: number) {
  const deck = engine.decks[deckId]
  if (!deck.hasTrack || beats === 0) return
  if (!waveformMouseAllowed(deckId)) return
  const st = useStore.getState().decks[deckId]
  const bpm = st.beatGrid?.bpm ?? st.bpm
  if (!bpm) {
    useStore.getState().setNotice({
      text: `Deck ${deckId} has no BPM yet — the wheel moves by beats, so it has nothing to count.`,
      tone: 'warn',
      source: 'sync',
    })
    return
  }
  cancelTransitionIfEitherDeckTouched(deckId)
  const target = deck.position + (beats * 60) / bpm
  seekDeck(deckId, Math.max(0, Math.min(st.durationSec, target)))
}

/**
 * Live bar/downbeat correction (v0.8.8) — jumps the deck by exactly one
 * whole beat (`60 / grid.bpm` seconds), forward or back. Deliberately NOT a
 * `BeatGrid` edit: `phaseDeltaSec`'s phase math (`core/beatgrid.ts`) folds
 * to a single beat period, so a whole-beat seek is invisible to it — SYNC
 * stays locked with no special-casing. This is what makes the shift safe:
 * it corrects which beat lines up as "one" without touching why SYNC
 * thinks it's already correct. `workshop-output/FEATURE_SPEC_BARSYNC.md`
 * has the full story — `estimateBeatGrid` can find beat phase, never bar
 * phase, so this exists as a live, by-ear correction instead.
 */
export function shiftDeckByBeat(deckId: DeckId, direction: 1 | -1) {
  const deck = engine.decks[deckId]
  if (!deck.hasTrack) return
  const { decks, masterDeckId, setNotice } = useStore.getState()
  const st = decks[deckId]

  if (masterDeckId === deckId) {
    setNotice({
      text: `Deck ${deckId} is the master — shift the other deck instead.`,
      tone: 'warn',
      source: 'sync',
    })
    return
  }
  const grid = st.beatGrid
  if (!grid) {
    setNotice({
      text: `Deck ${deckId} has no beat grid yet — nothing to shift.`,
      tone: 'warn',
      source: 'sync',
    })
    return
  }
  if (st.loopActive) {
    setNotice({
      text: `Deck ${deckId} has an active loop — turn it off before shifting the beat.`,
      tone: 'warn',
      source: 'sync',
    })
    return
  }
  cancelTransitionIfEitherDeckTouched(deckId)
  const beatSec = 60 / grid.bpm
  seekDeck(deckId, deck.position + direction * beatSec)
}

/**
 * The speed saved for this track (v0.9.47), as a rate. A value v0.9.46 saved under `tempo3` — a fader position, an hour old when this
 * changed — is carried over once at the range it was saved under (the current one; nobody changed it in between) and then removed.
 * `null` = the store could not be read (the caller falls back to the row's copy and says so).
 */
async function loadPlayRate(contentHash: string, path: string): Promise<number | null> {
  let rate: number | null
  try {
    rate = await getPlayRate(contentHash)
  } catch (err) {
    console.error('reading the saved speed failed', err)
    return null
  }
  if (rate != null) {
    // where it is now, so the row shows it straight after the next refresh (v0.9.48) — a failure only delays that, said in the console
    void rememberPlayRatePath(contentHash, path).catch((err) => console.error('recording where a saved speed is failed', err))
    return rate
  }
  const fader = await getTempo(contentHash)
  if (fader == null) return 1
  const carried = tempoToRate(fader, settings.values.tempoRange)
  try {
    await setPlayRate(contentHash, Math.abs(carried - 1) < 1e-4 ? null : carried, path)
    await clearTempo(contentHash)
  } catch (err) {
    console.error('carrying a v0.9.46 saved tempo over failed', err)
  }
  return carried
}

/** `playRate` on a library row (v0.9.47) — removed, not set to 1, so a row with nothing saved looks exactly like one from before. */
export function withPlayRate(t: Track, rate: number | null): Track {
  if (rate == null) {
    if (t.playRate == null) return t
    const { playRate: _, ...rest } = t
    return rest
  }
  return { ...t, playRate: rate }
}

/**
 * For `setTempo`/`syncDeck` only: this file's own seek-then-sync handoff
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
 * For every other manual action this file itself never performs on *either*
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
