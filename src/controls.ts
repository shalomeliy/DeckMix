import { clearPredecoded, setPredecodeStatus } from '@/platform/audio-webaudio/predecode-slot'
import { engine } from '@/platform/audio-webaudio/engine'
import { settings } from '@/platform/settings-idb/store'
import { useStore } from '@/app/state/store'
import type { DeckId } from '@/core/types'
import { cfg, predecodeWanted, predecodeTimer } from '@/controls/state'
import { restoreFxBank } from '@/controls/fx'
import { schedulePredecode } from '@/controls/library'
import { resolveSamplerSlots, restoreSamplerBankMeta } from '@/controls/sampler'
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
export * from './controls/transition/finish'
export * from './controls/transition/rating'
export * from './controls/transport'
export * from './controls/load'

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
