-- RuStore (Rusya mağazası) — satın alma kaydı, abonelik durumu ve 200 kredilik hoş geldin hediyesi.
-- Yalnız YENİ tablo ve işlev ekler; mevcut hesap, abonelik ve Play/iOS akışına dokunmaz.
-- Ön koşul: migrations/ios_welcome_200.sql (diress_credits şeması).
begin;

create table diress_credits.rustore_welcome_grants (
  device_hash bytea primary key,
  account_id uuid not null unique,
  amount integer not null check (amount = 200),
  granted_at timestamptz not null default now()
);

create table diress_credits.rustore_purchases (
  invoice_id text primary key,
  purchase_id uuid not null,
  account_id uuid not null,
  beneficiary_id uuid not null,
  product_id text not null,
  kind text not null check (kind in ('subscription','credits')),
  tier text,
  credits integer not null check (credits >= 0),
  is_trial boolean not null default false,
  amount numeric not null default 0,
  currency text not null default 'RUB',
  sandbox boolean not null default false,
  paid_at timestamptz not null,
  reversed_at timestamptz,
  created_at timestamptz not null default now()
);
create index rustore_purchases_account on diress_credits.rustore_purchases(account_id);

create table diress_credits.rustore_subscriptions (
  purchase_id uuid primary key,
  account_id uuid not null,
  beneficiary_id uuid not null,
  product_id text not null,
  tier text not null check (tier in ('standard','plus','premium')),
  is_trial boolean not null default false,
  status text not null default 'ACTIVE',
  auto_renew boolean not null default true,
  suspended boolean not null default false,
  ended boolean not null default false,
  expires_at timestamptz not null,
  sandbox boolean not null default false,
  last_event_at timestamptz,
  updated_at timestamptz not null default now()
);
create index rustore_subscriptions_account on diress_credits.rustore_subscriptions(account_id);
create index rustore_subscriptions_beneficiary on diress_credits.rustore_subscriptions(beneficiary_id);

alter table diress_credits.rustore_welcome_grants enable row level security;
alter table diress_credits.rustore_purchases enable row level security;
alter table diress_credits.rustore_subscriptions enable row level security;
revoke all on diress_credits.rustore_welcome_grants, diress_credits.rustore_purchases, diress_credits.rustore_subscriptions
  from public, anon, authenticated;

-- Kullanıcının planını RuStore aboneliklerine göre yeniden hesaplar.
create function diress_credits.rustore_sync_user(p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare s diress_credits.rustore_subscriptions;
begin
  select * into s from diress_credits.rustore_subscriptions
    where beneficiary_id = p_user and not ended
    order by suspended, case tier when 'premium' then 3 when 'plus' then 2 else 1 end desc, expires_at desc limit 1;
  if s.purchase_id is null then
    update public.users set is_pro = false, is_in_trial = false, subscription_type = null,
      team_max_members = 0, team_subscription_active = false,
      subscription_cancelled_at = null, subscription_expires_at = null where id = p_user;
  else
    update public.users set
      is_pro = not s.suspended, subscription_type = s.tier, is_in_trial = s.is_trial,
      has_used_trial = has_used_trial or s.is_trial,
      trial_started_at = case when s.is_trial then coalesce(trial_started_at, now()) else trial_started_at end,
      team_max_members = case when s.is_trial then 0 when s.tier = 'premium' then 2 when s.tier = 'plus' then 1 else 0 end,
      team_subscription_active = not s.is_trial,
      subscription_cancelled_at = case when s.auto_renew or s.is_trial then null else coalesce(subscription_cancelled_at, now()) end,
      subscription_expires_at = case when s.auto_renew or s.is_trial then null else s.expires_at end
    where id = p_user;
  end if;
end; $$;

-- Onaylı bir faturayı bir kez işler. Aynı fatura tekrar gelirse kredi verilmez.
create function public.diress_rustore_apply_v1(
  p_account uuid, p_invoice text, p_purchase uuid, p_product text, p_kind text, p_tier text,
  p_credits integer, p_trial boolean, p_amount numeric, p_currency text, p_sandbox boolean,
  p_paid_at timestamptz, p_expires_at timestamptz, p_auto_renew boolean
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare target uuid := p_account; owner_id_ uuid; balance integer; event_ text;
begin
  if p_credits not between 1 and 20000 then raise exception 'invalid credit amount'; end if;
  if not exists (select 1 from public.users where id = p_account) then raise exception 'unknown account'; end if;
  -- Ekip üyesi satın alırsa kredi ekip sahibine gider (App Store / Play ile aynı kural).
  select t.owner_id into owner_id_ from public.users u join public.teams t on t.id = u.active_team_id where u.id = p_account;
  target := coalesce(owner_id_, p_account);
  select coalesce(credit_balance, 0) into balance from public.users where id = target for update;

  event_ := case when p_kind = 'credits' then 'NON_RENEWING_PURCHASE'
    when exists (select 1 from diress_credits.rustore_subscriptions where purchase_id = p_purchase) then 'RENEWAL'
    else 'INITIAL_PURCHASE' end;

  insert into diress_credits.rustore_purchases
    (invoice_id, purchase_id, account_id, beneficiary_id, product_id, kind, tier, credits, is_trial, amount, currency, sandbox, paid_at)
  values (p_invoice, p_purchase, p_account, target, p_product, p_kind, p_tier, p_credits, p_trial, p_amount, p_currency, p_sandbox, p_paid_at)
  on conflict (invoice_id) do nothing;
  if not found then
    return jsonb_build_object('granted', false, 'duplicate', true, 'creditBalance', balance, 'accountId', target);
  end if;

  update public.users set credit_balance = coalesce(credit_balance, 0) + p_credits where id = target
    returning credit_balance into balance;

  if p_kind = 'subscription' then
    insert into diress_credits.rustore_subscriptions as s
      (purchase_id, account_id, beneficiary_id, product_id, tier, is_trial, auto_renew, expires_at, sandbox)
    values (p_purchase, p_account, target, p_product, p_tier, p_trial, p_auto_renew, p_expires_at, p_sandbox)
    on conflict (purchase_id) do update set
      is_trial = excluded.is_trial, auto_renew = excluded.auto_renew, status = 'ACTIVE', suspended = false,
      ended = false, expires_at = greatest(s.expires_at, excluded.expires_at), updated_at = now();
    perform diress_credits.rustore_sync_user(target);
  else
    update public.users set is_pro = true where id = target; -- kredi paketi de filigranı kaldırır (mevcut kural)
  end if;

  insert into public.purchase_history
    (user_id, product_id, transaction_id, credits_added, price, currency, store, environment, event_type, purchased_at,
     original_transaction_id, metadata)
  values (target::text, p_product, 'rustore_' || p_invoice, p_credits, p_amount, p_currency, 'RUSTORE',
     case when p_sandbox then 'SANDBOX' else 'PRODUCTION' end, event_, p_paid_at, p_purchase::text,
     jsonb_build_object('purchaser_id', p_account, 'is_trial', p_trial, 'is_team_purchase', target <> p_account));
  return jsonb_build_object('granted', true, 'credits', p_credits, 'creditBalance', balance, 'accountId', target);
end; $$;

-- İade: verilen kredi geri alınır (bakiye eksiye düşmez); abonelikse erişim biter.
create function public.diress_rustore_reverse_v1(p_invoice text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p diress_credits.rustore_purchases; balance integer;
begin
  update diress_credits.rustore_purchases set reversed_at = now()
    where invoice_id = p_invoice and reversed_at is null returning * into p;
  if p.invoice_id is null then return jsonb_build_object('reversed', false); end if;
  update public.users set credit_balance = greatest(0, coalesce(credit_balance, 0) - p.credits)
    where id = p.beneficiary_id returning credit_balance into balance;
  if p.kind = 'subscription' then
    update diress_credits.rustore_subscriptions set ended = true, status = 'TERMINATED', updated_at = now() where purchase_id = p.purchase_id;
    perform diress_credits.rustore_sync_user(p.beneficiary_id);
  end if;
  insert into public.purchase_history
    (user_id, product_id, transaction_id, credits_added, price, currency, store, environment, event_type, purchased_at, original_transaction_id)
  values (p.beneficiary_id::text, p.product_id, 'rustore_refund_' || p_invoice, -p.credits, 0, p.currency, 'RUSTORE',
     case when p.sandbox then 'SANDBOX' else 'PRODUCTION' end, 'REFUND', now(), p.purchase_id::text);
  return jsonb_build_object('reversed', true, 'creditBalance', balance);
end; $$;

-- Abonelik olayı (iptal, askıya alma, yeniden başlama, bitiş). Eski tarihli olay yenisini ezmez.
create function public.diress_rustore_subscription_v1(
  p_purchase uuid, p_status text, p_auto_renew boolean, p_ended boolean, p_suspended boolean, p_event_at timestamptz,
  p_expires_at timestamptz default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare target uuid;
begin
  update diress_credits.rustore_subscriptions set
    status = coalesce(nullif(p_status, ''), status), auto_renew = p_auto_renew, ended = p_ended, suspended = p_suspended,
    expires_at = greatest(expires_at, coalesce(p_expires_at, expires_at)), last_event_at = p_event_at, updated_at = now()
  where purchase_id = p_purchase and (last_event_at is null or last_event_at <= p_event_at)
  returning beneficiary_id into target;
  if target is null then return jsonb_build_object('updated', false); end if;
  perform diress_credits.rustore_sync_user(target);
  return jsonb_build_object('updated', true);
end; $$;

create function public.diress_rustore_owner_v1(p_purchase uuid) returns uuid
language sql stable security definer set search_path = '' as
$$ select account_id from diress_credits.rustore_subscriptions where purchase_id = p_purchase $$;

-- Uygulamanın "müşteri bilgisi": abonelikler + kredi paketi kodları.
create function public.diress_rustore_customer_v1(p_account uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'subscriptions', coalesce((select jsonb_agg(jsonb_build_object(
        'purchaseId', purchase_id, 'productId', product_id, 'tier', tier, 'trial', is_trial, 'autoRenew', auto_renew,
        'suspended', suspended, 'ended', ended, 'expiresAt', expires_at, 'sandbox', sandbox) order by expires_at desc)
      from diress_credits.rustore_subscriptions where account_id = p_account), '[]'::jsonb),
    'creditPacks', coalesce((select jsonb_agg(jsonb_build_object(
        'productId', product_id, 'invoiceId', invoice_id, 'paidAt', paid_at) order by paid_at desc)
      from diress_credits.rustore_purchases where account_id = p_account and kind = 'credits' and reversed_at is null), '[]'::jsonb));
$$;

-- RuStore'dan gelen yeni cihaz: hesap + bir defalık 200 kredi, tek işlemde.
create function public.diress_register_rustore_v1(p_device text, p_version text, p_theme text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare account uuid := gen_random_uuid(); grant_amount integer := 0;
begin
  if p_device is null or p_device !~* '^[0-9a-f]{12,16}$' or p_device ~ '^0+$' then raise exception 'invalid device id'; end if;
  if not exists (select 1 from public.users where device_id in (p_device, upper(p_device), lower(p_device))) then
    insert into diress_credits.rustore_welcome_grants(device_hash, account_id, amount)
      values (sha256(convert_to(lower(p_device), 'UTF8')), account, 200) on conflict (device_hash) do nothing;
    if found then grant_amount := 200; end if;
  end if;
  insert into public.users
    (id, device_id, platform, app_version, theme_mode, metadata_updated_at, created_at, credit_balance,
     received_initial_credit, initial_credit_date, owner, is_pro, is_in_trial, has_used_trial)
  values (account, p_device, 'android', left(p_version, 32), case when p_theme in ('dark','light') then p_theme end, now(), now(),
     grant_amount, grant_amount > 0, case when grant_amount > 0 then now() end, false, false, false, false);
  return jsonb_build_object('userId', account, 'creditBalance', grant_amount);
end; $$;

do $$ declare f text; begin
  foreach f in array array[
    'diress_credits.rustore_sync_user(uuid)',
    'public.diress_rustore_apply_v1(uuid,text,uuid,text,text,text,integer,boolean,numeric,text,boolean,timestamptz,timestamptz,boolean)',
    'public.diress_rustore_reverse_v1(text)',
    'public.diress_rustore_subscription_v1(uuid,text,boolean,boolean,boolean,timestamptz,timestamptz)',
    'public.diress_rustore_owner_v1(uuid)', 'public.diress_rustore_customer_v1(uuid)',
    'public.diress_register_rustore_v1(text,text,text)'] loop
    execute 'revoke all on function ' || f || ' from public, anon, authenticated';
    if f like 'public.%' then execute 'grant execute on function ' || f || ' to service_role'; end if;
  end loop;
end $$;
commit;
