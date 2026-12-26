-- Signature images are separate from banners and AI reference files.
alter table public.brief_files
  drop constraint brief_files_purpose_check,
  add constraint brief_files_purpose_check check (purpose in ('reference','banner','signature')),
  add constraint signature_is_image check (purpose <> 'signature' or
    (content_type in ('image/png','image/jpeg') and size_bytes <= 1048576 and public_token is not null));

create or replace function app.public_file(p_token text)
returns table (name text, content_type text, data bytea)
language sql stable security definer
set search_path = ''
as $$
  select f.name, f.content_type, f.data from public.brief_files f
   where f.public_token = p_token and
    (f.purpose = 'banner' or (f.purpose = 'signature' and f.submission_id is not null))
$$;

alter table public.campaigns add column signature_image_url text
  check (signature_image_url is null or signature_image_url ~ '^https://');
grant select (signature_image_url), update (signature_image_url) on public.campaigns to authenticated;
