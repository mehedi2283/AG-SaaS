-- Client links: a secret link per client opens the campaign setup page (/brief/<token>) without signing in.
-- The token resolves to its workspace like a webhook token (hash only, SECURITY DEFINER lookup), and the
-- page then reads that workspace's HubSpot data. What the client sends lands in brief_submissions.

create table public.brief_links (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null default app.tenant_id() references public.tenants (id) on delete cascade,
  name          text not null check (length(btrim(name)) between 1 and 200),
  token_hash    bytea not null unique check (length(token_hash) = 32),
  token_prefix  text not null check (length(token_prefix) between 4 and 12),
  created_by    uuid references public.users (id) on delete set null,
  revoked_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (tenant_id, id)
);

create table public.brief_submissions (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null default app.tenant_id() references public.tenants (id) on delete cascade,
  link_id     uuid not null,
  payload     jsonb not null check (jsonb_typeof(payload) = 'object'),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  foreign key (tenant_id, link_id) references public.brief_links (tenant_id, id) on delete cascade
);
create index brief_submissions_link_idx on public.brief_submissions (tenant_id, link_id, created_at desc);

do $$
declare
  t text;
begin
  foreach t in array array['brief_links', 'brief_submissions'] loop
    execute format('create trigger touch_updated_at before update on public.%I
                      for each row execute function app.touch_updated_at()', t);
    execute format('create trigger tenant_id_immutable before update on public.%I
                      for each row execute function app.tenant_id_immutable()', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
  end loop;
end
$$;

revoke all on public.brief_links, public.brief_submissions from public, anon, authenticated, service_role;

-- People: admins manage links (the token hash is never readable); everyone in the workspace reads submissions.
grant select (id, tenant_id, name, token_prefix, created_by, revoked_at, created_at, updated_at)
  on public.brief_links to authenticated;
grant insert (name, token_hash, token_prefix, created_by) on public.brief_links to authenticated;
grant update (revoked_at) on public.brief_links to authenticated;
grant select on public.brief_submissions to authenticated;

-- The public page runs as gazi_worker with the tenant the token resolved to.
grant select on public.brief_links to gazi_worker;
grant select on public.brief_submissions to gazi_worker;
grant insert (link_id, payload) on public.brief_submissions to gazi_worker;

create policy brief_links_select on public.brief_links for select to authenticated
  using (tenant_id = (select app.tenant_id()) and (select app.has_role('admin')));
create policy brief_links_insert on public.brief_links for insert to authenticated
  with check (tenant_id = (select app.tenant_id()) and (select app.has_role('admin')));
create policy brief_links_update on public.brief_links for update to authenticated
  using (tenant_id = (select app.tenant_id()) and (select app.has_role('admin')))
  with check (tenant_id = (select app.tenant_id()) and (select app.has_role('admin')));
create policy brief_submissions_select on public.brief_submissions for select to authenticated
  using (tenant_id = (select app.tenant_id()) and (select app.has_role('viewer')));

create policy brief_links_worker on public.brief_links for all to gazi_worker
  using (tenant_id = (select app.tenant_id())) with check (tenant_id = (select app.tenant_id()));
create policy brief_submissions_worker on public.brief_submissions for all to gazi_worker
  using (tenant_id = (select app.tenant_id())) with check (tenant_id = (select app.tenant_id()));

-- Token -> link + workspace. Revoked links and inactive workspaces resolve to nothing.
grant select on public.brief_links to gazi_definer;
create policy brief_links_definer on public.brief_links for select to gazi_definer using (true);

create or replace function app.resolve_brief_token(p_token_hash bytea)
returns table (link_id uuid, tenant_id uuid, tenant_name text)
language sql stable security definer
set search_path = ''
as $$
  select l.id, l.tenant_id, t.name
  from public.brief_links l
  join public.tenants t on t.id = l.tenant_id
  where l.token_hash = p_token_hash and l.revoked_at is null and t.status = 'active'
$$;
alter function app.resolve_brief_token(bytea) owner to gazi_definer;
revoke all on function app.resolve_brief_token(bytea) from public;
grant execute on function app.resolve_brief_token(bytea) to gazi_worker;
