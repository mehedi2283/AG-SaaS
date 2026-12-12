-- Find buyers is also offered on the client page (/brief/<token>). That page runs as gazi_worker with the tenant
-- its token resolved to, so workers may create searches and upload catalogues too. link_id records which client
-- link started a search: a link only ever sees its own searches.

alter table public.buyer_searches add column link_id uuid;
alter table public.buyer_searches
  add constraint buyer_searches_link_fk foreign key (tenant_id, link_id)
  references public.brief_links (tenant_id, id) on delete set null (link_id);
create index buyer_searches_link_idx on public.buyer_searches (tenant_id, link_id, created_at desc);

grant insert (supplier, region, instructions, max_results, model, link_id) on public.buyer_searches to gazi_worker;
grant update (hubspot_list_id) on public.buyer_searches to gazi_worker;
grant insert (search_id, name, content_type, size_bytes, data) on public.buyer_search_files to gazi_worker;
drop policy buyer_search_files_worker on public.buyer_search_files;
create policy buyer_search_files_worker on public.buyer_search_files for all to gazi_worker
  using (tenant_id = (select app.tenant_id())) with check (tenant_id = (select app.tenant_id()));
