-- The client page can ask Gazi for an example email (supplier + buyer from HubSpot + the client's prompt).
-- It uses its own versioned prompt kind, like every other LLM call.
alter table public.prompt_templates drop constraint prompt_templates_kind_check;
alter table public.prompt_templates add constraint prompt_templates_kind_check
  check (kind in ('email_step', 'linkedin_step', 'lead_score', 'reply_classify', 'reply_draft', 'weekly_report',
                  'brief_example'));
