import {
  chunkText,
  EmbeddingError,
  embeddingCostUsd,
  embeddingInput,
  type Embeddings,
} from '../_shared/embeddings.ts'

/**
 * Indexes the signed-in user's notes for search and questions (T3.2). POST with the user's access
 * token. Finds notes that have text but no chunks yet (text notes, PDF texts, recording
 * transcripts), cuts them into chunks, embeds them, and saves them. The app calls it in the
 * background whenever notes may have changed; each call handles a batch and says whether more
 * are waiting. Kept free of Deno APIs so it can be tested with Vitest.
 */

/** Notes handled in one call, so a call stays short even after many notes were added. */
export const NOTES_PER_CALL = 10

export const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  })
}

export interface NoteToIndex {
  id: string
  title: string | null
  text: string
}

export interface SavedChunk {
  content: string
  embedding: number[]
}

export interface IndexNotesDeps {
  /** Returns the user's id and their notes waiting for chunks, or null without a valid token. */
  userScope(authorization: string | null): Promise<{
    userId: string
    notesToIndex(limit: number): Promise<NoteToIndex[]>
  } | null>
  embed(texts: string[]): Promise<Embeddings>
  /** Replaces the note's chunks and marks it indexed. Service role; users cannot write chunks. */
  saveChunks(userId: string, sourceId: string, chunks: SavedChunk[]): Promise<void>
  /** Adds embedding tokens and their cost to the month's usage. Service role. */
  recordUsage(userId: string, tokens: number, costUsd: number): Promise<void>
  log?: (message: string, details?: Record<string, unknown>) => void
}

export function createHandler(deps: IndexNotesDeps) {
  const log = deps.log ?? (() => {})

  return async function handle(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS })
    if (request.method !== 'POST') {
      return json({ error: { code: 'invalid_request', message: 'İstek geçersiz.' } }, 400)
    }

    const scope = await deps.userScope(request.headers.get('Authorization'))
    if (!scope) {
      return json(
        { error: { code: 'not_signed_in', message: 'Oturumun sona ermiş. Tekrar giriş yap.' } },
        401,
      )
    }

    let notes: NoteToIndex[]
    try {
      notes = await scope.notesToIndex(NOTES_PER_CALL)
    } catch (error) {
      log('Listing notes to index failed', { error: String(error) })
      return json({ error: { code: 'internal', message: 'Notlar hazırlanamadı.' } }, 500)
    }

    let indexed = 0
    let tokens = 0
    let failure: string | null = null
    for (const note of notes) {
      try {
        const chunks = chunkText(note.text)
        const { vectors, tokens: used } = chunks.length
          ? await deps.embed(chunks.map((chunk) => embeddingInput(note.title, chunk)))
          : { vectors: [], tokens: 0 }
        tokens += used
        await deps.saveChunks(
          scope.userId,
          note.id,
          chunks.map((content, i) => ({ content, embedding: vectors[i]! })),
        )
        indexed++
      } catch (error) {
        failure = error instanceof EmbeddingError ? error.code : 'internal'
        log('Indexing a note failed', { sourceId: note.id, code: failure, error: String(error) })
        // The rest waits for the next call; a failing service would fail them all anyway.
        break
      }
    }

    if (tokens) {
      try {
        await deps.recordUsage(scope.userId, tokens, embeddingCostUsd(tokens))
      } catch (error) {
        log('Recording embedding usage failed', { error: String(error) })
      }
    }

    const more = notes.length === NOTES_PER_CALL || failure !== null
    if (failure) {
      return json(
        {
          indexed,
          more,
          error: {
            code: failure,
            message: 'Notların bir kısmı aramaya eklenemedi; sonra tekrar denenecek.',
          },
        },
        failure === 'embedding_unavailable' ? 503 : 500,
      )
    }
    return json({ indexed, more })
  }
}
