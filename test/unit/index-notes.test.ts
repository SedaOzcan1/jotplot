import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  chunkText,
  EMBEDDING_DIMENSIONS,
  EmbeddingError,
  embeddingCostUsd,
  embeddingInput,
  embedTexts,
} from '../../supabase/functions/_shared/embeddings'
import {
  createHandler,
  type IndexNotesDeps,
  NOTES_PER_CALL,
  type NoteToIndex,
} from '../../supabase/functions/index-notes/handler'

const sentence = (n: number) => `Bu ${n}. cümle toplantıda konuşulan konulardan birini anlatıyor.`

describe('chunkText', () => {
  it('keeps a short text in one chunk and tidies its spaces', () => {
    expect(chunkText('  Kısa   not.\r\n\r\n İkinci paragraf.  ')).toEqual([
      'Kısa not.\nİkinci paragraf.',
    ])
  })

  it('returns nothing for an empty text', () => {
    expect(chunkText(' \n\n ')).toEqual([])
  })

  it('cuts a long text at paragraph borders into chunks under the limit', () => {
    const paragraphs = Array.from({ length: 12 }, (_, i) => sentence(i + 1).repeat(2))
    const chunks = chunkText(paragraphs.join('\n\n'), 400, 0)

    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(400)
    // Nothing is lost or reordered.
    expect(chunks.join('\n')).toBe(paragraphs.join('\n'))
  })

  it('repeats the end of a chunk at the start of the next one', () => {
    const paragraphs = Array.from({ length: 8 }, (_, i) => sentence(i + 1))
    const [first, second] = chunkText(paragraphs.join('\n\n'), 200, 80)

    const lastOfFirst = first!.split('\n').at(-1)!
    expect(second!.startsWith(lastOfFirst)).toBe(true)
  })

  it('cuts a long paragraph at sentence ends, and a long sentence at spaces', () => {
    const paragraph = Array.from({ length: 10 }, (_, i) => sentence(i + 1)).join(' ')
    for (const chunk of chunkText(paragraph, 150, 0)) {
      expect(chunk.length).toBeLessThanOrEqual(150)
      expect(chunk).toMatch(/\.$/)
    }

    const words = Array.from({ length: 80 }, () => 'kelime').join(' ')
    for (const chunk of chunkText(words, 100, 0)) expect(chunk.length).toBeLessThanOrEqual(100)
  })

  it('cuts even a single word longer than the limit', () => {
    const chunks = chunkText('a'.repeat(250), 100, 0)
    expect(chunks.map((chunk) => chunk.length)).toEqual([100, 100, 50])
  })
})

describe('embeddingInput', () => {
  it('puts the note’s title above the chunk for context', () => {
    expect(embeddingInput('Pazarlama toplantısı', 'Bütçe onaylandı.')).toBe(
      'Pazarlama toplantısı\n\nBütçe onaylandı.',
    )
    expect(embeddingInput(null, 'Bütçe onaylandı.')).toBe('Bütçe onaylandı.')
  })
})

describe('embedTexts', () => {
  const vector = (value: number) => Array<number>(EMBEDDING_DIMENSIONS).fill(value)
  const answer = (count: number, offset = 0) =>
    Response.json({
      data: Array.from({ length: count }, (_, i) => ({
        index: count - 1 - i,
        embedding: vector(offset + count - 1 - i),
      })),
      usage: { total_tokens: count * 10 },
    })

  it('asks Voyage for 1024-dimension document embeddings and keeps the input order', async () => {
    const fetch = vi.fn().mockResolvedValue(answer(2))
    const result = await embedTexts({ apiKey: 'key', texts: ['bir', 'iki'], fetch })

    expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({
      model: 'voyage-4',
      input: ['bir', 'iki'],
      input_type: 'document',
      output_dimension: 1024,
    })
    expect(result.vectors.map((v) => v[0])).toEqual([0, 1])
    expect(result.tokens).toBe(20)
  })

  it('sends long lists in batches of 64', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(answer(64)).mockResolvedValueOnce(answer(6, 64))
    const result = await embedTexts({ apiKey: 'k', texts: Array(70).fill('metin'), fetch })

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(result.vectors).toHaveLength(70)
    expect(result.tokens).toBe(700)
  })

  it.each([
    [429, 'embedding_unavailable'],
    [500, 'embedding_unavailable'],
    [400, 'embedding_rejected'],
  ])('turns HTTP %i into %s', async (status, code) => {
    const fetch = vi.fn().mockResolvedValue(new Response('{}', { status }))
    await expect(embedTexts({ apiKey: 'k', texts: ['a'], fetch })).rejects.toMatchObject({ code })
  })

  it('rejects vectors of the wrong size', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        Response.json({ data: [{ index: 0, embedding: [1, 2] }], usage: { total_tokens: 1 } }),
      )
    await expect(embedTexts({ apiKey: 'k', texts: ['a'], fetch })).rejects.toMatchObject({
      code: 'embedding_invalid_output',
    })
  })

  it('prices tokens at the voyage-4 rate', () => {
    expect(embeddingCostUsd(1_000_000)).toBe(0.06)
    expect(embeddingCostUsd(10_000)).toBe(0.0006)
  })
})

describe('index-notes', () => {
  let notes: NoteToIndex[]
  let deps: IndexNotesDeps & {
    embed: ReturnType<typeof vi.fn>
    saveChunks: ReturnType<typeof vi.fn>
    recordUsage: ReturnType<typeof vi.fn>
  }

  beforeEach(() => {
    notes = [
      { id: 'note-1', title: 'Pazarlama toplantısı', text: 'Bütçe onaylandı.' },
      { id: 'note-2', title: null, text: 'Ödev 3 Aralık’ta teslim.' },
    ]
    deps = {
      userScope: async (authorization) =>
        authorization === 'Bearer valid'
          ? { userId: 'user-1', notesToIndex: async () => notes }
          : null,
      embed: vi.fn().mockImplementation(async (texts: string[]) => ({
        vectors: texts.map(() => [0.1]),
        tokens: texts.length * 5,
      })),
      saveChunks: vi.fn().mockResolvedValue(undefined),
      recordUsage: vi.fn().mockResolvedValue(undefined),
    }
  })

  const post = (authorization = 'Bearer valid') =>
    createHandler(deps)(
      new Request('http://localhost/functions/v1/index-notes', {
        method: 'POST',
        headers: { Authorization: authorization },
      }),
    )

  it('needs a signed-in user', async () => {
    expect((await post('Bearer nope')).status).toBe(401)
  })

  it('embeds each note with its title and saves the chunks', async () => {
    const response = await post()

    expect(await response.json()).toEqual({ indexed: 2, more: false })
    expect(deps.embed).toHaveBeenCalledWith(['Pazarlama toplantısı\n\nBütçe onaylandı.'])
    expect(deps.saveChunks).toHaveBeenCalledWith('user-1', 'note-1', [
      { content: 'Bütçe onaylandı.', embedding: [0.1] },
    ])
    expect(deps.recordUsage).toHaveBeenCalledWith('user-1', 10, embeddingCostUsd(10))
  })

  it('says when more notes are waiting', async () => {
    notes = Array.from({ length: NOTES_PER_CALL }, (_, i) => ({
      id: `note-${i}`,
      title: null,
      text: 'Metin',
    }))
    expect(await (await post()).json()).toMatchObject({ indexed: NOTES_PER_CALL, more: true })
  })

  it('stops at an unavailable service, keeps what was indexed, and counts its tokens', async () => {
    deps.embed
      .mockResolvedValueOnce({ vectors: [[0.1]], tokens: 5 })
      .mockRejectedValueOnce(new EmbeddingError('embedding_unavailable'))
    const response = await post()

    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ indexed: 1, more: true })
    expect(deps.saveChunks).toHaveBeenCalledTimes(1)
    expect(deps.recordUsage).toHaveBeenCalledWith('user-1', 5, embeddingCostUsd(5))
  })

  it('does nothing when every note is already indexed', async () => {
    notes = []
    expect(await (await post()).json()).toEqual({ indexed: 0, more: false })
    expect(deps.embed).not.toHaveBeenCalled()
    expect(deps.recordUsage).not.toHaveBeenCalled()
  })
})
