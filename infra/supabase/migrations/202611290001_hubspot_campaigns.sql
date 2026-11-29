-- HubSpot campaign builder: supplier profiles, HubSpot segment imports, buyer company snapshots,
-- per-campaign sequence length and one subject per sequence step.

-- ---------------------------------------------------------------------------
-- integrations: HubSpot private-app token goes in the existing encrypted config (token, portal_id, scopes).
-- ---------------------------------------------------------------------------
alter table public.integrations drop constraint integrations_provider_check;
alter table public.integrations add constraint integrations_provider_check
  check (provider in ('instantly', 'heyreach', 'calendly', 'hubspot'));

-- ---------------------------------------------------------------------------
-- supplier_profiles (the seller; reusable across campaigns). `fields` is validated by a Pydantic model
-- in the API; `field_sources` maps field -> 'hubspot' | 'manual' | 'ai_extracted'.
-- ---------------------------------------------------------------------------
create table public.supplier_profiles (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null default app.tenant_id() references public.tenants (id) on delete cascade,
  name                text not null check (length(btrim(name)) between 1 and 200),
  hubspot_company_id  text,
  fields              jsonb not null default '{}'::jsonb check (jsonb_typeof(fields) = 'object'),
  field_sources       jsonb not null default '{}'::jsonb check (jsonb_typeof(field_sources) = 'object'),
  created_by          uuid references public.users (id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (tenant_id, id)
);
create unique index supplier_profiles_hubspot_uq on public.supplier_profiles (tenant_id, hubspot_company_id)
  where hubspot_company_id is not null;

-- ---------------------------------------------------------------------------
-- campaigns: sequence length, goal, lead source, supplier
-- ---------------------------------------------------------------------------
alter table public.campaigns
  add column sequence_count       int not null default 1 check (sequence_count between 1 and 5),
  add column goal                 text check (goal in ('samples', 'meeting', 'quote')),
  add column lead_source          text not null default 'csv' check (lead_source in ('csv', 'apollo', 'hubspot_segment')),
  add column supplier_profile_id  uuid,
  add foreign key (tenant_id, supplier_profile_id) references public.supplier_profiles (tenant_id, id);

-- ---------------------------------------------------------------------------
-- lead_imports: also tracks HubSpot segment imports, so lead_duplicates keeps working unchanged.
-- ---------------------------------------------------------------------------
alter table public.lead_imports
  alter column original_filename drop not null,
  add column source           text not null default 'csv' check (source in ('csv', 'hubspot_segment')),
  add column hubspot_list_id  text,
  add column list_name        text,
  add constraint lead_imports_source_fields check (
    (source = 'csv' and original_filename is not null)
    or (source = 'hubspot_segment' and hubspot_list_id is not null)
  );

-- ---------------------------------------------------------------------------
-- buyer_companies (snapshot of the HubSpot company used for generation; written by import jobs only)
-- ---------------------------------------------------------------------------
create table public.buyer_companies (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null default app.tenant_id() references public.tenants (id) on delete cascade,
  campaign_id         uuid not null,
  import_id           uuid,
  hubspot_company_id  text not null,
  name                text,
  domain              text,
  properties          jsonb not null default '{}'::jsonb check (jsonb_typeof(properties) = 'object'),
  notes               jsonb not null default '[]'::jsonb check (jsonb_typeof(notes) = 'array'),  -- plain text, newest first, capped
  fetched_at          timestamptz not null default now(),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (tenant_id, campaign_id, hubspot_company_id),  -- idempotent re-import
  unique (tenant_id, id),
  foreign key (tenant_id, campaign_id) references public.campaigns (tenant_id, id) on delete cascade,
  foreign key (tenant_id, import_id) references public.lead_imports (tenant_id, id) on delete set null (import_id)
);

-- ---------------------------------------------------------------------------
-- leads: link to buyer company + HubSpot contact
-- ---------------------------------------------------------------------------
alter table public.leads
  add column buyer_company_id    uuid,
  add column hubspot_contact_id  text,
  add foreign key (tenant_id, buyer_company_id) references public.buyer_companies (tenant_id, id)
    on delete set null (buyer_company_id);

-- ---------------------------------------------------------------------------
-- generated_emails: one subject per step (Instantly reads custom_subject_{n}), plus model output metadata.
-- ---------------------------------------------------------------------------
alter table public.generated_emails rename column subject to subject_1;
alter table public.generated_emails
  add column subject_2   text,
  add column subject_3   text,
  add column subject_4   text,
  add column subject_5   text,
  add column facts_used  jsonb not null default '[]'::jsonb check (jsonb_typeof(facts_used) = 'array'),
  add column confidence  numeric(4, 3) check (confidence between 0 and 1);

-- ---------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array['supplier_profiles', 'buyer_companies'] loop
    execute format('create trigger touch_updated_at before update on public.%I
                      for each row execute function app.touch_updated_at()', t);
    execute format('create trigger tenant_id_immutable before update on public.%I
                      for each row execute function app.tenant_id_immutable()', t);
  end loop;
end
$$;

-- ---------------------------------------------------------------------------
-- Grants (explicit column lists: never tenant_id, id or timestamps)
-- ---------------------------------------------------------------------------
grant select, delete on public.supplier_profiles to authenticated;
grant insert (name, hubspot_company_id, fields, field_sources, created_by),
      update (name, hubspot_company_id, fields, field_sources)
  on public.supplier_profiles to authenticated;
grant select on public.supplier_profiles to gazi_worker;

grant insert (sequence_count, goal, lead_source, supplier_profile_id),
      update (sequence_count, goal, lead_source, supplier_profile_id)
  on public.campaigns to authenticated;

grant insert (source, hubspot_list_id, list_name) on public.lead_imports to authenticated;
grant insert (source, hubspot_list_id, list_name), update (source, hubspot_list_id, list_name)
  on public.lead_imports to gazi_worker;

grant select on public.buyer_companies to authenticated;
grant select,
      insert (campaign_id, import_id, hubspot_company_id, name, domain, properties, notes, fetched_at),
      update (name, domain, properties, notes, fetched_at)
  on public.buyer_companies to gazi_worker;

grant insert (buyer_company_id, hubspot_contact_id), update (buyer_company_id, hubspot_contact_id)
  on public.leads to authenticated, gazi_worker;

grant update (subject_2, subject_3, subject_4, subject_5) on public.generated_emails to authenticated;
grant insert (subject_2, subject_3, subject_4, subject_5, facts_used, confidence),
      update (subject_2, subject_3, subject_4, subject_5, facts_used, confidence)
  on public.generated_emails to gazi_worker;

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
alter table public.supplier_profiles enable row level security;
alter table public.supplier_profiles force row level security;
alter table public.buyer_companies enable row level security;
alter table public.buyer_companies force row level security;

-- supplier_profiles: everyone reads, member writes, admin deletes
create policy supplier_profiles_select on public.supplier_profiles for select to authenticated
  using (tenant_id = (select app.tenant_id()) and (select app.has_role('viewer')));
create policy supplier_profiles_insert on public.supplier_profiles for insert to authenticated
  with check (tenant_id = (select app.tenant_id()) and (select app.has_role('member')));
create policy supplier_profiles_update on public.supplier_profiles for update to authenticated
  using (tenant_id = (select app.tenant_id()) and (select app.has_role('member')))
  with check (tenant_id = (select app.tenant_id()) and (select app.has_role('member')));
create policy supplier_profiles_delete on public.supplier_profiles for delete to authenticated
  using (tenant_id = (select app.tenant_id()) and (select app.has_role('admin')));

-- buyer_companies: everyone reads; only import jobs write
create policy buyer_companies_select on public.buyer_companies for select to authenticated
  using (tenant_id = (select app.tenant_id()) and (select app.has_role('viewer')));

create policy supplier_profiles_worker on public.supplier_profiles for all to gazi_worker
  using (tenant_id = (select app.tenant_id())) with check (tenant_id = (select app.tenant_id()));
create policy buyer_companies_worker on public.buyer_companies for all to gazi_worker
  using (tenant_id = (select app.tenant_id())) with check (tenant_id = (select app.tenant_id()));
