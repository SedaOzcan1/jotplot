-- Searchable pieces of notes (T3.2). Notes, transcripts, and PDF texts are cut into chunks and
-- embedded with Voyage voyage-4 (1024 dimensions, DECISIONS.md) by the index-notes Edge Function,
-- which writes them with the service role; users only read their own chunks.

-- The provider is chosen, so the vector gets its size and a cosine similarity index.
alter table public.chunks alter column embedding type extensions.vector(1024);
alter table public.chunks alter column embedding set not null;
create index chunks_embedding_idx on public.chunks
  using hnsw (embedding extensions.vector_cosine_ops);

-- When a note's chunks were last made; null means it still needs indexing.
alter table public.sources add column indexed_at timestamptz;

-- A changed text needs new chunks.
create function public.sources_reset_index()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.raw_text is distinct from old.raw_text then
    new.indexed_at := null;
  end if;
  return new;
end;
$$;

create trigger sources_reset_index before update of raw_text on public.sources
  for each row execute function public.sources_reset_index();

-- A recording is indexed by its transcript, so a new or changed transcript needs new chunks.
create function public.transcripts_reset_index()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.sources set indexed_at = null where id = new.source_id;
  return new;
end;
$$;

create trigger transcripts_reset_index after insert or update of text on public.transcripts
  for each row execute function public.transcripts_reset_index();

-- Replaces a note's chunks in one step and marks the note indexed. `p_chunks` is a JSON list of
-- { "content": text, "embedding": [1024 numbers] } in reading order. Service role only.
create function public.save_note_chunks(p_user_id uuid, p_source_id uuid, p_chunks jsonb)
returns void
language plpgsql
set search_path = ''
as $$
begin
  delete from public.chunks where source_id = p_source_id and user_id = p_user_id;

  insert into public.chunks (user_id, source_id, chunk_index, content, embedding)
  select p_user_id,
         p_source_id,
         (item.ordinality - 1)::integer,
         item.value ->> 'content',
         (item.value ->> 'embedding')::extensions.vector(1024)
    from jsonb_array_elements(p_chunks) with ordinality as item(value, ordinality);

  update public.sources set indexed_at = now() where id = p_source_id and user_id = p_user_id;
end;
$$;

-- Embedding tokens and their cost join the month's usage (no separate limit; they cost little).
alter table public.usage
  add column embedding_tokens bigint not null default 0 check (embedding_tokens >= 0);

create function public.record_embedding_usage(p_user_id uuid, p_tokens bigint, p_cost_usd numeric)
returns void
language sql
set search_path = ''
as $$
  insert into public.usage as u (user_id, period, embedding_tokens, cost_usd)
  values (p_user_id, public.current_usage_period(), p_tokens, p_cost_usd)
  on conflict (user_id, period) do update set
    embedding_tokens = u.embedding_tokens + excluded.embedding_tokens,
    cost_usd = u.cost_usd + excluded.cost_usd;
$$;

revoke execute on function public.save_note_chunks(uuid, uuid, jsonb),
  public.record_embedding_usage(uuid, bigint, numeric)
  from public, anon, authenticated;
grant execute on function public.save_note_chunks(uuid, uuid, jsonb),
  public.record_embedding_usage(uuid, bigint, numeric)
  to service_role;

-- The signed-in user's notes that have text but no chunks yet, newest first: a text note or PDF
-- by its text, a recording by its transcript. Notes still waiting for a transcript or PDF text
-- are left out. Runs with the caller's permissions, so it only sees their own notes.
create function public.notes_to_index(p_limit integer default 10)
returns table (id uuid, title text, text text)
language sql
stable
set search_path = ''
as $$
  select s.id, s.title, coalesce(s.raw_text, t.text)
    from public.sources s
    left join public.transcripts t on t.source_id = s.id
   where s.indexed_at is null
     and coalesce(s.raw_text, t.text) ~ '\S'
   order by s.created_at desc
   limit least(greatest(p_limit, 1), 50);
$$;

revoke execute on function public.notes_to_index(integer) from public, anon;
grant execute on function public.notes_to_index(integer) to authenticated;
