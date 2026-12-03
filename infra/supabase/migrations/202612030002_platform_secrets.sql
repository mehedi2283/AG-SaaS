-- Platform-level secrets a superuser sets from /admin (for now only the OpenAI key, which until now came only
-- from the Docker secret file). Platform-level, so no tenant_id (documented exemption, like platform_admins).
-- Values are envelope-encrypted by the API (own DEK, wrapped by the KEK); the database never sees plaintext.
-- No application role touches the table directly: superusers write and see the masked status through
-- app.admin_* functions, and workers (which make the model calls) read the ciphertext through
-- app.platform_secret().

create table public.platform_secrets (
  name         text primary key check (name in ('openai_api_key')),
  wrapped_dek  bytea not null,
  ciphertext   bytea not null,
  nonce        bytea not null,
  key_last4    text not null check (length(key_last4) <= 4),
  updated_by   uuid references public.users (id) on delete set null,
  updated_at   timestamptz not null default now()
);
alter table public.platform_secrets enable row level security;
alter table public.platform_secrets force row level security;
revoke all on public.platform_secrets from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.platform_secrets to gazi_definer;
create policy platform_secrets_definer on public.platform_secrets for all to gazi_definer
  using (true) with check (true);

create or replace function app.admin_set_platform_secret(
  p_name text, p_wrapped_dek bytea, p_ciphertext bytea, p_nonce bytea, p_last4 text
)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
declare
  v_actor uuid := app.require_platform_admin();
begin
  insert into public.platform_secrets (name, wrapped_dek, ciphertext, nonce, key_last4, updated_by)
  values (p_name, p_wrapped_dek, p_ciphertext, p_nonce, p_last4, v_actor)
  on conflict (name) do update
    set wrapped_dek = excluded.wrapped_dek, ciphertext = excluded.ciphertext, nonce = excluded.nonce,
        key_last4 = excluded.key_last4, updated_by = excluded.updated_by, updated_at = now();
  perform app.admin_log('platform.secret_set', null, null, jsonb_build_object('name', p_name, 'last4', p_last4));
end
$$;

create or replace function app.admin_clear_platform_secret(p_name text)
returns void
language plpgsql volatile security definer
set search_path = ''
as $$
begin
  perform app.require_platform_admin();
  delete from public.platform_secrets where name = p_name;
  perform app.admin_log('platform.secret_cleared', null, null, jsonb_build_object('name', p_name));
end
$$;

create or replace function app.admin_platform_secrets()
returns table (name text, key_last4 text, updated_at timestamptz, updated_by_email text)
language plpgsql stable security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform app.require_platform_admin();
  return query
    select s.name, s.key_last4, s.updated_at, u.email
    from public.platform_secrets s left join public.users u on u.id = s.updated_by
    order by s.name;
end
$$;

-- Workers decrypt in memory (app/core/crypto.py) right before a model call.
create or replace function app.platform_secret(p_name text)
returns table (wrapped_dek bytea, ciphertext bytea, nonce bytea)
language sql stable security definer
set search_path = ''
as $$
  select s.wrapped_dek, s.ciphertext, s.nonce from public.platform_secrets s where s.name = p_name
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'app.admin_set_platform_secret(text, bytea, bytea, bytea, text)', 'app.admin_clear_platform_secret(text)',
    'app.admin_platform_secrets()', 'app.platform_secret(text)'
  ] loop
    execute format('alter function %s owner to gazi_definer', f);
    execute format('revoke all on function %s from public', f);
  end loop;
end
$$;
grant execute on function app.admin_set_platform_secret(text, bytea, bytea, bytea, text),
  app.admin_clear_platform_secret(text), app.admin_platform_secrets() to authenticated;
grant execute on function app.platform_secret(text) to gazi_worker;
