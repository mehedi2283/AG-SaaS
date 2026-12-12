-- "Find buyers": AI research that reads a supplier's catalogues and searches the web for buyers in a region
-- (like a ChatGPT research run), stores the results for review, and can add chosen buyers to HubSpot.
-- The research runs as an OpenAI background response: the find_buyers job starts it, then re-enqueues itself
-- to poll (never sleeping in a worker). Status is the source of truth; app.stuck_work() picks up stalled rows.

create table public.buyer_searches (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null default app.tenant_id() references public.tenants (id) on delete cascade,
  created_by          uuid references public.users (id) on delete set null,
  supplier            jsonb not null check (jsonb_typeof(supplier) = 'object'),  -- {id, name} from HubSpot
  region              text not null check (length(btrim(region)) between 1 and 200),
  instructions        text not null default '' check (length(instructions) <= 5000),
  max_results         int not null default 30 check (max_results between 5 and 50),
  model               text not null check (length(model) between 1 and 60),
  status              text not null default 'draft'
                        check (status in ('draft', 'queued', 'researching', 'done', 'failed')),
  response_id         text,          -- the OpenAI background response being polled
  polls               int not null default 0,
  summary             text,
  results             jsonb not null default '[]'::jsonb check (jsonb_typeof(results) = 'array'),
  error_code          text,
  hubspot_list_id     text,
  prompt_template_id  uuid,
  prompt_version      int,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (tenant_id, id)
);
create index buyer_searches_tenant_idx on public.buyer_searches (tenant_id, created_at desc);

create table public.buyer_search_files (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null default app.tenant_id() references public.tenants (id) on delete cascade,
  search_id     uuid not null,
  name          text not null check (length(btrim(name)) between 1 and 200),
  content_type  text not null check (content_type in ('application/pdf', 'image/png', 'image/jpeg')),
  size_bytes    int not null check (size_bytes between 1 and 10485760),
  data          bytea not null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  foreign key (tenant_id, search_id) references public.buyer_searches (tenant_id, id) on delete cascade
);
create index buyer_search_files_search_idx on public.buyer_search_files (tenant_id, search_id);

do $$
declare
  t text;
begin
  foreach t in array array['buyer_searches', 'buyer_search_files'] loop
    execute format('create trigger touch_updated_at before update on public.%I
                      for each row execute function app.touch_updated_at()', t);
    execute format('create trigger tenant_id_immutable before update on public.%I
                      for each row execute function app.tenant_id_immutable()', t);
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
  end loop;
end
$$;

revoke all on public.buyer_searches, public.buyer_search_files from public, anon, authenticated, service_role;

-- People: everyone in the workspace reads searches; members create them, upload catalogues to a draft,
-- start a draft (status draft -> queued only) and record the HubSpot list made from a finished search.
grant select on public.buyer_searches, public.buyer_search_files to authenticated;
grant insert (supplier, region, instructions, max_results, model, created_by) on public.buyer_searches to authenticated;
grant update (status, hubspot_list_id) on public.buyer_searches to authenticated;
grant insert (search_id, name, content_type, size_bytes, data) on public.buyer_search_files to authenticated;

create policy buyer_searches_select on public.buyer_searches for select to authenticated
  using (tenant_id = (select app.tenant_id()) and (select app.has_role('viewer')));
create policy buyer_searches_insert on public.buyer_searches for insert to authenticated
  with check (tenant_id = (select app.tenant_id()) and (select app.has_role('member')) and status = 'draft');
create policy buyer_searches_update on public.buyer_searches for update to authenticated
  using (tenant_id = (select app.tenant_id()) and (select app.has_role('member')))
  with check (tenant_id = (select app.tenant_id()) and (select app.has_role('member')));

-- People may only start a draft, and record a HubSpot list on a finished search. Policies are OR-ed, so this
-- transition rule lives in a trigger. Workers move the status on through the research.
create or replace function app.buyer_search_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user <> 'authenticated' then
    return new;
  end if;
  if new.status is distinct from old.status and not (old.status = 'draft' and new.status = 'queued') then
    raise insufficient_privilege using message = 'a search can only be started from draft';
  end if;
  if new.hubspot_list_id is distinct from old.hubspot_list_id and old.status <> 'done' then
    raise insufficient_privilege using message = 'only a finished search can be added to HubSpot';
  end if;
  return new;
end
$$;
create trigger buyer_search_guard before update on public.buyer_searches
  for each row execute function app.buyer_search_guard();
create policy buyer_search_files_select on public.buyer_search_files for select to authenticated
  using (tenant_id = (select app.tenant_id()) and (select app.has_role('viewer')));
create policy buyer_search_files_insert on public.buyer_search_files for insert to authenticated
  with check (
    tenant_id = (select app.tenant_id()) and (select app.has_role('member'))
    and exists (select 1 from public.buyer_searches s where s.id = search_id and s.status = 'draft')
  );

-- Workers run the research.
grant select on public.buyer_searches, public.buyer_search_files to gazi_worker;
grant update (status, response_id, polls, summary, results, error_code, prompt_template_id, prompt_version)
  on public.buyer_searches to gazi_worker;
create policy buyer_searches_worker on public.buyer_searches for all to gazi_worker
  using (tenant_id = (select app.tenant_id())) with check (tenant_id = (select app.tenant_id()));
create policy buyer_search_files_worker on public.buyer_search_files for select to gazi_worker
  using (tenant_id = (select app.tenant_id()));

-- The reconciler sees every tenant's stalled searches.
grant select on public.buyer_searches to gazi_definer;
create policy buyer_searches_definer_select on public.buyer_searches for select to gazi_definer using (true);

alter table public.prompt_templates drop constraint prompt_templates_kind_check;
alter table public.prompt_templates add constraint prompt_templates_kind_check
  check (kind in ('email_step', 'linkedin_step', 'lead_score', 'reply_classify', 'reply_draft', 'weekly_report',
                  'brief_example', 'buyer_research'));

-- Same as before (202611200011) plus stalled buyer searches.
create or replace function app.stuck_work(p_older_than interval default interval '10 minutes')
returns table (kind text, tenant_id uuid, id uuid)
language sql stable security definer
set search_path = ''
as $$
  select 'webhook_event', e.tenant_id, e.id from public.webhook_events e
   where e.status in ('received', 'queued') and e.received_at < now() - p_older_than
  union all
  select case when i.source = 'apollo' then 'apollo_search' else 'lead_import' end, i.tenant_id, i.id
    from public.lead_imports i
   where (i.status = 'uploaded' and i.created_at < now() - p_older_than)
      or (i.status = 'processing' and i.updated_at < now() - greatest(p_older_than, interval '30 minutes'))
  union all
  select 'lead_generation', l.tenant_id, l.id from public.leads l
   where l.status = 'generating' and l.updated_at < now() - greatest(p_older_than, interval '20 minutes')
  union all
  select 'buyer_search', b.tenant_id, b.id from public.buyer_searches b
   where b.status in ('queued', 'researching') and b.updated_at < now() - p_older_than
  limit 500
$$;
