-- Superadmin log-in-as (owner decision 2026-12-19). A Gazi superuser can act inside any active workspace with the
-- owner's rights, to see its activity and help. This replaces "superusers see the account overview only".
--
-- How it stays safe:
--   * The API sets app_metadata.impersonating + active_tenant_id through the GoTrue admin API, after
--     app.admin_log_in_as() checked platform_admins and wrote platform_audit. Users can't edit app_metadata.
--   * The access-token hook grants the workspace only if the user is STILL in platform_admins and the workspace
--     is active; the token then carries "impersonating": true.
--   * app.has_role() re-checks platform_admins on every query, so removing a superuser ends their access at once.
--   * Everything done while logged in as a workspace lands in its audit_log under the superuser's own user id.

create or replace function app.custom_access_token_hook(event jsonb) returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_claims jsonb := coalesce(event -> 'claims', '{}'::jsonb) - 'tenant_id' - 'tenant_role' - 'impersonating';
  v_user_text text := event ->> 'user_id';
  v_wanted_text text := v_claims -> 'app_metadata' ->> 'active_tenant_id';
  v_log_in_as boolean := coalesce(v_claims -> 'app_metadata' ->> 'impersonating', '') = 'true';
  v_uuid_re constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_user uuid;
  v_wanted uuid;
  v_tenant uuid;
  v_role text;
begin
  if v_user_text is null or v_user_text !~* v_uuid_re then
    return jsonb_build_object('claims', v_claims);
  end if;
  v_user := v_user_text::uuid;
  if v_wanted_text ~* v_uuid_re then
    v_wanted := v_wanted_text::uuid;
  end if;

  -- 1. The chosen workspace, when the user is a member of it.
  select m.tenant_id, m.role into v_tenant, v_role
  from public.memberships m
  join public.tenants t on t.id = m.tenant_id
  where m.user_id = v_user and m.tenant_id = v_wanted and m.status = 'active' and t.status = 'active';

  -- 2. A superuser logged in as the chosen workspace.
  if v_tenant is null and v_log_in_as and v_wanted is not null
     and exists (select 1 from public.platform_admins p where p.user_id = v_user)
     and exists (select 1 from public.tenants t where t.id = v_wanted and t.status = 'active') then
    return jsonb_build_object('claims',
      v_claims || jsonb_build_object('tenant_id', v_wanted, 'tenant_role', 'owner', 'impersonating', true));
  end if;

  -- 3. Otherwise the user's first workspace.
  if v_tenant is null then
    select m.tenant_id, m.role into v_tenant, v_role
    from public.memberships m
    join public.tenants t on t.id = m.tenant_id
    where m.user_id = v_user and m.status = 'active' and t.status = 'active'
    order by m.created_at
    limit 1;
  end if;

  if v_tenant is not null then
    v_claims := v_claims || jsonb_build_object('tenant_id', v_tenant, 'tenant_role', v_role);
  end if;
  return jsonb_build_object('claims', v_claims);
end
$$;
alter function app.custom_access_token_hook(jsonb) owner to gazi_definer;
revoke all on function app.custom_access_token_hook(jsonb) from public, anon, authenticated, service_role;
grant execute on function app.custom_access_token_hook(jsonb) to supabase_auth_admin;

create or replace function app.has_role(p_min_role text) returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.memberships m
    join public.tenants t on t.id = m.tenant_id
    where m.tenant_id = (select app.tenant_id())
      and m.user_id = (select app.user_id())
      and m.status = 'active'
      and t.status = 'active'
      and app.role_rank(m.role) >= app.role_rank(p_min_role)
  ) or (
    -- Superuser logged in as this workspace: owner rights while they're still a superuser.
    coalesce((select app.jwt_claims()) ->> 'impersonating', '') = 'true'
    and exists (select 1 from public.platform_admins p where p.user_id = (select app.user_id()))
    and exists (select 1 from public.tenants t where t.id = (select app.tenant_id()) and t.status = 'active')
  )
$$;
alter function app.has_role(text) owner to gazi_definer;

-- Checks and records a log-in-as before the API flips the user's app_metadata.
create or replace function app.admin_log_in_as(p_tenant uuid)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  perform app.require_platform_admin();
  if not exists (select 1 from public.tenants where id = p_tenant and status = 'active') then
    raise exception 'no such active workspace' using errcode = 'no_data_found';
  end if;
  perform app.admin_log('workspace.logged_in_as', p_tenant, null, '{}'::jsonb);
end
$$;
alter function app.admin_log_in_as(uuid) owner to gazi_definer;
revoke all on function app.admin_log_in_as(uuid) from public;
grant execute on function app.admin_log_in_as(uuid) to authenticated;
