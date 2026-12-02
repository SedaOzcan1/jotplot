/** Calls allowed in one go while the function says more notes are waiting. */
const MAX_ROUNDS = 5
/** A visit does not ask again sooner than this unless something new is ready. */
const MIN_GAP_MS = 30_000

let running: Promise<void> | null = null
let lastRun = 0

/**
 * Keeps notes searchable for questions (T3.2): asks the index-notes function to chunk and embed
 * notes whose text is ready. Runs in the background and never shows errors; whatever is left is
 * picked up by the next call.
 */
export function useNoteIndexing() {
  const supabase = useSupabaseClient()

  async function run() {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const { data, error } = await supabase.functions.invoke<{ more?: boolean }>('index-notes', {
        body: {},
      })
      if (error || !data?.more) return
    }
  }

  /**
   * Starts indexing unless it is already running. `force` skips the waiting time, for when a
   * note's text just became ready.
   */
  function indexNotes({ force = false } = {}) {
    if (import.meta.server || running) return
    if (!force && Date.now() - lastRun < MIN_GAP_MS) return
    lastRun = Date.now()
    running = run()
      .catch(() => {})
      .finally(() => {
        running = null
      })
  }

  return { indexNotes }
}
