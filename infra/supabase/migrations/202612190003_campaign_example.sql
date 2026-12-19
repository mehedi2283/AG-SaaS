-- Example email inside a campaign (owner request 2026-12-19): the client's instructions, every AI draft and the final
-- email they chose. The final email and instructions guide how Gazi writes every buyer's messages.
alter table public.campaigns
  add column example_instructions text check (example_instructions is null or length(example_instructions) <= 4000),
  add column example_email text check (example_email is null or length(example_email) <= 10000),
  add column example_versions jsonb not null default '[]'::jsonb check (jsonb_typeof(example_versions) = 'array');
grant select (example_instructions, example_email, example_versions),
      update (example_instructions, example_email, example_versions)
  on public.campaigns to authenticated;
