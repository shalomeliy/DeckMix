import { setGenreOverrideByHash } from '@/platform/genre-overrides-idb/store'
import { setTrackNote as persistTrackNoteByHash, setOwnerArtist, setOwnerTempoKey } from '@/platform/track-meta-idb/store'
import { readOriginalTempoKey } from '@/platform/source-fsaccess/library'
import { applyOwnerMeta, clearOwnerMeta } from '@/core/tag-merge'
import type { ParsedKey } from '@/core/key-parse'
import { hashFile } from '@/platform/source-fsaccess/hash'
import { useStore } from '@/app/state/store'
import type { ArtistOption } from '@/core/artist-suggest'
import { canLookUp, lookupTerm, onlineOptions } from '@/core/online-artist'
import { itunesLookup } from '@/platform/artist-lookup-itunes/lookup'
import { ensureContentHash } from '@/controls/crates'

/**
 * Manual genre pick — the choke point for this action, called from the
 * library table's dropdown. Updates the store immediately so the cell
 * reflects the choice with no round-trip wait, then persists it; a write
 * failure keeps the in-memory value (an edit that silently reverts on the
 * next render is worse than one that silently fails to survive a reload) and
 * surfaces through the existing notice banner rather than a swallowed catch.
 *
 * Persisted by content hash since v0.4.0, not `trackId` (a scan-relative
 * path) — this is what makes the override survive the file turning up in a
 * different genre folder later. Most tracks already have `contentHash` by
 * the time an owner gets around to overriding their genre (the background
 * queue reaches them first); the ones that don't — a pick made right after a
 * fresh scan, before that queue catches up — get a one-off single-file hash
 * here (`hashFile`, the same on-demand path `core/types.ts`'s own doc
 * comment names), and that hash is kept on the track so nothing re-hashes it
 * a second time later.
 */
export function setTrackGenre(trackId: string, genre: string) {
  const { library, setLibrary, setNotice } = useStore.getState()
  setLibrary({
    // The strip depends on the genre (the model's genre column, the Trance rule): it is marked for recomputing, with the reason on screen.
    tracks: library.tracks.map((t) => (t.id === trackId ? { ...t, genre, vocal: t.vocal ? { state: 'queued' as const, timeline: null, note: 'הז׳אנר השתנה — יחושב מחדש בטעינה הבאה' } : t.vocal } : t)),
  })
  void persistGenreOverride(trackId, genre).catch((err) => {
    setNotice({
      text: `Genre change applied but not saved: ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'library',
    })
  })
}

async function persistGenreOverride(trackId: string, genre: string): Promise<void> {
  const track = useStore.getState().library.tracks.find((t) => t.id === trackId)
  if (!track) return // rescanned/removed since the click — nothing left to persist against
  let hash = track.contentHash
  if (!hash) {
    hash = await hashFile(track.handle)
    const { library, setLibrary } = useStore.getState()
    setLibrary({
      tracks: library.tracks.map((t) => (t.id === trackId ? { ...t, contentHash: hash } : t)),
    })
  }
  await setGenreOverrideByHash(hash, genre)
}

/**
 * Manual note edit — same choke point/persistence shape as `setTrackGenre`
 * immediately above (optimistic store update, hash-keyed persistence,
 * failure surfaced through the notice banner rather than swallowed).
 */
export function setTrackNote(trackId: string, note: string) {
  const { library, setLibrary, setNotice } = useStore.getState()
  setLibrary({
    tracks: library.tracks.map((t) => (t.id === trackId ? { ...t, note } : t)),
  })
  void persistTrackNote(trackId, note).catch((err) => {
    setNotice({
      text: `Note change applied but not saved: ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'library',
    })
  })
}

async function persistTrackNote(trackId: string, note: string): Promise<void> {
  const track = useStore.getState().library.tracks.find((t) => t.id === trackId)
  if (!track) return // rescanned/removed since the edit — nothing left to persist against
  let hash = track.contentHash
  if (!hash) {
    hash = await hashFile(track.handle)
    const { library, setLibrary } = useStore.getState()
    setLibrary({
      tracks: library.tracks.map((t) => (t.id === trackId ? { ...t, contentHash: hash } : t)),
    })
  }
  await persistTrackNoteByHash(hash, note)
}

/**
 * The owner's own BPM and/or key for a track (v0.8.38) — typed from what
 * Beatport shows, in the Library's check panel. Same shape as `setTrackNote`:
 * the row changes at once, the value is kept by content hash, and a failed
 * save is said on screen with the track's name. A deck holding the track takes
 * the key at once (`setLibrary` → `decksFollowLibraryKeys`); the BPM only on
 * its next load — Shalom's decision (25/09), so a playing track and a deck
 * synced to it never jump mid-mix. The panel says so.
 */
export async function setTrackTempoKey(trackId: string, value: { bpm?: number; key?: ParsedKey }): Promise<boolean> {
  const { library, setLibrary, setNotice } = useStore.getState()
  const track = library.tracks.find((t) => t.id === trackId)
  if (!track) return false
  const owner = { bpm: value.bpm, key: value.key?.key, camelot: value.key?.camelot }
  setLibrary({ tracks: library.tracks.map((t) => (t.id === trackId ? applyOwnerMeta(t, owner) : t)) })
  try {
    await persistOwnerTempoKey(trackId, owner, {})
    return true
  } catch (err) {
    setNotice({
      text: `BPM/key for "${track.title ?? track.name}" applied but not saved: ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'library',
    })
    return false
  }
}

/**
 * "Back to original" (v0.8.38): drops what the owner typed and puts back what
 * a rescan would show — the file's tag, else the analysis. Awaited before the
 * row changes, unlike `setTrackTempoKey`: the original has to be read from the
 * file first, and a row that briefly showed "–" would read as data lost.
 */
export async function revertTrackTempoKey(trackId: string, fields: { bpm: boolean; key: boolean }) {
  const { setNotice } = useStore.getState()
  const track = useStore.getState().library.tracks.find((t) => t.id === trackId)
  if (!track) return
  try {
    const hash = await ensureContentHash(trackId)
    const original = await readOriginalTempoKey(track, hash)
    await setOwnerTempoKey(hash, {}, fields)
    const { library, setLibrary } = useStore.getState()
    setLibrary({ tracks: library.tracks.map((t) => (t.id === trackId ? clearOwnerMeta(t, original, fields) : t)) })
  } catch (err) {
    setNotice({
      text: `"${track.title ?? track.name}" kept your BPM/key — going back to the original failed: ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'library',
    })
  }
}

async function persistOwnerTempoKey(
  trackId: string,
  owner: { bpm?: number; key?: string; camelot?: string },
  clear: { bpm?: boolean; key?: boolean },
): Promise<void> {
  if (!useStore.getState().library.tracks.some((t) => t.id === trackId)) return // rescanned since — nothing to persist against
  const hash = await ensureContentHash(trackId)
  // Only the fields the owner actually typed: `undefined` would erase a value
  // he set earlier for the other field.
  const patch = Object.fromEntries(Object.entries(owner).filter(([, v]) => v !== undefined))
  await setOwnerTempoKey(hash, patch, clear)
}

/**
 * The owner's answers to artist suggestions (v0.9.41, `core/artist-suggest.ts`).
 * Same shape as `setTrackNote`: the rows change at once, each answer is kept by
 * content hash, and a save that failed is said on screen with how many and the
 * first track's name. Accepting several at once (the "Accept all" buttons) goes
 * through here too, one file at a time, so a hash that has to be computed for
 * each does not open a few hundred files together.
 */
export async function answerArtistSuggestions(answers: { trackId: string; artist: string; accept: boolean }[]): Promise<void> {
  if (answers.length === 0) return
  const byId = new Map(answers.map((a) => [a.trackId, a]))
  const { library, setLibrary, setNotice } = useStore.getState()
  setLibrary({
    tracks: library.tracks.map((t) => {
      const a = byId.get(t.id)
      if (!a) return t
      return a.accept
        ? { ...t, artist: a.artist, artistSource: 'owner' as const }
        : { ...t, artistRejected: [...new Set([...(t.artistRejected ?? []), a.artist])] }
    }),
  })
  const failed: string[] = []
  let firstError = ''
  for (const a of answers) {
    try {
      if (!useStore.getState().library.tracks.some((t) => t.id === a.trackId)) continue // rescanned since — nothing to keep it against
      const hash = await ensureContentHash(a.trackId)
      await setOwnerArtist(hash, a.accept ? { accept: a.artist } : { reject: a.artist })
    } catch (err) {
      const t = useStore.getState().library.tracks.find((x) => x.id === a.trackId)
      failed.push(t?.title ?? t?.name ?? a.trackId)
      firstError ||= err instanceof Error ? err.message : String(err)
    }
  }
  if (failed.length) {
    setNotice({
      text: `${failed.length} artist answer${failed.length === 1 ? '' : 's'} shown but not saved (first: "${failed[0]}"): ${firstError}`,
      tone: 'warn',
      source: 'library',
    })
  }
}

/**
 * "Search the web" on one row of the no-artist view (v0.9.44). Only the file's
 * name (no extension, no brackets) goes out, only when the owner presses the button, and what comes back is
 * a suggestion like any other — he still says yes or no. Returns null when the
 * request failed (said in a notice, not turned into "found nothing"), and []
 * when the store answered and nobody matched.
 */
export async function lookupArtistOnline(trackId: string): Promise<ArtistOption[] | null> {
  const { library, setNotice } = useStore.getState()
  const track = library.tracks.find((t) => t.id === trackId)
  if (!track || !canLookUp(track)) return []
  const term = lookupTerm(track)
  if (term.length < 2) return []
  try {
    return onlineOptions(term, await itunesLookup.search(term), track.artistRejected ?? [])
  } catch (err) {
    setNotice({ text: `Web search for "${term}" failed: ${err instanceof Error ? err.message : String(err)}`, tone: 'warn', source: 'library' })
    return null
  }
}

/**
 * Undo an artist the owner set in DeckMix (v0.9.41) — the row goes back to
 * having no artist, and to its suggestions. Same shape as the answers above:
 * the screen first, then the store, and a failure said out loud.
 */
export async function clearOwnerArtist(trackId: string): Promise<void> {
  const { library, setLibrary, setNotice } = useStore.getState()
  const track = library.tracks.find((t) => t.id === trackId)
  if (!track || track.artistSource !== 'owner') return
  setLibrary({ tracks: library.tracks.map((t) => (t.id === trackId ? { ...t, artist: undefined, artistSource: undefined } : t)) })
  try {
    await setOwnerArtist(await ensureContentHash(trackId), { clear: true })
  } catch (err) {
    setNotice({
      text: `Undo of the artist "${track.artist}" shown but not saved — it comes back on the next scan: ${err instanceof Error ? err.message : String(err)}`,
      tone: 'warn',
      source: 'library',
    })
  }
}
