import { engine } from '@/platform/audio-webaudio/engine'
import { KICK_GAP_WARN_MS } from '@/core/kick-gap'
import type { EqBand, EqBands } from '@/core/eq-mix'
import { useStore } from '@/app/state/store'
import type { DeckId } from '@/core/types'
import { type ActiveTransition, EQ_BANDS, EQ_KEY } from '@/controls/transition/types'

/** Sets one knob for the transition — engine and the knob on screen together, so the owner sees it turn. */
function setMixEq(deckId: DeckId, band: EqBand, v: number) {
  if (useStore.getState().mixer.channels[deckId][EQ_KEY[band]] === v) return
  engine.decks[deckId].setEq(band, v)
  useStore.getState().patchChannel(deckId, { [EQ_KEY[band]]: v })
}

/** Sets every knob the transition still owns to `knobs` (one deck's three). */
export function applyMixEq(t: ActiveTransition, side: 'from' | 'to', knobs: EqBands) {
  const e = t.eq
  if (!e) return
  const deckId = side === 'from' ? t.fromDeckId : t.toDeckId
  for (const band of EQ_BANDS) if (!e.byHand[side].has(band)) setMixEq(deckId, band, knobs[band])
}

/**
 * A tap window holds the last 0.74 s, so the first window that counts starts this long after the lock: what the lock was still closing
 * is in the windows before it.
 */
export const KICK_METER_SETTLE_SEC = 0.8

/**
 * v0.9.75 (the owner, 19/10): said when a mix ends, next to whatever the transition already said — how far apart the two decks' kicks were,
 * measured on the sound and not on the beat grids. A mix whose kicks could not be measured says so; it is never reported as a zero.
 */
export function reportKickGap(t: ActiveTransition) {
  const k = t.kick
  if (!k) return
  const { summary, windows } = k.meter.stop(k.fromTime)
  const to = t.toDeckId
  let text: string
  let tone: 'info' | 'warn' = 'info'
  if (!summary) {
    text = `לא הצלחתי למדוד את פער הקיקים במיקס הזה (${windows.length} בדיקות, לא נמצאו מספיק קיקים ברורים בשני הדקים יחד) — לא ידוע אם הבסים ישבו.`
  } else {
    const med = Math.round(summary.medianMs)
    const p90 = Math.round(summary.p90Ms)
    const side = med === 0 ? '' : med > 0 ? ` — דק ${to} מאחר` : ` — דק ${to} מקדים`
    if (Math.abs(summary.medianMs) > KICK_GAP_WARN_MS) tone = 'warn'
    text = `פער קיקים במיקס: ${Math.abs(med)} אלפיות שנייה${side} (9 מתוך 10 קיקים בתוך ${p90}, נמדד על ${summary.pairs} קיקים).${tone === 'warn' ? ' הבסים לא ישבו.' : ''}`
  }
  console.info('[kick-gap]', text, summary)
  // Next to whatever the transition already said, but a notice nobody dismissed must not carry the previous mix's reading along: that
  // part is dropped, and a warning already showing stays a warning.
  const cur = useStore.getState().notice
  const rest = (cur?.text ?? '').split(' · ').filter((part) => part && !part.startsWith('פער קיקים במיקס') && !part.startsWith('לא הצלחתי למדוד את פער הקיקים'))
  const keepWarn = rest.length > 0 && cur?.tone === 'warn'
  useStore.getState().setNotice({ text: [...rest, text].join(' · '), tone: keepWarn ? 'warn' : tone, source: 'sync' })
}

/** Puts the knobs a transition turned back where the owner had them, except one he turned himself since. */
export function restoreMixEq(t: ActiveTransition) {
  if (!t.eq) return
  applyMixEq(t, 'from', t.eq.own.from)
  applyMixEq(t, 'to', t.eq.own.to)
}

export const channelEq = (deckId: DeckId): EqBands => {
  const c = useStore.getState().mixer.channels[deckId]
  return { low: c.eqLow, mid: c.eqMid, high: c.eqHigh }
}
