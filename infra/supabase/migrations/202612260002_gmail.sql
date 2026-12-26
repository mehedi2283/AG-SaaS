-- Only the worker can read the encrypted refresh grant. Campaigns retain their
-- provider even after disconnect, so they cannot fall back to Instantly.
create table app.gmail_accounts (
 tenant_id uuid not null default app.tenant_id() references public.tenants on delete cascade,
 owner_id uuid not null, email text not null, ciphertext bytea not null, nonce bytea not null,
 primary key(tenant_id,owner_id,email)
);
alter table public.campaigns add column gmail_email text, add column gmail_owner uuid,
 add constraint gmail_pair check ((gmail_email is null) = (gmail_owner is null));
grant select(gmail_email,gmail_owner),update(gmail_email,gmail_owner) on public.campaigns to authenticated;
grant select(gmail_email,gmail_owner) on public.campaigns to gazi_worker;

create table app.gmail_delivery (
 tenant_id uuid not null default app.tenant_id() references public.tenants on delete cascade,
 campaign_id uuid not null references public.campaigns on delete cascade,
 lead_id uuid primary key references public.leads on delete cascade,
 recipient text not null, next_step int default 1, due timestamptz default now(),
 thread_id text, message_id text, subject text, checked timestamptz, last_sent timestamptz,
 pending_since timestamptz, stopped boolean not null default false
);
create index gmail_due on app.gmail_delivery (tenant_id,campaign_id,due) where not stopped;
alter table app.gmail_accounts enable row level security;
alter table app.gmail_delivery enable row level security;
revoke all on app.gmail_accounts,app.gmail_delivery from public,authenticated;
grant select,insert,update,delete on app.gmail_accounts,app.gmail_delivery to gazi_worker;
create policy worker on app.gmail_accounts to gazi_worker using (tenant_id=app.tenant_id());
create policy worker on app.gmail_delivery to gazi_worker using (tenant_id=app.tenant_id());

create function app.gmail_jobs() returns table(tenant_id uuid,campaign_id uuid)
language sql security definer set search_path='' as $$
 select distinct c.tenant_id,c.id from public.campaigns c
 join app.gmail_accounts a on (a.tenant_id,a.owner_id,a.email)=(c.tenant_id,c.gmail_owner,c.gmail_email)
 join public.memberships m on m.tenant_id=c.tenant_id and m.user_id=a.owner_id
 join public.tenants t on t.id=c.tenant_id
 join app.gmail_delivery d on d.campaign_id=c.id and d.tenant_id=c.tenant_id
 where m.status='active' and m.role in ('owner','admin') and t.status='active'
 and c.status='active' and c.launch_status='launched' and not d.stopped
 and (d.due<=now() or d.last_sent>now()-interval '30 days' or d.pending_since is not null)
$$;
revoke all on function app.gmail_jobs() from public,authenticated;
grant execute on function app.gmail_jobs() to gazi_worker;

create function app.gmail_launch(cid uuid, action text) returns boolean
language plpgsql security definer set search_path='' as $$
declare c public.campaigns;
begin
 select * into c from public.campaigns where id=cid and tenant_id=app.tenant_id() for update;
 if not found or c.gmail_owner is null or c.status='archived' or not app.has_role('member') then return false; end if;
 if action='pause' and c.launch_status='launched' then
  update public.campaigns set status='paused' where id=cid;
  return true;
 end if;
 if c.gmail_owner is distinct from app.user_id() or not app.has_role('admin')
 or coalesce(app.jwt_claims()->>'impersonating','')='true'
 or not exists(select from app.gmail_accounts where tenant_id=c.tenant_id and owner_id=c.gmail_owner and email=c.gmail_email)
 then return false; end if;
 if action='launch' then
  insert into app.gmail_delivery(campaign_id,lead_id,recipient,tenant_id)
  select cid,l.id,l.email,c.tenant_id from public.leads l where l.campaign_id=cid and l.tenant_id=c.tenant_id
   and l.status='ready' and l.email is not null
   and exists(select from public.campaign_steps where campaign_id=cid)
   and not exists(select from public.campaign_steps s where s.campaign_id=cid and not exists(
     select from public.lead_messages m where m.campaign_id=cid and m.lead_id=l.id and m.step=s.step
       and m.status in ('ok','approved') and length(trim(m.body))>0))
  on conflict do nothing;
  if not found then return false; end if;
  update public.leads set status='pushed' where campaign_id=cid and status='ready'
    and id in (select lead_id from app.gmail_delivery where campaign_id=cid);
  update public.lead_messages set status='pushed' where campaign_id=cid and status in ('ok','approved')
    and lead_id in (select lead_id from app.gmail_delivery where campaign_id=cid);
 elsif action is distinct from 'resume' or c.launch_status<>'launched' then return false;
 end if;
 update public.campaigns set status='active',launch_status='launched',launched_at=coalesce(launched_at,now()),launch_error=null where id=cid;
 return true;
end $$;
revoke all on function app.gmail_launch(uuid,text) from public;
grant execute on function app.gmail_launch(uuid,text) to authenticated;

grant select(tenant_id,owner_id,email) on app.gmail_accounts to gazi_definer;
grant select,insert on app.gmail_delivery to gazi_definer;
create policy scheduler on app.gmail_accounts for select to gazi_definer using (true);
create policy scheduler on app.gmail_delivery for select to gazi_definer using (true);
create policy enrol on app.gmail_delivery for insert to gazi_definer with check (tenant_id=app.tenant_id());
grant update(status,launch_status,launched_at,launch_error) on public.campaigns to gazi_definer;
grant update(status) on public.leads to gazi_definer;
grant select,update(status) on public.lead_messages to gazi_definer;
grant select on public.campaign_steps to gazi_definer;
create policy gmail_edit on public.campaigns for update to gazi_definer using (tenant_id=app.tenant_id());
create policy gmail_edit on public.leads for update to gazi_definer using (tenant_id=app.tenant_id());
create policy gmail_steps on public.campaign_steps for select to gazi_definer using (tenant_id=app.tenant_id());
create policy gmail_read on public.lead_messages for select to gazi_definer using (tenant_id=app.tenant_id());
create policy gmail_edit on public.lead_messages for update to gazi_definer using (tenant_id=app.tenant_id());
alter function app.gmail_jobs() owner to gazi_definer;
alter function app.gmail_launch(uuid,text) owner to gazi_definer;
