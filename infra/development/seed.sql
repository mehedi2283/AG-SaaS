-- Run only inside the isolated development database, after creating the test owner.
do $$
declare
  tenant uuid;
  owner_id uuid;
  campaign uuid;
  buyer uuid;
begin
  if to_regclass('devops.migrations') is null then raise exception 'Development database required'; end if;
  select id into strict tenant from public.tenants where slug='gazi-development';
  select user_id into strict owner_id from public.memberships where tenant_id=tenant and role='owner';
  insert into public.platform_admins(user_id,note) values(owner_id,'Development only') on conflict do nothing;
  if exists(select from public.campaigns where tenant_id=tenant) then return; end if;
  insert into public.campaigns(tenant_id,name,channel,offer_summary)
  values(tenant,'Sample · Illinois distributors','email','Shelf-stable meals and spices') returning id into campaign;
  insert into public.campaign_steps(tenant_id,campaign_id,step,delay_days,angle)
  values(tenant,campaign,1,0,'Introduce the product range'),(tenant,campaign,2,4,'Offer samples');
  insert into public.leads(tenant_id,campaign_id,email,first_name,last_name,company,status)
  values(tenant,campaign,'alex@example.com','Alex','Stone','Example Market','replied') returning id into buyer;
  insert into public.leads(tenant_id,campaign_id,email,first_name,last_name,company)
  values(tenant,campaign,'sam@example.com','Sam','Lee','Example Wholesale');
  insert into public.replies(tenant_id,lead_id,campaign_id,channel,provider_message_id,inbound_body,intent,status)
  values(tenant,buyer,campaign,'email','development-example-01','Can you share pricing for the 300 g meals?','question',
    'classified');
end $$;
