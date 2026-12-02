-- Searchable note chunks (T3.2). Uses synthetic users only.
begin;

create extension if not exists pgtap with schema extensions;

select plan(14);

insert into auth.users (id, email)
values
  ('a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7', 'chunks-a@example.test'),
  ('b7b7b7b7-b7b7-4b7b-8b7b-b7b7b7b7b7b7', 'chunks-b@example.test');

insert into public.sources (id, user_id, type, raw_text)
values
  ('c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7', 'a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7', 'text', 'Kampanya notu'),
  ('d7d7d7d7-d7d7-4d7d-8d7d-d7d7d7d7d7d7', 'b7b7b7b7-b7b7-4b7b-8b7b-b7b7b7b7b7b7', 'text', 'Başka kullanıcı');
insert into public.sources (id, user_id, type, consent_confirmed_at, storage_path)
values ('e7e7e7e7-e7e7-4e7e-8e7e-e7e7e7e7e7e7', 'a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7', 'audio', now(),
        'a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7/e7e7e7e7-e7e7-4e7e-8e7e-e7e7e7e7e7e7.webm');

create temporary table vectors as
select to_jsonb(array_fill(0.1::real, array[1024])) as one,
       to_jsonb(array_fill(0.2::real, array[1024])) as two;

-- Saving chunks (service role) --------------------------------------------------------------------

select throws_ok(
  $$ insert into public.chunks (user_id, source_id, chunk_index, content, embedding)
     values ('a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7', 'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7', 0, 'x', '[1,2,3]') $$,
  '22000', null,
  'an embedding must have 1024 dimensions'
);

select public.save_note_chunks(
  'a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7', 'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7',
  (select jsonb_build_array(
     jsonb_build_object('content', 'Birinci parça', 'embedding', one),
     jsonb_build_object('content', 'İkinci parça', 'embedding', two)) from vectors)
);
select results_eq(
  $$ select chunk_index, content from public.chunks
      where source_id = 'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7' order by chunk_index $$,
  $$ values (0, 'Birinci parça'::text), (1, 'İkinci parça'::text) $$,
  'chunks are saved in reading order'
);
select isnt(
  (select indexed_at from public.sources where id = 'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7'), null,
  'saving chunks marks the note indexed'
);

select public.save_note_chunks(
  'a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7', 'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7',
  (select jsonb_build_array(jsonb_build_object('content', 'Yeni tek parça', 'embedding', one)) from vectors)
);
select results_eq(
  $$ select content from public.chunks where source_id = 'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7' $$,
  $$ values ('Yeni tek parça'::text) $$,
  'saving again replaces the old chunks'
);

-- Changes reset the index -------------------------------------------------------------------------

update public.sources set title = 'Yeni başlık' where id = 'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7';
select isnt(
  (select indexed_at from public.sources where id = 'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7'), null,
  'other changes keep the index'
);
update public.sources set raw_text = 'Değişen metin' where id = 'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7';
select is(
  (select indexed_at from public.sources where id = 'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7'), null,
  'a changed text needs indexing again'
);

update public.sources set indexed_at = now() where id = 'e7e7e7e7-e7e7-4e7e-8e7e-e7e7e7e7e7e7';
insert into public.transcripts (user_id, source_id, text)
values ('a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7', 'e7e7e7e7-e7e7-4e7e-8e7e-e7e7e7e7e7e7', 'Toplantı dökümü');
select is(
  (select indexed_at from public.sources where id = 'e7e7e7e7-e7e7-4e7e-8e7e-e7e7e7e7e7e7'), null,
  'a new transcript needs indexing'
);

select public.record_embedding_usage('a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7', 1500, 0.00009);
select results_eq(
  $$ select embedding_tokens, cost_usd from public.usage
      where user_id = 'a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7' $$,
  $$ values (1500::bigint, 0.00009::numeric(12, 6)) $$,
  'embedding tokens and cost join the month''s usage'
);

select public.save_note_chunks(
  'b7b7b7b7-b7b7-4b7b-8b7b-b7b7b7b7b7b7', 'd7d7d7d7-d7d7-4d7d-8d7d-d7d7d7d7d7d7',
  (select jsonb_build_array(jsonb_build_object('content', 'Gizli', 'embedding', one)) from vectors)
);

-- Signed-in users -------------------------------------------------------------------------------

set local role authenticated;
set local request.jwt.claims = '{"sub": "a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7", "role": "authenticated"}';

select is((select count(*)::int from public.chunks), 1, 'users read only their own chunks');

-- The text note's text changed and the recording has a new transcript; another user's note never
-- shows up.
select results_eq(
  $$ select id, text from public.notes_to_index() order by text $$,
  $$ values ('c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7'::uuid, 'Değişen metin'::text),
            ('e7e7e7e7-e7e7-4e7e-8e7e-e7e7e7e7e7e7'::uuid, 'Toplantı dökümü'::text) $$,
  'notes to index have text and no chunks, with a recording''s transcript as its text'
);
select is(
  (select count(*)::int from public.notes_to_index(1)), 1,
  'the number of notes to index can be limited'
);
select throws_ok(
  $$ select public.save_note_chunks('a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7',
       'c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7', '[]'::jsonb) $$,
  '42501', null,
  'users cannot write chunks'
);
select throws_ok(
  $$ select public.record_embedding_usage('a7a7a7a7-a7a7-4a7a-8a7a-a7a7a7a7a7a7', 0, 0) $$,
  '42501', null,
  'users cannot write embedding usage'
);
select throws_ok(
  $$ insert into public.chunks (source_id, chunk_index, content, embedding)
     values ('c7c7c7c7-c7c7-4c7c-8c7c-c7c7c7c7c7c7', 5, 'x',
             array_fill(0.1::real, array[1024])::extensions.vector) $$,
  '42501', null,
  'users cannot insert chunks directly'
);

select * from finish();
rollback;
