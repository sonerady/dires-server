-- Yalıtılmış yerel veritabanında çalışır; işlem sonunda geri alınır.
begin;
do $$
declare d text := '00a1b2c3d4e5f607'; r jsonb; u uuid; o uuid := gen_random_uuid(); m uuid := gen_random_uuid(); tm uuid := gen_random_uuid();
  p uuid := gen_random_uuid(); x public.users; n int;
begin
  r := public.diress_register_rustore_v1(d,'1.0.0','dark'); u := (r->>'userId')::uuid;
  assert (r->>'creditBalance')::int = 200, 'welcome gift';
  r := public.diress_register_rustore_v1(d,'1.0.0','dark');
  assert (r->>'creditBalance')::int = 0, 'gift only once per device';
  delete from public.users where device_id = d and id <> u;

  r := public.diress_rustore_apply_v1(u,'1',gen_random_uuid(),'micro_1000','credits',null,1000,false,990,'RUB',false,now(),null,false);
  assert (r->>'granted')::bool and (r->>'creditBalance')::int = 1200, 'pack adds';
  r := public.diress_rustore_apply_v1(u,'1',gen_random_uuid(),'micro_1000','credits',null,1000,false,990,'RUB',false,now(),null,false);
  assert (r->>'duplicate')::bool and (r->>'creditBalance')::int = 1200, 'same invoice never pays twice';

  r := public.diress_rustore_apply_v1(u,'2',p,'plus_monthly_4800','subscription','plus',4800,false,2990,'RUB',false,now(),now()+interval '30 days',true);
  select * into x from public.users where id = u;
  assert x.is_pro and x.subscription_type='plus' and x.team_max_members=1 and x.credit_balance=6000, 'subscription state';
  perform public.diress_rustore_subscription_v1(p,'ACTIVE',false,false,false,now());
  select * into x from public.users where id = u;
  assert x.is_pro and x.subscription_cancelled_at is not null and x.subscription_expires_at is not null, 'cancel keeps access';
  perform public.diress_rustore_subscription_v1(p,'CLOSED',false,true,false,now()-interval '1 hour');
  select * into x from public.users where id = u; assert x.is_pro, 'stale event ignored';
  r := public.diress_rustore_apply_v1(u,'3',p,'plus_monthly_4800','subscription','plus',4800,false,2990,'RUB',false,now(),now()+interval '60 days',true);
  select * into x from public.users where id = u;
  assert x.credit_balance=10800 and x.subscription_cancelled_at is null, 'renewal';
  select count(*) into n from public.purchase_history where user_id=u::text and event_type='RENEWAL'; assert n=1, 'history';
  perform public.diress_rustore_reverse_v1('3'); perform public.diress_rustore_reverse_v1('3');
  select * into x from public.users where id = u;
  assert x.credit_balance=6000 and not x.is_pro and x.subscription_type is null, 'refund once and ends access';

  insert into public.users(id,credit_balance) values(o,10),(m,0);
  insert into public.teams(id,owner_id) values(tm,o); update public.users set active_team_id=tm where id=m;
  perform public.diress_rustore_apply_v1(m,'4',gen_random_uuid(),'small_2500','credits',null,2500,false,1990,'RUB',false,now(),null,false);
  select credit_balance into n from public.users where id=o; assert n=2510, 'team owner receives';
  assert jsonb_array_length(public.diress_rustore_customer_v1(u)->'subscriptions')=1, 'customer';
  assert not has_function_privilege('authenticated','public.diress_rustore_reverse_v1(text)','EXECUTE'), 'locked down';
  assert not has_table_privilege('anon','diress_credits.rustore_purchases','SELECT'), 'tables locked';
end $$;
rollback;
select 'RuStore: gift, idempotent purchase, renewal, cancel, refund, team owner and grants passed' as verification;
