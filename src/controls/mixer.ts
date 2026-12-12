import { engine } from '@/platform/audio-webaudio/engine'
import { useStore } from '@/app/state/store'
import type { DeckId } from '@/core/types'
import { activeTransition } from '@/controls/state'
import { cancelTransitionByHand } from '@/controls/transition/finish'

export function toggleCueMonitor(deckId: DeckId) {
  const deck = engine.decks[deckId]
  const on = !deck.cueMonitor
  deck.setCueMonitor(on)
  useStore.getState().patchDeck(deckId, { cueMonitor: on })
}

export function setChannelVolume(deckId: DeckId, v: number) {
  engine.decks[deckId].setVolume(v)
  useStore.getState().patchChannel(deckId, { volume: v })
}

export function setEq(deckId: DeckId, band: 'low' | 'mid' | 'high', v: number) {
  // v0.9.16/v0.9.18: a knob turned by hand during a transition is his from then on — the transition stops moving it and will not put it back.
  const e = activeTransition.current?.eq
  if (e) {
    if (deckId === activeTransition.current!.fromDeckId) e.byHand.from.add(band)
    if (deckId === activeTransition.current!.toDeckId) e.byHand.to.add(band)
  }
  engine.decks[deckId].setEq(band, v)
  const key = band === 'low' ? 'eqLow' : band === 'mid' ? 'eqMid' : 'eqHigh'
  useStore.getState().patchChannel(deckId, { [key]: v })
}

export function setFilter(deckId: DeckId, v: number) {
  engine.decks[deckId].setFilter(v)
  useStore.getState().patchChannel(deckId, { filter: v })
}

export function setCrossfader(v: number) {
  // Not a spec'd cancel trigger by itself (ROADMAP.md only names the outgoing
  // deck stopping or its SYNC/tempo being touched) — this exists so a manual
  // drag mid-transition takes the fader over cleanly instead of fighting the
  // autonomous fade, which drives the crossfader every frame via
  // `engine.setCrossfader` directly and never through this function.
  if (activeTransition.current) cancelTransitionByHand('the crossfader was moved')
  engine.setCrossfader(v)
  useStore.getState().patchMixer({ crossfader: v })
}

export function setMasterVolume(v: number) {
  engine.setMasterVolume(v)
  useStore.getState().patchMixer({ masterVolume: v })
}

export function setCueVolume(v: number) {
  engine.setCueVolume(v)
  useStore.getState().patchMixer({ cueVolume: v })
}

export function setCueMix(v: number) {
  engine.setCueMix(v)
  useStore.getState().patchMixer({ cueMix: v })
}
