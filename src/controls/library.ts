import { isPremiumUnlocked } from '@/core/premium'
import { PREDECODE_DWELL_MS } from '@/core/predecode'
import { setPredecodeStatus } from '@/platform/audio-webaudio/predecode-slot'
import { predecodeTrack } from '@/platform/source-fsaccess/predecode'
import { matchesColumnFilters, normalizeFilter, type ColumnFilters, type FilterColumn } from '@/core/library-filter'
import { matchesSearch, type SearchColumn } from '@/core/library-search'
import { sortTracks } from '@/core/library-sort'
import { settings } from '@/platform/settings-idb/store'
import { getLibraryExpanded, saveLibraryExpanded } from '@/platform/layout-idb/store'
import { REVEAL_SELECTION_EVENT } from '@/core/reveal-row'
import { useStore } from '@/app/state/store'
import type { Track } from '@/core/types'
import { predecodeWanted, predecodeTimer, activeTransition } from '@/controls/state'

/**
 * The track list pulled up big, or back to its normal size (v0.9.34). The
 * decks hide their pads while it is big — see `libraryExpanded` in the store.
 * Saved so it comes back after a reload; a save that fails says so, because a
 * size that silently resets next time looks like the drag never worked.
 */
let libraryLayoutTouched = false

export function setLibraryExpanded(expanded: boolean): void {
  libraryLayoutTouched = true
  const { libraryExpanded, set, setNotice } = useStore.getState()
  if (libraryExpanded === expanded) return
  set('libraryExpanded', expanded)
  saveLibraryExpanded(expanded).catch((err: unknown) => {
    console.error('Library size save failed', err)
    setNotice({
      text: `The track list size didn't save, so it will open at the normal size next time — ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'layout',
    })
  })
}

export function toggleLibraryExpanded(): void {
  setLibraryExpanded(!useStore.getState().libraryExpanded)
}

/** Boot: put the list back at the size it was left at. Not tied to the audio engine — the layout should be right before anyone presses Start. */
export async function restoreLibraryLayout(): Promise<void> {
  const stored = await getLibraryExpanded()
  // A drag that landed while IndexedDB was still answering is newer than
  // what it holds (and is already being saved); the stored value must not undo it.
  if (stored != null && !libraryLayoutTouched) useStore.getState().set('libraryExpanded', stored)
}

export function selectedTrack(): Track | undefined {
  const { library } = useStore.getState()
  return library.tracks.find((t) => t.id === library.selectedId)
}

export function moveSelection(delta: number) {
  const { library, setLibrary } = useStore.getState()
  // sortedFilteredTracks(), not filteredTracks() — v0.8.0 lets the visible
  // table be sorted by any column; walking the unsorted list here would
  // move the highlight to whatever's next in scan order, not the row
  // actually above/below it on screen. Found by independent review, not
  // caught while building the sort feature itself.
  //
  // v0.8.25: and the rows the table actually *draws* when it has told us —
  // Mix Only / hide-played / "more like this" narrow the list inside
  // `Library.tsx`, and walking the sorted list under them moved the
  // highlight onto a hidden row. The sorted list stays the fallback for
  // before the table has rendered once.
  // `null` = the table hasn't drawn yet; `[]` = it drew nothing, so there
  // is no row to move to — falling back there picked a hidden track again.
  const ids = library.visibleIds ?? sortedFilteredTracks().map((t) => t.id)
  if (ids.length === 0) return
  const idx = ids.indexOf(library.selectedId ?? '')
  const nextIdx = idx < 0 ? 0 : Math.max(0, Math.min(ids.length - 1, idx + delta))
  setLibrary({ selectedId: ids[nextIdx] })
  schedulePredecode()
  // The highlight moved by the owner's own hand (arrow keys, the controller's browse wheel): the table scrolls to keep it in view. `Library.tsx` listens.
  window.dispatchEvent(new Event(REVEAL_SELECTION_EVENT))
}

/**
 * Limit the search box to one column (v0.8.25), or `null` for the plain
 * all-fields search. The typed text is kept: switching BPM → Key with "8A"
 * already typed shows the Key result for it straight away.
 */
export function setSearchColumn(column: SearchColumn | null) {
  useStore.getState().setLibrary({ queryColumn: column })
}

/**
 * Limit the table to some genres (v0.9.24), or `null` for all of them. An
 * empty pick is stored as `null`: "no genre ticked" showing an empty table
 * would read as a broken library, not as a filter.
 */
export function setGenreFilter(genres: string[] | null) {
  useStore.getState().setLibrary({ genreFilter: genres && genres.length > 0 ? genres : null })
}

/**
 * Set or clear (`null`) one column's ▾ filter (v0.9.36). Empty values are
 * dropped by `normalizeFilter`, so "nothing ticked" is "no filter", never an
 * empty table.
 */
export function setColumnFilter<C extends FilterColumn>(column: C, value: ColumnFilters[C] | null) {
  const { library, setLibrary } = useStore.getState()
  const next: ColumnFilters = { ...library.columnFilters }
  const v = normalizeFilter(column, value)
  if (v === undefined) delete next[column]
  else next[column] = v
  setLibrary({ columnFilters: next })
}

export function filteredTracks(): Track[] {
  const { library, crates } = useStore.getState()
  const column = library.queryColumn
  const genres = library.genreFilter ? new Set(library.genreFilter) : null
  const cols = library.columnFilters
  const now = Date.now()
  const base = library.tracks.filter(
    (t) =>
      matchesSearch(t, library.query, column) &&
      (!genres || genres.has(t.genre ?? '')) &&
      matchesColumnFilters(t, cols, now),
  )
  const crate = library.activeCrateId ? crates.get(library.activeCrateId) : undefined
  if (!crate) return base
  const members = new Set(crate.kind === 'manual' ? (crate.members ?? []) : (crate.materialized ?? []))
  return base.filter((t) => t.contentHash && members.has(t.contentHash))
}

/**
 * Select which crate narrows the table, or `null` for the whole library
 * (v0.8.1) — the one place this view-state action is dispatched from, per
 * the project's "every user action goes through controls.ts" rule, even
 * though the effect is a single-field store write.
 */
export function setActiveCrate(id: string | null) {
  useStore.getState().setLibrary({ activeCrateId: id })
}

/**
 * Select a track row (v0.8.7). `Library.tsx` used to write `selectedId`
 * straight to the store from its row's `onClick`, the one spot in that file
 * that skipped the "every user action goes through `controls.ts`" rule —
 * found while wiring the row up to the keyboard, which needed a function to
 * call from `onKeyDown` too.
 */
export function selectTrack(id: string) {
  useStore.getState().setLibrary({ selectedId: id })
  schedulePredecode()
}

// ————————————————————————————————————————————————————————————————
// Decode the next song ahead (v0.9.66, Premium label, off by default; plan docs/research/predecode-next-plan.md).
// A row that stays selected for PREDECODE_DWELL_MS is decoded into the one slot while the decks play, so loading it later skips the
// 2–3 s the browser's decoder takes (measured on the owner's PC 08/10: deck B load 2008 ms → 343 ms). Not built yet: the Mix Assist
// suggestion and a future full-auto picker as callers; both would call `requestPredecode`.
// ————————————————————————————————————————————————————————————————

let predecodeRunning = false

function predecodeEnabled(): boolean {
  return settings.values.predecodeNext && isPremiumUnlocked('predecodeNext')
}

/** `go`: safe to decode now. `busy`: a deck is loading or a transition is live (retry). `onDeck`: the song is already loaded, nothing to do. */
function predecodeGate(trackId: string): 'go' | 'busy' | 'onDeck' {
  const { decks } = useStore.getState()
  if (decks.A.track?.id === trackId || decks.B.track?.id === trackId) return 'onDeck'
  if (decks.A.loading || decks.B.loading || activeTransition.current) return 'busy'
  return 'go'
}

export function schedulePredecode() {
  if (predecodeTimer.current) clearTimeout(predecodeTimer.current)
  predecodeTimer.current = null
  if (!predecodeEnabled()) return
  predecodeTimer.current = setTimeout(() => {
    predecodeTimer.current = null
    void requestPredecode(selectedTrack())
  }, PREDECODE_DWELL_MS)
}

/** Decode `track` into the slot now, if the switch is on and the moment is safe. One decode at a time; the latest request waits its turn. */
export async function requestPredecode(track: Track | undefined) {
  if (!track || !predecodeEnabled()) return
  predecodeWanted.current = track.id
  if (predecodeRunning) return
  predecodeRunning = true
  try {
    // Loop: a request that arrived mid-decode (the owner kept scrolling) is served once the current one ends.
    let target: Track | undefined = track
    while (target) {
      const wanted = target.id
      const gate = predecodeGate(wanted)
      if (gate === 'go') {
        // Asked again before the expensive step and before storing: a deck load or a transition that began meanwhile, or the song
        // landing on a deck, makes the result worthless (a buffer for a song already loaded would sit in memory with nothing to take it).
        await predecodeTrack(target, (navigator as { deviceMemory?: number }).deviceMemory, () => predecodeWanted.current === wanted && predecodeEnabled() && predecodeGate(wanted) === 'go')
      } else if (gate === 'busy') {
        // Said, and tried again: the moments a deck loads or a transition runs are the ones the owner hears, so nothing is decoded then.
        setPredecodeStatus({ state: 'skipped', name: target.title ?? target.name, why: 'a deck is loading or a mix is running; trying again in a moment' })
        schedulePredecode()
      }
      const next: Track | undefined = predecodeEnabled() ? selectedTrack() : undefined
      target = next && next.id !== target.id && predecodeWanted.current === next.id ? next : undefined
    }
  } finally {
    predecodeRunning = false
  }
}

/**
 * `filteredTracks()` plus the column sort (v0.8.0) — kept separate rather
 * than folded into it because `moveSelection` and Mix Assist's
 * recommendation matching both want the filter alone, unsorted, and never
 * cared about `library.sortKey` before this version existed.
 */
export function sortedFilteredTracks(): Track[] {
  const { library } = useStore.getState()
  return sortTracks(filteredTracks(), library.sortKey, library.sortDir)
}
