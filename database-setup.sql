-- Akontaa: database setup, saved 27 December 2026
-- A record for rebuilding on a NEW, EMPTY project. Never run it on the live project.
-- It holds no customer records. Keep it private.

-- ===== 20261225024116 initial_shop_schema =====
create table public.shops (
  id uuid primary key default gen_random_uuid(),
  name text not null
);

create table public.members (
  user_id uuid primary key references auth.users(id),
  shop_id uuid not null references public.shops(id),
  role text not null check (role in ('owner','staff'))
);

create table public.items (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references public.shops(id),
  name text not null check (trim(name) <> ''),
  price numeric(12,2) not null check (price > 0),
  qty int not null check (qty >= 0),
  received int not null check (received >= 0),
  low int not null default 5 check (low >= 0)
);
create unique index on public.items (shop_id, lower(name));

create table public.sales (
  id bigint generated always as identity primary key,
  shop_id uuid not null references public.shops(id),
  item_id uuid not null references public.items(id),
  item_name text not null,
  qty int not null check (qty > 0),
  price numeric(12,2) not null,
  amount numeric(12,2) not null,
  method text not null check (method in ('Cash','MoMo','Credit')),
  customer_name text,
  customer_phone text,
  sold_by uuid not null,
  created_at timestamptz not null default now(),
  check (method <> 'Credit' or
    (coalesce(trim(customer_name),'') <> '' and coalesce(customer_phone ~ '^0[0-9]{9}$', false)))
);

create table public.repayments (
  id bigint generated always as identity primary key,
  shop_id uuid not null references public.shops(id),
  customer_phone text not null,
  amount numeric(12,2) not null check (amount > 0),
  method text not null check (method in ('Cash','MoMo')),
  received_by uuid not null,
  created_at timestamptz not null default now()
);

create function public.my_shop() returns uuid
language sql stable security definer set search_path = '' as
$$ select shop_id from public.members where user_id = auth.uid() $$;

create function public.my_role() returns text
language sql stable security definer set search_path = '' as
$$ select role from public.members where user_id = auth.uid() $$;

alter table public.shops enable row level security;
alter table public.members enable row level security;
alter table public.items enable row level security;
alter table public.sales enable row level security;
alter table public.repayments enable row level security;

revoke all on public.shops, public.members, public.items, public.sales, public.repayments
  from anon, authenticated;
grant select on public.shops, public.members, public.items, public.sales, public.repayments
  to authenticated;
grant insert, update on public.items to authenticated;

create policy read_shop on public.shops for select to authenticated using (id = public.my_shop());
create policy read_members on public.members for select to authenticated using (shop_id = public.my_shop());
create policy read_items on public.items for select to authenticated using (shop_id = public.my_shop());
create policy read_sales on public.sales for select to authenticated using (shop_id = public.my_shop());
create policy read_repayments on public.repayments for select to authenticated using (shop_id = public.my_shop());

create policy owner_adds_items on public.items for insert to authenticated
  with check (shop_id = public.my_shop() and public.my_role() = 'owner');
create policy owner_edits_items on public.items for update to authenticated
  using (shop_id = public.my_shop() and public.my_role() = 'owner')
  with check (shop_id = public.my_shop() and public.my_role() = 'owner');

create function public.record_sale(
  p_item uuid, p_qty int, p_method text, p_name text default null, p_phone text default null
) returns bigint language plpgsql security definer set search_path = '' as $$
declare
  it public.items;
  new_id bigint;
begin
  select * into it from public.items
    where id = p_item and shop_id = public.my_shop() for update;
  if not found then raise exception 'Item not found'; end if;
  if p_qty is null or p_qty < 1 or p_qty > it.qty then
    raise exception 'Only % left in stock', it.qty;
  end if;
  update public.items set qty = qty - p_qty where id = it.id;
  insert into public.sales (shop_id, item_id, item_name, qty, price, amount, method,
    customer_name, customer_phone, sold_by)
  values (it.shop_id, it.id, it.name, p_qty, it.price, it.price * p_qty, p_method,
    p_name, p_phone, auth.uid())
  returning id into new_id;
  return new_id;
end $$;

create function public.record_repayment(p_phone text, p_amount numeric, p_method text)
returns bigint language plpgsql security definer set search_path = '' as $$
declare
  shop uuid := public.my_shop();
  owed numeric;
  new_id bigint;
begin
  if shop is null then raise exception 'Not allowed'; end if;
  perform pg_advisory_xact_lock(hashtext(shop::text || p_phone));
  select coalesce((select sum(amount) from public.sales
                   where shop_id = shop and method = 'Credit' and customer_phone = p_phone), 0)
       - coalesce((select sum(amount) from public.repayments
                   where shop_id = shop and customer_phone = p_phone), 0)
    into owed;
  if p_amount is null or p_amount <= 0 or p_amount > owed then
    raise exception 'Customer owes only %', owed;
  end if;
  insert into public.repayments (shop_id, customer_phone, amount, method, received_by)
  values (shop, p_phone, p_amount, p_method, auth.uid())
  returning id into new_id;
  return new_id;
end $$;

revoke execute on function public.record_sale(uuid,int,text,text,text),
  public.record_repayment(text,numeric,text) from public, anon;
grant execute on function public.record_sale(uuid,int,text,text,text),
  public.record_repayment(text,numeric,text) to authenticated;

-- ===== 20261225024140 block_anonymous_helper_functions =====
revoke execute on function public.my_shop(), public.my_role() from public, anon;
grant execute on function public.my_shop(), public.my_role() to authenticated;

-- ===== 20261225025702 save_item_function =====
-- Adds a new item or restocks an existing one in a single step.
-- Runs with the caller's own rights, so the owner-only rules still apply.
create function public.save_item(p_name text, p_price numeric, p_added int, p_low int)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  if p_added is null or p_added < 1 then raise exception 'Quantity must be at least 1'; end if;
  insert into public.items as i (shop_id, name, price, qty, received, low)
  values (public.my_shop(), trim(p_name), p_price, p_added, p_added, p_low)
  on conflict (shop_id, lower(name)) do update
    set price = excluded.price, low = excluded.low,
        qty = i.qty + excluded.qty, received = i.received + excluded.received;
end $$;
revoke execute on function public.save_item(text,numeric,int,int) from public, anon;
grant execute on function public.save_item(text,numeric,int,int) to authenticated;

-- ===== 20261225224045 cancel_sales =====
alter table public.sales
  add column cancelled_at timestamptz,
  add column cancelled_by uuid,
  add column cancel_reason text;

create function public.cancel_sale(p_sale bigint, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  s public.sales;
  left_credit numeric;
  repaid numeric;
begin
  if public.my_role() is distinct from 'owner' then raise exception 'Only the owner can cancel a sale'; end if;
  if coalesce(length(trim(p_reason)), 0) < 3 then raise exception 'Give a reason'; end if;
  select * into s from public.sales where id = p_sale and shop_id = public.my_shop() for update;
  if not found then raise exception 'Sale not found'; end if;
  if s.cancelled_at is not null then raise exception 'This sale is already cancelled'; end if;
  if s.method = 'Credit' then
    perform pg_advisory_xact_lock(hashtext(s.shop_id::text || s.customer_phone));
    select coalesce(sum(amount), 0) into left_credit from public.sales
      where shop_id = s.shop_id and method = 'Credit' and customer_phone = s.customer_phone
        and cancelled_at is null and id <> s.id;
    select coalesce(sum(amount), 0) into repaid from public.repayments
      where shop_id = s.shop_id and customer_phone = s.customer_phone;
    if repaid > left_credit then
      raise exception 'The customer has already paid towards this sale, so it cannot be cancelled';
    end if;
  end if;
  update public.sales set cancelled_at = now(), cancelled_by = auth.uid(), cancel_reason = trim(p_reason)
    where id = s.id;
  update public.items set qty = qty + s.qty where id = s.item_id;
end $$;

create or replace function public.record_repayment(p_phone text, p_amount numeric, p_method text)
returns bigint language plpgsql security definer set search_path = '' as $$
declare
  shop uuid := public.my_shop();
  owed numeric;
  new_id bigint;
begin
  if shop is null then raise exception 'Not allowed'; end if;
  perform pg_advisory_xact_lock(hashtext(shop::text || p_phone));
  select coalesce((select sum(amount) from public.sales
                   where shop_id = shop and method = 'Credit' and customer_phone = p_phone
                     and cancelled_at is null), 0)
       - coalesce((select sum(amount) from public.repayments
                   where shop_id = shop and customer_phone = p_phone), 0)
    into owed;
  if p_amount is null or p_amount <= 0 or p_amount > owed then
    raise exception 'Customer owes only %', owed;
  end if;
  insert into public.repayments (shop_id, customer_phone, amount, method, received_by)
  values (shop, p_phone, p_amount, p_method, auth.uid())
  returning id into new_id;
  return new_id;
end $$;

revoke execute on function public.cancel_sale(bigint, text) from public, anon;
grant execute on function public.cancel_sale(bigint, text) to authenticated;

-- ===== 20261226011551 show_seller_setting =====
alter table public.members add column name text;
alter table public.shops add column show_seller boolean not null default false;

create function public.set_show_seller(p_show boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if public.my_role() is distinct from 'owner' then raise exception 'Only the owner can change settings'; end if;
  if p_show is null then raise exception 'Choose Yes or No'; end if;
  update public.shops set show_seller = p_show where id = public.my_shop();
end $$;

revoke execute on function public.set_show_seller(boolean) from public, anon;
grant execute on function public.set_show_seller(boolean) to authenticated;

-- ===== 20261226064149 stock_additions_history =====
create table public.stock_additions (
  id bigint generated always as identity primary key,
  shop_id uuid not null references public.shops(id),
  item_id uuid not null references public.items(id),
  qty int not null check (qty > 0),
  price numeric(12,2) not null,
  added_by uuid,
  created_at timestamptz not null default now()
);

alter table public.stock_additions enable row level security;
revoke all on public.stock_additions from anon, authenticated;
grant select on public.stock_additions to authenticated;
create policy read_stock_additions on public.stock_additions for select to authenticated
  using (shop_id = public.my_shop());

-- Records every increase in "received", so the history cannot be skipped or edited from the app
create function public.log_stock_addition()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  added int := new.received;
begin
  if tg_op = 'UPDATE' then added := new.received - old.received; end if;
  if added > 0 then
    insert into public.stock_additions (shop_id, item_id, qty, price, added_by)
    values (new.shop_id, new.id, added, new.price, auth.uid());
  end if;
  return new;
end $$;
revoke execute on function public.log_stock_addition() from public, anon, authenticated;

create trigger log_stock_addition after insert or update of received on public.items
  for each row execute function public.log_stock_addition();

-- ===== 20261226065655 profit_edit_item_daily_closing =====
-- Cost prices are kept apart so that only the owner can read them
create table public.item_costs (
  item_id uuid primary key references public.items(id),
  shop_id uuid not null references public.shops(id),
  cost numeric(12,2) not null check (cost > 0)
);
create table public.sale_costs (
  sale_id bigint primary key references public.sales(id),
  shop_id uuid not null references public.shops(id),
  cost numeric(12,2) not null
);
create table public.day_closings (
  id bigint generated always as identity primary key,
  shop_id uuid not null references public.shops(id),
  day date not null,
  expected_cash numeric(12,2) not null,
  expected_momo numeric(12,2) not null,
  counted_cash numeric(12,2) not null check (counted_cash >= 0),
  counted_momo numeric(12,2) not null check (counted_momo >= 0),
  note text,
  closed_by uuid not null,
  created_at timestamptz not null default now()
);

alter table public.item_costs enable row level security;
alter table public.sale_costs enable row level security;
alter table public.day_closings enable row level security;
revoke all on public.item_costs, public.sale_costs, public.day_closings from anon, authenticated;
grant select on public.item_costs, public.sale_costs, public.day_closings to authenticated;

create policy owner_reads_item_costs on public.item_costs for select to authenticated
  using (shop_id = public.my_shop() and public.my_role() = 'owner');
create policy owner_reads_sale_costs on public.sale_costs for select to authenticated
  using (shop_id = public.my_shop() and public.my_role() = 'owner');
create policy read_day_closings on public.day_closings for select to authenticated
  using (shop_id = public.my_shop());

-- Each new sale remembers what the item cost at that time
create function public.log_sale_cost()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.sale_costs (sale_id, shop_id, cost)
  select new.id, new.shop_id, cost from public.item_costs where item_id = new.item_id;
  return new;
end $$;
revoke execute on function public.log_sale_cost() from public, anon, authenticated;
create trigger log_sale_cost after insert on public.sales
  for each row execute function public.log_sale_cost();

create function public.save_item_with_cost(p_name text, p_price numeric, p_added int, p_low int, p_cost numeric default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if public.my_role() is distinct from 'owner' then raise exception 'Only the owner can change stock'; end if;
  perform public.save_item(p_name, p_price, p_added, p_low);
  if p_cost is not null then
    insert into public.item_costs (item_id, shop_id, cost)
    select id, shop_id, p_cost from public.items
      where shop_id = public.my_shop() and lower(name) = lower(trim(p_name))
    on conflict (item_id) do update set cost = excluded.cost;
  end if;
end $$;

create function public.edit_item(p_item uuid, p_name text, p_price numeric, p_low int, p_cost numeric default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if public.my_role() is distinct from 'owner' then raise exception 'Only the owner can edit an item'; end if;
  begin
    update public.items set name = trim(p_name), price = p_price, low = p_low
      where id = p_item and shop_id = public.my_shop();
  exception when unique_violation then
    raise exception 'Another item already has that name';
  end;
  if not found then raise exception 'Item not found'; end if;
  if p_cost is not null then
    insert into public.item_costs (item_id, shop_id, cost)
    values (p_item, public.my_shop(), p_cost)
    on conflict (item_id) do update set cost = excluded.cost;
  end if;
end $$;

-- The database works out what should be there, so it cannot be typed in
create function public.close_day(p_cash numeric, p_momo numeric, p_note text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  shop uuid := public.my_shop();
  today date := (now() at time zone 'UTC')::date;
  cash numeric;
  momo numeric;
begin
  if shop is null then raise exception 'Not allowed'; end if;
  if p_cash is null or p_momo is null or p_cash < 0 or p_momo < 0 then raise exception 'Enter the money counted'; end if;
  select coalesce(sum(amount) filter (where method = 'Cash'), 0), coalesce(sum(amount) filter (where method = 'MoMo'), 0)
    into cash, momo from (
      select amount, method from public.sales
        where shop_id = shop and cancelled_at is null and (created_at at time zone 'UTC')::date = today
      union all
      select amount, method from public.repayments
        where shop_id = shop and (created_at at time zone 'UTC')::date = today
    ) money_in;
  insert into public.day_closings (shop_id, day, expected_cash, expected_momo, counted_cash, counted_momo, note, closed_by)
  values (shop, today, cash, momo, p_cash, p_momo, nullif(trim(p_note), ''), auth.uid());
end $$;

revoke execute on function public.save_item_with_cost(text,numeric,int,int,numeric),
  public.edit_item(uuid,text,numeric,int,numeric), public.close_day(numeric,numeric,text) from public, anon;
grant execute on function public.save_item_with_cost(text,numeric,int,int,numeric),
  public.edit_item(uuid,text,numeric,int,numeric), public.close_day(numeric,numeric,text) to authenticated;

-- ===== 20261226084128 say_admin_in_messages =====
-- Wording only: the stored role stays 'owner'
do $$
declare f record;
begin
  for f in select oid from pg_proc where pronamespace = 'public'::regnamespace and prosrc like '%Only the owner%' loop
    execute replace(pg_get_functiondef(f.oid), 'Only the owner', 'Only the admin');
  end loop;
end $$;

-- ===== 20261226090615 offline_selling =====
alter table public.sales
  add column client_id uuid unique,
  add column price_check text,
  add column checked_at timestamptz;

create function public.record_offline_sale(
  p_client uuid, p_item uuid, p_qty int, p_method text, p_name text, p_phone text, p_price numeric, p_sold_at timestamptz
) returns bigint language plpgsql security definer set search_path = '' as $$
declare
  shop uuid := public.my_shop();
  it public.items;
  found_id bigint;
  sold timestamptz := least(coalesce(p_sold_at, now()), now());
  note text;
begin
  if shop is null then raise exception 'Not allowed'; end if;
  if p_client is null then raise exception 'Sale has no ID'; end if;
  if p_price is null or p_price <= 0 then raise exception 'Price is missing'; end if;
  select * into it from public.items where id = p_item and shop_id = shop for update;
  if not found then raise exception 'Item not found'; end if;
  -- the same sale sent twice is saved only once
  select id into found_id from public.sales where client_id = p_client and shop_id = shop;
  if found then return found_id; end if;
  if p_qty is null or p_qty < 1 or p_qty > it.qty then raise exception 'Only % left in stock', it.qty; end if;
  if round(p_price, 2) <> it.price then
    note := 'Sold at ' || round(p_price, 2) || ' but the price is now ' || it.price;
  end if;
  if sold < now() - interval '3 days' then
    note := concat_ws('. ', note, 'Sent more than 3 days late');
  end if;
  update public.items set qty = qty - p_qty where id = it.id;
  insert into public.sales (shop_id, item_id, item_name, qty, price, amount, method,
    customer_name, customer_phone, sold_by, created_at, client_id, price_check)
  values (shop, it.id, it.name, p_qty, round(p_price, 2), round(p_price, 2) * p_qty, p_method,
    p_name, p_phone, auth.uid(), sold, p_client, note)
  returning id into found_id;
  return found_id;
end $$;

create function public.mark_sale_checked(p_sale bigint)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if public.my_role() is distinct from 'owner' then raise exception 'Only the admin can do this'; end if;
  update public.sales set checked_at = now() where id = p_sale and shop_id = public.my_shop();
end $$;

revoke execute on function public.record_offline_sale(uuid,uuid,int,text,text,text,numeric,timestamptz),
  public.mark_sale_checked(bigint) from public, anon;
grant execute on function public.record_offline_sale(uuid,uuid,int,text,text,text,numeric,timestamptz),
  public.mark_sale_checked(bigint) to authenticated;

-- ===== 20261226145027 staff_management =====
alter table public.members
  add column active boolean not null default true,
  add column email text;
update public.members m set email = u.email from auth.users u where u.id = m.user_id;

-- A switched-off login belongs to no shop, so every existing rule blocks it
create or replace function public.my_shop() returns uuid
language sql stable security definer set search_path = '' as
$$ select shop_id from public.members where user_id = auth.uid() and active $$;

create or replace function public.my_role() returns text
language sql stable security definer set search_path = '' as
$$ select role from public.members where user_id = auth.uid() and active $$;

create function public.set_staff_active(p_user uuid, p_active boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if public.my_role() is distinct from 'owner' then raise exception 'Only the admin can manage staff'; end if;
  update public.members set active = p_active
    where user_id = p_user and shop_id = public.my_shop() and role = 'staff';
  if not found then raise exception 'Staff login not found'; end if;
end $$;
revoke execute on function public.set_staff_active(uuid, boolean) from public, anon;
grant execute on function public.set_staff_active(uuid, boolean) to authenticated;

-- ===== 20261226145107 foreign_key_indexes =====
create index on public.day_closings (shop_id);
create index on public.item_costs (shop_id);
create index on public.members (shop_id);
create index on public.repayments (shop_id);
create index on public.sale_costs (shop_id);
create index on public.sales (shop_id);
create index on public.sales (item_id);
create index on public.stock_additions (shop_id);
create index on public.stock_additions (item_id);

-- ===== 20261226150625 let_server_function_read_members =====
grant select, insert on public.members to service_role;

-- ===== 20261226152900 signup_trial_payments =====
-- paid_until empty means no end date (your own shop)
alter table public.shops
  add column paid_until timestamptz,
  add column monthly_price numeric(12,2) check (monthly_price between 100 and 250),
  add column created_at timestamptz not null default now();

create table public.platform_admins (user_id uuid primary key references auth.users(id));
insert into public.platform_admins select user_id from public.members where role = 'owner';

create table public.invite_codes (
  code text primary key,
  created_at timestamptz not null default now(),
  used_at timestamptz,
  used_by uuid references public.shops(id)
);
create table public.payments (
  id bigint generated always as identity primary key,
  shop_id uuid not null references public.shops(id),
  months int not null check (months between 1 and 12),
  amount numeric(12,2) not null check (amount > 0),
  method text not null check (method in ('MoMo','Bank','Cash')),
  paid_until timestamptz not null,
  created_at timestamptz not null default now()
);
create index on public.payments (shop_id);
create index on public.invite_codes (used_by);

alter table public.platform_admins enable row level security;
alter table public.invite_codes enable row level security;
alter table public.payments enable row level security;
revoke all on public.platform_admins, public.invite_codes, public.payments from anon, authenticated;

create function public.is_platform_admin() returns boolean
language sql stable security definer set search_path = '' as
$$ select exists (select 1 from public.platform_admins where user_id = auth.uid()) $$;

create policy platform_reads_codes on public.invite_codes for select to authenticated using (public.is_platform_admin());
grant select on public.invite_codes to authenticated;

create function public.new_invite_code() returns text
language plpgsql security definer set search_path = '' as $$
declare c text := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
begin
  if not public.is_platform_admin() then raise exception 'Not allowed'; end if;
  insert into public.invite_codes (code) values (c);
  return c;
end $$;

-- Business details and payment dates only: no sales, stock or customers
create function public.platform_shops() returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then raise exception 'Not allowed'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id, 'name', s.name, 'paid_until', s.paid_until, 'monthly_price', s.monthly_price,
      'admin_email', (select m.email from public.members m where m.shop_id = s.id and m.role = 'owner' limit 1)
    ) order by s.created_at, s.name), '[]'::jsonb) from public.shops s);
end $$;

create function public.record_payment(p_shop uuid, p_months int, p_price numeric, p_amount numeric, p_method text)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare until timestamptz;
begin
  if not public.is_platform_admin() then raise exception 'Not allowed'; end if;
  if p_months is null or p_months < 1 or p_months > 12 then raise exception 'Choose 1 to 12 months'; end if;
  if p_price is null or p_price < 100 or p_price > 250 then raise exception 'Monthly price must be from 100 to 250'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Enter the amount received'; end if;
  update public.shops set paid_until = greatest(paid_until, now()) + make_interval(months => p_months), monthly_price = p_price
    where id = p_shop and paid_until is not null returning paid_until into until;
  if not found then raise exception 'Business not found'; end if;
  insert into public.payments (shop_id, months, amount, method, paid_until) values (p_shop, p_months, p_amount, p_method, until);
  return until;
end $$;

-- After the end date and 3 days of grace, records can be read but not added or changed
create function public.require_subscription()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  ends timestamptz;
  at_time timestamptz := now();
begin
  select paid_until + interval '3 days' into ends from public.shops where id = new.shop_id;
  -- a sale made offline in time may arrive up to 7 days later
  if tg_table_name = 'sales' and tg_op = 'INSERT' and now() < ends + interval '7 days' then
    at_time := new.created_at;
  end if;
  if at_time > ends then
    raise exception 'The subscription has ended. You can view records but not add or change them.';
  end if;
  return new;
end $$;
create trigger require_subscription before insert or update on public.sales
  for each row execute function public.require_subscription();
create trigger require_subscription before insert on public.repayments
  for each row execute function public.require_subscription();
create trigger require_subscription before insert on public.day_closings
  for each row execute function public.require_subscription();
create trigger require_subscription before insert or update of name, price, low, received on public.items
  for each row execute function public.require_subscription();

revoke execute on function public.require_subscription() from public, anon, authenticated;
revoke execute on function public.is_platform_admin(), public.new_invite_code(), public.platform_shops(),
  public.record_payment(uuid,int,numeric,numeric,text) from public, anon;
grant execute on function public.is_platform_admin(), public.new_invite_code(), public.platform_shops(),
  public.record_payment(uuid,int,numeric,numeric,text) to authenticated;

-- what the sign-up server function needs
grant select, insert, delete on public.shops to service_role;
grant select, update on public.invite_codes to service_role;

-- ===== 20261226231247 cancellation_requests =====
create table public.cancel_requests (
  id bigint generated always as identity primary key,
  shop_id uuid not null references public.shops(id),
  sale_id bigint not null references public.sales(id),
  reason text not null,
  requested_by uuid not null,
  created_at timestamptz not null default now(),
  status text not null default 'waiting' check (status in ('waiting','approved','rejected')),
  decided_by uuid,
  decided_at timestamptz
);
create unique index on public.cancel_requests (sale_id) where status = 'waiting';
create index on public.cancel_requests (shop_id);
create index on public.cancel_requests (sale_id);

alter table public.cancel_requests enable row level security;
revoke all on public.cancel_requests from anon, authenticated;
grant select on public.cancel_requests to authenticated;
create policy read_cancel_requests on public.cancel_requests for select to authenticated
  using (shop_id = public.my_shop());

create function public.request_cancel(p_sale bigint, p_reason text)
returns void language plpgsql security definer set search_path = '' as $$
declare s public.sales;
begin
  if coalesce(length(trim(p_reason)), 0) < 3 then raise exception 'Give a reason'; end if;
  select * into s from public.sales where id = p_sale and shop_id = public.my_shop() for update;
  if not found then raise exception 'Sale not found'; end if;
  if s.cancelled_at is not null then raise exception 'This sale is already cancelled'; end if;
  insert into public.cancel_requests (shop_id, sale_id, reason, requested_by)
  values (s.shop_id, s.id, trim(p_reason), auth.uid());
exception when unique_violation then
  raise exception 'A request for this sale is already waiting';
end $$;

create function public.decide_cancel(p_request bigint, p_approve boolean)
returns void language plpgsql security definer set search_path = '' as $$
declare r public.cancel_requests;
begin
  if public.my_role() is distinct from 'owner' then raise exception 'Only the admin can approve or reject'; end if;
  if p_approve is null then raise exception 'Choose approve or reject'; end if;
  select * into r from public.cancel_requests
    where id = p_request and shop_id = public.my_shop() and status = 'waiting' for update;
  if not found then raise exception 'This request has already been answered'; end if;
  if p_approve then
    perform public.cancel_sale(r.sale_id, r.reason);
  else
    update public.cancel_requests set status = 'rejected', decided_by = auth.uid(), decided_at = now() where id = r.id;
  end if;
end $$;

-- However a sale gets cancelled, its waiting request is closed
create function public.close_cancel_requests()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.cancelled_at is null and new.cancelled_at is not null then
    update public.cancel_requests set status = 'approved', decided_by = new.cancelled_by, decided_at = now()
      where sale_id = new.id and status = 'waiting';
  end if;
  return new;
end $$;
create trigger close_cancel_requests after update of cancelled_at on public.sales
  for each row execute function public.close_cancel_requests();

revoke execute on function public.close_cancel_requests() from public, anon, authenticated;
revoke execute on function public.request_cancel(bigint, text), public.decide_cancel(bigint, boolean) from public, anon;
grant execute on function public.request_cancel(bigint, text), public.decide_cancel(bigint, boolean) to authenticated;

/* ===== Server function "create-staff" (deploy separately, "Verify JWT" off) =====
// Creates a staff login for the admin's own shop. The secret key stays on the server.
// Sign-in is checked here, so the platform's JWT check is off.
const base = Deno.env.get("SUPABASE_URL")!;
const secret = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (status: number, message: string) =>
  new Response(JSON.stringify({ message }), { status, headers: { ...cors, "Content-Type": "application/json" } });
const server = (path: string, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { apikey: secret, Authorization: "Bearer " + secret, "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, "Not allowed");

  // Who is asking?
  const who = await fetch(base + "/auth/v1/user", { headers: { apikey: secret, Authorization: req.headers.get("Authorization") ?? "" } });
  if (!who.ok) return reply(401, "Please log in again.");
  const user = await who.json();
  const found = await server(`/rest/v1/members?select=shop_id,role,active&user_id=eq.${user.id}`);
  const me = found.ok ? (await found.json())[0] : null;
  if (!me || me.role !== "owner" || !me.active) return reply(403, "Only the admin can add staff.");

  const body = await req.json().catch(() => null);
  const name = String(body?.name ?? "").trim();
  const email = String(body?.email ?? "").trim().toLowerCase();
  const password = String(body?.password ?? "");
  if (name.length < 2 || name.length > 80) return reply(400, "Enter the staff member's name.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply(400, "Enter a valid email.");
  if (password.length < 8) return reply(400, "Password must be 8 or more characters.");

  const made = await server("/auth/v1/admin/users", { method: "POST", body: JSON.stringify({ email, password, email_confirm: true }) });
  if (!made.ok) {
    const problem = await made.json().catch(() => ({}));
    return reply(400, problem.error_code === "email_exists" ? "That email already has a login." : problem.msg ?? "Could not create the login.");
  }
  const staff = await made.json();
  const linked = await server("/rest/v1/members", { method: "POST", body: JSON.stringify({ user_id: staff.id, shop_id: me.shop_id, role: "staff", name, email }) });
  if (!linked.ok) {
    await server("/auth/v1/admin/users/" + staff.id, { method: "DELETE" }); // do not leave a login with no shop
    return reply(500, "Could not add the staff member. Try again.");
  }
  return reply(200, "Staff login created");
});
*/

/* ===== Server function "sign-up" (deploy separately, "Verify JWT" off) =====
// Creates a new business with its admin login. Open to the public, but needs a one-time invite code.
const base = Deno.env.get("SUPABASE_URL")!;
const secret = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (status: number, message: string) =>
  new Response(JSON.stringify({ message }), { status, headers: { ...cors, "Content-Type": "application/json" } });
const server = (path: string, method = "GET", body?: unknown) =>
  fetch(base + path, {
    method,
    headers: { apikey: secret, Authorization: "Bearer " + secret, "Content-Type": "application/json", Prefer: "return=representation" },
    body: body ? JSON.stringify(body) : undefined,
  });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, "Not allowed");

  const input = await req.json().catch(() => null);
  const code = String(input?.code ?? "").trim().toUpperCase();
  const business = String(input?.business ?? "").trim();
  const name = String(input?.name ?? "").trim();
  const email = String(input?.email ?? "").trim().toLowerCase();
  const password = String(input?.password ?? "");
  if (!/^[0-9A-F]{8}$/.test(code)) return reply(400, "That invite code is not valid.");
  if (business.length < 2 || business.length > 80) return reply(400, "Enter the business name.");
  if (name.length < 2 || name.length > 80) return reply(400, "Enter your name.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply(400, "Enter a valid email.");
  if (password.length < 8) return reply(400, "Password must be 8 or more characters.");

  // Take the code first, so it cannot be used twice
  const claim = await server(`/rest/v1/invite_codes?code=eq.${code}&used_at=is.null`, "PATCH", { used_at: new Date().toISOString() });
  if (!claim.ok || !(await claim.json()).length) return reply(400, "That invite code is not valid or has been used.");
  const release = () => server(`/rest/v1/invite_codes?code=eq.${code}`, "PATCH", { used_at: null, used_by: null });

  const made = await server("/auth/v1/admin/users", "POST", { email, password, email_confirm: true });
  if (!made.ok) {
    const problem = await made.json().catch(() => ({}));
    await release();
    return reply(400, problem.error_code === "email_exists" ? "That email already has a login." : problem.msg ?? "Could not create the login.");
  }
  const user = await made.json();

  const trialEnds = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
  const shopMade = await server("/rest/v1/shops", "POST", { name: business, paid_until: trialEnds });
  const shop = shopMade.ok ? (await shopMade.json())[0] : null;
  const linked = shop && await server("/rest/v1/members", "POST", { user_id: user.id, shop_id: shop.id, role: "owner", name, email });
  if (!linked || !linked.ok) {
    // undo everything, so they can try again
    await server("/auth/v1/admin/users/" + user.id, "DELETE");
    await release();
    if (shop) await server("/rest/v1/shops?id=eq." + shop.id, "DELETE");
    return reply(500, "Could not create the business. Try again.");
  }
  await server(`/rest/v1/invite_codes?code=eq.${code}`, "PATCH", { used_by: shop.id });
  return reply(200, "Business created");
});
*/
