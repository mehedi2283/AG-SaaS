-- Find buyers: a running search can be stopped (status 'cancelled'), and any search can be deleted.

alter table public.buyer_searches drop constraint buyer_searches_status_check;
alter table public.buyer_searches add constraint buyer_searches_status_check
  check (status in ('draft', 'queued', 'researching', 'done', 'failed', 'cancelled'));

-- People may start a draft, stop a running search, and record a HubSpot list on a finished one.
create or replace function app.buyer_search_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user <> 'authenticated' then
    return new;
  end if;
  if new.status is distinct from old.status
     and not (old.status = 'draft' and new.status = 'queued')
     and not (old.status in ('queued', 'researching') and new.status = 'cancelled') then
    raise insufficient_privilege using message = 'a search can only be started from draft or stopped while running';
  end if;
  if new.hubspot_list_id is distinct from old.hubspot_list_id and old.status <> 'done' then
    raise insufficient_privilege using message = 'only a finished search can be added to HubSpot';
  end if;
  return new;
end
$$;

grant delete on public.buyer_searches to authenticated, gazi_worker;  -- catalogues go with it (on delete cascade)
create policy buyer_searches_delete on public.buyer_searches for delete to authenticated
  using (tenant_id = (select app.tenant_id()) and (select app.has_role('member')));
