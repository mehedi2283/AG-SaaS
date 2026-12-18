-- Client feedback (2026-12-18):
--  * a signature typed on the client page is stored with the answers, envelope-encrypted like sender signatures
--    (rule 2): people in the workspace see that one was given, never the ciphertext columns.
--  * the banner's place in the email: top, after the first paragraph (default: senders advise against an image
--    as the very first thing in a cold email) or above the signature.

alter table public.brief_submissions
  add column signature_ciphertext bytea,
  add column signature_nonce bytea;
revoke select on public.brief_submissions from authenticated;
grant select (id, tenant_id, link_id, payload, created_at, updated_at) on public.brief_submissions to authenticated;
grant update (signature_ciphertext, signature_nonce) on public.brief_submissions to gazi_worker;

alter table public.campaigns
  add column banner_position text not null default 'middle' check (banner_position in ('top', 'middle', 'bottom'));
grant select (banner_position), insert (banner_position), update (banner_position) on public.campaigns to authenticated;

-- An admin copies the client's signature onto one of the workspace's senders. The API decrypts it in memory
-- (app/core/crypto.py) and re-encrypts it for the sender; only admins of the owning workspace get the ciphertext.
grant select (id, tenant_id, signature_ciphertext, signature_nonce) on public.brief_submissions to gazi_definer;
create policy brief_submissions_definer_select on public.brief_submissions for select to gazi_definer using (true);

create or replace function app.brief_signature(p_submission_id uuid)
returns table (signature_ciphertext bytea, signature_nonce bytea)
language sql stable security definer
set search_path = ''
as $$
  select s.signature_ciphertext, s.signature_nonce
  from public.brief_submissions s
  where s.id = p_submission_id and s.signature_ciphertext is not null
    and s.tenant_id = (select app.tenant_id()) and (select app.has_role('admin'))
$$;
alter function app.brief_signature(uuid) owner to gazi_definer;
revoke all on function app.brief_signature(uuid) from public;
grant execute on function app.brief_signature(uuid) to authenticated;
