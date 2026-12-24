-- iOS v3 device registration. Deploy before enabling the iOS config switch.
-- No existing account or subscription is updated. Retain grants across reinstall.
create schema diress_credits;
revoke all on schema diress_credits from public, anon, authenticated;
create table diress_credits.welcome_grants (
  device_hash bytea primary key,
  account_id uuid not null unique,
  amount integer not null check (amount = 200),
  granted_at timestamptz not null default now()
);
alter table diress_credits.welcome_grants enable row level security;
revoke all on diress_credits.welcome_grants from public, anon, authenticated;

create function public.diress_register_ios_v1(
  p_device text, p_version text, p_theme text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  account uuid := gen_random_uuid();
  grant_amount integer := 0;
  enabled boolean;
begin
  if p_device is null or p_device !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    or p_device = '00000000-0000-0000-0000-000000000000' then
    raise exception 'invalid device id';
  end if;
  select trial_enabled is false and metadata->>'ios_welcome_credits' = '200'
    into enabled from public.app_config where platform = 'ios'
    order by updated_at desc nulls last, created_at desc limit 1;
  if enabled and not exists (
    select 1 from public.users where device_id in (p_device,upper(p_device),lower(p_device))
  ) then
    insert into diress_credits.welcome_grants(device_hash, account_id, amount)
      values (sha256(convert_to(lower(p_device),'UTF8')), account, 200)
      on conflict (device_hash) do nothing;
    if found then grant_amount := 200; end if;
  end if;
  insert into public.users
    (id, device_id, platform, app_version, theme_mode, metadata_updated_at,
     created_at, credit_balance, received_initial_credit, initial_credit_date,
     owner, is_pro, is_in_trial, has_used_trial)
  values
    (account, p_device, 'ios', left(p_version,32),
     case when p_theme in ('dark','light') then p_theme end, now(),
     now(), grant_amount, grant_amount > 0, case when grant_amount > 0 then now() end,
     false, false, false, false);
  return jsonb_build_object('userId',account,'creditBalance',grant_amount);
end;
$$;
revoke all on function public.diress_register_ios_v1(text,text,text) from public, anon, authenticated;
grant execute on function public.diress_register_ios_v1(text,text,text) to service_role;
