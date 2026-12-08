-- Master Bakery: initial schema for Supabase (Postgres)
-- Run this once in the Supabase SQL Editor. Creates empty tables only —
-- data migration from the current running app happens separately via script.

create table if not exists shops (
  id integer primary key,
  name text not null,
  address text not null,
  manager text not null,
  phone text,
  district text not null,
  frequent_items jsonb not null default '[]',
  historical_avg jsonb not null default '{}'
);

create table if not exists products (
  id text primary key,
  name text not null,
  category text not null,
  category_label text not null,
  unit text not null,
  price numeric not null default 0,
  unit_weight text,
  shelf_life text,
  department text not null,
  image_emoji text,
  image_url text,
  description text
);

-- One current order per shop (matches today's single-active-order-per-shop model)
create table if not exists orders (
  shop_id integer primary key references shops(id),
  -- Which Kazakhstan calendar day this order belongs to. Reads ignore anything that isn't
  -- today, so the network starts each day empty — yesterday's submissions live on in
  -- order_history. Deliberately a stored day rather than a scheduled midnight wipe: a cron
  -- that fails one night leaves the whole chain ordering against stale figures, whereas a
  -- date can't drift and needs nothing to run.
  order_date date,
  items jsonb not null default '{}',
  status text not null default 'draft',
  submitted_at text,
  accepted_at text,
  manager_name text,
  notes text,
  anomalies jsonb,
  -- Telegram user id of whoever submitted this order (captured client-side from
  -- window.Telegram.WebApp.initDataUnsafe at submit time, not server-verified — fine for a
  -- courtesy accept/reject push, not used for authorization). Lets us notify the actual
  -- submitter without needing full per-manager Telegram identity linkage.
  submitted_by_telegram_id text
);

-- Append-only log of every order actually submitted (not drafts), so a shop's
-- manager can look back at what was ordered before, by whom, and when.
create table if not exists order_history (
  id bigserial primary key,
  shop_id integer not null references shops(id),
  items jsonb not null default '{}',
  manager_name text,
  submitted_at timestamptz not null default now(),
  -- Kept in sync with the eventual accept/reject decision on this submission (see
  -- PATCH /api/orders/:shopId/status), so a past date's history shows the real outcome, not
  -- just that something was submitted. 'submitted' until decided.
  status text not null default 'submitted',
  decided_at timestamptz
);
create index if not exists orders_order_date_idx on orders(order_date);
create index if not exists order_history_shop_id_idx on order_history(shop_id, submitted_at desc);
alter table order_history enable row level security;

-- What each role is allowed to do, editable only by the Owner (verified via Telegram
-- identity, not by role). Missing rows fall back to today's fixed behavior in the app
-- (admin = everything, territorial = nothing) — see apiApp.ts DEFAULT_ROLE_PERMISSIONS.
create table if not exists role_permissions (
  role text primary key,
  permissions jsonb not null default '{}'
);
alter table role_permissions enable row level security;

create table if not exists notifications (
  id text primary key,
  shop_id integer not null,
  shop_name text not null,
  sent_at text not null,
  message text not null,
  created_at timestamptz not null default now()
);

create table if not exists raw_materials (
  id text primary key,
  name text not null,
  category text not null,
  category_label text not null,
  unit text not null,
  default_unit_price numeric not null default 0
);

create table if not exists raw_category_defs (
  key text primary key,
  label text not null
);

create table if not exists semi_category_defs (
  key text primary key,
  label text not null
);

-- Dish (Product) category registry, mirroring raw/semi — lets the Owner/Admin add and remove
-- categories instead of being limited to whatever's baked into ManagerView's fixed tabs.
-- Seeded once with the app's original 6 fixed categories so existing dishes keep working.
create table if not exists dish_category_defs (
  key text primary key,
  label text not null
);

create table if not exists semi_finished (
  id text primary key,
  name text not null,
  unit text not null,
  unit_cost numeric not null default 0,
  category text not null,
  category_label text not null,
  prep_instructions text,
  ingredients jsonb not null default '[]',
  yield_quantity numeric not null default 1
);

create table if not exists dish_costings (
  product_id text primary key references products(id),
  semi_finished_items jsonb not null default '[]',
  raw_ingredients jsonb not null default '[]'
);

create table if not exists checklist_assignments (
  department_key text primary key,
  product_ids jsonb not null default '[]'
);

-- Same shape as checklist_assignments, but for the "по точкам" summary table specifically — a
-- department with no row here has no override and the app falls back to mirroring its
-- checklist_assignments row, so this table only needs rows for departments an admin has
-- deliberately split apart (e.g. a dish prepped by one department but tallied under another in
-- the summary).
create table if not exists checklist_summary_assignments (
  department_key text primary key,
  product_ids jsonb not null default '[]'
);

create table if not exists staff (
  id text primary key,
  name text not null,
  role text not null,
  shop_id integer,
  assigned_shop_ids jsonb,
  phone text,
  -- Job title, only meaningful for role 'employee' — see EMPLOYEE_POSITIONS in types.ts.
  -- Descriptive only, not a separate app permission level.
  position text,
  -- Current pay per shift. This is the *default* copied onto a new shift, not the figure
  -- earnings are computed from — see the shifts table below.
  shift_rate numeric not null default 0,
  -- Where to send this person a notification. Unverified (captured from Telegram at
  -- registration, or by their own device on startup) — it decides delivery, never permission.
  telegram_user_id text
);
-- Employee cabinet: photo (public Storage URL, bucket "staff-photos"), birthday and the
-- sanitary book's issue/expiry dates.
alter table staff add column if not exists photo_url text;
alter table staff add column if not exists birth_date date;
alter table staff add column if not exists sanbook_issued date;
alter table staff add column if not exists sanbook_expires date;

-- One row per person per day they actually worked. The timesheet is a record of fact, not
-- a roster of who was scheduled.
create table if not exists shifts (
  id bigserial primary key,
  staff_id text not null references staff(id) on delete cascade,
  -- A night shift belongs to the day it started on.
  work_date date not null,
  -- Copied from staff.shift_rate when the shift is recorded, and frozen there. Earnings are
  -- summed from this column, never from the employee's current rate — otherwise a raise would
  -- retroactively rewrite every past month's pay.
  rate numeric not null default 0,
  note text,
  created_at timestamptz not null default now(),
  -- One shift per person per day: makes it impossible to pay the same day twice. A double
  -- shift is recorded as a higher rate on that day plus a note.
  unique (staff_id, work_date)
);
-- Self check-in («Я пришёл»): 1 = full shift, 0.5 = half (rate already holds the money for it).
-- Coordinates are kept only to re-measure if the workshop point is corrected; the API returns
-- check_in_distance (metres from the saved workshop point), never the coordinates themselves.
alter table shifts add column if not exists units numeric not null default 1;
alter table shifts add column if not exists check_in_at timestamptz;
alter table shifts add column if not exists check_in_lat double precision;
alter table shifts add column if not exists check_in_lng double precision;
alter table shifts add column if not exists check_in_distance integer;
create index if not exists shifts_work_date_idx on shifts(work_date);
create index if not exists shifts_staff_month_idx on shifts(staff_id, work_date);
alter table shifts enable row level security;

-- One row per change to a shift (set or delete) — the shifts table itself only ever shows the
-- current state, so without this there's no way to answer "who changed this person's pay and
-- when". staff_name is denormalized (copied at write time, not joined) so the entry still
-- reads correctly even if the staff record is later renamed or removed.
create table if not exists shift_changes (
  id bigserial primary key,
  staff_id text not null,
  staff_name text not null,
  work_date date not null,
  action text not null check (action in ('set', 'delete')),
  rate numeric,
  actor_name text not null,
  created_at timestamptz not null default now()
);
create index if not exists shift_changes_work_date_idx on shift_changes(work_date);

-- A shop-floor employee's request to be paid part of what the timesheet already shows as
-- earned, ahead of the normal payday. staff_name is denormalized, same reasoning as
-- shift_changes.staff_name above.
create table if not exists advance_requests (
  id text primary key,
  staff_id text not null references staff(id) on delete cascade,
  staff_name text not null,
  amount numeric not null,
  kaspi_phone text not null,
  status text not null default 'pending',
  submitted_at text not null,
  created_at timestamptz not null default now()
);
create index if not exists advance_requests_staff_idx on advance_requests(staff_id);
-- Имя получателя в Kaspi, как в приложении банка.
alter table advance_requests add column if not exists kaspi_name text;

-- Anonymous dish-tasting polls, reached by customers via a Telegram deep link — no
-- registration, no staff record. One poll can cover several dishes tasted in the same round
-- (dish_names, e.g. ["Блюдо 1", "Блюдо 2"] — auto-numbered at creation, renamed later from the
-- poll's own settings, never typed up front). criteria is the single shared "base tile" of
-- evaluation points applied to every dish in the poll (picked from a suggested list or typed in
-- by the Owner); each vote's entries key against those same strings by name, not by id, since a
-- poll's own criteria never change after votes start coming in (only a brand-new poll — e.g. a
-- "copy" — gets a new list). allow_comments turns the optional per-dish comment box on or off.
create table if not exists dish_polls (
  id text primary key,
  name text not null,
  dish_names jsonb not null default '["Блюдо 1"]',
  criteria jsonb not null default '[]',
  allow_comments boolean not null default true,
  status text not null default 'active',
  created_at timestamptz not null default now()
);

-- One row per person per poll, covering every dish in that poll in a single submission.
-- telegram_user_id is what Telegram Mini Apps read automatically with no form field — the
-- entire point of this feature is that a customer never types anything about who they are.
-- entries is a jsonb array aligned index-for-index with the poll's dish_names at vote time
-- (each entry: {scores: {criterion: 1..10}, comment?}). Unique per (poll_id, telegram_user_id)
-- so re-voting corrects the same row (upsert) instead of padding the count.
create table if not exists dish_poll_votes (
  id bigserial primary key,
  poll_id text not null references dish_polls(id) on delete cascade,
  telegram_user_id text not null,
  telegram_username text,
  telegram_name text not null,
  entries jsonb not null default '[]',
  created_at timestamptz not null default now(),
  unique (poll_id, telegram_user_id)
);
create index if not exists dish_poll_votes_poll_idx on dish_poll_votes(poll_id);

create table if not exists registration_requests (
  id text primary key,
  name text not null,
  phone text,
  requested_shop_id integer not null,
  requested_shop_ids jsonb,
  requested_role text not null,
  requested_position text,
  telegram_user_id text,
  submitted_at text not null,
  status text not null default 'pending'
);

-- Phone numbers Telegram itself has vouched for, captured via the bot's "share my contact"
-- button (see POST /api/telegram/webhook). Populated *before* a registration request even
-- exists — the registration form reads from here instead of a free-typed phone field, so a
-- number can't be typo'd or faked. One row per Telegram account; a re-share just overwrites it.
create table if not exists telegram_contacts (
  telegram_user_id text primary key,
  phone_number text not null,
  first_name text,
  last_name text,
  received_at timestamptz not null default now()
);

-- Настройки приложения ключ → значение.
--   order_deadline                 — до скольки точки подают заявку ("HH:MM"), меняют владелец
--                                    и заведующий производством;
--   deadline_reminder_sent:<дата>:<дедлайн> — отметка «итоговое напоминание для этого значения
--                                    дедлайна за этот день уже ушло». Вставка в первичный ключ и
--                                    есть защита от двойной рассылки; привязка к значению
--                                    дедлайна (не только к дате) — если дедлайн двигали в течение
--                                    дня, отметка для старого значения не блокирует новое.
create table if not exists app_settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);
alter table app_settings enable row level security;
insert into app_settings(key, value) values ('order_deadline', '10:30') on conflict (key) do nothing;

-- Автонапоминание по подвижному дедлайну. Vercel на бесплатном тарифе запускает расписание
-- раз в сутки с точностью до часа, поэтому раз в минуту сервер опрашивает сама база; решает,
-- что пора отправить, сервер (/api/cron/deadline-tick): за 60/30/20/10/5 минут до дедлайна и итог после.
--   create extension if not exists pg_cron with schema pg_catalog;
--   create extension if not exists pg_net with schema extensions;
--   select cron.schedule('deadline-tick', '* * * * *',
--     $$select net.http_get('https://mc-bekary.vercel.app/api/cron/deadline-tick')$$);

-- ===== Возмещение подотчётных денег =====
-- Одно возмещение = один отчёт (как лист в Excel): остаток с прошлого + пополнения − расходы.
-- Пока идёт заполнение, это черновик (draft); после «Сохранить» — saved, и его нельзя править.
-- Остаток сохранённого возмещения (closing_balance) становится opening_balance следующего.
create table if not exists reimbursements (
  id bigserial primary key,
  status text not null default 'draft' check (status in ('draft', 'saved')),
  opening_balance numeric not null default 0,
  closing_balance numeric,
  created_at timestamptz not null default now(),
  saved_at timestamptz,
  created_by text
);
-- Черновик может быть только один: база сама не даст создать второй.
create unique index if not exists reimbursements_one_draft on reimbursements ((true)) where status = 'draft';
create index if not exists reimbursements_saved_idx on reimbursements(saved_at desc);
alter table reimbursements enable row level security;

create table if not exists reimbursement_lines (
  id bigserial primary key,
  reimbursement_id bigint not null references reimbursements(id) on delete cascade,
  kind text not null check (kind in ('expense', 'topup')),
  who text,
  title text,
  amount numeric not null check (amount > 0),
  line_date date not null,
  created_by text,
  created_at timestamptz not null default now()
);
create index if not exists reimbursement_lines_parent_idx on reimbursement_lines(reimbursement_id);
alter table reimbursement_lines enable row level security;

-- Журнал: кто и что менял. Без внешнего ключа, чтобы запись о удалённом черновике осталась.
create table if not exists reimbursement_changes (
  id bigserial primary key,
  reimbursement_id bigint not null,
  action text not null,
  details text,
  actor text,
  created_at timestamptz not null default now()
);
create index if not exists reimbursement_changes_parent_idx on reimbursement_changes(reimbursement_id);
alter table reimbursement_changes enable row level security;

-- ===== Задачи сотрудникам цеха =====
-- Ставит владелец или управляющий производством. Исполнитель закрывает задачу с доказательством
-- (фото, файл или ссылка): статус open -> review. Руководитель принимает (done) или возвращает
-- на доработку (снова open с причиной). assignee_name хранится копией, чтобы задача читалась и
-- после удаления сотрудника.
create table if not exists tasks (
  id bigserial primary key,
  title text not null,
  description text,
  assignee_id text not null,
  assignee_name text not null,
  deadline date not null,
  status text not null default 'open' check (status in ('open', 'review', 'done')),
  created_by text,
  created_at timestamptz not null default now(),
  submitted_at timestamptz,
  proof_comment text,
  proof_link text,
  proof_file_url text,
  proof_file_name text,
  returned_reason text,
  returned_count int not null default 0,
  accepted_by text,
  accepted_at timestamptz
);
create index if not exists tasks_status_deadline_idx on tasks(status, deadline);
create index if not exists tasks_assignee_idx on tasks(assignee_id);
alter table tasks enable row level security;

create table if not exists task_events (
  id bigserial primary key,
  task_id bigint not null,
  action text not null,
  details text,
  actor text,
  created_at timestamptz not null default now()
);
create index if not exists task_events_task_idx on task_events(task_id);
alter table task_events enable row level security;

-- Уволенные (удалённые) сотрудники: кто это был, чтобы табель прошлых месяцев по-прежнему показывал
-- их смены. Сами смены и авансы остаются в базе — внешние ключи на staff убраны, иначе удаление
-- человека стирало бы его историю (каскад).
create table if not exists staff_archive (
  id text primary key,
  name text not null,
  position text,
  shift_rate numeric not null default 0,
  deleted_at timestamptz not null default now()
);
alter table staff_archive enable row level security;
alter table shifts drop constraint if exists shifts_staff_id_fkey;
alter table advance_requests drop constraint if exists advance_requests_staff_id_fkey;

-- Категория и подкатегория расхода в возмещении (ФОТ, Ремонтные работы, …).
alter table reimbursement_lines add column if not exists category text;
alter table reimbursement_lines add column if not exists subcategory text;
