-- Run this once in Supabase: SQL Editor > New query > Run.

create table if not exists reader_positions (
  user_id uuid references auth.users not null default auth.uid(),
  doc_key text not null,
  page int not null,
  sentence text default '',
  updated_at timestamptz default now(),
  primary key (user_id, doc_key)
);

create table if not exists reader_words (
  user_id uuid references auth.users not null default auth.uid(),
  word text not null,
  meaning text default '',
  urdu text default '',
  saved_at timestamptz default now(),
  primary key (user_id, word)
);

alter table reader_positions enable row level security;
alter table reader_words enable row level security;

create policy "own positions" on reader_positions
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "own words" on reader_words
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
