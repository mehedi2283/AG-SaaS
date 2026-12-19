-- Campaign builder in the style of the old Gazi app (owner decision 2026-12-19):
--  * tracking switches sent to Instantly when the campaign is created there,
--  * the campaign owner (company, creator, client email),
--  * a Calendly link + token per campaign, envelope-encrypted like the workspace Calendly key (rule 2). Its
--    link replaces the workspace link in replies for this campaign.
alter table public.campaigns
  add column stop_on_reply boolean not null default true,
  add column open_tracking boolean not null default false,
  add column link_tracking boolean not null default false,
  add column owner_company text check (owner_company is null or length(owner_company) <= 200),
  add column owner_name text check (owner_name is null or length(owner_name) <= 200),
  add column client_email text check (client_email is null or length(client_email) <= 320),
  add column calendly_ciphertext bytea,
  add column calendly_nonce bytea,
  add column calendly_last4 text check (calendly_last4 is null or length(calendly_last4) <= 8);

-- People in the workspace read every campaign column except the Calendly ciphertext.
revoke select on public.campaigns from authenticated;
do $$
declare cols text;
begin
  select string_agg(quote_ident(column_name), ', ' order by ordinal_position) into cols
    from information_schema.columns
   where table_schema = 'public' and table_name = 'campaigns'
     and column_name not in ('calendly_ciphertext', 'calendly_nonce');
  execute format('grant select (%s) on public.campaigns to authenticated', cols);
end $$;
grant insert (stop_on_reply, open_tracking, link_tracking, owner_company, owner_name, client_email),
      update (stop_on_reply, open_tracking, link_tracking, owner_company, owner_name, client_email,
              calendly_ciphertext, calendly_nonce, calendly_last4)
  on public.campaigns to authenticated;
