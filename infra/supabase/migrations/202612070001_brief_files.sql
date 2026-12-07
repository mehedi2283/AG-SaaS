-- Files a client uploads on the campaign setup page (/brief/<token>): PDFs and images Gazi reads when writing
-- the example, kept with the client's answers. Uploaded before the answers are saved, so submission_id is
-- filled in when they are.
-- shortcut: file bytes live in Postgres (max 3 x 10 MB per answer); move them to object storage if volume grows.

alter table public.brief_submissions add constraint brief_submissions_tenant_id_id_key unique (tenant_id, id);

create table public.brief_files (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid not null default app.tenant_id() references public.tenants (id) on delete cascade,
  link_id        uuid not null,
  submission_id  uuid,
  name           text not null check (length(btrim(name)) between 1 and 200),
  content_type   text not null check (content_type in ('application/pdf', 'image/png', 'image/jpeg')),
  size_bytes     int not null check (size_bytes between 1 and 10485760),
  data           bytea not null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  foreign key (tenant_id, link_id) references public.brief_links (tenant_id, id) on delete cascade,
  foreign key (tenant_id, submission_id) references public.brief_submissions (tenant_id, id) on delete cascade
);
create index brief_files_link_idx on public.brief_files (tenant_id, link_id, created_at desc);
create index brief_files_submission_idx on public.brief_files (tenant_id, submission_id);

create trigger touch_updated_at before update on public.brief_files
  for each row execute function app.touch_updated_at();
create trigger tenant_id_immutable before update on public.brief_files
  for each row execute function app.tenant_id_immutable();
alter table public.brief_files enable row level security;
alter table public.brief_files force row level security;

revoke all on public.brief_files from public, anon, authenticated, service_role;

-- People in the workspace read the files saved with answers (same as brief_submissions).
grant select on public.brief_files to authenticated;
create policy brief_files_select on public.brief_files for select to authenticated
  using (tenant_id = (select app.tenant_id()) and (select app.has_role('viewer')));

-- The public page runs as gazi_worker with the tenant its token resolved to.
grant select on public.brief_files to gazi_worker;
grant insert (link_id, name, content_type, size_bytes, data) on public.brief_files to gazi_worker;
grant update (submission_id) on public.brief_files to gazi_worker;
create policy brief_files_worker on public.brief_files for all to gazi_worker
  using (tenant_id = (select app.tenant_id())) with check (tenant_id = (select app.tenant_id()));

-- The example prompt can now use attachments and web research.
-- (prompt_templates rows are versioned in code: app/llm/prompts.py ships brief_example v2.)
