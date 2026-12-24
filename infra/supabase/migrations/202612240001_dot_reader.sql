-- Only the dedicated MCP login receives this group. No ordinary API or worker privileges.
do $$
begin
  if not exists (select from pg_roles where rolname = 'gazi_dot_reader') then
    create role gazi_dot_reader nologin noinherit nobypassrls;
  end if;
end $$;
grant usage on schema public, app to gazi_dot_reader;
grant execute on function app.jwt_claims(), app.tenant_id(), app.user_id(),
  app.has_role(text) to gazi_dot_reader;
grant select (id, company, campaign_id, status) on public.leads to gazi_dot_reader;
grant select (id, received_at, lead_id, campaign_id, intent, status, inbound_body)
  on public.replies to gazi_dot_reader;
create policy dot_owner_leads on public.leads for select to gazi_dot_reader
  using (tenant_id = (select app.tenant_id()) and (select app.has_role('owner'))
         and (select app.jwt_claims()->>'impersonating') is null);
create policy dot_owner_replies on public.replies for select to gazi_dot_reader
  using (tenant_id = (select app.tenant_id()) and (select app.has_role('owner'))
         and (select app.jwt_claims()->>'impersonating') is null);
