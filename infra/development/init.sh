#!/bin/sh
set -eu
psql -v ON_ERROR_STOP=1 -U postgres -v auth_pass="$DEV_AUTH_PASSWORD" -v api_pass="$DEV_API_PASSWORD" <<'SQL'
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;
create role supabase_auth_admin login noinherit password :'auth_pass';
create schema auth authorization supabase_auth_admin;
alter role supabase_auth_admin set search_path=auth,public;
create role gazi_api login noinherit password :'api_pass';
grant usage on schema public to anon, authenticated, service_role;
create schema devops;
create table devops.migrations (filename text primary key);
SQL
