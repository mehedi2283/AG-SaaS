-- Client feedback (2026-12-17): catalogues are often over 10 MB; files can be a banner shown in the email body.
--  * size limit 10 MB -> 25 MB per file (both tables)
--  * brief_files.purpose: 'reference' (the AI reads it) or 'banner' (an image shown at the top of the email)
--  * brief_files.public_token: set for banners, which are served publicly at /public/files/<token> so the email
--    can show them (email clients need a public image URL). The token is random and long, never derived.

alter table public.brief_files drop constraint brief_files_size_bytes_check;
alter table public.brief_files add constraint brief_files_size_bytes_check check (size_bytes between 1 and 26214400);
alter table public.buyer_search_files drop constraint buyer_search_files_size_bytes_check;
alter table public.buyer_search_files add constraint buyer_search_files_size_bytes_check
  check (size_bytes between 1 and 26214400);

alter table public.brief_files
  add column purpose text not null default 'reference' check (purpose in ('reference', 'banner')),
  add column public_token text unique check (public_token is null or length(public_token) >= 32),
  add constraint brief_files_banner_is_image check (purpose <> 'banner' or content_type in ('image/png', 'image/jpeg'));

grant insert (purpose, public_token) on public.brief_files to gazi_worker;

-- Public banner lookup by token (no tenant context: the token is the access, like a client link).
create or replace function app.public_file(p_token text)
returns table (name text, content_type text, data bytea)
language sql stable security definer
set search_path = ''
as $$
  select f.name, f.content_type, f.data from public.brief_files f
   where f.public_token = p_token and f.purpose = 'banner'
$$;
alter function app.public_file(text) owner to gazi_definer;
revoke all on function app.public_file(text) from public;
grant execute on function app.public_file(text) to gazi_worker;
grant select on public.brief_files to gazi_definer;
create policy brief_files_definer_select on public.brief_files for select to gazi_definer using (true);
