-- Kullanıcının mağaza sürümü: yalnız RuStore'dan gelenlerde 'rustore', diğerlerinde boş.
-- Yalnız boş bir sütun ekler; mevcut veriye dokunmaz.
begin;
set local lock_timeout = '5s';
alter table public.users add column if not exists app_store text;
update public.users u set app_store = 'rustore'
  from diress_credits.rustore_welcome_grants g
  where g.account_id = u.id and u.app_store is null;
commit;
