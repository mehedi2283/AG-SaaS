-- Campaigns start from the client page's steps (owner request 2026-12-19): admins fill the same survey inside the
-- app through an in-app link (hidden from Settings → Client links), and any saved answer becomes a campaign.
-- The campaign keeps every Instantly mailbox and the Cc from the answers.
alter table public.brief_links add column in_app boolean not null default false;
grant select (in_app), insert (in_app) on public.brief_links to authenticated;

alter table public.campaigns
  add column cc_email text check (cc_email is null or length(cc_email) <= 320),
  add column extra_mailboxes text[] not null default '{}' check (cardinality(extra_mailboxes) <= 20);
grant select (cc_email, extra_mailboxes), insert (cc_email, extra_mailboxes), update (cc_email, extra_mailboxes)
  on public.campaigns to authenticated;
