// Supabase Edge Function entry point (Deno). The logic lives in handler.ts so it can be tested
// without Deno; this file only connects it to Supabase, Voyage, and the environment.
import { createClient } from '@supabase/supabase-js'
import { embedTexts } from '../_shared/embeddings.ts'
import { createHandler, type NoteToIndex } from './handler.ts'

function requireEnv(name: string): string {
  const value = Deno.env.get(name)
  if (!value) throw new Error(`Missing environment variable ${name}`)
  return value
}

const supabaseUrl = requireEnv('SUPABASE_URL')
const anonKey = requireEnv('SUPABASE_ANON_KEY')
const voyageKey = requireEnv('VOYAGE_API_KEY')
const serviceClient = createClient(supabaseUrl, requireEnv('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
})

Deno.serve(
  createHandler({
    async userScope(authorization) {
      if (!authorization?.startsWith('Bearer ')) return null
      // Notes are read as the user, so Row Level Security limits them to their own.
      const client = createClient(supabaseUrl, anonKey, {
        global: { headers: { Authorization: authorization } },
        auth: { persistSession: false },
      })
      const { data, error } = await client.auth.getUser(authorization.slice('Bearer '.length))
      if (error || !data.user) return null
      return {
        userId: data.user.id,
        async notesToIndex(limit) {
          const { data: notes, error } = await client.rpc('notes_to_index', { p_limit: limit })
          if (error) throw error
          return (notes ?? []) as NoteToIndex[]
        },
      }
    },
    embed: (texts) => embedTexts({ apiKey: voyageKey, texts }),
    async saveChunks(userId, sourceId, chunks) {
      const { error } = await serviceClient.rpc('save_note_chunks', {
        p_user_id: userId,
        p_source_id: sourceId,
        p_chunks: chunks,
      })
      if (error) throw error
    },
    async recordUsage(userId, tokens, costUsd) {
      const { error } = await serviceClient.rpc('record_embedding_usage', {
        p_user_id: userId,
        p_tokens: tokens,
        p_cost_usd: costUsd,
      })
      if (error) throw error
    },
    log: (message, details) => console.error(message, details ?? {}),
  }),
)
