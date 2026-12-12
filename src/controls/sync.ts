import { engine } from '@/platform/audio-webaudio/engine'
import { syncTempoFor, centreBpm, deckRate, halfDoubleMultiplier, syncMultiplier } from '@/core/constants'
import { phaseDeltaSec } from '@/core/beatgrid'
import { clock } from '@/platform/clock-audio'
import { settings } from '@/platform/settings-idb/store'
import { GLIDE_BACK_SEC, glideTempoAt, masterHasGone } from '@/core/tempo-glide'
import { samplerSyncRate } from '@/core/sampler'
import { pressFlash } from '@/app/state/flash'
import { useStore } from '@/app/state/store'
import type { DeckId } from '@/core/types'
import { cfg, activeTransition, tempoGlides } from '@/controls/state'
import { refreshFxTimeForMasterTempo, setTempo } from '@/controls/tempo-key'
import { cancelTransitionIfOutgoingDeckTouched } from '@/controls/transition/finish'

// ————————————————————————————————————————————————————————————————
// Phase-align SYNC + master deck (v0.3.0)
//
// Why an ongoing correction loop and not a one-shot nudge on the SYNC press:
// once tempo faders match, both decks share one AudioContext clock, so there
// is no drift *source* between them except that each deck's detected bpm has
// finite precision (rounded to 0.1, core/beatgrid.ts). A ~0.1bpm error at 128
// bpm is ~0.08% — over two minutes that is up to ~0.1s of accumulated drift,
// enough to fail the "stays in phase" bar. A single correction at press-time
// cannot chase an error that only reveals itself gradually.
//
// Why this lives here and not in platform/: it needs engine.decks (rate
// control) and useStore (grid/master/quantize state) together, which is
// exactly what every other function in this file already does. Putting it in
// platform/audio-webaudio/ would mean platform/ reaching into
// @/app/state/store — a second copy of the one documented, deliberate
// boundary violation (.dependency-cruiser.cjs) that transport-webmidi/
// manager.ts already carries, which CLAUDE.md is explicit must not happen.
// ————————————————————————————————————————————————————————————————

const SYNC_LOOP_INTERVAL_SEC = 1
/** Below this phase gap, a correction would be smaller than it's worth firing. */
const SYNC_PHASE_DEADBAND_SEC = 0.004

let syncLoopStarted = false
/** Subscribed once, ever — same lifetime as useRenderLoop's clock subscription. Each deck's own `syncActive` flag is what turns correction on and off, not this. */
export function ensureSyncLoop() {
  if (syncLoopStarted) return
  syncLoopStarted = true
  let last = 0
  clock.subscribe((t) => {
    if (t - last < SYNC_LOOP_INTERVAL_SEC) return
    last = t
    glideWhenMasterHasGone()
    runSyncCorrection()
    updateSyncedSamplerLoops()
  })
}

/**
 * Sampler tempo follow (v0.6.0): a playing, sync-enabled Loop-mode slot's
 * rate is recomputed against the master deck's *current* effective BPM
 * (tag bpm × tempo fader) on the same tick `runSyncCorrection` already runs
 * on — so nudging the master's tempo fader after a sampler loop started
 * keeps it matched, the "stays in sync with a playing deck" bar ROADMAP.md
 * sets for v0.6.0. No phase alignment: a one-shot sample has no beat grid to
 * lock a downbeat against, only a tempo to match.
 */
function updateSyncedSamplerLoops() {
  const { masterDeckId, decks, sampler } = useStore.getState()
  if (!masterDeckId) return
  const master = decks[masterDeckId]
  const masterBpm = master.bpm ? master.bpm * deckRate(master.baseRate, master.tempo, cfg.current.tempoRange) : null
  if (!masterBpm) return
  sampler.slots.forEach((slot, i) => {
    if (slot.mode !== 'loop' || !slot.syncEnabled || !slot.playing || !slot.bpm) return
    engine.sampler.setRate(i, samplerSyncRate(masterBpm, slot.bpm, true))
  })
}

// ————————————————————————————————————————————————————————————————
// Auto SYNC in, glide back out (v0.8.39, Shalom 25/09). Play on a deck while
// the other plays syncs it; once the other track is gone, the synced one
// becomes master and slides back to its own BPM over GLIDE_BACK_SEC. Without
// this a synced-in track kept the outgoing one's tempo to its end, and every
// track after it inherited the drift.
// ————————————————————————————————————————————————————————————————

/** Called just before a deck starts playing. The automatic mix does its own SYNC, so it is left alone. */
export function autoSyncOnPlay(deckId: DeckId) {
  if (!cfg.current.autoSyncGlide || activeTransition.current) return
  const other: DeckId = deckId === 'A' ? 'B' : 'A'
  const { decks } = useStore.getState()
  if (decks[deckId].syncActive || !decks[other].playing) return
  // syncDeck says out loud when it cannot (no BPM, no grid) — the same
  // notice a SYNC press gives, so a refused auto-sync is not a silent one.
  syncDeck(deckId)
}

export function cancelTempoGlide(deckId: DeckId) {
  delete tempoGlides[deckId]
}

export function startTempoGlide(deckId: DeckId) {
  const st = useStore.getState().decks[deckId]
  // Already at its own speed: nothing to glide, and nothing worth announcing.
  if (!st.track || Math.abs(st.tempo) < 1e-4) return
  tempoGlides[deckId] = { from: st.tempo, startSec: engine.currentTime }
  useStore.getState().setNotice({
    text: `Deck ${deckId} is gliding back to its own tempo${st.bpm ? ` (${centreBpm(st.bpm, st.baseRate).toFixed(1)} BPM)` : ''} over ${GLIDE_BACK_SEC} s. Touching its tempo fader or SYNC stops the glide.`,
    tone: 'info',
    source: 'sync',
  })
  ensureGlideTicker()
}

let glideTickerStarted = false
/**
 * Ten steps a second, not one: at the sync loop's 1 s a 16% glide over 30 s
 * moves in 0.5% jumps, which is a pitch step an ear catches. At 0.1 s each
 * step is well under what anyone hears.
 */
function ensureGlideTicker() {
  if (glideTickerStarted) return
  glideTickerStarted = true
  let last = 0
  clock.subscribe((now) => {
    if (now - last < 0.1) return
    last = now
    // The switch "turns all of this off" — a glide already running included.
    if (!cfg.current.autoSyncGlide) {
      cancelTempoGlide('A')
      cancelTempoGlide('B')
      return
    }
    for (const id of ['A', 'B'] as DeckId[]) {
      const g = tempoGlides[id]
      if (!g) continue
      // A paused deck, or one braking to a stop, is left alone: writing a rate
      // now would cancel the vinyl brake ramp and play on at full speed. The
      // tempo catches up on the first tick after it plays again.
      if (!engine.decks[id].playing) continue
      const elapsed = now - g.startSec
      const tempo = glideTempoAt(g.from, 0, elapsed, GLIDE_BACK_SEC)
      engine.decks[id].setTempo(tempo)
      useStore.getState().patchDeck(id, { tempo, tempoByHand: false })
      if (useStore.getState().masterDeckId === id) refreshFxTimeForMasterTempo()
      // Same tick, including the last one — following from the 1 s sync loop
      // left a follower 1 s behind, in audible steps, and stranded it there
      // once the glide was deleted.
      followGlidingMaster(id)
      if (elapsed >= GLIDE_BACK_SEC) delete tempoGlides[id]
    }
  })
}

/**
 * Consecutive sync ticks (1 s apart) the master has read as gone. Two, not
 * one: a crossfader cut or a fader chop that happens to land on a tick is a
 * trick, not the end of the song — and a master handed over by mistake cannot
 * be taken back, since the old deck is left unsynced (v0.8.39 review).
 */
let masterGoneTicks = 0

/** "When the old song is over" — the synced deck takes over as master and glides home. Left to the automatic mix while one runs; `finishTransition` starts that glide itself. */
function glideWhenMasterHasGone() {
  if (!cfg.current.autoSyncGlide || activeTransition.current) {
    masterGoneTicks = 0
    return
  }
  const { decks, masterDeckId, mixer } = useStore.getState()
  if (!masterDeckId) return
  const master = decks[masterDeckId]
  const gone = masterHasGone(masterDeckId, {
    playing: master.playing,
    channelVolume: mixer.channels[masterDeckId].volume,
    crossfader: mixer.crossfader,
  })
  masterGoneTicks = gone ? masterGoneTicks + 1 : 0
  if (masterGoneTicks < 2) return
  masterGoneTicks = 0
  for (const id of ['A', 'B'] as DeckId[]) {
    if (id === masterDeckId) continue
    const st = decks[id]
    if (!st.syncActive || !st.playing) continue
    setMasterDeck(id)
    startTempoGlide(id)
  }
}

/**
 * A track synced in *during* a glide must move with it — SYNC matches tempo
 * once, when pressed, and the phase loop can only nudge, never follow a
 * master that keeps changing speed. Limited to a gliding master on purpose:
 * a synced deck following a hand-moved master fader is a separate change.
 */
export function followGlidingMaster(glidingId: DeckId) {
  const { decks, masterDeckId, patchDeck } = useStore.getState()
  if (masterDeckId !== glidingId) return
  const master = decks[masterDeckId]
  if (!master.bpm) return
  for (const id of ['A', 'B'] as DeckId[]) {
    if (id === masterDeckId) continue
    const st = decks[id]
    if (!st.syncActive || !st.bpm) continue
    // Clamped like setTempo: past the fader's end the readout would show a
    // speed the fader cannot. Said out loud, since the deck then stops keeping up.
    const wanted = syncTempoFor(centreBpm(master.bpm, master.baseRate), master.tempo, centreBpm(st.bpm, st.baseRate), settings.values.tempoRange)
    const tempo = Math.max(-1, Math.min(1, wanted))
    if (Math.abs(tempo - st.tempo) < 1e-4) continue
    if (tempo !== wanted && Math.abs(st.tempo) < 1) {
      useStore.getState().setNotice({
        text: `Deck ${id} can't follow deck ${masterDeckId}'s glide any further — its tempo fader is at the end of its range.`,
        tone: 'warn',
        source: 'sync',
      })
    }
    engine.decks[id].setTempo(tempo)
    patchDeck(id, { tempo, tempoByHand: false })
  }
}

/**
 * The signed move that would put `positionSec` of a synced deck on the playing master's beat phase, or null when SYNC is not holding this
 * deck to anything right now (off, either deck stopped, a grid missing, or it is the master itself). One function for the SYNC loop and
 * for a hot-cue jump on a synced deck (v0.9.33), so the two can never disagree about which beat is "on".
 */
export function syncPhaseDeltaSec(id: DeckId, positionSec: number): number | null {
  const { decks, masterDeckId } = useStore.getState()
  if (!masterDeckId || id === masterDeckId) return null
  const master = decks[masterDeckId]
  const st = decks[id]
  if (!st.syncActive || !st.playing || !master.playing) return null
  if (!st.beatGrid || !master.beatGrid) return null
  // Half-time pairs (v0.8.36): the deck's beats are read at the master's
  // rate, so an 85 locks every beat to every other beat of a 170 instead of
  // being "half a beat off" on every other one.
  // Read from what the two decks are *playing*, not their native BPMs: once
  // SYNC has matched them, the ratio is ~exactly 1, 2 or 0.5 whatever the
  // faders or the tempo range, so this can't disagree with the choice
  // `syncTempoFor` made (v0.8.36 review: native BPMs could, at ±16%/±50%).
  const range = settings.values.tempoRange
  const mult =
    st.bpm && master.bpm
      ? halfDoubleMultiplier(master.bpm * deckRate(master.baseRate, master.tempo, range), st.bpm * deckRate(st.baseRate, st.tempo, range))
      : 1
  const deckGrid = mult === 1 ? st.beatGrid : { ...st.beatGrid, bpm: st.beatGrid.bpm * mult }
  return phaseDeltaSec(positionSec, deckGrid, engine.decks[masterDeckId].position, master.beatGrid)
}

function runSyncCorrection() {
  for (const id of ['A', 'B'] as DeckId[]) {
    // A deck held silent by Mix Assist's kick lock is the gate's to nudge: this loop's 1 s nudge replaces the gate's mid-way (last call
    // wins in `syncNudge`), and a gap read during it would pass for a lock while B is still moving.
    const held = useStore.getState().activeTransition
    if (held?.aligning && held.toDeckId === id) continue
    const delta = syncPhaseDeltaSec(id, engine.decks[id].position)
    if (delta == null || Math.abs(delta) < SYNC_PHASE_DEADBAND_SEC) continue
    engine.decks[id].syncNudge(delta, SYNC_LOOP_INTERVAL_SEC)
  }
}

/**
 * SYNC: match tempo to the master deck (auto-resolved to the other deck if
 * none is set yet), then keep phase-locked to it until pressed again, the
 * tempo fader is touched (setTempo), or a new track loads (loadTrackToDeck) —
 * all three already patch `syncActive: false`. Pressing SYNC on the deck
 * that is already master is a no-op with a notice, not a silent nothing:
 * there is nothing beneath the master to lock to.
 */
export function syncDeck(deckId: DeckId) {
  if (!engine.decks[deckId].hasTrack) return
  pressFlash(`sync:${deckId}`)
  // The gliding deck is always master, so the press below ends in "already
  // master" before reaching setTempo — and the glide notice promises SYNC stops it.
  cancelTempoGlide(deckId)
  // This function's own internal caller (`startAutoTransition`'s
  // seek-then-sync handoff) only ever targets the *incoming* deck, so this
  // can only cancel on a genuine manual SYNC tap on the outgoing deck.
  cancelTransitionIfOutgoingDeckTouched(deckId)
  const other: DeckId = deckId === 'A' ? 'B' : 'A'
  const { decks, masterDeckId, patchDeck, setNotice } = useStore.getState()
  const st = decks[deckId]

  if (st.syncActive) {
    patchDeck(deckId, { syncActive: false })
    return
  }

  // A stored master that is paused is stale while the other deck plays: master
  // is only ever assigned, never released, so a deck that led an earlier mix
  // kept the role after stopping. Left as is, SYNC on the loaded deck said
  // "already master" and did nothing, while SYNC on the playing deck retuned
  // it to the paused one — the reverse of what a DJ means.
  let resolvedMaster: DeckId = masterDeckId ?? other
  if (!decks[resolvedMaster].playing) {
    const otherOfMaster: DeckId = resolvedMaster === 'A' ? 'B' : 'A'
    if (decks[otherOfMaster].playing) resolvedMaster = otherOfMaster
  }
  if (resolvedMaster !== masterDeckId && masterDeckId != null && resolvedMaster !== deckId) {
    useStore.setState({ masterDeckId: resolvedMaster })
    refreshFxTimeForMasterTempo()
  }
  if (resolvedMaster === deckId) {
    setNotice({
      text: `Deck ${deckId} is already master — long-press SYNC on deck ${other} to make it master instead.`,
      tone: 'warn',
      source: 'sync',
    })
    return
  }
  // Checked and named separately — blaming the master deck for a gap that
  // was actually on this deck (or vice versa) sends the user troubleshooting
  // the wrong one.
  if (!st.bpm) {
    setNotice({
      text: `Deck ${deckId} has no tempo yet — nothing to sync from.`,
      tone: 'warn',
      source: 'sync',
    })
    return
  }
  const master = decks[resolvedMaster]
  if (!master.bpm || !master.beatGrid) {
    setNotice({
      text: `Deck ${resolvedMaster} has no tempo/grid yet — nothing to sync to.`,
      tone: 'warn',
      source: 'sync',
    })
    return
  }

  // First-ever SYNC press: no master existed yet, so `masterPlayingBpm()`
  // had nothing to read and FX beat-sync time was never set from a real
  // BPM. Now that one exists, give FX its first real value instead of
  // waiting for the master deck's tempo fader to be touched.
  if (masterDeckId == null) {
    useStore.setState({ masterDeckId: resolvedMaster })
    refreshFxTimeForMasterTempo()
  }
  const tempo = syncTempoFor(centreBpm(master.bpm, master.baseRate), master.tempo, centreBpm(st.bpm, st.baseRate), settings.values.tempoRange)
  setTempo(deckId, tempo, { byHand: false })
  patchDeck(deckId, { syncActive: true })
  ensureSyncLoop()
  // Said out loud: the two BPM readouts now differ by 2×, which reads as "SYNC
  // failed" unless something says why.
  const mult = syncMultiplier(master.bpm * deckRate(master.baseRate, master.tempo, settings.values.tempoRange), centreBpm(st.bpm, st.baseRate), settings.values.tempoRange)
  if (mult !== 1) {
    setNotice({
      text: `Deck ${deckId} synced ${mult === 2 ? 'half-time' : 'double-time'} to deck ${resolvedMaster} — ${Math.round(centreBpm(st.bpm, st.baseRate))} BPM counts as ${Math.round(centreBpm(st.bpm, st.baseRate) * mult)}.`,
      tone: 'info',
      source: 'sync',
    })
  }
}

/**
 * Explicit master override — SYNC long-press (v0.3.0). Always wins over the
 * automatic pick. A deck already phase-locked (syncActive) to the old master
 * is re-engaged against the new one rather than dropped: the point of
 * overriding master mid-mix is to keep mixing, not to have to press SYNC
 * again. The deck being promoted can't stay locked to what it used to follow.
 */
export function setMasterDeck(deckId: DeckId) {
  const { decks, patchDeck } = useStore.getState()
  useStore.setState({ masterDeckId: deckId })
  // The new master's BPM is (almost always) not the old master's — FX
  // beat-sync time was computed against the deck that just stopped being
  // master, and this is the one place that reassignment happens.
  refreshFxTimeForMasterTempo()
  if (decks[deckId].syncActive) patchDeck(deckId, { syncActive: false })

  const other: DeckId = deckId === 'A' ? 'B' : 'A'
  const st = decks[other]
  if (!st.syncActive) return
  const master = decks[deckId]
  const mine = st.bpm
  if (!master.bpm || !mine) return
  const tempo = syncTempoFor(centreBpm(master.bpm, master.baseRate), master.tempo, centreBpm(mine, st.baseRate), settings.values.tempoRange)
  setTempo(other, tempo, { byHand: false })
  patchDeck(other, { syncActive: true })
  ensureSyncLoop()
}
