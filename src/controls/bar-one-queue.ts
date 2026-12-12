import { engine } from '@/platform/audio-webaudio/engine'
import { getAllGridCorrections } from '@/platform/grid-corrections-idb/store'
import { barLineAtNearestBeat, checkStartSec, nextInQueue, queueOrder, queueRemaining } from '@/core/bar-one-queue'
import { resolveGridCorrection } from '@/core/grid-corrections'
import { useStore } from '@/app/state/store'
import type { DeckId } from '@/core/types'
import { deckAnalysisPending, barOneQ, structQ } from '@/controls/state'
import { setDownbeatHere } from '@/controls/beatgrid'
import { seekDeck, togglePlay } from '@/controls/transport'
import { gridEditAllowed, loadTrackToDeck, persistGridCorrection } from '@/controls/load'

function barOneNotice(text: string, tone: 'warn' | 'info' = 'warn') {
  useStore.getState().setNotice({ text, tone, source: 'grid' })
}

function barOneSet(patch: Partial<NonNullable<ReturnType<typeof useStore.getState>['barOneQueue']>>) {
  const q = useStore.getState().barOneQueue
  if (q) useStore.getState().setBarOneQueue({ ...q, ...patch })
}

/** The content hashes that already carry a readable owner grid. Throws on a blocked IndexedDB: an empty set would queue every song again. */
export async function ownerCheckedHashes(): Promise<Set<string>> {
  const out = new Set<string>()
  for (const { contentHash, value } of await getAllGridCorrections()) {
    if ((value as { source?: string } | null)?.source !== 'owner') continue
    const r = resolveGridCorrection(value)
    if (r && 'grid' in r) out.add(contentHash)
  }
  return out
}

/** v0.9.73: the library's "1 not checked" count reads this set; a save adds to it at once so the number never lags behind a press. */
export function markOwnerChecked(hash: string): void {
  const cur = useStore.getState().ownerCheckedHashes
  if (cur && !cur.has(hash)) useStore.getState().setOwnerCheckedHashes(new Set(cur).add(hash))
}

/** Re-reads which songs carry an owner grid. A failed read says so and leaves the count off: an empty set would claim every song is unchecked. */
export async function refreshOwnerChecked(): Promise<void> {
  try {
    // Merged with what a press saved while this read was in flight: the read may hold an older snapshot.
    const read = await ownerCheckedHashes()
    const now = useStore.getState().ownerCheckedHashes
    useStore.getState().setOwnerCheckedHashes(now ? new Set([...read, ...now]) : read)
  } catch (err) {
    useStore.getState().setOwnerCheckedHashes(null)
    useStore.getState().setNotice({
      text: `The saved grids could not be read, so "songs not checked yet" is not shown: ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'grid',
    })
  }
}

export async function startBarOneQueue(): Promise<void> {
  if (useStore.getState().barOneQueue || barOneQ.working) return
  if (useStore.getState().structureQueue || structQ.working) {
    barOneNotice('Marking intro/outro is running. Stop it first, then check the 1.')
    return
  }
  if (barOneQ.busyRun !== 0) {
    barOneNotice('The previous run is still finishing its last load. Try again in a moment.')
    return
  }
  const { decks } = useStore.getState()
  if (engine.decks.A.playing || engine.decks.B.playing) {
    barOneNotice('A deck is playing. Stop both decks first: checking plays each song through the speakers.')
    return
  }
  barOneQ.working = true
  try {
    barOneQ.checked = await ownerCheckedHashes()
  } catch (err) {
    barOneQ.working = false
    barOneNotice(`The saved grids could not be read, so the queue was not started: ${err instanceof Error ? err.message : String(err)}`)
    return
  }
  barOneQ.working = false
  barOneQ.order = queueOrder(useStore.getState().library.tracks, barOneQ.checked)
  barOneQ.visited = new Set()
  barOneQ.doneCount = 0
  barOneQ.skipped = 0
  barOneQ.noGrid = []
  barOneQ.alreadyChecked = 0
  barOneQ.run++
  barOneQ.deckId = decks.A.track == null ? 'A' : decks.B.track == null ? 'B' : 'A'
  if (barOneQ.order.length === 0) {
    barOneNotice('Every song in the list already has a "1" you checked.', 'info')
    return
  }
  useStore.getState().setBarOneQueue({ deckId: barOneQ.deckId, name: '', phase: 'loading', remaining: barOneQ.order.length, checked: 0, skipped: 0 })
  await advanceBarOne()
}

/**
 * Loading finishes before the analysis does, and a queue can only ask about a song once its grid is there. The grid can lag the load by
 * a moment, so a missing grid gets a short grace; a running analysis gets up to 90 s. A song whose analysis ended with no grid returns
 * at once, so the caller skips it instead of keeping the owner waiting. Shared by the "1" and the intro/outro queues.
 */
export async function waitForDeckGrid(deckId: DeckId, trackId: string, aborted: () => boolean): Promise<void> {
  const graceEnd = Date.now() + 5_000
  const deadline = Date.now() + 90_000
  while (!aborted() && Date.now() < deadline) {
    if (useStore.getState().decks[deckId].track?.id !== trackId) break
    const noGridYet = useStore.getState().decks[deckId].beatGrid == null
    if (deckAnalysisPending[deckId] == null && !(noGridYet && Date.now() < graceEnd)) break
    await new Promise((r) => setTimeout(r, 200))
  }
}

async function advanceBarOne(): Promise<void> {
  const run = barOneQ.run
  if (barOneQ.busyRun === run || !useStore.getState().barOneQueue) return
  barOneQ.busyRun = run
  const aborted = () => run !== barOneQ.run || !useStore.getState().barOneQueue
  try {
    for (;;) {
      const track = nextInQueue(barOneQ.order, barOneQ.visited)
      if (!track) {
        if (engine.decks[barOneQ.deckId].playing) togglePlay(barOneQ.deckId)
        barOneNotice(`${barOneSummary()} No more songs in the queue.`, barOneQ.noGrid.length > 0 ? 'warn' : 'info')
        useStore.getState().setBarOneQueue(null)
        return
      }
      barOneQ.visited.add(track.id)
      barOneQ.current = track
      const deckId = barOneQ.deckId
      if (engine.decks[deckId].playing) togglePlay(deckId)
      barOneSet({ name: track.title ?? track.name, phase: 'loading', remaining: queueRemaining(barOneQ.order, barOneQ.visited, barOneQ.checked), checked: barOneQ.doneCount, skipped: barOneQ.skipped })
      await loadTrackToDeck(deckId, track)
      if (aborted()) return
      await waitForDeckGrid(deckId, track.id, aborted)
      if (aborted()) return
      const d = useStore.getState().decks[deckId]
      if (d.track?.id !== track.id || !d.beatGrid) {
        barOneQ.skipped++
        barOneQ.noGrid.push(track.title ?? track.name)
        barOneNotice(`"${track.title ?? track.name}" has no beat grid to check (it did not load or the analysis found none). It stays unchecked.`)
        continue
      }
      const hash = d.track?.contentHash
      if (hash && barOneQ.checked.has(hash)) {
        barOneQ.alreadyChecked++ // identified only now, and already checked: counted in the summary
        continue
      }
      seekDeck(deckId, checkStartSec(d.durationSec, d.beatGrid))
      togglePlay(deckId)
      barOneSet({ phase: 'ready', remaining: queueRemaining(barOneQ.order, barOneQ.visited, barOneQ.checked) })
      return
    }
  } finally {
    if (barOneQ.busyRun === run) barOneQ.busyRun = 0
  }
}

/** 'yes' = the yellow line is on the 1; 'here' = the 1 is where the playhead is now; 'skip' = leave it unchecked. */
export async function answerBarOne(answer: 'yes' | 'here' | 'skip'): Promise<void> {
  const q = useStore.getState().barOneQueue
  if (!q || q.phase !== 'ready' || barOneQ.working || barOneQ.busyRun === barOneQ.run) return
  const run = barOneQ.run
  const deckId = q.deckId
  const st = useStore.getState().decks[deckId]
  // The bar names one song; the answer belongs to that song only. If something else was loaded on this deck meanwhile (library, MIDI),
  // an answer would be saved to the wrong file, so the run ends instead.
  if (st.track?.id !== barOneQ.current?.id) {
    barOneNotice('Another song was loaded on this deck, so the run was stopped and nothing was saved for it.')
    stopBarOneQueue()
    return
  }
  const hash = st.track?.contentHash
  barOneQ.working = true
  barOneSet({ phase: 'loading' }) // synchronous: a second click finds the buttons off and the latch on
  try {
    if (answer === 'skip') {
      barOneQ.skipped++
    } else {
      if (answer === 'yes' && !st.beatGrid) {
        barOneNotice('This song has no beat grid to confirm. Use "The 1 is here" or skip.')
        barOneSet({ phase: 'ready' })
        return
      }
      if (answer === 'yes' && !gridEditAllowed(deckId)) {
        barOneSet({ phase: 'ready' })
        return
      }
      // Confirming always writes a record, even over a grid detection already trusted: that record is what makes the song "checked".
      let saved: boolean
      if (answer === 'yes') saved = await persistGridCorrection(deckId)
      else if (st.beatGrid && gridEditAllowed(deckId)) {
        // The press only picks the beat; the grid's own beat positions stay (see barLineAtNearestBeat).
        const next = barLineAtNearestBeat(st.beatGrid, engine.decks[deckId].position)
        useStore.getState().patchDeck(deckId, { beatGrid: next, bpm: next.bpm, beatGridConfirmed: true })
        saved = await persistGridCorrection(deckId)
      } else saved = await setDownbeatHere(deckId) // no grid yet: the plain playhead is all there is
      if (run !== barOneQ.run) return // Stop was pressed while it saved; the queue is gone and must not move on
      if (!saved) {
        barOneNotice('The answer was not saved (see the message above). Try again or skip.')
        barOneSet({ phase: 'ready' })
        return
      }
      if (answer === 'yes') useStore.getState().patchDeck(deckId, { beatGridConfirmed: true })
      if (hash) barOneQ.checked.add(hash)
      barOneQ.doneCount++
    }
  } finally {
    barOneQ.working = false
  }
  await advanceBarOne()
}

function barOneSummary(): string {
  const names = barOneQ.noGrid.slice(0, 3).map((n) => `"${n}"`).join(', ')
  const noGrid = barOneQ.noGrid.length > 0 ? ` No beat grid, so not shown: ${names}${barOneQ.noGrid.length > 3 ? ` and ${barOneQ.noGrid.length - 3} more` : ''} (see "analysis failed" in the library bar).` : ''
  return `Checked ${barOneQ.doneCount}, skipped ${barOneQ.skipped}${barOneQ.alreadyChecked > 0 ? `, ${barOneQ.alreadyChecked} already checked under another name` : ''}.${noGrid}`
}

export function stopBarOneQueue(): void {
  const q = useStore.getState().barOneQueue
  if (!q) return
  barOneQ.run++
  if (engine.decks[q.deckId].playing) togglePlay(q.deckId)
  barOneNotice(`Stopped. ${barOneSummary()}`, 'info')
  useStore.getState().setBarOneQueue(null)
}
