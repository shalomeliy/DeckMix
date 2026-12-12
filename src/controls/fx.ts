import { engine } from '@/platform/audio-webaudio/engine'
import { getFxBank, saveFxBank, type StoredFxBank } from '@/platform/fx-idb/store'
import { useStore, type FxState } from '@/app/state/store'
import { masterPlayingBpm } from '@/controls/sampler'

export function setFxEffect(rack: 0 | 1, effect: number) {
  // A refused switch (Reverb unavailable) must not be recorded as selected
  // — the store would then claim an effect that isn't actually playing.
  if (engine.fx[rack].setEffect(effect)) {
    useStore.getState().patchFx(rack, { effect })
    schedulePersistFxBank()
  }
}

export function setFxWetDry(rack: 0 | 1, v: number) {
  engine.fx[rack].setWetDry(v)
  useStore.getState().patchFx(rack, { wetDry: v })
  schedulePersistFxBank()
}

export function setFxTime(rack: 0 | 1, fraction: number) {
  engine.fx[rack].setTime(fraction, masterPlayingBpm())
  useStore.getState().patchFx(rack, { time: fraction })
  schedulePersistFxBank()
}

export function toggleFxOn(rack: 0 | 1) {
  const on = !useStore.getState().fx[rack].on
  engine.fx[rack].setOn(on)
  useStore.getState().patchFx(rack, { on })
  schedulePersistFxBank()
}

export function setFxRoute(rack: 0 | 1, route: 'channel' | 'master') {
  engine.setFxRouting(rack, route)
  useStore.getState().patchFx(rack, { route })
  schedulePersistFxBank()
}

let persistFxBankTimer = 0
/** Debounced — dragging the wet/dry knob fires many times a second, same reasoning as `schedulePersistSamplerBank`. */
function schedulePersistFxBank() {
  window.clearTimeout(persistFxBankTimer)
  persistFxBankTimer = window.setTimeout(() => void persistFxBank(), 400)
}

async function persistFxBank(): Promise<void> {
  const { fx, setNotice } = useStore.getState()
  const bank = fx.map((r): StoredFxBank[number] => ({
    effect: r.effect,
    wetDry: r.wetDry,
    time: r.time,
    on: r.on,
    route: r.route,
  })) as StoredFxBank
  try {
    await saveFxBank(bank)
  } catch (err) {
    console.error('FX bank save failed', err)
    setNotice({
      text: `FX settings didn't save — ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'fx',
    })
  }
}

let fxBankRestored: Promise<void> | null = null

/**
 * Boot-time restore (v0.7.0). Unlike the sampler bank, FX settings carry no
 * reference to a track — no library-scan resolution needed, so this is one
 * pass, not a two-phase meta-then-resolve restore. Idempotent, same shape
 * as `restoreSamplerBankMeta`.
 */
export function restoreFxBank(): Promise<void> {
  if (!fxBankRestored) {
    fxBankRestored = (async () => {
      const bank = await getFxBank()
      if (!bank) return
      const { patchFx } = useStore.getState()
      const bpm = masterPlayingBpm()
      bank.forEach((r, i) => {
        const rack = i as 0 | 1
        const patch: Partial<FxState> = { wetDry: r.wetDry, time: r.time, on: r.on, route: r.route }
        // Same refusal rule as a live setFxEffect click — a Reverb that
        // fails to rebuild on this boot must not be restored as "selected".
        if (engine.fx[rack].setEffect(r.effect)) patch.effect = r.effect
        engine.fx[rack].setWetDry(r.wetDry)
        engine.fx[rack].setTime(r.time, bpm)
        engine.fx[rack].setOn(r.on)
        engine.setFxRouting(rack, r.route)
        patchFx(rack, patch)
      })
    })()
  }
  return fxBankRestored
}
