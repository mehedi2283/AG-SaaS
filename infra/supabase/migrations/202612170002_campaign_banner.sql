-- A banner image (public https link, e.g. a client-page banner at /api/public/files/<token>) shown at the top of
-- a campaign's first email. Follow-ups never get it (they stay link-free, rule 6).
alter table public.campaigns
  add column banner_url text check (banner_url is null or banner_url ~* '^https://');
grant select (banner_url), insert (banner_url), update (banner_url) on public.campaigns to authenticated;
