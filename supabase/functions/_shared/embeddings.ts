import { z } from 'zod'

/**
 * Chunks and embeddings for search and questions (T3.2). Texts are cut into overlapping pieces
 * and embedded with Voyage voyage-4 (DECISIONS.md). Shared code only: no Deno or Node APIs.
 */

export const EMBEDDING_MODEL = 'voyage-4'
export const EMBEDDING_DIMENSIONS = 1024
/** List price per million tokens, checked on 2026-11-24. */
export const EMBEDDING_USD_PER_MILLION_TOKENS = 0.06

/** About 250–300 Turkish words: long enough to keep context, short enough to point at an answer. */
export const CHUNK_MAX_CHARS = 1200
/** Text repeated at the start of the next chunk, so a sentence cut at a border is not lost. */
export const CHUNK_OVERLAP_CHARS = 200
/** Texts sent to Voyage in one request; well under its per-request token limit. */
const BATCH_SIZE = 64

/** Splits a piece that is still too long at sentence ends, then at spaces. */
function splitLong(piece: string, max: number): string[] {
  if (piece.length <= max) return [piece]
  const sentences = piece.split(/(?<=[.!?…])\s+/)
  if (sentences.length > 1) return sentences.flatMap((sentence) => splitLong(sentence, max))
  const parts: string[] = []
  let current = ''
  for (const word of piece.split(/\s+/)) {
    // A single "word" longer than the limit (for example a long link) is cut as it is.
    for (let start = 0; start < word.length; start += max) {
      const slice = word.slice(start, start + max)
      if (current && current.length + 1 + slice.length > max) {
        parts.push(current)
        current = ''
      }
      current = current ? `${current} ${slice}` : slice
    }
  }
  if (current) parts.push(current)
  return parts
}

/**
 * Cuts a text into chunks of at most `max` characters along paragraph and sentence borders. Each
 * chunk after the first starts with the end of the previous one (up to `overlap` characters).
 */
export function chunkText(
  text: string,
  max = CHUNK_MAX_CHARS,
  overlap = CHUNK_OVERLAP_CHARS,
): string[] {
  const units = text
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .flatMap((paragraph) => splitLong(paragraph, max))

  const chunks: string[] = []
  let current: string[] = []
  const length = (parts: string[]) => parts.join('\n').length

  for (const unit of units) {
    if (current.length && length([...current, unit]) > max) {
      chunks.push(current.join('\n'))
      // Carry the last units over while they fit in the overlap and leave room for the new one.
      const carried: string[] = []
      for (let i = current.length - 1; i >= 0; i--) {
        const next = [current[i]!, ...carried]
        if (length(next) > overlap || length([...next, unit]) > max) break
        carried.unshift(current[i]!)
      }
      current = carried
    }
    current.push(unit)
  }
  if (current.length) chunks.push(current.join('\n'))
  return chunks
}

/** What is embedded for a chunk: the note's title gives each piece its context. */
export function embeddingInput(title: string | null, chunk: string): string {
  const name = title?.trim()
  return name ? `${name}\n\n${chunk}` : chunk
}

export type EmbeddingErrorCode =
  /** Network problem, rate limit, or Voyage server error: worth trying again later. */
  | 'embedding_unavailable'
  /** Voyage refused the request. */
  | 'embedding_rejected'
  /** The answer did not have the expected shape. */
  | 'embedding_invalid_output'

export class EmbeddingError extends Error {
  code: EmbeddingErrorCode

  constructor(code: EmbeddingErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'EmbeddingError'
    this.code = code
  }
}

const responseSchema = z.object({
  data: z.array(
    z.object({
      index: z.number().int(),
      embedding: z.array(z.number()).length(EMBEDDING_DIMENSIONS),
    }),
  ),
  usage: z.object({ total_tokens: z.number().int().nonnegative() }),
})

export interface Embeddings {
  vectors: number[][]
  tokens: number
}

/** Embeds texts to store; `purpose: 'query'` is for questions (T3.3). */
export async function embedTexts(options: {
  apiKey: string
  texts: string[]
  purpose?: 'document' | 'query'
  fetch?: typeof fetch
}): Promise<Embeddings> {
  const vectors: number[][] = []
  let tokens = 0
  for (let start = 0; start < options.texts.length; start += BATCH_SIZE) {
    const batch = options.texts.slice(start, start + BATCH_SIZE)
    let response: Response
    try {
      response = await (options.fetch ?? fetch)('https://api.voyageai.com/v1/embeddings', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: EMBEDDING_MODEL,
          input: batch,
          input_type: options.purpose ?? 'document',
          output_dimension: EMBEDDING_DIMENSIONS,
        }),
      })
    } catch (error) {
      throw new EmbeddingError('embedding_unavailable', String(error))
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300)
      const temporary = response.status === 429 || response.status >= 500
      throw new EmbeddingError(
        temporary ? 'embedding_unavailable' : 'embedding_rejected',
        `Voyage ${response.status}: ${detail}`,
      )
    }
    const parsed = responseSchema.safeParse(await response.json().catch(() => null))
    if (!parsed.success || parsed.data.data.length !== batch.length) {
      throw new EmbeddingError('embedding_invalid_output', parsed.error?.message)
    }
    vectors.push(
      ...[...parsed.data.data].sort((a, b) => a.index - b.index).map((item) => item.embedding),
    )
    tokens += parsed.data.usage.total_tokens
  }
  return { vectors, tokens }
}

export function embeddingCostUsd(tokens: number): number {
  return Number(((tokens / 1_000_000) * EMBEDDING_USD_PER_MILLION_TOKENS).toFixed(6))
}
