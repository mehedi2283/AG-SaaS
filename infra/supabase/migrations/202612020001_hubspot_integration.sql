-- HubSpot joins the per-workspace connections (private app token, envelope-encrypted like the others).
alter table public.integrations drop constraint integrations_provider_check;
alter table public.integrations add constraint integrations_provider_check
  check (provider in ('instantly', 'heyreach', 'calendly', 'apollo', 'hubspot'));
