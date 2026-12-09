// All /api/* routes, shared between local dev (server.ts) and the Vercel
// serverless function (api/index.ts). Contains no static file serving or
// app.listen() — those differ between the two environments.
import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import ExcelJS from 'exceljs';
import { supabase } from '../lib/supabaseServer.js';
import { BASE_EMPLOYEE_POSITIONS } from '../types.js';
import { classifyDeviation, describeDeviation, isRed, isYellow } from '../lib/orderNorms.js';
import type { Deviation } from '../lib/orderNorms.js';
import { buildDeviationMessage } from '../lib/deviationMessage.js';
import { computeReimbursementTotals, reimbursementFormula } from '../lib/reimbursement.js';
import { TASK_ALLOWED_MIME, TASK_FILE_MAX_BYTES, formatTaskDate } from '../lib/tasks.js';
import { mergeApprovedAdvances } from '../lib/advances.js';
import { buildGroups } from '../lib/timesheetLayout.js';
import type { LayoutGroup } from '../lib/timesheetLayout.js';
import { monthShiftRate } from '../lib/shiftRate.js';
import {
  shopFromDb,
  shopToDb,
  productFromDb,
  productToDb,
  orderFromDb,
  orderToDb,
  orderHistoryFromDb,
  notificationFromDb,
  notificationToDb,
  rawMaterialFromDb,
  rawMaterialToDb,
  semiFinishedFromDb,
  semiFinishedToDb,
  dishCostingFromDb,
  dishCostingToDb,
  staffFromDb,
  staffToDb,
  registrationRequestFromDb,
  registrationRequestToDb,
  shiftFromDb,
  advanceRequestFromDb,
  advanceRequestToDb,
  dishPollFromDb,
  dishPollToDb,
  dishPollVoteFromDb,
  dishPollVoteToDb,
} from '../lib/dbMappers.js';
import { verifyTelegramInitData } from '../lib/telegramAuth.js';
import { PRE_DEADLINE_OFFSETS, planDeadlineReminder, toMinutes, formatMinutesLeft } from '../lib/deadlineSchedule.js';
import { sendTelegramMessage } from '../lib/telegramNotify.js';

// All 27 shops are in Kazakhstan (UTC+5, unified nationwide since 2024). Using
// Date#getHours()/getMinutes() here would report the server runtime's own timezone (UTC on
// Vercel) instead — every submitted_at/accepted_at would silently be off by several hours from
// the real Kazakhstan wall-clock time an order was actually placed at.
function timeNow() {
  return new Date().toLocaleTimeString('ru-RU', {
    timeZone: 'Asia/Almaty',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

// Today's Kazakhstan calendar day as YYYY-MM-DD. The whole app's "day" is this, not the
// server's — an order placed at 23:30 in Astana belongs to that day, not to whatever day it
// already is in UTC.
function almatyToday() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
}

// UTC instant bounds [start, end) of one Kazakhstan calendar day, for querying a timestamptz
// column by "which Almaty-local day did this fall on". Almaty is a fixed UTC+5 with no DST
// (nationwide since 2024), so a literal offset is exact — no timezone-table lookup needed.
function almatyDayRangeUtc(dateStr: string) {
  const start = new Date(`${dateStr}T00:00:00+05:00`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { startIso: start.toISOString(), endIso: end.toISOString() };
}

// Fallback when a role has no row yet in `role_permissions` — matches the app's fixed
// behavior before this feature existed, so adding the table is not a behavior change.
const DEFAULT_ROLE_PERMISSIONS = {
  admin: {
    accept_reject_orders: true,
    send_reminders: true,
    manage_checklists: true,
    manage_costings: true,
    manage_personnel: true,
    manage_sales_points: true,
  },
  territorial: {
    accept_reject_orders: false,
    send_reminders: false,
    manage_checklists: false,
    manage_costings: false,
    manage_personnel: false,
    manage_sales_points: false,
  },
};

function buildRolePermissions(rows: any[]) {
  const result = {
    admin: { ...DEFAULT_ROLE_PERMISSIONS.admin },
    territorial: { ...DEFAULT_ROLE_PERMISSIONS.territorial },
  };
  (rows || []).forEach((row) => {
    if (row.role === 'admin' || row.role === 'territorial') {
      result[row.role] = { ...DEFAULT_ROLE_PERMISSIONS[row.role], ...(row.permissions || {}) };
    }
  });
  return result;
}

// Verifies the caller is really the Owner via a signed Telegram initData string —
// never trust a client-sent "I am the owner" flag for a sensitive write like this.
function requireOwner(initData: string): boolean {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const ownerId = process.env.OWNER_TELEGRAM_ID;
  if (!botToken || !ownerId) return false;
  const { valid, userId } = verifyTelegramInitData(initData, botToken);
  return valid && userId != null && String(userId) === String(ownerId);
}

const REGISTRATION_ROLE_LABELS: Record<string, string> = {
  shop_manager: 'Менеджер точки',
  territorial_manager: 'Территориальный управляющий',
  employee: 'Внутренний сотрудник',
};

// Pings the Owner (and, once assigned, any production managers listed in
// ADMIN_NOTIFY_TELEGRAM_IDS) the moment a new registration request comes in, so approval
// doesn't have to wait for someone to happen to open the "Персонал" tab.
// Everyone who supervises the network: the Owner plus any production managers listed in
// ADMIN_NOTIFY_TELEGRAM_IDS (comma-separated Telegram ids).
function supervisorRecipientIds(): Set<string> {
  const ids = new Set<string>();
  if (process.env.OWNER_TELEGRAM_ID) ids.add(process.env.OWNER_TELEGRAM_ID);
  (process.env.ADMIN_NOTIFY_TELEGRAM_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
    .forEach((id) => ids.add(id));
  return ids;
}

// Everyone with a stake in one point: its own staff (a point can have several managers and a
// barista who all need to know an order went in, whoever actually pressed the button) and the
// territorial manager whose patch it is. Telegram ids are whatever we captured at registration
// — anyone without one simply isn't reachable yet and is skipped.
async function shopAudienceIds(shopId: number): Promise<Set<string>> {
  const ids = new Set<string>();
  const { data, error } = await supabase.from('staff').select('*');
  if (error) {
    console.error('Failed to load staff for notifications:', error);
    return ids;
  }
  for (const row of data || []) {
    const member = staffFromDb(row);
    if (!member.telegramUserId) continue;
    const worksHere = member.shopId === shopId;
    const overseesHere = Array.isArray(member.assignedShopIds) && member.assignedShopIds.includes(shopId);
    if (worksHere || overseesHere) ids.add(String(member.telegramUserId));
  }
  return ids;
}

// Send one message per Telegram id, whatever combination of roles put them on the list.
function makeSender(botToken: string, webAppUrl: string) {
  const sent = new Set<string>();
  return async (chatId: string | undefined | null, text: string) => {
    const id = chatId ? String(chatId) : '';
    if (!id || sent.has(id)) return;
    sent.add(id);
    await sendTelegramMessage(botToken, id, text, webAppUrl).catch((e) =>
      console.error(`Failed to notify ${id}:`, e)
    );
  };
}

const WEB_APP_URL = 'https://mc-bekary.vercel.app';

// Имя бота для ссылок на голосование за блюда (t.me/<бот>?startapp=vote_<id>).
const DISH_POLL_BOT_USERNAME = 'Master_Bekarybot';

// «Норма» точки по каждой позиции: среднее штук за день заказа за последние 3 недели, считается
// только по заявкам этой точки. Сегодняшний день не входит (это то, что сейчас составляют), а
// странные дни — тесты, пробные заявки, в разы меньше или больше обычной для точки — не искажают норму.
async function computeShopNorms(shopId: number) {
  const today = almatyToday();
  const since = new Date(Date.now() - 24 * 86400000).toISOString();
  const { data, error } = await supabase
    .from('order_history')
    .select('items, submitted_at')
    .eq('shop_id', shopId)
    .gte('submitted_at', since);
  if (error) throw error;

  const windowStart = new Date(Date.now() - 22 * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
  const latestByDay = new Map<string, any>();
  for (const row of data || []) {
    const day = new Date(row.submitted_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
    if (day >= today || day < windowStart) continue;
    const prev = latestByDay.get(day);
    if (!prev || new Date(row.submitted_at) > new Date(prev.submitted_at)) latestByDay.set(day, row);
  }
  const total = (items: any): number => (Object.values(items || {}) as any[]).reduce((a: number, v: any) => a + (Number(v) || 0), 0);
  let days = Array.from(latestByDay.values());
  const totals = days.map((r) => total(r.items)).sort((a, b) => a - b);
  if (totals.length >= 5) {
    const mid = totals.length >> 1;
    const median = totals.length % 2 ? totals[mid] : (totals[mid - 1] + totals[mid]) / 2;
    days = days.filter((r) => {
      const t = total(r.items);
      return t >= median * 0.4 && t <= median * 2.5;
    });
  }
  const sums = new Map<string, { sum: number; d: number }>();
  for (const row of days) {
    Object.entries(row.items || {}).forEach(([pid, q]) => {
      const n = Number(q) || 0;
      if (n <= 0) return;
      const s = sums.get(pid) || { sum: 0, d: 0 };
      s.sum += n;
      s.d += 1;
      sums.set(pid, s);
    });
  }
  const norms: Record<string, { avg: number; d: number }> = {};
  sums.forEach((s, pid) => {
    norms[pid] = { avg: Math.round((s.sum / days.length) * 10) / 10, d: s.d };
  });
  const usualTotal = days.length ? Math.round(days.reduce((a, r) => a + total(r.items), 0) / days.length) : 0;
  return { days: days.length, usualTotal, norms };
}

// Красные (серьёзные) отклонения заявки от обычного для точки — то, что считает плитка «Аномалия
// в заявке» у управляющего. Норма — по заказам этой же точки за 3 недели; позиции, которые точка
// обычно берёт, но не заказала совсем, тоже считаются. productId -> пояснение. Пусто, если истории
// меньше 5 дней (оценивать нечем) или расчёт не удался: заявку из-за этого никогда не задерживаем.
export async function computeRedAnomalies(shopId: number, items: Record<string, any>): Promise<Record<string, string>> {
  try {
    const { days, norms } = await computeShopNorms(shopId);
    if (days < 5) return {};
    const out: Record<string, string> = {};
    for (const [pid, norm] of Object.entries(norms) as [string, { avg: number; d: number }][]) {
      const qty = Number(items?.[pid]) || 0;
      if (isRed(classifyDeviation(qty, norm))) out[pid] = describeDeviation(qty, norm);
    }
    return out;
  } catch (e) {
    console.error(`Failed to compute red anomalies for shop ${shopId}:`, e);
    return {};
  }
}

// Территориальному управляющему этой точки: заявка подана, и вот что в ней отличается от обычного
// для точки (по её же заказам за 3 недели). Уходит только когда есть серьёзные (красные) отклонения;
// жёлтые идут в тот же список ниже. Вызывается после ответа менеджеру и никогда его не задерживает.
export async function notifyOrderDeviations(shopId: number, order: any) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) return;
  const [{ days, usualTotal, norms }, { data: productRows }, { data: shopRow }, { data: staffRows }] = await Promise.all([
    computeShopNorms(shopId),
    supabase.from('products').select('id, name'),
    supabase.from('shops').select('*').eq('id', shopId).maybeSingle(),
    supabase.from('staff').select('*').eq('role', 'territorial_manager'),
  ]);
  if (days < 5) return; // мало истории — оценивать нечем
  const nameById = new Map<string, string>((productRows || []).map((r: any) => [r.id, r.name]));
  const deviations: Deviation[] = [];
  let totalPcs = 0;
  Object.entries(order.items || {}).forEach(([pid, q]) => {
    const qty = Number(q) || 0;
    totalPcs += qty;
  });
  for (const [pid, norm] of Object.entries(norms) as [string, { avg: number; d: number }][]) {
    const qty = Number((order.items || {})[pid]) || 0;
    const level = classifyDeviation(qty, norm);
    if (isRed(level) || isYellow(level)) deviations.push({ productId: pid, name: nameById.get(pid) || pid, qty, norm, level });
  }
  if (!deviations.some((d) => isRed(d.level))) return;
  deviations.sort((a, b) => Math.abs(b.qty - b.norm.avg) - Math.abs(a.qty - a.norm.avg));

  const shop = shopRow ? shopFromDb(shopRow) : null;
  const shopLabel = shop ? (shop.district || '').trim() || shop.address || `Точка №${shopId}` : `Точка №${shopId}`;
  const text = buildDeviationMessage({
    shopLabel,
    shopId,
    managerName: order.managerName || '',
    submittedAt: new Date(),
    totalPcs,
    usualTotal,
    deviations,
  });
  const send = makeSender(botToken, WEB_APP_URL);
  for (const row of staffRows || []) {
    const member = staffFromDb(row);
    if (member.telegramUserId && Array.isArray(member.assignedShopIds) && member.assignedShopIds.includes(shopId)) {
      await send(member.telegramUserId, text);
    }
  }
}

// A point's order has just gone in. Nobody was told about this before — supervision had to
// open the app and look, and the point's other staff had no way to know it was already done.
// `reopenedFrom` is set when this submission replaces an order supervision had *already
// accepted* — the point edited it after the fact, which silently reset it back to "submitted"
// with nothing telling supervision to look again. When set, supervisors get a sharper message
// naming exactly what changed instead of the ordinary "new order" one.
async function notifyOrderSubmitted(shopId: number, order: any, reopenedFrom?: Record<string, any>) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) return;

  const { data: shopRow } = await supabase.from('shops').select('*').eq('id', shopId).maybeSingle();
  const shop = shopRow ? shopFromDb(shopRow) : null;
  const shopLabel = shop ? (shop.district || '').trim() || shop.address || `Точка №${shopId}` : `Точка №${shopId}`;
  const size = await orderSizeLabel(order);

  const send = makeSender(botToken, WEB_APP_URL);
  let supervisorText =
    `📥 <b>Заявка подана</b>\n\n🏪 ${shopLabel}\n👤 ${order.managerName || '—'}\n📦 ${size}\n\n` +
    `Принять или отклонить — в «Реестре заявок».`;
  if (reopenedFrom) {
    const { data: productRows } = await supabase.from('products').select('id, name');
    const nameById = new Map<string, string>((productRows || []).map((r: any) => [r.id, r.name]));
    const changes = describeOrderChanges(reopenedFrom, order.items || {}, nameById);
    supervisorText =
      `♻️ <b>Уже принятую заявку изменили</b>\n\n🏪 ${shopLabel}\n👤 ${order.managerName || '—'}\n📦 ${size}` +
      (changes ? `\n\n✏️ <b>Что изменилось:</b>\n${changes}` : '') +
      `\n\nПринятие снято — нужна повторная проверка в «Реестре заявок».`;
  }
  const teamText =
    `📥 <b>Заявка вашей точки подана</b>\n\n🏪 ${shopLabel}\n👤 ${order.managerName || '—'}\n📦 ${size}\n\n` +
    `Ждём решения управляющего производством.`;

  // Supervision first — they're the ones who have to act on it.
  for (const chatId of supervisorRecipientIds()) await send(chatId, supervisorText);
  for (const chatId of await shopAudienceIds(shopId)) await send(chatId, teamText);
  // The submitter may not be registered staff yet (or opened the app outside Telegram).
  await send(order.submittedByTelegramId, teamText);
}

// Pieces and money for one order, so a message says something without opening the app.
async function orderSizeLabel(order: any) {
  const { data: productRows } = await supabase.from('products').select('id, price');
  const priceById = new Map<string, number>((productRows || []).map((r: any) => [r.id, Number(r.price) || 0]));
  let pcs = 0;
  let sum = 0;
  Object.entries(order.items || {}).forEach(([pid, q]) => {
    const qty = Number(q) || 0;
    if (qty > 0) {
      pcs += qty;
      sum += qty * (priceById.get(pid) || 0);
    }
  });
  return `${pcs} шт · ${sum.toLocaleString('ru-RU')} ₸`;
}

// Accept/reject push. The submitter gets it addressed to them ("ваша заявка"); the Owner and
// the production managers get the same decision phrased as network news, with the point named
// and the order's size, so it reads on its own without opening the app. Sent to each Telegram
// id once even when the same person is both submitter and supervisor.
async function notifyOrderDecision(
  shopId: number,
  status: 'accepted' | 'rejected',
  order: any,
  { notifySupervisors = true }: { notifySupervisors?: boolean } = {}
) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) return;

  const { data: shopRow } = await supabase.from('shops').select('*').eq('id', shopId).maybeSingle();
  const shop = shopRow ? shopFromDb(shopRow) : null;
  const shopLabel = shop ? (shop.district || '').trim() || shop.address || `Точка №${shopId}` : `Точка №${shopId}`;
  const size = await orderSizeLabel(order);

  const send = makeSender(botToken, WEB_APP_URL);

  // What the point actually sent, versus what is being accepted. If someone edited the order
  // in between, the point has to hear it — otherwise they expect one delivery and get another.
  let changeNote = '';
  if (status === 'accepted') {
    const { data: lastSubmission } = await supabase
      .from('order_history')
      .select('items')
      .eq('shop_id', shopId)
      .order('submitted_at', { ascending: false })
      .limit(1);
    const submittedItems = lastSubmission?.[0]?.items || null;
    if (submittedItems) {
      const { data: productRows } = await supabase.from('products').select('id, name');
      const nameById = new Map<string, string>((productRows || []).map((r: any) => [r.id, r.name]));
      const changes = describeOrderChanges(submittedItems, order.items || {}, nameById);
      if (changes) {
        changeNote = `\n\n✏️ <b>Состав изменён перед приёмом:</b>\n${changes}`;
      }
    }
  }

  const submitterText =
    status === 'accepted'
      ? `✅ <b>Заявка принята</b>\n\nВаша заявка для точки «${shopLabel}» принята Управляющим Производством.\n${size}${changeNote}`
      : `❌ <b>Заявка отклонена</b>\n\nВаша заявка для точки «${shopLabel}» отклонена Управляющим Производством. Уточните детали у управляющего.\n${size}`;

  const teamText =
    status === 'accepted'
      ? `✅ <b>Заявка вашей точки принята</b>\n\n🏪 ${shopLabel}\n👤 ${order.managerName || '—'}\n📦 ${size}${changeNote}`
      : `❌ <b>Заявка вашей точки отклонена</b>\n\n🏪 ${shopLabel}\n👤 ${order.managerName || '—'}\n📦 ${size}\n\nУточните детали у управляющего.`;

  const supervisorText =
    status === 'accepted'
      ? `✅ <b>Заявка принята</b>\n\n🏪 ${shopLabel}\n👤 ${order.managerName || '—'}\n📦 ${size}`
      : `❌ <b>Заявка отклонена</b>\n\n🏪 ${shopLabel}\n👤 ${order.managerName || '—'}\n📦 ${size}`;

  // The person waiting on the answer first, so they're never held up by the rest of the list.
  await send(order.submittedByTelegramId, submitterText);
  // Then everyone else at that point and its territorial manager — an order is the point's,
  // not one person's, and the next shift needs to know it was decided.
  for (const chatId of await shopAudienceIds(shopId)) await send(chatId, teamText);
  if (notifySupervisors) {
    for (const chatId of supervisorRecipientIds()) await send(chatId, supervisorText);
  }
}

// До какого времени точки должны подать заявку. Хранится в app_settings — двигают его
// владелец и заведующий производством прямо из приложения. Пока настройки нет (или таблицы
// ещё нет) — прежние 10:30, чтобы ничего не ломалось.
const DEFAULT_ORDER_DEADLINE = '10:30';
const DEADLINE_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

async function getOrderDeadline(): Promise<string> {
  try {
    const { data, error } = await supabase.from('app_settings').select('value').eq('key', 'order_deadline').maybeSingle();
    if (error || !data || !DEADLINE_RE.test(data.value)) return DEFAULT_ORDER_DEADLINE;
    return data.value;
  } catch {
    return DEFAULT_ORDER_DEADLINE;
  }
}

// Same read, but for the automatic schedule specifically (runDeadlineSchedule) — never masks a
// failed read with the 10:30 default. A one-off Supabase hiccup on the once-a-minute tick used
// to fall back to "10:30", which is already in the past for nearly the whole business day, so
// that single bad tick immediately fired a real "дедлайн прошёл" blast to every lagging shop —
// a false alarm hours before the actual configured deadline. Returns null when the value
// genuinely can't be read right now; the caller skips that tick instead of guessing, and the
// next tick a minute later retries with a fresh read.
async function getOrderDeadlineStrict(): Promise<string | null> {
  try {
    const { data, error } = await supabase.from('app_settings').select('value').eq('key', 'order_deadline').maybeSingle();
    if (error) return null;
    if (!data || !DEADLINE_RE.test(data.value)) return DEFAULT_ORDER_DEADLINE;
    return data.value;
  } catch {
    return null;
  }
}

// Двигать дедлайн могут владелец и заведующий производством. Проверяем по подписи Telegram:
// своего пароля у заведующего нет, но он заходит через Telegram, и его id записан в staff.
async function canManageDeadline(initData: string): Promise<boolean> {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken || !initData) return false;
  const { valid, userId } = verifyTelegramInitData(initData, botToken);
  if (!valid || userId == null) return false;
  if (process.env.OWNER_TELEGRAM_ID && String(userId) === String(process.env.OWNER_TELEGRAM_ID)) return true;
  const { data } = await supabase.from('staff').select('position').eq('telegram_user_id', String(userId));
  return (data || []).some((r: any) => r.position === 'Заведующий производством');
}

const shopLabel = (s: any) => (s.district || '').trim() || s.address || `Точка №${s.id}`;

// Точки, где заявка на сегодня ещё не подана, и Telegram всех их сотрудников. Точка, которая
// уже подала, сюда не попадает — ей напоминать не о чем.
async function laggingShopRecipients() {
  const [{ data: shopRows }, { data: orderRows }, { data: staffRows }] = await Promise.all([
    supabase.from('shops').select('*'),
    supabase.from('orders').select('*').eq('order_date', almatyToday()),
    supabase.from('staff').select('*'),
  ]);
  const submitted = new Set(
    (orderRows || []).map(orderFromDb).filter((o: any) => o.status !== 'draft').map((o: any) => o.shopId)
  );
  const staff = (staffRows || []).map(staffFromDb);
  return (shopRows || [])
    .map(shopFromDb)
    .filter((s: any) => !submitted.has(s.id))
    .map((shop: any) => ({
      shop,
      chatIds: [
        ...new Set(
          staff
            .filter((m: any) => m.telegramUserId && m.shopId === shop.id)
            .map((m: any) => String(m.telegramUserId))
        ),
      ] as string[],
    }));
}

// «До конца приёма осталось …» — только сотрудникам точек, не подавших заявку. Руководству
// эти пять напоминаний не шлём: им хватает итогового сообщения после дедлайна.
async function remindBeforeDeadline(minutesLeft: number, deadline: string) {
  const targets = await laggingShopRecipients();
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) return targets;
  const send = makeSender(botToken, WEB_APP_URL);
  const jobs = targets.flatMap(({ shop, chatIds }) => {
    const text =
      `⏰ <b>До конца приёма заявок: ${formatMinutesLeft(minutesLeft)}</b>\n` +
      `Приём до ${deadline}.\n\n🏪 ${shopLabel(shop)}\n\n` +
      `Заявка на витрину ещё не подана — откройте приложение и отправьте её.`;
    return chatIds.map((id) => () => send(id, text));
  });
  // Пачками по 20: по одному на всю сеть — дольше, чем живёт функция Vercel, а все сразу —
  // упрёмся в ограничение Telegram на частоту сообщений.
  for (let i = 0; i < jobs.length; i += 20) {
    await Promise.all(jobs.slice(i, i + 20).map((job) => job()));
  }
  return targets;
}

// Напоминания по подвижному дедлайну: за 60/30/20/10/5 минут — не подавшим точкам, после
// дедлайна — итоговое (точкам, их территориальным и руководству). На бесплатном тарифе Vercel
// расписание бывает раз в сутки и с точностью до часа, поэтому сюда раз в минуту стучится
// планировщик базы, а решение «что пора отправить» принимает planDeadlineReminder.
// «Уже отправлено» — вставка строки в первичный ключ app_settings: второй одновременный вызов
// в неё упрётся и ничего не разошлёт.
// dryRun — ничего не отправляет и ничего не отмечает, только показывает, что и кому ушло бы;
// at (только вместе с dryRun) — «а что было бы в такое-то время».
async function runDeadlineSchedule({ dryRun = false, at }: { dryRun?: boolean; at?: string } = {}) {
  const deadline = await getOrderDeadlineStrict();
  if (deadline == null) return { action: 'не удалось прочитать дедлайн — тик пропущен, ничего не отправлено' };
  const today = almatyToday();
  const now = dryRun && at && DEADLINE_RE.test(at) ? at : timeNow();
  // Привязан к конкретному значению дедлайна (как и beforePrefix ниже) — если дедлайн двигали в
  // течение дня, «итоговое» для нового времени не блокируется отметкой, оставшейся от старого.
  const afterKey = `deadline_reminder_sent:${today}:${deadline}`;
  const beforePrefix = `deadline_prereminder:${today}:${deadline}:`;
  const { data: marks, error } = await supabase
    .from('app_settings')
    .select('key')
    .in('key', [afterKey, ...PRE_DEADLINE_OFFSETS.map((o) => beforePrefix + o)]);
  if (error) throw error;
  const keys = new Set((marks || []).map((r: any) => r.key));
  const sentBefore = new Set(PRE_DEADLINE_OFFSETS.filter((o) => keys.has(beforePrefix + o)));
  const plan = planDeadlineReminder(toMinutes(now), toMinutes(deadline), sentBefore, keys.has(afterKey));
  const base = { now, deadline, dryRun };
  if (!plan) return { ...base, action: 'ничего не нужно' };

  const preview = async () =>
    (await laggingShopRecipients()).map((t) => ({ shop: shopLabel(t.shop), recipients: t.chatIds.length }));

  if (plan.kind === 'before') {
    const what = `до конца приёма: ${formatMinutesLeft(plan.minutesLeft)}`;
    if (dryRun) return { ...base, action: `напомнить не подавшим — ${what}`, shops: await preview() };
    const { error: claimErr } = await supabase
      .from('app_settings')
      .insert({ key: beforePrefix + plan.offset, value: now });
    if (claimErr) {
      if (claimErr.code === '23505') return { ...base, action: 'уже отправлено' };
      throw claimErr;
    }
    const skipped = plan.markOffsets.filter((o) => o !== plan.offset);
    if (skipped.length > 0) {
      await supabase
        .from('app_settings')
        .upsert(
          skipped.map((o) => ({ key: beforePrefix + o, value: `пропущено: ушло «за ${plan.offset}»` })),
          { onConflict: 'key', ignoreDuplicates: true }
        );
    }
    const targets = await remindBeforeDeadline(plan.minutesLeft, deadline);
    return {
      ...base,
      action: `отправлено — ${what}`,
      shops: targets.length,
      recipients: targets.reduce((n, t) => n + t.chatIds.length, 0),
    };
  }

  if (dryRun) return { ...base, action: 'дедлайн прошёл — итоговое напоминание', shops: await preview() };
  const { error: claimErr } = await supabase.from('app_settings').insert({ key: afterKey, value: now });
  if (claimErr) {
    if (claimErr.code === '23505') return { ...base, action: 'уже отправлено' };
    throw claimErr;
  }
  const { lagging, shops } = await remindLaggingShops({ automatic: true });
  return { ...base, action: 'отправлено итоговое', lagging: lagging.length, total: shops.length };
}

// Who still hasn't ordered today, and telling the people who can do something about it.
// Shared by the manual "Напомнить отстающим" button and the automatic deadline run, so both
// behave identically — the button used to only write an in-app banner, which nobody sees
// unless they happen to open the app, which is exactly the case being chased here.
async function remindLaggingShops({ automatic }: { automatic: boolean }) {
  const ORDER_DEADLINE = await getOrderDeadline();
  const [{ data: shopRows }, { data: orderRows }, { data: staffRows }] = await Promise.all([
    supabase.from('shops').select('*'),
    supabase.from('orders').select('*').eq('order_date', almatyToday()),
    supabase.from('staff').select('*'),
  ]);

  const shops = (shopRows || []).map(shopFromDb);
  const submittedShopIds = new Set(
    (orderRows || [])
      .map(orderFromDb)
      .filter((o: any) => o.status !== 'draft')
      .map((o: any) => o.shopId)
  );
  const lagging = shops.filter((s: any) => !submittedShopIds.has(s.id));
  const label = (s: any) => (s.district || '').trim() || s.address || `Точка №${s.id}`;

  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (botToken && lagging.length > 0) {
    const send = makeSender(botToken, WEB_APP_URL);
    const staff = (staffRows || []).map(staffFromDb);
    const opener = automatic
      ? `⏰ <b>Дедлайн ${ORDER_DEADLINE} прошёл</b>`
      : `🔔 <b>Напоминание о заявке</b>`;

    // The points themselves — everyone who works there, since any of them can place it.
    for (const shop of lagging) {
      const text =
        `${opener}\n\n🏪 ${label(shop)}\n\nЗаявка на витрину ещё не подана. ` +
        `Откройте приложение и отправьте её.`;
      for (const member of staff) {
        if (member.telegramUserId && member.shopId === shop.id) {
          await send(String(member.telegramUserId), text);
        }
      }
    }

    // Each territorial manager gets only their own points — a list of somebody else's
    // shops is noise they can't act on.
    for (const member of staff) {
      if (!member.telegramUserId || member.role !== 'territorial_manager') continue;
      const mine = lagging.filter((s: any) => member.assignedShopIds?.includes(s.id));
      if (mine.length === 0) continue;
      await send(
        String(member.telegramUserId),
        `${opener}\n\nПо вашим точкам не подано заявок: <b>${mine.length}</b>\n\n` +
          mine.map((s: any) => `• ${label(s)}`).join('\n')
      );
    }

    // Supervision sees the whole network.
    const overview =
      `${opener}\n\nНе подали заявку: <b>${lagging.length}</b> из ${shops.length}\n\n` +
      lagging.slice(0, 30).map((s: any) => `• ${label(s)}`).join('\n') +
      (lagging.length > 30 ? `\n…и ещё ${lagging.length - 30}` : '');
    for (const chatId of supervisorRecipientIds()) await send(chatId, overview);
  }

  // Keep writing the in-app banner too — it's what a manager sees on opening the app.
  const timeStr = timeNow();
  const newNotifications = lagging.map((shop: any) => ({
    id: `notif-${Date.now()}-${shop.id}`,
    shopId: shop.id,
    shopName: shop.name,
    sentAt: timeStr,
    message: `🔔 Напоминание: пожалуйста, завершите и отправьте заявку на витрину до ${ORDER_DEADLINE}!`,
  }));
  if (newNotifications.length > 0) {
    const { error } = await supabase.from('notifications').insert(newNotifications.map(notificationToDb));
    if (error) console.error('Failed to write reminder notifications:', error);
  }

  return { lagging, shops };
}

// What changed between what a point sent and what was actually accepted. Returns null when
// nothing did, so the common case adds nothing to the message.
function describeOrderChanges(
  submittedItems: Record<string, any>,
  acceptedItems: Record<string, any>,
  productNameById: Map<string, string>
): string | null {
  const lines: string[] = [];
  const ids = new Set([...Object.keys(submittedItems || {}), ...Object.keys(acceptedItems || {})]);
  for (const id of ids) {
    const was = Number(submittedItems?.[id]) || 0;
    const now = Number(acceptedItems?.[id]) || 0;
    if (was === now) continue;
    const name = productNameById.get(id) || id;
    if (was === 0) lines.push(`• ${name}: добавлено ${now}`);
    else if (now === 0) lines.push(`• ${name}: убрано (было ${was})`);
    else lines.push(`• ${name}: ${was} → ${now}`);
  }
  return lines.length > 0 ? lines.join('\n') : null;
}

// The applicant finally hears back. Until now approval was silent: their device discovered it
// on its own next poll, and a rejection was never communicated at all.
async function notifyRegistrationDecision(request: any, status: 'approved' | 'rejected') {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken || !request?.telegramUserId) return;

  const send = makeSender(botToken, WEB_APP_URL);
  const text =
    status === 'approved'
      ? `✅ <b>Регистрация подтверждена</b>\n\n${request.name}, ваша заявка одобрена — приложение уже открыто для вас.\n\n` +
        `Откройте его и начинайте работать.`
      : `❌ <b>Заявка на регистрацию отклонена</b>\n\n${request.name}, управляющий отклонил вашу заявку. ` +
        `Уточните детали у управляющего и при необходимости подайте её заново.`;

  await send(request.telegramUserId, text);
}

async function notifyNewRegistrationRequests(requests: any[]) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  if (!botToken) return;

  const recipientIds = supervisorRecipientIds();
  if (recipientIds.size === 0) return;

  const webAppUrl = 'https://mc-bekary.vercel.app';

  for (const request of requests) {
    const points = request.requestedShopIds?.length
      ? request.requestedShopIds.map((id: number) => `№${id}`).join(', ')
      : `№${request.requestedShopId}`;
    const text =
      `🆕 <b>Новая заявка на регистрацию</b>\n\n` +
      `👤 ${request.name}\n` +
      `📞 ${request.phone || '—'}\n` +
      `💼 ${REGISTRATION_ROLE_LABELS[request.requestedRole] || request.requestedRole}\n` +
      `🏪 Точки: ${points}\n\n` +
      `Одобрить или отклонить — в разделе «Персонал» → «Заявки на регистрацию».`;

    for (const chatId of recipientIds) {
      await sendTelegramMessage(botToken, chatId, text, webAppUrl);
    }
  }
}

// Upserts the given rows into `table`, then deletes any existing row whose id is no
// longer present — the equivalent of "replace the whole table with this array", but
// without ever leaving the table transiently empty if something fails partway through.
async function replaceTable(table: string, idColumn: string, rows: Record<string, any>[]) {
  const newIds = rows.map((r) => r[idColumn]);
  if (rows.length > 0) {
    const { error } = await supabase.from(table).upsert(rows);
    if (error) throw error;
  }
  const { data: existing, error: selectError } = await supabase.from(table).select(idColumn);
  if (selectError) throw selectError;
  const idsToDelete = (existing || [])
    .map((r: any) => r[idColumn])
    .filter((id: any) => !newIds.includes(id));
  if (idsToDelete.length > 0) {
    const { error: deleteError } = await supabase.from(table).delete().in(idColumn, idsToDelete);
    if (deleteError) throw deleteError;
  }
}

// Initialize the Claude client lazily if ANTHROPIC_API_KEY is provided — both AI
// endpoints below fall back to an algorithmic report when it isn't, so this stays
// optional rather than throwing (unlike supabaseServer.ts, which is a hard requirement).
function getClaudeClient() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return null;
  }
  return new Anthropic({ apiKey });
}

// Премия за месяц (начисление сверх заработанного по табелю). Лежит в app_settings отдельной
// строкой на человека и месяц — две одновременные правки разных людей не затирают друг друга.
const bonusKey = (month: string, staffId: string) => `timesheet_bonus:${month}:${staffId}`;
async function loadBonuses(month: string, staffId?: string): Promise<Record<string, number>> {
  const prefix = `timesheet_bonus:${month}:`;
  const base = supabase.from('app_settings').select('key, value');
  const { data, error } = await (staffId ? base.eq('key', bonusKey(month, staffId)) : base.like('key', `${prefix}%`));
  if (error) {
    console.error('Failed to load bonuses:', error);
    return {};
  }
  const out: Record<string, number> = {};
  (data || []).forEach((r: any) => {
    const n = Number(r.value);
    if (Number.isFinite(n) && n !== 0) out[String(r.key).slice(prefix.length)] = n;
  });
  return out;
}

// Те, кого уже удалили, показываются только в месяцах до месяца удаления; остальные смены
// удалённых скрыты. Если таблицы архива ещё нет — работает как раньше.
async function splitFormerStaff(month: string, shifts: any[]) {
  const [{ data: liveRows }, archiveRes] = await Promise.all([
    supabase.from('staff').select('id'),
    supabase.from('staff_archive').select('*'),
  ]);
  const live = new Set((liveRows || []).map((r: any) => r.id));
  const monthOfIso = (iso: string) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' }).slice(0, 7);
  const former = (archiveRes.error ? [] : archiveRes.data || []).filter(
    (a: any) => !live.has(a.id) && a.deleted_at && monthOfIso(a.deleted_at) > month
  );
  const formerIds = new Set(former.map((a: any) => a.id));
  const visible = shifts.filter((x: any) => live.has(x.staff_id) || formerIds.has(x.staff_id));
  const withShifts = new Set(visible.map((x: any) => x.staff_id));
  return {
    visible,
    formerStaff: former
      .filter((a: any) => withShifts.has(a.id))
      .map((a: any) => ({ id: a.id, name: a.name, role: 'employee', shopId: null, position: a.position || undefined, shiftRate: Number(a.shift_rate) || 0 })),
  };
}

export function createApiApp() {
  const app = express();
  // Default express.json() limit is 100kb — too small for a product photo saved as a
  // base64 data URL (see handleDishPhotoSelected in CostingsManager.tsx). Raised to 8mb;
  // the client also compresses photos before upload, so this is a safety margin, not the
  // primary defense (Vercel's own serverless request limit is a hard ~4.5mb regardless).
  app.use(express.json({ limit: '8mb' }));

  app.get('/api/initial-data', async (req, res) => {
    try {
      const orderDeadlinePromise = getOrderDeadline();
      const [
        shops,
        products,
        orders,
        notifications,
        rawMaterials,
        rawCategoryDefs,
        semiFinished,
        semiCategoryDefs,
        dishCostings,
        dishCategoryDefs,
        checklistAssignments,
        checklistSummaryAssignments,
        staff,
        registrationRequests,
        rolePermissions,
        advanceRequests,
      ] = await Promise.all([
        supabase.from('shops').select('*'),
        supabase.from('products').select('*'),
        // Today only: yesterday's row is left in place but is not part of today's picture.
        supabase.from('orders').select('*').eq('order_date', almatyToday()),
        supabase.from('notifications').select('*').order('created_at', { ascending: false }),
        supabase.from('raw_materials').select('*'),
        supabase.from('raw_category_defs').select('*'),
        supabase.from('semi_finished').select('*'),
        supabase.from('semi_category_defs').select('*'),
        supabase.from('dish_costings').select('*'),
        supabase.from('dish_category_defs').select('*'),
        supabase.from('checklist_assignments').select('*'),
        supabase.from('checklist_summary_assignments').select('*'),
        supabase.from('staff').select('*'),
        supabase.from('registration_requests').select('*'),
        supabase.from('role_permissions').select('*'),
        supabase.from('advance_requests').select('*').order('created_at', { ascending: false }),
      ]);

      for (const r of [
        shops, products, orders, notifications, rawMaterials, rawCategoryDefs,
        semiFinished, semiCategoryDefs, dishCostings, dishCategoryDefs, checklistAssignments,
        staff, registrationRequests, rolePermissions, advanceRequests,
      ]) {
        if (r.error) throw r.error;
      }
      // checklist_summary_assignments is a newer, optional table — a database that hasn't run
      // that migration yet just gets "no summary overrides" (every department's summary mirrors
      // its production checklist, today's existing behavior) instead of a broken initial load.
      if (checklistSummaryAssignments.error) {
        console.warn(
          'checklist_summary_assignments unavailable (migration pending?):',
          checklistSummaryAssignments.error.message
        );
      }

      const ordersRecord: Record<number, any> = {};
      (orders.data || []).forEach((r) => {
        const o = orderFromDb(r);
        ordersRecord[o.shopId] = o;
      });

      const dishCostingsRecord: Record<string, any> = {};
      (dishCostings.data || []).forEach((r) => {
        const c = dishCostingFromDb(r);
        dishCostingsRecord[c.productId] = c;
      });

      const checklistAssignmentsRecord: Record<string, string[]> = {};
      (checklistAssignments.data || []).forEach((r: any) => {
        checklistAssignmentsRecord[r.department_key] = r.product_ids || [];
      });

      const checklistSummaryAssignmentsRecord: Record<string, string[]> = {};
      (checklistSummaryAssignments.data || []).forEach((r: any) => {
        checklistSummaryAssignmentsRecord[r.department_key] = r.product_ids || [];
      });

      res.json({
        shops: (shops.data || []).map(shopFromDb),
        products: (products.data || []).map(productFromDb),
        orders: ordersRecord,
        notifications: (notifications.data || []).map(notificationFromDb),
        rawMaterials: (rawMaterials.data || []).map(rawMaterialFromDb),
        rawCategoryDefs: (rawCategoryDefs.data || []).map((r: any) => ({ key: r.key, label: r.label })),
        semiFinishedList: (semiFinished.data || []).map(semiFinishedFromDb),
        semiCategoryDefs: (semiCategoryDefs.data || []).map((r: any) => ({ key: r.key, label: r.label })),
        dishCostings: dishCostingsRecord,
        dishCategoryDefs: (dishCategoryDefs.data || []).map((r: any) => ({ key: r.key, label: r.label })),
        checklistAssignments: checklistAssignmentsRecord,
        checklistSummaryAssignments: checklistSummaryAssignmentsRecord,
        staff: (staff.data || []).map(staffFromDb),
        registrationRequests: (registrationRequests.data || []).map(registrationRequestFromDb),
        rolePermissions: buildRolePermissions(rolePermissions.data || []),
        advanceRequests: (advanceRequests.data || []).map(advanceRequestFromDb),
        orderDeadline: await orderDeadlinePromise,
      });
    } catch (e) {
      console.error('Failed to load initial data:', e);
      res.status(500).json({ error: 'Failed to load initial data' });
    }
  });

  // Read the current permission matrix (defaults fill in for roles with no saved row)
  app.get('/api/role-permissions', async (req, res) => {
    try {
      const { data, error } = await supabase.from('role_permissions').select('*');
      if (error) throw error;
      res.json({ rolePermissions: buildRolePermissions(data || []) });
    } catch (e) {
      console.error('Failed to load role permissions:', e);
      res.status(500).json({ error: 'Failed to load role permissions' });
    }
  });

  // Owner-only: change what each role is allowed to do. Re-verifies the Telegram
  // identity server-side rather than trusting a client-sent "I am the owner" flag.
  app.post('/api/role-permissions', async (req, res) => {
    try {
      const { initData, permissions } = req.body;
      if (!requireOwner(initData)) {
        return res.status(403).json({ error: 'Only the Owner can change role permissions' });
      }
      const rows = (['admin', 'territorial'] as const)
        .filter((role) => permissions && permissions[role])
        .map((role) => ({ role, permissions: permissions[role] }));
      if (rows.length > 0) {
        const { error } = await supabase.from('role_permissions').upsert(rows);
        if (error) throw error;
      }
      const { data, error: readError } = await supabase.from('role_permissions').select('*');
      if (readError) throw readError;
      res.json({ success: true, rolePermissions: buildRolePermissions(data || []) });
    } catch (e) {
      console.error('Failed to update role permissions:', e);
      res.status(500).json({ error: 'Failed to update role permissions' });
    }
  });

  // Tells the client whether the Telegram user who opened the Mini App is the Owner —
  // verified server-side against a signed initData string, never the client's own claim.
  app.post('/api/auth/telegram-owner', (req, res) => {
    try {
      const { initData } = req.body;
      res.json({ isOwner: requireOwner(initData) });
    } catch (e) {
      console.error('Failed to verify Telegram owner:', e);
      res.status(500).json({ isOwner: false });
    }
  });

  // Telegram calls this itself (configured once via the Bot API's setWebhook, not from our
  // code) whenever the bot receives a message — in particular, the contact a person shares
  // via the "Поделиться номером" button in the registration flow. Authenticated by a shared
  // secret Telegram echoes back in a header, not by anything in the request body — anyone
  // could otherwise POST a fake phone number here.
  app.post('/api/telegram/webhook', async (req, res) => {
    // Telegram retries on anything but 200, so failures are logged and swallowed rather than
    // surfaced — a malformed/unexpected update should never turn into a retry storm.
    try {
      const expected = process.env.TELEGRAM_WEBHOOK_SECRET;
      const provided = req.headers['x-telegram-bot-api-secret-token'];
      if (!expected || provided !== expected) {
        return res.status(401).json({ ok: false });
      }
      const message = req.body?.message;
      const contact = message?.contact;
      // Telegram's "share phone number" button can only ever share the sender's own number —
      // this check is just belt-and-suspenders against a differently-shaped update.
      if (contact?.phone_number && contact?.user_id != null && String(message?.from?.id) === String(contact.user_id)) {
        const { error } = await supabase.from('telegram_contacts').upsert({
          telegram_user_id: String(contact.user_id),
          phone_number: String(contact.phone_number),
          first_name: contact.first_name || null,
          last_name: contact.last_name || null,
          received_at: new Date().toISOString(),
        });
        if (error) console.error('Failed to store Telegram contact:', error);
      }
      res.json({ ok: true });
    } catch (e) {
      console.error('Telegram webhook error:', e);
      res.json({ ok: true });
    }
  });

  // Polled by the registration screen after it asks Telegram for the user's phone number —
  // the actual number arrives asynchronously via the webhook above (a normal chat message to
  // the bot, not a response to this request), so the client has to ask "did it arrive yet?".
  app.post('/api/registration/contact-status', async (req, res) => {
    try {
      const botToken = process.env.TELEGRAM_BOT_TOKEN;
      const { initData } = req.body || {};
      if (!botToken) return res.json({ ready: false });
      const { valid, userId } = verifyTelegramInitData(initData, botToken);
      if (!valid || userId == null) {
        return res.status(400).json({ ready: false, error: 'invalid initData' });
      }
      const { data, error } = await supabase
        .from('telegram_contacts')
        .select('*')
        .eq('telegram_user_id', String(userId))
        .maybeSingle();
      if (error) throw error;
      if (!data) return res.json({ ready: false });
      res.json({
        ready: true,
        phone: data.phone_number,
        firstName: data.first_name || undefined,
        lastName: data.last_name || undefined,
      });
    } catch (e) {
      console.error('Failed to check contact status:', e);
      res.status(500).json({ ready: false });
    }
  });

  // Persist the raw materials catalog (add/edit/delete raw ingredients)
  app.post('/api/raw-materials', async (req, res) => {
    try {
      if (Array.isArray(req.body?.rawMaterials)) {
        await replaceTable('raw_materials', 'id', req.body.rawMaterials.map(rawMaterialToDb));
      }
      const { data, error } = await supabase.from('raw_materials').select('*');
      if (error) throw error;
      res.json({ success: true, rawMaterials: (data || []).map(rawMaterialFromDb) });
    } catch (e) {
      console.error('Failed to save raw materials:', e);
      res.status(500).json({ error: 'Failed to save raw materials' });
    }
  });

  // Persist custom raw material categories
  app.post('/api/raw-category-defs', async (req, res) => {
    try {
      if (Array.isArray(req.body?.rawCategoryDefs)) {
        await replaceTable('raw_category_defs', 'key', req.body.rawCategoryDefs);
      }
      const { data, error } = await supabase.from('raw_category_defs').select('*');
      if (error) throw error;
      res.json({ success: true, rawCategoryDefs: data || [] });
    } catch (e) {
      console.error('Failed to save raw category defs:', e);
      res.status(500).json({ error: 'Failed to save raw category defs' });
    }
  });

  // Persist the semi-finished category registry (lets the Owner/Admin add new categories,
  // not just filter by whatever categories happen to already be in use)
  app.post('/api/semi-category-defs', async (req, res) => {
    try {
      if (Array.isArray(req.body?.semiCategoryDefs)) {
        await replaceTable('semi_category_defs', 'key', req.body.semiCategoryDefs);
      }
      const { data, error } = await supabase.from('semi_category_defs').select('*');
      if (error) throw error;
      res.json({ success: true, semiCategoryDefs: data || [] });
    } catch (e) {
      console.error('Failed to save semi category defs:', e);
      res.status(500).json({ error: 'Failed to save semi category defs' });
    }
  });

  // Persist the dish (Product) category registry
  app.post('/api/dish-category-defs', async (req, res) => {
    try {
      if (Array.isArray(req.body?.dishCategoryDefs)) {
        await replaceTable('dish_category_defs', 'key', req.body.dishCategoryDefs);
      }
      const { data, error } = await supabase.from('dish_category_defs').select('*');
      if (error) throw error;
      res.json({ success: true, dishCategoryDefs: data || [] });
    } catch (e) {
      console.error('Failed to save dish category defs:', e);
      res.status(500).json({ error: 'Failed to save dish category defs' });
    }
  });

  // Persist the semi-finished products catalog
  app.post('/api/semi-finished', async (req, res) => {
    try {
      if (Array.isArray(req.body?.semiFinishedList)) {
        await replaceTable('semi_finished', 'id', req.body.semiFinishedList.map(semiFinishedToDb));
      }
      const { data, error } = await supabase.from('semi_finished').select('*');
      if (error) throw error;
      res.json({ success: true, semiFinishedList: (data || []).map(semiFinishedFromDb) });
    } catch (e) {
      console.error('Failed to save semi-finished list:', e);
      res.status(500).json({ error: 'Failed to save semi-finished list' });
    }
  });

  // Persist dish costings (semi-finished + raw ingredients used per dish)
  app.post('/api/dish-costings', async (req, res) => {
    try {
      if (req.body?.dishCostings && typeof req.body.dishCostings === 'object') {
        const rows = Object.values(req.body.dishCostings).map(dishCostingToDb);
        await replaceTable('dish_costings', 'product_id', rows);
      }
      const { data, error } = await supabase.from('dish_costings').select('*');
      if (error) throw error;
      const record: Record<string, any> = {};
      (data || []).forEach((r) => {
        const c = dishCostingFromDb(r);
        record[c.productId] = c;
      });
      res.json({ success: true, dishCostings: record });
    } catch (e) {
      console.error('Failed to save dish costings:', e);
      res.status(500).json({ error: 'Failed to save dish costings' });
    }
  });

  // Persist which products are assigned to each production checklist
  app.post('/api/checklist-assignments', async (req, res) => {
    try {
      if (req.body?.checklistAssignments && typeof req.body.checklistAssignments === 'object') {
        const rows = Object.entries(req.body.checklistAssignments).map(([key, ids]) => ({
          department_key: key,
          product_ids: ids,
        }));
        await replaceTable('checklist_assignments', 'department_key', rows);
      }
      const { data, error } = await supabase.from('checklist_assignments').select('*');
      if (error) throw error;
      const record: Record<string, string[]> = {};
      (data || []).forEach((r: any) => {
        record[r.department_key] = r.product_ids || [];
      });
      res.json({ success: true, checklistAssignments: record });
    } catch (e) {
      console.error('Failed to save checklist assignments:', e);
      res.status(500).json({ error: 'Failed to save checklist assignments' });
    }
  });

  // Persist which products are assigned to each department's *summary* ("по точкам") table —
  // independent from /api/checklist-assignments above, so a dish can be prepped by one
  // department's checklist but tallied under a different department in the summary. A
  // department with no row here simply has no override; the client falls back to mirroring its
  // production assignment (see PrintChecklistsModal's summaryAssignedIds).
  app.post('/api/checklist-summary-assignments', async (req, res) => {
    try {
      if (req.body?.checklistSummaryAssignments && typeof req.body.checklistSummaryAssignments === 'object') {
        const rows = Object.entries(req.body.checklistSummaryAssignments).map(([key, ids]) => ({
          department_key: key,
          product_ids: ids,
        }));
        await replaceTable('checklist_summary_assignments', 'department_key', rows);
      }
      const { data, error } = await supabase.from('checklist_summary_assignments').select('*');
      if (error) throw error;
      const record: Record<string, string[]> = {};
      (data || []).forEach((r: any) => {
        record[r.department_key] = r.product_ids || [];
      });
      res.json({ success: true, checklistSummaryAssignments: record });
    } catch (e) {
      console.error('Failed to save checklist summary assignments:', e);
      res.status(500).json({ error: 'Failed to save checklist summary assignments' });
    }
  });

  // Persist the coffee shop list (new points, address/manager edits, territorial manager assignment)
  app.post('/api/shops', async (req, res) => {
    try {
      if (Array.isArray(req.body?.shops)) {
        await replaceTable('shops', 'id', req.body.shops.map(shopToDb));
      }
      const { data, error } = await supabase.from('shops').select('*');
      if (error) throw error;
      res.json({ success: true, shops: (data || []).map(shopFromDb) });
    } catch (e) {
      console.error('Failed to save shops:', e);
      res.status(500).json({ error: 'Failed to save shops' });
    }
  });

  // Persist the product/menu catalog (photo, category, price edits)
  // Только каталог — чтобы открытый экран заказа мог его обновлять, не перекачивая все таблицы.
  app.get('/api/products', async (_req, res) => {
    try {
      const { data, error } = await supabase.from('products').select('*');
      if (error) throw error;
      res.json({ products: (data || []).map(productFromDb) });
    } catch (e) {
      console.error('Failed to load products:', e);
      res.status(500).json({ error: 'Failed to load products' });
    }
  });

  app.post('/api/products', async (req, res) => {
    try {
      if (Array.isArray(req.body?.products)) {
        // Сервер заменяет каталог целиком тем, что прислали. Через интерфейс блюда удаляют по
        // одному, поэтому если в присланном списке разом нет заметной части каталога — это почти
        // наверняка устаревший или встроенный демо-список с устройства, которое не загрузилось,
        // а не чьё-то решение. Такой список не применяем, чтобы не стереть настоящий каталог.
        const { data: existingRows, error: existingError } = await supabase.from('products').select('id');
        if (existingError) throw existingError;
        const incomingIds = new Set(req.body.products.map((p: any) => p?.id));
        const wouldDelete = (existingRows || []).filter((r: any) => !incomingIds.has(r.id)).length;
        const existingCount = (existingRows || []).length;
        if (wouldDelete >= 3 && wouldDelete > existingCount * 0.2) {
          console.error(`Refused products replace: would delete ${wouldDelete} of ${existingCount}`);
          return res.status(409).json({
            error: `Сохранение отклонено: оно удалило бы сразу ${wouldDelete} из ${existingCount} блюд. Обновите приложение и попробуйте ещё раз.`,
          });
        }
        await replaceTable('products', 'id', req.body.products.map(productToDb));
      }
      const { data, error } = await supabase.from('products').select('*');
      if (error) throw error;
      res.json({ success: true, products: (data || []).map(productFromDb) });
    } catch (e) {
      console.error('Failed to save products:', e);
      res.status(500).json({ error: 'Failed to save products' });
    }
  });

  // Save a single dish photo: uploads it to Supabase Storage and points that one product's
  // image_url at the resulting public URL — a targeted single-row update, not a full-array
  // replace via POST /api/products above. Photos used to be saved as base64 straight into
  // image_url, which made every /api/products and /api/initial-data response several MB (the
  // catalog is polled every 60s while a manager has the order screen open) and blew through
  // Vercel's Fast Origin Transfer allowance — see scripts/migrate-photos-to-storage.mjs for the
  // one-time migration of photos that already existed before this endpoint.
  const PRODUCT_PHOTOS_BUCKET = 'product-photos';
  app.post('/api/products/:id/photo', async (req, res) => {
    try {
      const productId = String(req.params.id);
      const dataUrl = String(req.body?.dataUrl || '');
      const match = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl);
      if (!match) return res.status(400).json({ error: 'dataUrl must be a base64 data URL' });
      const mime = match[1];
      const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
      const buffer = Buffer.from(match[2], 'base64');
      const path = `${productId}.${ext}`;

      const { error: uploadError } = await supabase.storage
        .from(PRODUCT_PHOTOS_BUCKET)
        .upload(path, buffer, { contentType: mime, upsert: true, cacheControl: '31536000' });
      if (uploadError) throw uploadError;

      const { data: pub } = supabase.storage.from(PRODUCT_PHOTOS_BUCKET).getPublicUrl(path);
      // Cache-busting query so every device's <img> actually reloads the new photo — the file
      // name itself doesn't change on a re-upload (upsert), only its contents.
      const imageUrl = `${pub.publicUrl}?v=${Date.now()}`;

      const { error: updateError } = await supabase.from('products').update({ image_url: imageUrl }).eq('id', productId);
      if (updateError) throw updateError;

      res.json({ success: true, imageUrl });
    } catch (e) {
      console.error('Failed to save product photo:', e);
      res.status(500).json({ error: 'Failed to save product photo' });
    }
  });

  // Persist the staff roster.
  // Replaces the WHOLE table with what the caller sends — so it must only ever be used by a
  // caller holding a complete, fresh list. The app itself no longer uses it: every add/edit
  // goes through /api/staff/upsert below, because two devices writing whole arrays silently
  // delete each other's rows (that is what cost several people their records on 2026-09-17).
  app.post('/api/staff', async (req, res) => {
    try {
      if (Array.isArray(req.body?.staff)) {
        await replaceTable('staff', 'id', req.body.staff.map(staffToDb));
      }
      const { data, error } = await supabase.from('staff').select('*');
      if (error) throw error;
      res.json({ success: true, staff: (data || []).map(staffFromDb) });
    } catch (e) {
      console.error('Failed to save staff:', e);
      res.status(500).json({ error: 'Failed to save staff' });
    }
  });

  // Employee photo for their cabinet: uploaded to Storage, only the short URL goes into staff —
  // same reason as product photos (base64 in a row gets re-sent with every staff read). The file
  // name carries a timestamp so the URL isn't guessable from the staff id alone and a new photo
  // never shows a device's cached old one.
  const STAFF_PHOTOS_BUCKET = 'staff-photos';
  app.post('/api/staff/:id/photo', async (req, res) => {
    try {
      const staffId = String(req.params.id);
      const match = /^data:([^;]+);base64,(.+)$/s.exec(String(req.body?.dataUrl || ''));
      if (!match) return res.status(400).json({ error: 'dataUrl must be a base64 data URL' });
      const mime = match[1];
      const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
      const path = `${staffId}-${Date.now()}.${ext}`;

      const { data: existing, error: findError } = await supabase.from('staff').select('photo_url').eq('id', staffId).maybeSingle();
      if (findError) throw findError;
      if (!existing) return res.status(404).json({ error: 'Сотрудник не найден' });

      const { error: uploadError } = await supabase.storage
        .from(STAFF_PHOTOS_BUCKET)
        .upload(path, Buffer.from(match[2], 'base64'), { contentType: mime, cacheControl: '31536000' });
      if (uploadError) throw uploadError;
      const { data: pub } = supabase.storage.from(STAFF_PHOTOS_BUCKET).getPublicUrl(path);

      const { error: updateError } = await supabase.from('staff').update({ photo_url: pub.publicUrl }).eq('id', staffId);
      if (updateError) throw updateError;

      // The previous file is now unreferenced — best effort, a leftover file harms nothing.
      const oldPath = String(existing.photo_url || '').split(`/${STAFF_PHOTOS_BUCKET}/`)[1];
      if (oldPath) supabase.storage.from(STAFF_PHOTOS_BUCKET).remove([oldPath]).catch(() => {});

      const { data, error: readError } = await supabase.from('staff').select('*');
      if (readError) throw readError;
      res.json({ success: true, photoUrl: pub.publicUrl, staff: (data || []).map(staffFromDb) });
    } catch (e) {
      console.error('Failed to save staff photo:', e);
      res.status(500).json({ error: 'Не удалось сохранить фото' });
    }
  });

  // Add or change specific people without touching anyone else. Takes one member or several
  // (reassigning a point's territorial manager moves it between two records at once).
  app.post('/api/staff/upsert', async (req, res) => {
    try {
      const incoming = Array.isArray(req.body?.staff)
        ? req.body.staff
        : req.body?.staff
        ? [req.body.staff]
        : null;
      if (!incoming || incoming.length === 0) {
        return res.status(400).json({ error: 'staff is required' });
      }
      const { error } = await supabase.from('staff').upsert(incoming.map(staffToDb));
      if (error) throw error;
      const { data, error: readError } = await supabase.from('staff').select('*');
      if (readError) throw readError;
      res.json({ success: true, staff: (data || []).map(staffFromDb) });
    } catch (e) {
      console.error('Failed to upsert staff:', e);
      res.status(500).json({ error: 'Failed to upsert staff' });
    }
  });

  // The device asks about its own person only: one small row instead of the whole staff table
  // (every registered phone polls this, so it has to stay tiny). found:false is sent only when the
  // query itself succeeded and there is no such row — an error is a 500, never "deleted".
  app.get('/api/staff-status', async (req, res) => {
    try {
      const id = String(req.query.id || '');
      if (!id) return res.status(400).json({ error: 'id is required' });
      const { data, error } = await supabase.from('staff').select('*').eq('id', id).maybeSingle();
      if (error) throw error;
      res.json(data ? { found: true, staff: staffFromDb(data) } : { found: false });
    } catch (e) {
      console.error('Failed to read staff status:', e);
      res.status(500).json({ error: 'Failed to read staff status' });
    }
  });

  app.delete('/api/staff/:staffId', async (req, res) => {
    try {
      // Перед удалением запоминаем, кто это был (имя, должность, ставка): смены и авансы прошлых
      // месяцев остаются в базе, и табель прошлых месяцев по-прежнему показывает этого человека.
      // Если таблицы архива ещё нет — удаляем как раньше, ничего не ломая.
      try {
        const { data: person } = await supabase.from('staff').select('id, name, position, shift_rate').eq('id', String(req.params.staffId)).maybeSingle();
        if (person) {
          const { error: archiveError } = await supabase.from('staff_archive').upsert({
            id: person.id,
            name: person.name,
            position: person.position || null,
            shift_rate: Number(person.shift_rate) || 0,
            deleted_at: new Date().toISOString(),
          });
          if (archiveError) console.error('Could not archive a deleted staff member (run the staff_archive SQL):', archiveError.message);
        }
      } catch (archiveErr) {
        console.error('Archive step failed, deleting anyway:', archiveErr);
      }
      const { error } = await supabase.from('staff').delete().eq('id', String(req.params.staffId));
      if (error) throw error;
      const { data, error: readError } = await supabase.from('staff').select('*');
      if (readError) throw readError;
      res.json({ success: true, staff: (data || []).map(staffFromDb) });
    } catch (e) {
      console.error('Failed to delete a staff member:', e);
      res.status(500).json({ error: 'Failed to delete staff member' });
    }
  });

  // Remembers where to reach one staff member. Sent by their own device on startup, which
  // covers everyone who registered before the id was captured at registration time. The id is
  // unverified — the same standard as submittedByTelegramId — because it only ever decides
  // where a notification goes, never what anyone is allowed to do.
  app.post('/api/staff/telegram-link', async (req, res) => {
    try {
      const { staffId, telegramUserId } = req.body || {};
      if (!staffId || !telegramUserId) {
        return res.status(400).json({ error: 'staffId and telegramUserId are required' });
      }
      const { error } = await supabase
        .from('staff')
        .update({ telegram_user_id: String(telegramUserId) })
        .eq('id', String(staffId));
      if (error) throw error;
      res.json({ success: true });
    } catch (e) {
      console.error('Failed to link a Telegram id to a staff member:', e);
      res.status(500).json({ error: 'Failed to link Telegram id' });
    }
  });

  // A brand-new device/browser has no localStorage, so RegistrationGate treats it as never
  // registered — even for someone already approved, who just opened from a laptop instead of
  // their phone. Before making them fill the form again, check whether their real (Telegram-
  // verified, not client-claimed) id already has an approved staff record; if so, the caller
  // can grant this device access outright. Found via real data: one production manager alone
  // had re-registered 4 times this way, and 5 other people at least once each.
  app.post('/api/registration/recognize', async (req, res) => {
    try {
      const { initData } = req.body || {};
      const botToken = process.env.TELEGRAM_BOT_TOKEN;
      if (!botToken || !initData) return res.json({ staff: null });
      const { valid, userId } = verifyTelegramInitData(String(initData), botToken);
      if (!valid || userId == null) return res.json({ staff: null });
      const { data, error } = await supabase
        .from('staff')
        .select('*')
        .eq('telegram_user_id', String(userId))
        .order('id', { ascending: false })
        .limit(1);
      if (error) throw error;
      const row = (data || [])[0];
      res.json({ staff: row ? staffFromDb(row) : null });
    } catch (e) {
      console.error('Failed to recognize staff by Telegram id:', e);
      res.status(500).json({ staff: null });
    }
  });

  // One person submits their own registration. Writes exactly their row: during a hiring push
  // a dozen phones register within minutes, each holding a list loaded when it opened the app,
  // and a whole-table write from any of them erases everyone who registered since. That is what
  // stranded several people on 2026-09-17 — their request vanished while their phone kept
  // showing "заявка на рассмотрении" and the Owner never saw them at all.
  app.post('/api/registration-requests/submit', async (req, res) => {
    try {
      const request = req.body?.request;
      if (!request?.id || !request?.name) {
        return res.status(400).json({ error: 'request with id and name is required' });
      }
      // Trusting the client's timestamp is how this already worked (it always sends one) —
      // stamped here too so a caller that doesn't (a test, a future client change) gets a
      // real row instead of a 500 from the not-null column.
      const withDefaults = { ...request, submittedAt: request.submittedAt || timeNow(), status: request.status || 'pending' };
      const { error } = await supabase
        .from('registration_requests')
        .upsert(registrationRequestToDb(withDefaults));
      if (error) throw error;

      notifyNewRegistrationRequests([withDefaults]).catch((e) =>
        console.error('Failed to send registration notifications:', e)
      );
      res.json({ success: true });
    } catch (e) {
      console.error('Failed to submit a registration request:', e);
      res.status(500).json({ error: 'Failed to submit registration request' });
    }
  });

  // The decision on one request (approve/reject), or an edit to its point/role before deciding.
  // Reads the stored status first so the applicant is notified exactly once, on the real
  // pending -> decided transition, however many times the screen re-saves afterwards.
  app.patch('/api/registration-requests/:requestId', async (req, res) => {
    try {
      const requestId = String(req.params.requestId);
      const { data: existing, error: readError } = await supabase
        .from('registration_requests')
        .select('*')
        .eq('id', requestId)
        .maybeSingle();
      if (readError) throw readError;
      if (!existing) return res.status(404).json({ error: 'Registration request not found' });

      const updates = req.body?.updates || {};
      const patch: Record<string, unknown> = {};
      if (updates.status !== undefined) patch.status = updates.status;
      if (updates.requestedShopId !== undefined) patch.requested_shop_id = updates.requestedShopId;
      if (updates.requestedShopIds !== undefined) patch.requested_shop_ids = updates.requestedShopIds;
      if (updates.requestedRole !== undefined) patch.requested_role = updates.requestedRole;
      if (updates.requestedPosition !== undefined) patch.requested_position = updates.requestedPosition;
      if (updates.name !== undefined) patch.name = updates.name;
      if (updates.phone !== undefined) patch.phone = updates.phone;
      if (Object.keys(patch).length === 0) {
        return res.status(400).json({ error: 'updates is required' });
      }

      const { data: updated, error } = await supabase
        .from('registration_requests')
        .update(patch)
        .eq('id', requestId)
        .select('*')
        .maybeSingle();
      if (error) throw error;

      const decided =
        existing.status === 'pending' && (patch.status === 'approved' || patch.status === 'rejected');
      if (decided) {
        notifyRegistrationDecision(registrationRequestFromDb(updated), patch.status as any).catch((e) =>
          console.error('Failed to notify about a registration decision:', e)
        );
      }
      res.json({ success: true, request: registrationRequestFromDb(updated) });
    } catch (e) {
      console.error('Failed to update a registration request:', e);
      res.status(500).json({ error: 'Failed to update registration request' });
    }
  });

  // One request by id — what the waiting screen polls, instead of refetching all 11 tables.
  app.get('/api/registration-requests/:requestId', async (req, res) => {
    try {
      const { data, error } = await supabase
        .from('registration_requests')
        .select('*')
        .eq('id', String(req.params.requestId))
        .maybeSingle();
      if (error) throw error;
      res.json({ request: data ? registrationRequestFromDb(data) : null });
    } catch (e) {
      console.error('Failed to read a registration request:', e);
      res.status(500).json({ error: 'Failed to read registration request' });
    }
  });

  // A shop-floor employee asking to be paid part of what the timesheet already shows them as
  // having earned, ahead of the normal payday. Same row-level-write shape as registration
  // requests above — one person's own submission, never a whole-table replace.
  // An advance may be at most 70% of what the timesheet shows as earned this month, minus
  // advances already asked for this month (approved or still pending). Computed here so the
  // employee's form and the check on submit use exactly the same numbers.
  const ADVANCE_SHARE = 0.7;
  async function advanceLimitFor(staffId: string) {
    const today = almatyToday();
    const month = today.slice(0, 7);
    const [y, m] = month.split('-').map(Number);
    const nextMonth = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`;
    const { startIso } = almatyDayRangeUtc(`${month}-01`);
    const { startIso: endIso } = almatyDayRangeUtc(nextMonth);
    const [staffR, shiftsR, advR] = await Promise.all([
      supabase.from('staff').select('name, position, shift_rate').eq('id', staffId).maybeSingle(),
      supabase.from('shifts').select('*').eq('staff_id', staffId).gte('work_date', `${month}-01`).lt('work_date', nextMonth),
      supabase
        .from('advance_requests')
        .select('amount, status')
        .eq('staff_id', staffId)
        .in('status', ['approved', 'pending'])
        .gte('created_at', startIso)
        .lt('created_at', endIso),
    ]);
    for (const r of [staffR, shiftsR, advR]) if (r.error) throw r.error;
    const earned = (shiftsR.data || []).reduce((n: number, s: any) => n + (Number(s.rate) || 0), 0);
    const alreadyRequested = (advR.data || []).reduce((n: number, a: any) => n + (Number(a.amount) || 0), 0);
    return {
      month,
      name: staffR.data?.name || '',
      position: staffR.data?.position || '',
      rate: Number(staffR.data?.shift_rate) || 0,
      shifts: (shiftsR.data || []).reduce((n: number, s: any) => n + (Number(s.units ?? 1) || 1), 0),
      earned,
      alreadyRequested,
      limit: Math.max(0, Math.floor(earned * ADVANCE_SHARE) - alreadyRequested),
    };
  }

  app.get('/api/advance-requests/limit', async (req, res) => {
    try {
      const staffId = String(req.query.staffId || '');
      if (!staffId) return res.status(400).json({ error: 'staffId is required' });
      res.json(await advanceLimitFor(staffId));
    } catch (e) {
      console.error('Failed to compute advance limit:', e);
      res.status(500).json({ error: 'Failed to compute advance limit' });
    }
  });

  const fmtTenge = (n: number) => `${Math.round(Number(n) || 0).toLocaleString('ru-RU')} ₸`;

  async function notifyNewAdvanceRequest(request: any, info: Awaited<ReturnType<typeof advanceLimitFor>>) {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) return;
    const recipientIds = supervisorRecipientIds();
    if (recipientIds.size === 0) return;
    const text =
      `💸 <b>Заявка на аванс</b>\n\n` +
      `👤 ${request.staffName}${info.position ? ` — ${info.position}` : ''}\n` +
      `💰 Просит: <b>${fmtTenge(request.amount)}</b>\n` +
      `📊 Заработано в этом месяце: ${fmtTenge(info.earned)} (${info.shifts} смен × ${fmtTenge(info.rate)})\n` +
      `📱 Kaspi: ${request.kaspiPhone}\n` +
      (request.kaspiName ? `🧾 Получатель: ${request.kaspiName}\n` : '') +
      `\nОдобрить или отклонить — в разделе «Авансы».`;
    for (const chatId of recipientIds) {
      await sendTelegramMessage(botToken, chatId, text, WEB_APP_URL);
    }
  }

  async function notifyAdvanceDecision(request: any, status: 'approved' | 'rejected') {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) return;
    const { data: staffRow } = await supabase
      .from('staff')
      .select('telegram_user_id')
      .eq('id', request.staffId)
      .maybeSingle();
    const chatId = staffRow?.telegram_user_id;
    if (!chatId) return;
    const text =
      status === 'approved'
        ? `✅ <b>Аванс одобрен</b>\n\n${fmtTenge(request.amount)} переведут на Kaspi ${request.kaspiPhone}` +
          (request.kaspiName ? ` (${request.kaspiName})` : '') +
          '.'
        : `❌ <b>Заявка на аванс отклонена</b>\n\n${fmtTenge(request.amount)} — уточните детали у управляющего.`;
    await sendTelegramMessage(botToken, chatId, text, WEB_APP_URL);
  }

  app.post('/api/advance-requests/submit', async (req, res) => {
    try {
      const request = req.body?.request;
      const amount = Math.round(Number(request?.amount));
      const phoneDigits = String(request?.kaspiPhone || '').replace(/\D/g, '');
      const kaspiName = String(request?.kaspiName || '').trim();
      if (!request?.id || !request?.staffId) {
        return res.status(400).json({ error: 'Не хватает данных заявки' });
      }
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ error: 'Укажите сумму аванса' });
      }
      if (phoneDigits.length < 10) {
        return res.status(400).json({ error: 'Укажите номер Kaspi полностью' });
      }
      if (!kaspiName) {
        return res.status(400).json({ error: 'Укажите имя получателя в Kaspi' });
      }
      const info = await advanceLimitFor(String(request.staffId));
      if (amount > info.limit) {
        return res.status(400).json({
          error: `Можно запросить не больше ${fmtTenge(info.limit)} — это 70% заработанного (${fmtTenge(info.earned)})` +
            (info.alreadyRequested ? ` минус уже запрошенные ${fmtTenge(info.alreadyRequested)}` : ''),
          limit: info.limit,
        });
      }

      const withDefaults = {
        ...request,
        amount,
        kaspiPhone: String(request.kaspiPhone).trim(),
        kaspiName,
        staffName: request.staffName || info.name,
        submittedAt: request.submittedAt || timeNow(),
        status: 'pending',
      };
      let { error } = await supabase.from('advance_requests').upsert(advanceRequestToDb(withDefaults));
      // The kaspi_name column is newer than the table — until it's added, keep the request
      // anyway (the name still reaches management in the Telegram message below).
      if (error && /kaspi_name/.test(String(error.message || ''))) {
        const { kaspiName: _drop, ...withoutName } = withDefaults;
        ({ error } = await supabase.from('advance_requests').upsert(advanceRequestToDb(withoutName)));
      }
      if (error) throw error;
      notifyNewAdvanceRequest(withDefaults, info).catch((e) =>
        console.error('Failed to notify about a new advance request:', e)
      );
      res.json({ success: true });
    } catch (e) {
      console.error('Failed to submit an advance request:', e);
      res.status(500).json({ error: 'Не удалось отправить заявку' });
    }
  });

  // Approved advances for a month as an Excel file — the same list as the «Одобренные» table.
  app.get('/api/advance-requests/export.xlsx', async (req, res) => {
    try {
      const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : almatyToday().slice(0, 7);
      const [y, m] = month.split('-').map(Number);
      const nextMonth = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`;
      const { startIso } = almatyDayRangeUtc(`${month}-01`);
      const { startIso: endIso } = almatyDayRangeUtc(nextMonth);
      const [advR, staffR] = await Promise.all([
        supabase
          .from('advance_requests')
          .select('*')
          .eq('status', 'approved')
          .gte('created_at', startIso)
          .lt('created_at', endIso)
          .order('created_at', { ascending: true }),
        supabase.from('staff').select('id, position, name'),
      ]);
      if (advR.error) throw advR.error;
      const positionById = new Map((staffR.data || []).map((s: any) => [s.id, s.position || '']));
      const nameById = new Map((staffR.data || []).map((s: any) => [s.id, s.name || '']));
      // Несколько одобренных заявок одного человека за месяц — одной строкой с общей суммой.
      const rows = mergeApprovedAdvances((advR.data || []).map(advanceRequestFromDb)).sort((a: any, b: any) =>
        String(a.createdAt).localeCompare(String(b.createdAt))
      );

      const wb = new ExcelJS.Workbook();
      wb.creator = 'Master Bakery';
      const ws = wb.addWorksheet('Авансы', {
        pageSetup: { paperSize: 9, orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
      });
      const monthLabel = new Date(`${month}-15T12:00:00+05:00`).toLocaleDateString('ru-RU', { month: 'long', year: 'numeric', timeZone: 'Asia/Almaty' });
      ws.addRow([`Одобренные авансы — ${monthLabel}`]).font = { bold: true, size: 14 };
      ws.addRow([]);
      const head = ws.addRow(['№', 'Дата', 'ФИО', 'Должность', 'Сумма, ₸', 'Номер Kaspi', 'Получатель Kaspi']);
      head.font = { bold: true };
      head.eachCell((c) => {
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9EAD3' } };
        c.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
      });
      let total = 0;
      rows.forEach((r: any, i: number) => {
        total += r.amount;
        const date = r.createdAt ? new Date(r.createdAt).toLocaleDateString('ru-RU', { timeZone: 'Asia/Almaty' }) : '';
        const row = ws.addRow([i + 1, date, nameById.get(r.staffId) || r.staffName, positionById.get(r.staffId) || '', r.amount, r.kaspiPhone, r.kaspiName || '']);
        row.getCell(5).numFmt = '#,##0';
        row.eachCell((c) => {
          c.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        });
      });
      const foot = ws.addRow(['', '', 'ИТОГО', '', total, '', '']);
      foot.font = { bold: true };
      foot.getCell(5).numFmt = '#,##0';
      [6, 12, 28, 24, 14, 18, 26].forEach((w, i) => (ws.getColumn(i + 1).width = w));

      const buffer = await wb.xlsx.writeBuffer();
      const fileName = `Авансы — ${monthLabel}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="advances-${month}.xlsx"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
      res.send(Buffer.from(buffer as ArrayBuffer));
    } catch (e) {
      console.error('Failed to export advances:', e);
      res.status(500).json({ error: 'Не удалось собрать файл' });
    }
  });

  // Сумма аванса за месяц, выставленная прямо в табеле (владелец и заведующий производством) —
  // для тех, кто не пользуется приложением. Меняет сами одобренные заявки, так что табель,
  // кабинет сотрудника и список «Одобренные» всегда сходятся.
  app.post('/api/advance-requests/month-total', async (req, res) => {
    try {
      const { staffId, month, amount, initData, actorName } = req.body || {};
      if (!(await canManageDeadline(String(initData || '')))) {
        return res.status(403).json({ error: 'Править аванс могут владелец и заведующий производством (откройте приложение через Telegram).' });
      }
      const target = Math.round(Number(amount));
      if (!staffId || !/^\d{4}-\d{2}$/.test(String(month || '')) || !Number.isFinite(target) || target < 0 || target > 100000000) {
        return res.status(400).json({ error: 'Укажите сотрудника, месяц и сумму аванса (не меньше нуля).' });
      }
      if (String(month) > almatyToday().slice(0, 7)) return res.status(400).json({ error: 'Нельзя выставить аванс за будущий месяц.' });
      const [y, m] = String(month).split('-').map(Number);
      const nextMonth = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`;
      const { startIso } = almatyDayRangeUtc(`${month}-01`);
      const { startIso: endIso } = almatyDayRangeUtc(nextMonth);
      const [staffR, advR] = await Promise.all([
        supabase.from('staff').select('id, name').eq('id', String(staffId)).maybeSingle(),
        supabase
          .from('advance_requests')
          .select('*')
          .eq('staff_id', String(staffId))
          .eq('status', 'approved')
          .gte('created_at', startIso)
          .lt('created_at', endIso),
      ]);
      if (staffR.error) throw staffR.error;
      if (advR.error) throw advR.error;
      if (!staffR.data) return res.status(404).json({ error: 'Сотрудник не найден.' });

      // Правим сами одобренные заявки, чтобы табель, кабинет и список «Одобренные» показывали одно
      // и то же. Нужно больше — прибавляем к последней заявке; меньше — убавляем с последней назад
      // (заявка не уходит ниже нуля). Одобренных заявок за месяц нет совсем — записываем одну
      // строку «внесено в табеле», по одной на сотрудника и месяц.
      const rows = [...(advR.data || [])].sort((x: any, y: any) => String(y.created_at).localeCompare(String(x.created_at)));
      const total = rows.reduce((n: number, r: any) => n + (Number(r.amount) || 0), 0);
      let delta = target - total;
      const changed: any[] = [];
      if (delta === 0) return res.json({ success: true, requests: [], total: target });

      const note = `Изменено в табеле (${String(actorName || 'без имени').slice(0, 60)})`;
      if (rows.length === 0) {
        const createdAt = String(month) === almatyToday().slice(0, 7) ? new Date().toISOString() : `${month}-15T07:00:00Z`;
        const { data, error } = await supabase
          .from('advance_requests')
          .insert({
            ...advanceRequestToDb({
              id: `adv-manual-${staffId}-${month}`,
              staffId: String(staffId),
              staffName: staffR.data.name,
              amount: target,
              kaspiPhone: '',
              kaspiName: `Внесено в табеле (${String(actorName || 'без имени').slice(0, 60)})`,
              status: 'approved',
              submittedAt: timeNow(),
            }),
            created_at: createdAt,
          })
          .select()
          .maybeSingle();
        if (error) throw error;
        if (data) changed.push(data);
      } else {
        for (const r of rows) {
          if (delta === 0) break;
          const cur = Number(r.amount) || 0;
          const next = delta > 0 ? cur + delta : Math.max(0, cur + delta);
          delta -= next - cur;
          if (next === cur) continue;
          const update: Record<string, any> = { amount: next };
          if (String(r.id).startsWith('adv-manual-')) update.kaspi_name = note;
          const { data, error } = await supabase.from('advance_requests').update(update).eq('id', r.id).select().maybeSingle();
          if (error) throw error;
          if (data) changed.push(data);
        }
      }
      res.json({ success: true, requests: changed.map(advanceRequestFromDb), total: target });
    } catch (e) {
      console.error('Failed to set the month advance total:', e);
      res.status(500).json({ error: 'Не удалось сохранить аванс. Попробуйте ещё раз.' });
    }
  });

  // The decision on one advance request. Reads the stored status first so the employee is
  // notified exactly once, on the real pending -> decided transition.
  app.patch('/api/advance-requests/:id', async (req, res) => {
    try {
      const id = String(req.params.id);
      const { data: existing, error: readError } = await supabase
        .from('advance_requests')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      if (readError) throw readError;
      if (!existing) return res.status(404).json({ error: 'Advance request not found' });

      const status = req.body?.updates?.status;
      if (status !== 'approved' && status !== 'rejected') {
        return res.status(400).json({ error: 'updates.status must be approved or rejected' });
      }

      const { data: updated, error } = await supabase
        .from('advance_requests')
        .update({ status })
        .eq('id', id)
        .select()
        .maybeSingle();
      if (error) throw error;

      if (existing.status === 'pending') {
        notifyAdvanceDecision(advanceRequestFromDb(updated), status).catch((e) =>
          console.error('Failed to notify about an advance decision:', e)
        );
      }
      res.json({ success: true, request: advanceRequestFromDb(updated) });
    } catch (e) {
      console.error('Failed to update an advance request:', e);
      res.status(500).json({ error: 'Failed to update advance request' });
    }
  });

  // Anonymous dish-tasting polls. Management (create/edit/close/delete) is Owner-only — this
  // feature has no admin equivalent, unlike almost everything else in AdminView, so it's
  // worth a real requireOwner check rather than just hiding the tile. Reading a poll and
  // voting on it are deliberately open: a voter has no identity to check against at all.
  app.get('/api/dish-polls', async (req, res) => {
    try {
      const [{ data, error }, { data: voteRows, error: voteError }] = await Promise.all([
        supabase.from('dish_polls').select('*').order('created_at', { ascending: false }),
        supabase.from('dish_poll_votes').select('poll_id'),
      ]);
      if (error) throw error;
      if (voteError) throw voteError;
      const counts: Record<string, number> = {};
      (voteRows || []).forEach((r: any) => {
        counts[r.poll_id] = (counts[r.poll_id] || 0) + 1;
      });
      res.json({
        polls: (data || []).map((r) => ({ ...dishPollFromDb(r), voteCount: counts[r.id] || 0 })),
      });
    } catch (e) {
      console.error('Failed to load dish polls:', e);
      res.status(500).json({ error: 'Failed to load dish polls' });
    }
  });

  // ?voter=<telegram id> — чтобы вернувшийся по той же ссылке гость увидел, что он уже
  // оценил меню, а не пустую форму: иначе он решит, что оценки не сохранились, и
  // переголосует наспех поверх своих же вдумчивых оценок.
  app.get('/api/dish-polls/:id', async (req, res) => {
    try {
      const pollId = String(req.params.id);
      const voter = req.query.voter ? String(req.query.voter) : null;
      const { data, error } = await supabase.from('dish_polls').select('*').eq('id', pollId).maybeSingle();
      if (error) throw error;
      if (!data) return res.json({ poll: null });

      let myVote = null;
      if (voter) {
        const { data: voteRow, error: voteError } = await supabase
          .from('dish_poll_votes')
          .select('*')
          .eq('poll_id', pollId)
          .eq('telegram_user_id', voter)
          .maybeSingle();
        if (voteError) throw voteError;
        if (voteRow) myVote = dishPollVoteFromDb(voteRow);
      }
      res.json({ poll: dishPollFromDb(data), myVote });
    } catch (e) {
      console.error('Failed to load a dish poll:', e);
      res.status(500).json({ error: 'Failed to load dish poll' });
    }
  });

  // Картинка QR отдаётся через нас, а не прямой ссылкой на сторонний сервис: так адрес
  // остаётся своим, и браузер (в отличие от кросс-доменной ссылки) действительно сохраняет
  // файл по кнопке «Скачать».
  app.get('/api/dish-polls/:id/qr', async (req, res) => {
    try {
      const pollId = String(req.params.id);
      const size = Math.min(1000, Math.max(120, Number(req.query.size) || 600));
      const link = `https://t.me/${DISH_POLL_BOT_USERNAME}?startapp=vote_${pollId}`;
      const upstream = await fetch(
        `https://api.qrserver.com/v1/create-qr-code/?size=${size}x${size}&margin=12&data=${encodeURIComponent(link)}`
      );
      if (!upstream.ok) {
        return res.status(502).json({ error: 'Не удалось получить QR-код' });
      }
      const png = Buffer.from(await upstream.arrayBuffer());
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      if (req.query.download) {
        res.setHeader('Content-Disposition', `attachment; filename="qr-${pollId}.png"`);
      }
      res.send(png);
    } catch (e) {
      console.error('Failed to build a dish poll QR:', e);
      res.status(500).json({ error: 'Не удалось получить QR-код' });
    }
  });

  app.post('/api/dish-polls', async (req, res) => {
    try {
      const { initData, poll } = req.body || {};
      if (!requireOwner(initData)) {
        return res.status(403).json({ error: 'Not allowed to create a dish poll' });
      }
      const dishNames = Array.isArray(poll?.dishNames) ? poll.dishNames.map((n: unknown) => String(n).trim()).filter(Boolean) : [];
      if (
        !poll?.id ||
        !poll?.name?.trim() ||
        !Array.isArray(poll?.criteria) ||
        poll.criteria.length === 0 ||
        dishNames.length === 0
      ) {
        return res.status(400).json({ error: 'name, at least one dish and one criterion are required' });
      }
      const { error } = await supabase.from('dish_polls').insert(
        dishPollToDb({ ...poll, dishNames, status: 'active' })
      );
      if (error) throw error;
      res.json({ success: true });
    } catch (e) {
      console.error('Failed to create a dish poll:', e);
      res.status(500).json({ error: 'Failed to create dish poll' });
    }
  });

  app.patch('/api/dish-polls/:id', async (req, res) => {
    try {
      const { initData, updates } = req.body || {};
      if (!requireOwner(initData)) {
        return res.status(403).json({ error: 'Not allowed to edit a dish poll' });
      }
      const pollId = String(req.params.id);

      // Переименование одного блюда и добавление блюда — точечные операции, а не отправка
      // всего списка: настройки сохраняются автоматически по мере ввода, и полный список,
      // отправленный чуть раньше удаления, мог бы воскресить уже удалённое блюдо.
      if (updates?.renameDish && typeof updates.renameDish.index === 'number') {
        const index = updates.renameDish.index;
        const newName = String(updates.renameDish.name ?? '').trim();
        if (!newName) return res.status(400).json({ error: 'Dish name cannot be empty' });
        const { data: pollRow, error: pollError } = await supabase
          .from('dish_polls')
          .select('dish_names')
          .eq('id', pollId)
          .maybeSingle();
        if (pollError) throw pollError;
        if (!pollRow) return res.status(404).json({ error: 'Poll not found' });
        const dishNames: string[] = [...(pollRow.dish_names || [])];
        if (index < 0 || index >= dishNames.length) {
          return res.status(400).json({ error: 'renameDish index out of range' });
        }
        dishNames[index] = newName;
        const { error: updateErr } = await supabase.from('dish_polls').update({ dish_names: dishNames }).eq('id', pollId);
        if (updateErr) throw updateErr;
        return res.json({ success: true });
      }

      if (typeof updates?.addDish === 'string') {
        const newName = updates.addDish.trim();
        if (!newName) return res.status(400).json({ error: 'Dish name cannot be empty' });
        const { data: pollRow, error: pollError } = await supabase
          .from('dish_polls')
          .select('dish_names')
          .eq('id', pollId)
          .maybeSingle();
        if (pollError) throw pollError;
        if (!pollRow) return res.status(404).json({ error: 'Poll not found' });
        const dishNames: string[] = [...(pollRow.dish_names || []), newName];
        const { error: updateErr } = await supabase.from('dish_polls').update({ dish_names: dishNames }).eq('id', pollId);
        if (updateErr) throw updateErr;
        return res.json({ success: true });
      }

      // Removing a dish also has to strip that index out of every already-cast vote's
      // `entries` array — those are stored aligned by position to dishNames, so leaving them
      // untouched would silently shift every later dish's scores onto the wrong dish.
      if (typeof updates?.deleteDishIndex === 'number') {
        const dishIndex = updates.deleteDishIndex;
        const { data: pollRow, error: pollError } = await supabase
          .from('dish_polls')
          .select('dish_names')
          .eq('id', pollId)
          .maybeSingle();
        if (pollError) throw pollError;
        if (!pollRow) return res.status(404).json({ error: 'Poll not found' });
        const dishNames: string[] = pollRow.dish_names || [];
        if (dishIndex < 0 || dishIndex >= dishNames.length) {
          return res.status(400).json({ error: 'deleteDishIndex out of range' });
        }
        if (dishNames.length <= 1) {
          return res.status(400).json({ error: 'A poll needs at least one dish' });
        }
        const newDishNames = dishNames.filter((_, i) => i !== dishIndex);
        const { error: updatePollErr } = await supabase
          .from('dish_polls')
          .update({ dish_names: newDishNames })
          .eq('id', pollId);
        if (updatePollErr) throw updatePollErr;

        const { data: voteRows, error: votesError } = await supabase
          .from('dish_poll_votes')
          .select('id, entries')
          .eq('poll_id', pollId);
        if (votesError) throw votesError;
        await Promise.all(
          (voteRows || []).map((v: any) => {
            const entries = Array.isArray(v.entries) ? v.entries : [];
            if (entries.length <= dishIndex) return Promise.resolve();
            const newEntries = entries.filter((_: unknown, i: number) => i !== dishIndex);
            return supabase.from('dish_poll_votes').update({ entries: newEntries }).eq('id', v.id);
          })
        );
        return res.json({ success: true });
      }

      // A criterion can only be added, never removed — removing one would leave every past
      // vote's scores keyed by a criterion name the poll no longer recognizes.
      if (typeof updates?.addCriterion === 'string') {
        const criterion = updates.addCriterion.trim();
        if (!criterion) return res.status(400).json({ error: 'addCriterion cannot be empty' });
        const { data: pollRow, error: pollError } = await supabase
          .from('dish_polls')
          .select('criteria')
          .eq('id', pollId)
          .maybeSingle();
        if (pollError) throw pollError;
        if (!pollRow) return res.status(404).json({ error: 'Poll not found' });
        const criteria: string[] = pollRow.criteria || [];
        if (!criteria.includes(criterion)) {
          const { error: updateErr } = await supabase
            .from('dish_polls')
            .update({ criteria: [...criteria, criterion] })
            .eq('id', pollId);
          if (updateErr) throw updateErr;
        }
        return res.json({ success: true });
      }

      const patch: Record<string, unknown> = {};
      if (updates?.status) patch.status = updates.status;
      if (updates?.name) patch.name = updates.name;
      if (Array.isArray(updates?.dishNames)) {
        const dishNames = updates.dishNames.map((n: unknown) => String(n).trim()).filter(Boolean);
        if (dishNames.length === 0) {
          return res.status(400).json({ error: 'dishNames cannot be empty' });
        }
        patch.dish_names = dishNames;
      }
      if (Object.keys(patch).length === 0) {
        return res.status(400).json({ error: 'updates is required' });
      }
      const { error } = await supabase.from('dish_polls').update(patch).eq('id', pollId);
      if (error) throw error;
      res.json({ success: true });
    } catch (e) {
      console.error('Failed to update a dish poll:', e);
      res.status(500).json({ error: 'Failed to update dish poll' });
    }
  });

  app.delete('/api/dish-polls/:id', async (req, res) => {
    try {
      const { initData } = req.body || {};
      if (!requireOwner(initData)) {
        return res.status(403).json({ error: 'Not allowed to delete a dish poll' });
      }
      const { error } = await supabase.from('dish_polls').delete().eq('id', String(req.params.id));
      if (error) throw error;
      res.json({ success: true });
    } catch (e) {
      console.error('Failed to delete a dish poll:', e);
      res.status(500).json({ error: 'Failed to delete dish poll' });
    }
  });

  // Сводный чек-лист цеха «по точкам» файлом Excel — та же таблица, что на экране: заявки на
  // сегодня (отправленные и принятые), блюда цеха из настроек чек-листа, которые хоть кто-то
  // заказал, все 27 точек. Лист сразу настроен печататься на один A3 альбомный.
  const CHECKLIST_DEPT_LABELS: Record<string, string> = {
    bakery: 'Цех круассанов и выпечки',
    sandwiches: 'Цех сэндвичей и завтраков',
    desserts: 'Кондитерский цех (десерты)',
    bar_prep: 'Цех заготовок бара',
    kitchen_prep: 'Цех заготовок кухни',
    new_items: 'Цех новинок (колд-брю)',
  };
  app.get('/api/checklists/:dept/summary.xlsx', async (req, res) => {
    try {
      const dept = String(req.params.dept);
      const deptLabel = CHECKLIST_DEPT_LABELS[dept];
      if (!deptLabel) return res.status(404).json({ error: 'Нет такого цеха' });
      const today = almatyToday();
      // Optional ?date=YYYY-MM-DD to pull a past day's checklist instead of today's live orders —
      // same underlying source (order_history) the "Реестр заявок" date picker already uses.
      const requestedDate =
        typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : null;
      const isToday = !requestedDate || requestedDate === today;
      const targetDate = requestedDate || today;

      const [shopsR, productsR, assignR, summaryAssignR] = await Promise.all([
        supabase.from('shops').select('*'),
        supabase.from('products').select('*'),
        supabase.from('checklist_assignments').select('*').eq('department_key', dept).maybeSingle(),
        supabase.from('checklist_summary_assignments').select('*').eq('department_key', dept).maybeSingle(),
      ]);
      for (const r of [shopsR, productsR, assignR]) if (r.error) throw r.error;
      // Same optional-table tolerance as /api/initial-data — missing table just means "no
      // summary override yet", not a broken export.
      if (summaryAssignR.error) {
        console.warn(
          'checklist_summary_assignments unavailable (migration pending?):',
          summaryAssignR.error.message
        );
      }

      const shops = (shopsR.data || []).map(shopFromDb);
      const productById = new Map((productsR.data || []).map((r: any) => [r.id, productFromDb(r)]));
      const itemsByShop = new Map<number, Record<string, number>>();
      if (isToday) {
        const ordersR = await supabase.from('orders').select('*').eq('order_date', today);
        if (ordersR.error) throw ordersR.error;
        (ordersR.data || []).map(orderFromDb).forEach((o: any) => {
          if (o.status === 'submitted' || o.status === 'accepted') itemsByShop.set(o.shopId, o.items || {});
        });
      } else {
        const { startIso, endIso } = almatyDayRangeUtc(targetDate);
        const histR = await supabase
          .from('order_history')
          .select('*')
          .gte('submitted_at', startIso)
          .lt('submitted_at', endIso)
          .order('submitted_at', { ascending: false });
        if (histR.error) throw histR.error;
        const latestPerShop = new Map<number, any>();
        for (const row of histR.data || []) {
          if (!latestPerShop.has(row.shop_id)) latestPerShop.set(row.shop_id, row);
        }
        latestPerShop.forEach((row) => {
          const o = orderHistoryFromDb(row);
          if (o.status === 'submitted' || o.status === 'accepted') itemsByShop.set(o.shopId, o.items || {});
        });
      }
      const qty = (shopId: number, pid: string) => Number(itemsByShop.get(shopId)?.[pid]) || 0;
      // No explicit summary override row for this department -> mirrors the production checklist
      // assignment, same fallback the on-screen table uses (see PrintChecklistsModal).
      const assignedRaw: string[] = summaryAssignR.data
        ? ((summaryAssignR.data as any).product_ids || [])
        : ((assignR.data as any)?.product_ids || []);
      const assigned: string[] = assignedRaw.filter((id: string) => !id.startsWith('semi:'));
      const deptProducts = assigned
        .map((id) => productById.get(id))
        .filter((p: any) => p && shops.some((s: any) => qty(s.id, p.id) > 0)) as any[];
      const productTotal = (pid: string) => shops.reduce((n: number, s: any) => n + qty(s.id, pid), 0);
      const shopTotal = (shopId: number) => deptProducts.reduce((n, p) => n + qty(shopId, p.id), 0);
      const grandTotal = deptProducts.reduce((n, p) => n + productTotal(p.id), 0);
      const dateRu = new Date(`${targetDate}T12:00:00+05:00`).toLocaleDateString('ru-RU', { timeZone: 'Asia/Almaty' });

      const wb = new ExcelJS.Workbook();
      wb.creator = 'Master Bakery';
      const headerFill: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8F1F3' } };
      const thin: Partial<ExcelJS.Borders> = {
        top: { style: 'thin', color: { argb: 'FF94A3B8' } }, left: { style: 'thin', color: { argb: 'FF94A3B8' } },
        bottom: { style: 'thin', color: { argb: 'FF94A3B8' } }, right: { style: 'thin', color: { argb: 'FF94A3B8' } },
      };
      const boxRow = (row: ExcelJS.Row, from: number, to: number) => {
        for (let c = from; c <= to; c++) row.getCell(c).border = thin;
      };

      // --- Лист 1: по точкам ---
      const ws = wb.addWorksheet('По точкам', {
        pageSetup: {
          // В Excel A3 — код 8; в перечислении типов ExcelJS его нет, хотя сам формат его знает.
          paperSize: 8 as unknown as ExcelJS.PaperSize,
          orientation: 'landscape',
          fitToPage: true,
          fitToWidth: 1,
          fitToHeight: 1,
          margins: { left: 0.3, right: 0.3, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 },
        },
      });
      const lastCol = 4 + deptProducts.length + 2;
      ws.addRow([`${deptLabel} — сводный чек-лист по точкам`]).font = { bold: true, size: 14 };
      ws.addRow([`Дата: ${dateRu} · заявок учтено: ${itemsByShop.size} · всего к выпуску: ${grandTotal} шт`]);
      ws.addRow([]);
      const head = ws.addRow(['№', 'Точка', 'Адрес', 'Менеджер', ...deptProducts.map((p) => p.name), 'Итого', 'Отметка цеха']);
      head.font = { bold: true };
      head.height = 42;
      head.eachCell((c) => {
        c.fill = headerFill;
        c.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      });
      boxRow(head, 1, lastCol);
      shops.forEach((s: any) => {
        const address = String(s.name || '').replace(`Кофейня №${s.id} — `, '') || s.address;
        const row = ws.addRow([
          `#${s.id}`,
          (s.district || '').trim(),
          address,
          s.manager || '',
          ...deptProducts.map((p) => qty(s.id, p.id) || null),
          shopTotal(s.id) || null,
          '',
        ]);
        row.getCell(4 + deptProducts.length + 1).font = { bold: true };
        for (let c = 5; c <= lastCol; c++) row.getCell(c).alignment = { horizontal: 'center' };
        boxRow(row, 1, lastCol);
      });
      const foot = ws.addRow(['', 'ИТОГО К ВЫПУСКУ', '', '', ...deptProducts.map((p) => productTotal(p.id)), grandTotal, 'Подпись']);
      foot.font = { bold: true };
      foot.eachCell((c) => { c.fill = headerFill; });
      for (let c = 5; c <= lastCol; c++) foot.getCell(c).alignment = { horizontal: 'center' };
      boxRow(foot, 1, lastCol);
      ws.addRow([]);
      ws.addRow(['', 'Начальник цеха: ____________________', '', '', 'Экспедитор / фасовка: ____________________']);
      ws.views = [{ state: 'frozen', xSplit: 2, ySplit: 4 }];
      ws.getColumn(1).width = 6;
      ws.getColumn(2).width = 22;
      ws.getColumn(3).width = 34;
      ws.getColumn(4).width = 18;
      for (let c = 5; c <= 4 + deptProducts.length; c++) ws.getColumn(c).width = 13;
      ws.getColumn(4 + deptProducts.length + 1).width = 10;
      ws.getColumn(lastCol).width = 12;
      ws.pageSetup.printTitlesRow = '4:4';

      // --- Лист 2: сводная потребность по позициям ---
      const need = wb.addWorksheet('Сводная потребность', {
        pageSetup: { paperSize: 9, orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
      });
      need.addRow([`${deptLabel} — сводная потребность`]).font = { bold: true, size: 14 };
      need.addRow([`Дата: ${dateRu}`]);
      need.addRow([]);
      const nh = need.addRow(['№', 'Наименование', 'Вес', 'Срок годности', 'Количество', 'Ед.']);
      nh.font = { bold: true };
      nh.eachCell((c) => { c.fill = headerFill; });
      boxRow(nh, 1, 6);
      deptProducts.forEach((p, i) => {
        const r = need.addRow([i + 1, p.name, p.unitWeight || '', p.shelfLife || '', productTotal(p.id), p.unit || 'шт']);
        r.getCell(5).font = { bold: true };
        boxRow(r, 1, 6);
      });
      const nf = need.addRow(['', 'Итого', '', '', grandTotal, '']);
      nf.font = { bold: true };
      boxRow(nf, 1, 6);
      need.getColumn(1).width = 6;
      need.getColumn(2).width = 40;
      need.getColumn(3).width = 12;
      need.getColumn(4).width = 16;
      need.getColumn(5).width = 14;
      need.getColumn(6).width = 8;

      const buffer = await wb.xlsx.writeBuffer();
      const fileName = `Сводный чек-лист — ${deptLabel} — ${dateRu}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="checklist-${dept}.xlsx"; filename*=UTF-8''${encodeURIComponent(fileName)}`
      );
      res.send(Buffer.from(buffer as ArrayBuffer));
    } catch (e) {
      console.error('Failed to export checklist summary:', e);
      res.status(500).json({ error: 'Не удалось собрать файл' });
    }
  });

  // Результаты голосования одним файлом Excel. Собирается на сервере, а не в браузере: в
  // Telegram скачать файл, сгенерированный на странице, нельзя — нужен настоящий адрес, как у QR.
  // Считается тем же способом, что и экран аналитики, чтобы цифры в файле и на экране совпадали.
  app.get('/api/dish-polls/:id/export', async (req, res) => {
    try {
      const pollId = String(req.params.id);
      const [{ data: pollRow, error: pollError }, { data: voteRows, error: votesError }] = await Promise.all([
        supabase.from('dish_polls').select('*').eq('id', pollId).maybeSingle(),
        supabase.from('dish_poll_votes').select('*').eq('poll_id', pollId).order('created_at', { ascending: true }),
      ]);
      if (pollError) throw pollError;
      if (votesError) throw votesError;
      if (!pollRow) return res.status(404).json({ error: 'Голосование не найдено' });

      const poll = dishPollFromDb(pollRow);
      const votes = (voteRows || []).map(dishPollVoteFromDb);
      const criteria: string[] = poll.criteria;
      const dishNames: string[] = poll.dishNames;

      const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
      const scoresFor = (dishIndex: number, criterion: string) =>
        votes
          .map((v: any) => v.entries[dishIndex]?.scores?.[criterion])
          .filter((s: unknown): s is number => typeof s === 'number');

      const dishRows = dishNames.map((name, i) => {
        const perCriterion = criteria.map((c) => avg(scoresFor(i, c)));
        const present = perCriterion.filter((x): x is number => x !== null);
        return {
          name,
          perCriterion,
          overall: avg(present),
          ratedBy: votes.filter((v: any) => v.entries[i]).length,
        };
      });
      const ranked = [...dishRows].sort((a, b) => (b.overall ?? -1) - (a.overall ?? -1));

      const kzTime = (iso: string) =>
        new Date(iso).toLocaleString('ru-RU', {
          timeZone: 'Asia/Almaty', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
        });

      const wb = new ExcelJS.Workbook();
      wb.creator = 'Master Bakery';
      wb.created = new Date();
      const bold = { bold: true };
      const headerFill: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8F1F3' } };
      const styleHeader = (row: ExcelJS.Row) => {
        row.font = bold;
        row.eachCell((cell) => {
          cell.fill = headerFill;
          cell.alignment = { vertical: 'middle', wrapText: true };
        });
      };

      // --- Лист 1: итоги по блюдам, от лучшего к худшему ---
      const summary = wb.addWorksheet('Итоги');
      summary.addRow([poll.name]).font = { bold: true, size: 14 };
      summary.addRow([`Проголосовало: ${votes.length} · выгружено ${kzTime(new Date().toISOString())}`]);
      summary.addRow([]);
      styleHeader(summary.addRow(['Место', 'Блюдо', 'Итог', ...criteria, 'Оценок']));
      ranked.forEach((d, idx) => {
        const row = summary.addRow([
          d.overall === null ? '—' : idx + 1,
          d.name,
          d.overall ?? '—',
          ...d.perCriterion.map((x) => x ?? '—'),
          d.ratedBy,
        ]);
        row.getCell(3).font = bold;
      });
      summary.addRow([]);
      styleHeader(summary.addRow(['', 'Критерии в среднем по всем блюдам', 'Среднее']));
      criteria.forEach((c) => {
        const all = dishNames.flatMap((_, i) => scoresFor(i, c));
        summary.addRow(['', c, avg(all) ?? '—']);
      });
      summary.getColumn(1).width = 8;
      summary.getColumn(2).width = 42;
      summary.getColumn(2).alignment = { wrapText: true, vertical: 'top' };
      for (let col = 3; col <= 3 + criteria.length; col++) {
        summary.getColumn(col).width = 13;
        summary.getColumn(col).numFmt = '0.0';
      }
      summary.getColumn(4 + criteria.length).width = 9;

      // --- Лист 2: каждая оценка отдельной строкой — удобно фильтровать и сортировать ---
      const detail = wb.addWorksheet('Все оценки');
      styleHeader(detail.addRow(['Дегустатор', 'Telegram', 'Когда', 'Блюдо', ...criteria, 'Среднее', 'Комментарий']));
      votes.forEach((v: any) => {
        dishNames.forEach((dish, i) => {
          const entry = v.entries[i];
          if (!entry) return;
          const vals = criteria.map((c) => entry.scores?.[c]);
          const nums = vals.filter((x: unknown): x is number => typeof x === 'number');
          detail.addRow([
            v.telegramName,
            v.telegramUsername ? `@${v.telegramUsername}` : '',
            kzTime(v.createdAt),
            dish,
            ...vals.map((x: unknown) => (typeof x === 'number' ? x : '—')),
            avg(nums) ?? '—',
            entry.comment || '',
          ]);
        });
      });
      detail.views = [{ state: 'frozen', ySplit: 1 }];
      detail.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 6 + criteria.length } };
      detail.getColumn(1).width = 24;
      detail.getColumn(2).width = 18;
      detail.getColumn(3).width = 17;
      detail.getColumn(4).width = 36;
      for (let col = 5; col <= 4 + criteria.length; col++) detail.getColumn(col).width = 12;
      detail.getColumn(5 + criteria.length).width = 10;
      detail.getColumn(5 + criteria.length).numFmt = '0.0';
      detail.getColumn(6 + criteria.length).width = 60;
      detail.getColumn(6 + criteria.length).alignment = { wrapText: true, vertical: 'top' };

      // --- Лист 3: кто как оценил каждое блюдо (средний балл человека по блюду) ---
      const matrix = wb.addWorksheet('Кто как оценил');
      styleHeader(matrix.addRow(['Дегустатор', ...dishNames]));
      votes.forEach((v: any) => {
        matrix.addRow([
          v.telegramName,
          ...dishNames.map((_, i) => {
            const entry = v.entries[i];
            if (!entry) return '—';
            const nums = criteria
              .map((c) => entry.scores?.[c])
              .filter((x: unknown): x is number => typeof x === 'number');
            return avg(nums) ?? '—';
          }),
        ]);
      });
      matrix.views = [{ state: 'frozen', xSplit: 1, ySplit: 1 }];
      matrix.getColumn(1).width = 24;
      for (let col = 2; col <= 1 + dishNames.length; col++) {
        matrix.getColumn(col).width = 16;
        matrix.getColumn(col).numFmt = '0.0';
      }
      matrix.getRow(1).height = 48;

      const buffer = await wb.xlsx.writeBuffer();
      const safeName = poll.name.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'Голосование';
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="golosovanie.xlsx"; filename*=UTF-8''${encodeURIComponent(`${safeName}.xlsx`)}`
      );
      res.send(Buffer.from(buffer as ArrayBuffer));
    } catch (e) {
      console.error('Failed to export dish poll results:', e);
      res.status(500).json({ error: 'Не удалось собрать файл' });
    }
  });

  // The Owner's results view: every vote plus a per-dish, per-criterion average, computed here
  // rather than shipping every row to the client to average — this list only ever grows.
  // `averages` is an array aligned with the poll's own dishNames, one criterion-average map each.
  app.get('/api/dish-polls/:id/results', async (req, res) => {
    try {
      const { data, error } = await supabase
        .from('dish_poll_votes')
        .select('*')
        .eq('poll_id', String(req.params.id))
        .order('created_at', { ascending: false });
      if (error) throw error;
      const votes = (data || []).map(dishPollVoteFromDb);
      const totals: Record<string, { sum: number; count: number }>[] = [];
      for (const v of votes) {
        v.entries.forEach((entry: { scores: Record<string, number> }, dishIndex: number) => {
          if (!totals[dishIndex]) totals[dishIndex] = {};
          for (const [criterion, score] of Object.entries(entry.scores || {})) {
            if (!totals[dishIndex][criterion]) totals[dishIndex][criterion] = { sum: 0, count: 0 };
            totals[dishIndex][criterion].sum += Number(score) || 0;
            totals[dishIndex][criterion].count += 1;
          }
        });
      }
      const averages = totals.map((dishTotals) => {
        const out: Record<string, number> = {};
        for (const [criterion, { sum, count }] of Object.entries(dishTotals || {})) {
          out[criterion] = count > 0 ? sum / count : 0;
        }
        return out;
      });
      res.json({ votes, voteCount: votes.length, averages });
    } catch (e) {
      console.error('Failed to load dish poll results:', e);
      res.status(500).json({ error: 'Failed to load dish poll results' });
    }
  });

  // A customer votes on every dish in the poll at once. No identity check beyond "does
  // Telegram say who you are" — this is feedback on a croissant, not a security boundary. One
  // row per (poll, telegram user): voting again corrects the same response instead of counting
  // them twice.
  app.post('/api/dish-polls/:id/vote', async (req, res) => {
    try {
      const pollId = String(req.params.id);
      const { telegramUserId, telegramUsername, telegramName, entries } = req.body || {};
      // Эти тексты видит гость на своём экране, поэтому они по-русски и без технических
      // подробностей: единственное, что он может сделать — переоткрыть ссылку.
      const CHANGED = 'Голосование изменили, пока вы оценивали. Откройте ссылку заново и оцените ещё раз.';
      if (!telegramUserId || !telegramName || !Array.isArray(entries) || entries.length === 0) {
        return res.status(400).json({ error: 'Не удалось прочитать ваши оценки. Откройте ссылку заново.' });
      }
      const { data: pollRow, error: pollError } = await supabase
        .from('dish_polls')
        .select('*')
        .eq('id', pollId)
        .maybeSingle();
      if (pollError) throw pollError;
      if (!pollRow) return res.status(404).json({ error: 'Голосование не найдено — возможно, ссылка устарела.' });
      if (pollRow.status !== 'active') {
        return res.status(400).json({ error: 'Голосование уже завершено — приём оценок закрыт.' });
      }

      const criteria: string[] = pollRow.criteria || [];
      const dishNames: string[] = pollRow.dish_names || [];
      const allowComments = pollRow.allow_comments !== false;
      if (entries.length !== dishNames.length) {
        return res.status(400).json({ error: CHANGED });
      }
      const cleanEntries: { scores: Record<string, number>; comment?: string }[] = [];
      for (let i = 0; i < entries.length; i++) {
        const scores = entries[i]?.scores;
        if (!scores || typeof scores !== 'object') {
          return res.status(400).json({ error: CHANGED });
        }
        const cleanScores: Record<string, number> = {};
        for (const criterion of criteria) {
          // Критерия нет вовсе — значит его добавили уже после того, как гость открыл форму.
          if (scores[criterion] === undefined || scores[criterion] === null) {
            return res.status(400).json({ error: CHANGED });
          }
          // Ноль на клиенте означает «не оценено» и до сюда доходить не должен, поэтому
          // принимаем всё строго больше нуля: шаг ползунка 0,5, так что 0,5 — валидная оценка.
          const n = Number(scores[criterion]);
          if (!Number.isFinite(n) || n <= 0 || n > 10) {
            return res.status(400).json({ error: `Оценка по критерию «${criterion}» должна быть от 0,5 до 10.` });
          }
          cleanScores[criterion] = n;
        }
        const comment = allowComments && entries[i]?.comment ? String(entries[i].comment) : undefined;
        cleanEntries.push({ scores: cleanScores, ...(comment ? { comment } : {}) });
      }

      const { error } = await supabase.from('dish_poll_votes').upsert(
        dishPollVoteToDb({
          pollId,
          telegramUserId: String(telegramUserId),
          telegramUsername: telegramUsername || undefined,
          telegramName,
          entries: cleanEntries,
        }),
        { onConflict: 'poll_id,telegram_user_id' }
      );
      if (error) throw error;
      res.json({ success: true });
    } catch (e) {
      console.error('Failed to submit a dish poll vote:', e);
      res.status(500).json({ error: 'Не удалось сохранить оценки. Попробуйте ещё раз.' });
    }
  });

  // Whole-table replace — same hazard as /api/staff above, kept only for bulk restores.
  // The app writes single rows through the three routes above instead.
  app.post('/api/registration-requests', async (req, res) => {
    try {
      const incoming = Array.isArray(req.body?.registrationRequests) ? req.body.registrationRequests : null;
      if (incoming) {
        const { data: existingRows } = await supabase.from('registration_requests').select('id, status');
        const previousStatus = new Map((existingRows || []).map((r) => [r.id, r.status]));
        const newlyAdded = incoming.filter((r) => !previousStatus.has(r.id));
        // A request that just stopped being 'pending' is a decision someone is waiting on.
        // Comparing against what was stored is what makes this reliable: the client sends the
        // whole array every time, so "approved" alone would re-notify on every later save.
        const justDecided = incoming.filter(
          (r) =>
            previousStatus.has(r.id) &&
            previousStatus.get(r.id) === 'pending' &&
            (r.status === 'approved' || r.status === 'rejected')
        );

        await replaceTable('registration_requests', 'id', incoming.map(registrationRequestToDb));

        if (newlyAdded.length > 0) {
          notifyNewRegistrationRequests(newlyAdded).catch((e) =>
            console.error('Failed to send registration notifications:', e)
          );
        }
        for (const request of justDecided) {
          notifyRegistrationDecision(request, request.status).catch((e) =>
            console.error('Failed to notify about a registration decision:', e)
          );
        }
      }
      const { data, error } = await supabase.from('registration_requests').select('*');
      if (error) throw error;
      res.json({ success: true, registrationRequests: (data || []).map(registrationRequestFromDb) });
    } catch (e) {
      console.error('Failed to save registration requests:', e);
      res.status(500).json({ error: 'Failed to save registration requests' });
    }
  });

  // Accept all submitted orders — the bulk version of PATCH /api/orders/:shopId/status below,
  // and it does the same three things per order: marks it accepted, syncs the latest
  // order_history row (analytics and past-day registry read from there), and tells the point.
  // It used to be Owner-only, which silently rejected the production manager (who has the
  // "accept orders" permission and could already accept each order one by one — that endpoint
  // has no identity check at all, so the Owner-only gate here protected nothing). Allowed now
  // for the verified Owner, or whenever the Owner hasn't switched the admin's
  // accept_reject_orders permission off.
  app.post('/api/orders/accept-all', async (req, res) => {
    try {
      if (!requireOwner(req.body?.initData)) {
        const { data: permRows, error: permError } = await supabase.from('role_permissions').select('*');
        if (permError) throw permError;
        if (!buildRolePermissions(permRows || []).admin.accept_reject_orders) {
          return res.status(403).json({ error: 'Приём заявок отключён Владельцем' });
        }
      }
      const today = almatyToday();
      const timeStr = timeNow();
      const { data: accepted, error } = await supabase
        .from('orders')
        .update({ status: 'accepted', accepted_at: timeStr })
        .eq('status', 'submitted')
        .eq('order_date', today)
        .select('*');
      if (error) throw error;
      const acceptedOrders = (accepted || []).map(orderFromDb);

      // History first (a missed history row is what leaves analytics wrong), then notifications
      // in small batches — a whole network at once would trip Telegram's per-second send limit.
      // Supervisors are skipped: whoever pressed the button is one, and 27 separate "принята"
      // messages to the Owner and production manager would just be noise.
      await Promise.all(
        acceptedOrders.map(async (o: any) => {
          const { data: rows } = await supabase
            .from('order_history')
            .select('id')
            .eq('shop_id', o.shopId)
            .order('submitted_at', { ascending: false })
            .limit(1);
          if (rows && rows.length > 0) {
            const { error: histError } = await supabase
              .from('order_history')
              .update({ status: 'accepted', decided_at: new Date().toISOString() })
              .eq('id', rows[0].id);
            if (histError) console.error(`Failed to sync order_history for shop ${o.shopId}:`, histError);
          }
        })
      );
      for (let i = 0; i < acceptedOrders.length; i += 5) {
        await Promise.all(
          acceptedOrders.slice(i, i + 5).map((o: any) =>
            notifyOrderDecision(o.shopId, 'accepted', o, { notifySupervisors: false }).catch((e) =>
              console.error(`Failed to notify about accepted order for shop ${o.shopId}:`, e)
            )
          )
        );
      }

      const { data, error: selectError } = await supabase.from('orders').select('*').eq('order_date', today);
      if (selectError) throw selectError;
      const ordersRecord: Record<number, any> = {};
      (data || []).forEach((r) => {
        const o = orderFromDb(r);
        ordersRecord[o.shopId] = o;
      });

      res.json({ success: true, acceptedCount: acceptedOrders.length, orders: ordersRecord });
    } catch (e) {
      console.error('Failed to accept all orders:', e);
      res.status(500).json({ error: 'Failed to accept all orders' });
    }
  });

  // Bulk simulate full order submissions for testing
  // NOTE: there used to be a POST /api/orders/simulate-all here, left over from an early
  // demo. It generated a full made-up order for every shop and every product and wrote them
  // in as 'submitted' under each shop's real manager name, replacing whatever those shops had
  // actually ordered that day. It had no button anywhere, but the route was live and
  // unauthenticated, so a single request could wipe a real working day for all 27 points.
  // Deleted deliberately — do not reintroduce it against the production database.

  // Submit or save order for a specific coffee shop
  app.post('/api/orders/:shopId', async (req, res) => {
    try {
      const shopId = parseInt(req.params.shopId, 10);
      const { items, status, notes, managerName, submittedByTelegramId } = req.body;

      const { data: shopRow, error: shopError } = await supabase
        .from('shops')
        .select('*')
        .eq('id', shopId)
        .single();
      if (shopError || !shopRow) {
        return res.status(404).json({ error: 'Coffee shop not found' });
      }
      const shop = shopFromDb(shopRow);

      const today = almatyToday();
      const { data: existingOrderRow } = await supabase
        .from('orders')
        .select('*')
        .eq('shop_id', shopId)
        .eq('order_date', today)
        .maybeSingle();
      // A row left over from an earlier day is not carried forward — today starts clean, and
      // the write below overwrites it (shop_id is the primary key).
      const existingOrder = existingOrderRow ? orderFromDb(existingOrderRow) : null;

      // В заявку попадает только то, что есть в каталоге. Позиции, которых в нём нет, — блюдо,
      // удалённое в «Блюдах», но оставшееся в чьём-то черновике, или встроенный демо-список на
      // устройстве, которое не загрузило каталог, — выбрасываем: ни один цех их не увидит, а в
      // заявке они только путают. Пустой ответ каталога (сбой) — не повод вычистить всю заявку.
      const { data: productRows, error: productsError } = await supabase.from('products').select('id');
      if (productsError) throw productsError;
      const knownProductIds = new Set((productRows || []).map((r: any) => r.id));
      const droppedItems: string[] = [];
      const cleanItems: Record<string, number> = {};
      Object.entries(items && typeof items === 'object' ? items : {}).forEach(([pid, q]) => {
        if (knownProductIds.size === 0 || knownProductIds.has(pid)) cleanItems[pid] = q as number;
        else if ((Number(q) || 0) > 0) droppedItems.push(pid);
      });
      const hasAnyQty = (x: Record<string, unknown>) => Object.values(x).some((q) => (Number(q) || 0) > 0);
      if (status === 'submitted' && droppedItems.length > 0 && !hasAnyQty(cleanItems)) {
        return res.status(400).json({
          error: 'Ни одной позиции из этой заявки нет в каталоге. Закройте приложение, откройте заново и соберите заявку ещё раз.',
          droppedItems,
        });
      }

      // Только красные отклонения от обычного для точки (её же заказы за 3 недели), и только у отправленной
      // заявки: черновик ничего не показывает, а считать норму на каждое сохранение черновика незачем.
      const anomalies: Record<string, string> =
        status === 'submitted' ? await computeRedAnomalies(shopId, cleanItems) : {};

      const timeStr = timeNow();
      const order = {
        shopId,
        orderDate: today,
        items: cleanItems,
        status: status || 'submitted',
        submittedAt: status === 'submitted' ? timeStr : existingOrder?.submittedAt || timeStr,
        acceptedAt: status === 'accepted' ? timeStr : existingOrder?.acceptedAt,
        managerName: managerName || shop.manager,
        notes,
        anomalies: Object.keys(anomalies).length > 0 ? anomalies : undefined,
        submittedByTelegramId: submittedByTelegramId || existingOrder?.submittedByTelegramId,
      };

      const { error: upsertError } = await supabase.from('orders').upsert(orderToDb(order));
      if (upsertError) throw upsertError;

      // Log every actual submission (not draft saves) to the append-only history table. Errors
      // here must never fail the request (the order itself is already saved above) — but must
      // not be silently swallowed either, since a lost insert here means that submission simply
      // never shows up in the shop's order history with no other trace.
      if (status === 'submitted') {
        const { error: historyError } = await supabase.from('order_history').insert({
          shop_id: shopId,
          items: order.items,
          manager_name: order.managerName,
        });
        if (historyError) {
          console.error(`Failed to append order_history for shop ${shopId}:`, historyError);
        }
      }

      res.json({ success: true, order, droppedItems });

      // After the response: supervision needs to know there's something to decide on, and the
      // point's other staff need to know it's already been sent so nobody sends it twice.
      if (status === 'submitted') {
        const reopenedFrom = existingOrder?.status === 'accepted' ? existingOrder.items : undefined;
        notifyOrderSubmitted(shopId, order, reopenedFrom).catch((e) =>
          console.error(`Failed to notify about submitted order for shop ${shopId}:`, e)
        );
        notifyOrderDeviations(shopId, order).catch((e) =>
          console.error(`Failed to notify about order deviations for shop ${shopId}:`, e)
        );
      }
    } catch (e) {
      console.error('Failed to save order:', e);
      res.status(500).json({ error: 'Failed to save order' });
    }
  });

  // Lightweight single-shop order fetch — lets the manager's own device poll for status changes
  // (accepted/rejected) without re-fetching the whole /api/initial-data payload every time.
  app.get('/api/orders/:shopId', async (req, res) => {
    try {
      const shopId = parseInt(req.params.shopId, 10);
      const { data, error } = await supabase
        .from('orders')
        .select('*')
        .eq('shop_id', shopId)
        .eq('order_date', almatyToday())
        .maybeSingle();
      if (error) throw error;
      res.json({ order: data ? orderFromDb(data) : null });
    } catch (e) {
      console.error('Failed to fetch order:', e);
      res.status(500).json({ error: 'Failed to fetch order' });
    }
  });

  // Past submitted orders for one shop, newest first — powers the manager's order history view
  // What this point orders most, for sorting its order screen: over the last 60 days, on how
  // many days it ordered each product (the only submission per day that counts is the latest,
  // same rule as the analytics), with total pieces as the tie-break. Small by design — just ids
  // and two numbers — since it's fetched every time the order screen opens.
  app.get('/api/orders/:shopId/top-products', async (req, res) => {
    try {
      const shopId = parseInt(req.params.shopId, 10);
      if (!Number.isFinite(shopId)) return res.status(400).json({ error: 'bad shopId' });
      const since = new Date(Date.now() - 60 * 86400000).toISOString();
      const { data, error } = await supabase
        .from('order_history')
        .select('items, submitted_at')
        .eq('shop_id', shopId)
        .gte('submitted_at', since);
      if (error) throw error;

      const latestByDay = new Map<string, any>();
      for (const row of data || []) {
        const day = new Date(row.submitted_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
        const prev = latestByDay.get(day);
        if (!prev || new Date(row.submitted_at) > new Date(prev.submitted_at)) latestByDay.set(day, row);
      }
      const stats = new Map<string, { days: number; qty: number }>();
      for (const row of latestByDay.values()) {
        Object.entries(row.items || {}).forEach(([pid, q]) => {
          const n = Number(q) || 0;
          if (n <= 0) return;
          const s = stats.get(pid) || { days: 0, qty: 0 };
          s.days += 1;
          s.qty += n;
          stats.set(pid, s);
        });
      }
      const top = Array.from(stats.entries())
        .map(([productId, s]) => ({ productId, ...s }))
        .sort((a, b) => b.days - a.days || b.qty - a.qty);
      res.json({ top });
    } catch (e) {
      console.error('Failed to build top products:', e);
      res.status(500).json({ error: 'Failed to build top products' });
    }
  });

  app.get('/api/orders/:shopId/norms', async (req, res) => {
    try {
      const shopId = parseInt(req.params.shopId, 10);
      if (!Number.isFinite(shopId)) return res.status(400).json({ error: 'bad shopId' });
      res.json(await computeShopNorms(shopId));
    } catch (e) {
      console.error('Failed to build order norms:', e);
      res.status(500).json({ error: 'Failed to build order norms' });
    }
  });

  app.get('/api/orders/:shopId/history', async (req, res) => {
    try {
      const shopId = parseInt(req.params.shopId, 10);
      const { data, error } = await supabase
        .from('order_history')
        .select('*')
        .eq('shop_id', shopId)
        .order('submitted_at', { ascending: false })
        .limit(100);
      if (error) throw error;

      res.json({ history: (data || []).map(orderHistoryFromDb) });
    } catch (e) {
      console.error('Failed to fetch order history:', e);
      res.status(500).json({ error: 'Failed to fetch order history' });
    }
  });

  // The days the network actually ordered on, newest first, with each day's totals. Backs the
  // "История заявок" screen, which opens on a list of days rather than making someone guess a
  // date in a picker. Aggregated here because the money needs product prices.
  app.get('/api/order-history/days', async (req, res) => {
    try {
      const limit = Math.min(Math.max(parseInt(String(req.query.limit || '30'), 10) || 30, 1), 120);
      // Reach back a generous window rather than trying to page by day — a day with no orders
      // simply doesn't appear, so "last 30 days of calendar" and "last 30 ordering days" differ.
      const since = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000).toISOString();

      const [{ data: rows, error }, { data: productRows, error: productsError }] = await Promise.all([
        supabase
          .from('order_history')
          .select('*')
          .gte('submitted_at', since)
          .order('submitted_at', { ascending: false }),
        supabase.from('products').select('id, price'),
      ]);
      if (error) throw error;
      if (productsError) throw productsError;

      const priceById = new Map<string, number>(
        (productRows || []).map((r: any) => [r.id, Number(r.price) || 0])
      );

      // Group by the Kazakhstan day the submission landed on, keeping only each shop's latest
      // one — the same rule the per-date registry uses, so the totals agree with it.
      const byDay = new Map<string, Map<number, any>>();
      for (const row of rows || []) {
        const day = new Date(row.submitted_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
        if (!byDay.has(day)) byDay.set(day, new Map());
        const shops = byDay.get(day)!;
        if (!shops.has(row.shop_id)) shops.set(row.shop_id, row);
      }

      const days = Array.from(byDay.entries())
        .sort((a, b) => b[0].localeCompare(a[0]))
        .slice(0, limit)
        .map(([date, shops]) => {
          let pcs = 0;
          let sum = 0;
          let accepted = 0;
          let rejected = 0;
          for (const row of shops.values()) {
            if (row.status === 'accepted') accepted++;
            if (row.status === 'rejected') rejected++;
            Object.entries(row.items || {}).forEach(([pid, q]) => {
              const qty = Number(q) || 0;
              if (qty > 0) {
                pcs += qty;
                sum += qty * (priceById.get(pid) || 0);
              }
            });
          }
          return { date, shops: shops.size, pcs, sum, accepted, rejected };
        });

      res.json({ days });
    } catch (e) {
      console.error('Failed to fetch order history days:', e);
      res.status(500).json({ error: 'Failed to fetch order history days' });
    }
  });

  // "Реестр заявок" for a past date: one entry per shop (its latest submission that day, with
  // whatever accept/reject decision was eventually recorded — see the sync in the status PATCH
  // below), across all 27 shops. Powers the registry's date picker; "today" uses live /orders
  // data instead since that's already accurate and actionable (accept/reject/delete).
  app.get('/api/order-history-by-date', async (req, res) => {
    try {
      const dateStr = String(req.query.date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
        return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
      }
      const { startIso, endIso } = almatyDayRangeUtc(dateStr);
      const { data, error } = await supabase
        .from('order_history')
        .select('*')
        .gte('submitted_at', startIso)
        .lt('submitted_at', endIso)
        .order('submitted_at', { ascending: false });
      if (error) throw error;

      const latestPerShop = new Map<number, any>();
      for (const row of data || []) {
        if (!latestPerShop.has(row.shop_id)) latestPerShop.set(row.shop_id, row);
      }
      res.json({ history: Array.from(latestPerShop.values()).map(orderHistoryFromDb) });
    } catch (e) {
      console.error('Failed to fetch order history by date:', e);
      res.status(500).json({ error: 'Failed to fetch order history by date' });
    }
  });

  // ---- Analytics (Territorial / Owner / Заведующий производством) ----
  // There is no separate POS/kassa in this app — "sales" here means submitted orders
  // (order_history), the same source every other history screen already uses.

  type AnalyticsPeriod = 'day' | 'week' | 'month' | 'year' | 'custom';
  type SeriesBucket = { bucket: string; label: string; qty: number; sum: number };

  const RU_MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  const RU_MONTHS_FULL = [
    'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
    'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь',
  ];
  const RU_WEEKDAY_SHORT = ['ВС', 'ПН', 'ВТ', 'СР', 'ЧТ', 'ПТ', 'СБ']; // index = getUTCDay()

  function addDays(dateStr: string, days: number): string {
    const d = new Date(`${dateStr}T12:00:00+05:00`);
    return new Date(d.getTime() + days * 24 * 60 * 60 * 1000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
  }
  function almatyWeekdayIndex(dateStr: string): number {
    return new Date(`${dateStr}T12:00:00+05:00`).getUTCDay();
  }
  // Monday-start week, matching every other calendar in this app (see EmployeeView's timesheet).
  function almatyWeekStart(dateStr: string): string {
    const mondayOffset = (almatyWeekdayIndex(dateStr) + 6) % 7;
    return addDays(dateStr, -mondayOffset);
  }
  function formatDayMonth(dateStr: string): string {
    const [, m, d] = dateStr.split('-').map(Number);
    return `${d} ${RU_MONTHS_SHORT[m - 1]}`;
  }

  function periodRange(period: AnalyticsPeriod, dateStr: string): { start: string; end: string; label: string } {
    if (period === 'day') {
      const [y, m, d] = dateStr.split('-').map(Number);
      return { start: dateStr, end: addDays(dateStr, 1), label: `${d} ${RU_MONTHS_SHORT[m - 1]} ${y}` };
    }
    if (period === 'week') {
      const start = almatyWeekStart(dateStr);
      const end = addDays(start, 7);
      return { start, end, label: `${formatDayMonth(start)} – ${formatDayMonth(addDays(start, 6))}` };
    }
    if (period === 'month') {
      const [y, m] = dateStr.split('-').map(Number);
      const start = `${y}-${String(m).padStart(2, '0')}-01`;
      const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
      return { start, end: addDays(start, daysInMonth), label: `${RU_MONTHS_FULL[m - 1]} ${y}` };
    }
    const year = Number(dateStr.slice(0, 4));
    return { start: `${year}-01-01`, end: `${year + 1}-01-01`, label: String(year) };
  }

  function previousPeriodRange(period: AnalyticsPeriod, dateStr: string): { start: string; end: string; label: string } {
    if (period === 'day') return { start: addDays(dateStr, -1), end: dateStr, label: 'вчера' };
    if (period === 'week') {
      const start = addDays(almatyWeekStart(dateStr), -7);
      return { start, end: addDays(start, 7), label: 'прошлая неделя' };
    }
    if (period === 'month') {
      const [y, m] = dateStr.split('-').map(Number);
      const prevMonth = m === 1 ? 12 : m - 1;
      const prevYear = m === 1 ? y - 1 : y;
      const start = `${prevYear}-${String(prevMonth).padStart(2, '0')}-01`;
      const daysInPrevMonth = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
      return { start, end: addDays(start, daysInPrevMonth), label: 'прошлый месяц' };
    }
    const year = Number(dateStr.slice(0, 4));
    return { start: `${year - 1}-01-01`, end: `${year}-01-01`, label: 'прошлый год' };
  }

  // One bucket per hour (day), per day (week/month) or per month (year), pre-seeded with zeros
  // so a quiet hour/day/month shows as a flat point on the chart rather than a gap.
  function buildAnalyticsSeries(
    period: AnalyticsPeriod,
    rangeStart: string,
    rows: { submitted_at: string; items: Record<string, number> }[],
    priceById: Map<string, number>,
    rangeEnd?: string
  ): SeriesBucket[] {
    const buckets = new Map<string, { qty: number; sum: number }>();
    const order: string[] = [];
    const ensure = (key: string) => {
      if (!buckets.has(key)) {
        buckets.set(key, { qty: 0, sum: 0 });
        order.push(key);
      }
      return buckets.get(key)!;
    };

    if (period === 'day') {
      for (let h = 0; h < 24; h++) ensure(String(h).padStart(2, '0'));
    } else if (period === 'week') {
      for (let i = 0; i < 7; i++) ensure(addDays(rangeStart, i));
    } else if (period === 'custom') {
      for (let d = rangeStart; rangeEnd && d < rangeEnd; d = addDays(d, 1)) ensure(d);
    } else if (period === 'month') {
      const [y, m] = rangeStart.split('-').map(Number);
      const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
      for (let i = 0; i < daysInMonth; i++) ensure(addDays(rangeStart, i));
    } else {
      const year = rangeStart.slice(0, 4);
      for (let m = 1; m <= 12; m++) ensure(`${year}-${String(m).padStart(2, '0')}`);
    }

    for (const row of rows) {
      const instant = new Date(row.submitted_at);
      let key: string;
      if (period === 'day') {
        // Exact UTC+5 arithmetic rather than Intl hour formatting — some Intl implementations
        // print midnight as "24" instead of "00" with hour12:false, which would split one hour
        // into two buckets.
        const almatyHour = Math.floor((instant.getTime() + 5 * 60 * 60 * 1000) / (60 * 60 * 1000)) % 24;
        key = String(almatyHour).padStart(2, '0');
      } else {
        const localDate = instant.toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
        key = period === 'year' ? localDate.slice(0, 7) : localDate;
      }
      const b = ensure(key);
      Object.entries(row.items || {}).forEach(([pid, qtyVal]) => {
        const n = Number(qtyVal) || 0;
        // Not in the current catalog (e.g. a dish since deleted, or — before the products
        // guard existed — the old built-in demo catalog) — checklists already exclude these
        // from real production totals and only flag them separately; analytics does the same
        // rather than folding them into a generic "Другое" that would overstate it.
        if (n <= 0 || !priceById.has(pid)) return;
        b.qty += n;
        b.sum += n * (priceById.get(pid) || 0);
      });
    }

    return order.map((key) => {
      const b = buckets.get(key)!;
      let label: string;
      if (period === 'day') label = `${key}:00`;
      else if (period === 'week') label = `${RU_WEEKDAY_SHORT[almatyWeekdayIndex(key)]} ${Number(key.split('-')[2])}`;
      else if (period === 'month' || period === 'custom') label = String(Number(key.split('-')[2]));
      else label = RU_MONTHS_SHORT[Number(key.split('-')[1]) - 1];
      return { bucket: key, label, qty: b.qty, sum: Math.round(b.sum) };
    });
  }

  // Last real 7 calendar days: for each shop in scope, when it submitted (if at all) and who —
  // a lightweight punctuality/attendance view independent of whatever period is selected above.
  async function buildLast7Days(shopIds: number[]) {
    const today = almatyToday();
    const startDate = addDays(today, -6);
    const { startIso } = almatyDayRangeUtc(startDate);
    const { endIso } = almatyDayRangeUtc(today);

    const [{ data: rows }, { data: shopRows }] = await Promise.all([
      supabase
        .from('order_history')
        .select('shop_id, submitted_at, manager_name')
        .in('shop_id', shopIds)
        .gte('submitted_at', startIso)
        .lt('submitted_at', endIso)
        .order('submitted_at', { ascending: true }),
      supabase.from('shops').select('id, address, district').in('id', shopIds),
    ]);

    // Keep only the latest submission per shop per day — a resubmission replaces the earlier
    // one for "when did they actually finish", same convention as everywhere else history is shown.
    const latest = new Map<string, any>();
    for (const row of rows || []) {
      const day = new Date(row.submitted_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
      latest.set(`${row.shop_id}:${day}`, row);
    }

    const dates: string[] = [];
    for (let i = 0; i < 7; i++) dates.push(addDays(startDate, i));

    const shopsMeta = (shopRows || []).map((r: any) => ({
      id: r.id,
      name: (r.district || '').trim() || r.address || `Точка №${r.id}`,
    }));

    const shopsOut = shopsMeta.map((s: any) => {
      const days: Record<string, { time: string; managerName: string } | null> = {};
      for (const d of dates) {
        const row = latest.get(`${s.id}:${d}`);
        days[d] = row
          ? {
              time: new Date(row.submitted_at).toLocaleTimeString('ru-RU', {
                timeZone: 'Asia/Almaty', hour: '2-digit', minute: '2-digit', hour12: false,
              }),
              managerName: row.manager_name || '',
            }
          : null;
      }
      return { shopId: s.id, shopName: s.name, days };
    });

    return { dates, shops: shopsOut };
  }

  // Расход сырья за день/неделю: заявки (последняя за день по точке, как в /api/analytics),
  // развёрнутые через техкарты блюд — сырьё напрямую и сырьё внутри полуфабрикатов (с учётом
  // выхода п/ф, так же как считает чек-лист). Стоимость — по текущей цене из справочника сырья,
  // а если его там нет — по цене, записанной в техкарте.
  app.get('/api/analytics/consumption', async (req, res) => {
    try {
      const shopIds = String(req.query.shopIds || '')
        .split(',')
        .map((s) => parseInt(s, 10))
        .filter((n) => Number.isFinite(n));
      if (shopIds.length === 0) return res.status(400).json({ error: 'shopIds is required' });
      const period: AnalyticsPeriod = req.query.period === 'week' ? 'week' : 'day';
      const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : almatyToday();
      const range = periodRange(period, dateStr);
      const { startIso } = almatyDayRangeUtc(range.start);
      const { startIso: endIso } = almatyDayRangeUtc(range.end);

      const [histR, prodR, costR, semiR, rawR] = await Promise.all([
        supabase
          .from('order_history')
          .select('shop_id, items, submitted_at')
          .in('shop_id', shopIds)
          .gte('submitted_at', startIso)
          .lt('submitted_at', endIso),
        supabase.from('products').select('id'),
        supabase.from('dish_costings').select('*'),
        supabase.from('semi_finished').select('*'),
        supabase.from('raw_materials').select('*'),
      ]);
      for (const r of [histR, prodR, costR, semiR, rawR]) if (r.error) throw r.error;

      const knownProducts = new Set((prodR.data || []).map((p: any) => p.id));
      const costingById = new Map((costR.data || []).map((r: any) => { const c = dishCostingFromDb(r); return [c.productId, c]; }));
      const semiById = new Map((semiR.data || []).map((r: any) => { const s = semiFinishedFromDb(r); return [s.id, s]; }));
      const rawByName = new Map((rawR.data || []).map((r: any) => { const m = rawMaterialFromDb(r); return [m.name, m]; }));

      const latestByShopDay = new Map<string, any>();
      for (const row of histR.data || []) {
        const day = new Date(row.submitted_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
        const key = `${row.shop_id}:${day}`;
        const existing = latestByShopDay.get(key);
        if (!existing || new Date(row.submitted_at) > new Date(existing.submitted_at)) latestByShopDay.set(key, { ...row, day });
      }

      const dates: string[] = [];
      for (let d = range.start; d < range.end; d = addDays(d, 1)) dates.push(d);

      type Agg = { name: string; unit: string; category: string; amount: number; cost: number; byDay: Record<string, number> };
      const agg = new Map<string, Agg>();
      const add = (name: string, unit: string, amount: number, fallbackPrice: number, day: string) => {
        if (!(amount > 0)) return;
        const raw = rawByName.get(name);
        const price = raw ? Number(raw.defaultUnitPrice) || 0 : Number(fallbackPrice) || 0;
        const key = `${name}|${unit}`;
        const a = agg.get(key) || { name, unit, category: raw?.categoryLabel || 'Прочее сырьё', amount: 0, cost: 0, byDay: {} };
        a.amount += amount;
        a.cost += amount * price;
        a.byDay[day] = (a.byDay[day] || 0) + amount;
        agg.set(key, a);
      };

      for (const row of latestByShopDay.values()) {
        Object.entries(row.items || {}).forEach(([pid, qtyVal]) => {
          const n = Number(qtyVal) || 0;
          if (n <= 0 || !knownProducts.has(pid)) return;
          const costing: any = costingById.get(pid);
          if (!costing) return;
          (costing.rawIngredients || []).forEach((it: any) =>
            add(it.name, it.unit, (Number(it.quantity) || 0) * n, it.unitPrice, row.day)
          );
          (costing.semiFinishedItems || []).forEach((it: any) => {
            const semi: any = semiById.get(it.semiFinishedId);
            if (!semi) return;
            const scale = ((Number(it.quantity) || 0) * n) / (Number(semi.yieldQuantity) || 1);
            (semi.ingredients || []).forEach((ing: any) =>
              add(ing.rawMaterialName, ing.unit, (Number(ing.quantity) || 0) * scale, ing.unitPrice, row.day)
            );
          });
        });
      }

      const items = Array.from(agg.values()).sort((a, b) => b.cost - a.cost || b.amount - a.amount);
      res.json({
        period,
        range,
        dates,
        totalCost: items.reduce((n, i) => n + i.cost, 0),
        items,
      });
    } catch (e) {
      console.error('Failed to build consumption analytics:', e);
      res.status(500).json({ error: 'Failed to build consumption analytics' });
    }
  });

  // ===== Как шли заявки точки относительно её обычной заявки =====
  // Норма на дату D — по заявкам этой же точки за 3 недели до D (по дню, последняя подача), без
  // дней-выбросов: те же правила, что у подсветки на экране заказа. День зелёный, если всё
  // как обычно; жёлтый, если заметно отличаются 3 позиции и больше; красный, если есть позиция
  // с сильным отличием. Мало истории (меньше 5 дней) — оценить нечем.
  type DayLevel = 'red' | 'yellow' | 'ok' | 'new' | 'none';
  const dayLevel = (l: string): DayLevel => (l.startsWith('red') ? 'red' : l.startsWith('yellow') ? 'yellow' : l === 'new' ? 'new' : l === 'none' ? 'none' : 'ok');

  function normsAtDate(byDay: Map<string, Record<string, any>>, date: string, valid: Set<string>) {
    const start = addDays(date, -21);
    const total = (items: Record<string, any>) => Object.entries(items || {}).reduce((a, [pid, v]) => a + (valid.has(pid) ? Number(v) || 0 : 0), 0);
    let days = Array.from(byDay.entries()).filter(([d]) => d < date && d >= start).map(([, items]) => items);
    const totals = days.map(total).sort((a, b) => a - b);
    if (totals.length >= 5) {
      const mid = totals.length >> 1;
      const median = totals.length % 2 ? totals[mid] : (totals[mid - 1] + totals[mid]) / 2;
      days = days.filter((it) => total(it) >= median * 0.4 && total(it) <= median * 2.5);
    }
    const sums = new Map<string, { sum: number; d: number }>();
    days.forEach((items) =>
      Object.entries(items || {}).forEach(([pid, q]) => {
        const n = Number(q) || 0;
        if (n <= 0 || !valid.has(pid)) return;
        const e = sums.get(pid) || { sum: 0, d: 0 };
        e.sum += n;
        e.d += 1;
        sums.set(pid, e);
      })
    );
    const norms: Record<string, { avg: number; d: number }> = {};
    sums.forEach((e, pid) => (norms[pid] = { avg: Math.round((e.sum / days.length) * 10) / 10, d: e.d }));
    return { n: days.length, usualTotal: days.length ? Math.round(days.reduce((a, it) => a + total(it), 0) / days.length) : 0, norms };
  }

  function classifyDayItems(items: Record<string, any>, nr: ReturnType<typeof normsAtDate>, valid: Set<string>) {
    let red = 0;
    let yellow = 0;
    const ids = new Set<string>([...Object.keys(nr.norms), ...Object.keys(items || {}).filter((k) => valid.has(k))]);
    const rows: { id: string; qty: number; avg: number | null; d: number; level: DayLevel; diff: number }[] = [];
    ids.forEach((pid) => {
      const qty = Number(items?.[pid]) || 0;
      const norm = nr.norms[pid] || null;
      const level = dayLevel(classifyDeviation(qty, norm));
      if (qty === 0 && !norm) return;
      if (level === 'red') red += 1;
      else if (level === 'yellow') yellow += 1;
      rows.push({ id: pid, qty, avg: norm ? norm.avg : null, d: norm ? norm.d : 0, level, diff: norm ? Math.round((qty - norm.avg) * 10) / 10 : qty });
    });
    const status = nr.n < 5 ? 'nodata' : red >= 1 ? 'red' : yellow >= 3 ? 'yellow' : 'ok';
    return { status, red, yellow, rows };
  }

  async function loadShopDays(shopIds: number[], from: string, to: string) {
    const { startIso } = almatyDayRangeUtc(addDays(from, -22));
    const { startIso: endIso } = almatyDayRangeUtc(addDays(to, 1));
    const [{ data: rows, error }, { data: prodRows }] = await Promise.all([
      supabase.from('order_history').select('shop_id, items, submitted_at, manager_name').in('shop_id', shopIds).gte('submitted_at', startIso).lt('submitted_at', endIso),
      supabase.from('products').select('id, name'),
    ]);
    if (error) throw error;
    const valid = new Set<string>((prodRows || []).map((r: any) => r.id));
    const names = new Map<string, string>((prodRows || []).map((r: any) => [r.id, r.name]));
    const byShop = new Map<number, Map<string, { items: Record<string, any>; at: string; manager: string }>>();
    (rows || []).forEach((r: any) => {
      const day = new Date(r.submitted_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
      const m = byShop.get(r.shop_id) || new Map();
      const ex = m.get(day);
      if (!ex || r.submitted_at > ex.at) m.set(day, { items: r.items || {}, at: r.submitted_at, manager: r.manager_name || '' });
      byShop.set(r.shop_id, m);
    });
    return { byShop, valid, names };
  }
  const almatyHm = (iso: string) => new Date(iso).toLocaleTimeString('ru-RU', { timeZone: 'Asia/Almaty', hour: '2-digit', minute: '2-digit', hour12: false });

  async function computeHeat(shopIds: number[], fromIn: string, toIn: string) {
    let from = fromIn;
    const to = toIn;
    if (to < from) from = to;
    if (new Date(`${to}T12:00:00+05:00`).getTime() - new Date(`${from}T12:00:00+05:00`).getTime() > 61 * 86400000) from = addDays(to, -61);
    const dates: string[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) dates.push(d);
    const [{ byShop, valid }, { data: shopRows }] = await Promise.all([loadShopDays(shopIds, from, to), supabase.from('shops').select('id, address, district').in('id', shopIds)]);
    const meta = (shopRows || []).map((r: any) => ({ id: r.id, name: (r.district || '').trim() || r.address || `Точка №${r.id}` }));
    const shops = meta.map((m) => {
      const days = byShop.get(m.id) || new Map();
      const byDay = new Map<string, Record<string, any>>(Array.from(days.entries()).map(([d, v]: any) => [d, v.items]));
      const cells = dates.map((date) => {
        const day = days.get(date);
        if (!day) return { date, status: 'miss', time: null as string | null, red: 0, yellow: 0 };
        const res = classifyDayItems(day.items, normsAtDate(byDay, date, valid), valid);
        return { date, status: res.status, time: almatyHm(day.at), red: res.red, yellow: res.yellow };
      });
      return { shopId: m.id, name: m.name, cells };
    });
    return { from, to, dates, shops };
  }

  app.get('/api/analytics/heat', async (req, res) => {
    try {
      const shopIds = String(req.query.shopIds || '').split(',').map((x) => parseInt(x, 10)).filter((n) => Number.isFinite(n));
      const isoRe = /^\d{4}-\d{2}-\d{2}$/;
      if (shopIds.length === 0 || !isoRe.test(String(req.query.from || '')) || !isoRe.test(String(req.query.to || ''))) {
        return res.status(400).json({ error: 'shopIds, from and to (YYYY-MM-DD) are required' });
      }
      res.json(await computeHeat(shopIds, String(req.query.from), String(req.query.to)));
    } catch (e) {
      console.error('Failed to compute the order heat map:', e);
      res.status(500).json({ error: 'Failed to compute the order heat map' });
    }
  });

  // Заявка точки за один день: кто подал, что подал, где отличается от обычной заявки и на сколько.
  app.get('/api/analytics/day', async (req, res) => {
    try {
      const shopId = parseInt(String(req.query.shopId || ''), 10);
      const date = String(req.query.date || '');
      if (!Number.isFinite(shopId) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'shopId and date (YYYY-MM-DD) are required' });
      const [{ byShop, valid, names }, { data: shopRow }] = await Promise.all([loadShopDays([shopId], date, date), supabase.from('shops').select('id, address, district').eq('id', shopId).maybeSingle()]);
      const days = byShop.get(shopId) || new Map();
      const day = days.get(date);
      const shopName = (shopRow?.district || '').trim() || shopRow?.address || `Точка №${shopId}`;
      if (!day) return res.json({ shopId, shopName, date, submitted: false });
      const byDay = new Map<string, Record<string, any>>(Array.from(days.entries()).map(([d, v]: any) => [d, v.items]));
      const nr = normsAtDate(byDay, date, valid);
      const cls = classifyDayItems(day.items, nr, valid);
      const total = Object.entries(day.items).reduce((a, [pid, v]) => a + (valid.has(pid) ? Number(v) || 0 : 0), 0);
      const order = { red: 0, yellow: 1, new: 2, ok: 3, none: 4 } as Record<string, number>;
      const items = cls.rows
        .map((r) => ({ id: r.id, name: names.get(r.id) || r.id, qty: r.qty, avg: r.avg, diff: r.diff, level: r.level }))
        .sort((a, b) => order[a.level] - order[b.level] || Math.abs(b.diff) - Math.abs(a.diff) || a.name.localeCompare(b.name, 'ru'));
      res.json({
        shopId, shopName, date, submitted: true, time: almatyHm(day.at), managerName: day.manager,
        status: cls.status, red: cls.red, yellow: cls.yellow, enoughHistory: nr.n >= 5,
        totalQty: total, usualQty: nr.usualTotal, historyDays: nr.n, items,
      });
    } catch (e) {
      console.error('Failed to load a day order:', e);
      res.status(500).json({ error: 'Failed to load the day order' });
    }
  });

  // Разбор заявок для руководителя и территориального: кто сколько заказывает, какие позиции растут
  // и падают, кто опаздывает, как шли последние две недели. Всё из order_history — это заказы точек,
  // а не продажи (продаж и остатков в приложении нет).
  async function buildInsights(a: {
    shopIds: number[];
    shopMeta: { id: number; name: string }[];
    currentRows: any[];
    previousRows: any[];
    priceById: Map<string, number>;
    nameById: Map<string, string>;
    withLabor: boolean;
    rangeFrom: string;
    rangeTo: string;
  }) {
    const deadline = await getOrderDeadline();
    const [dh, dm] = deadline.split(':').map(Number);
    const dlMin = dh * 60 + dm;
    const minutesOf = (iso: string) => Math.floor((new Date(iso).getTime() + 5 * 3600000) / 60000) % 1440;
    const rowTotals = (row: any) => {
      let qty = 0;
      let sum = 0;
      Object.entries(row.items || {}).forEach(([pid, v]) => {
        const n = Number(v) || 0;
        if (n <= 0 || !a.priceById.has(pid)) return;
        qty += n;
        sum += n * (a.priceById.get(pid) || 0);
      });
      return { qty, sum };
    };
    const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

    // --- позиции: что выросло и упало к прошлому периоду ---
    const cur = new Map<string, number>();
    const prev = new Map<string, number>();
    const fill = (rows: any[], into: Map<string, number>) =>
      rows.forEach((row) =>
        Object.entries(row.items || {}).forEach(([pid, v]) => {
          const n = Number(v) || 0;
          if (n > 0 && a.priceById.has(pid)) into.set(pid, (into.get(pid) || 0) + n);
        })
      );
    fill(a.currentRows, cur);
    fill(a.previousRows, prev);
    const ids = new Set<string>([...cur.keys(), ...prev.keys()]);
    const products = Array.from(ids)
      .map((id) => {
        const price = a.priceById.get(id) || 0;
        const qty = cur.get(id) || 0;
        const prevQty = prev.get(id) || 0;
        return { id, name: a.nameById.get(id) || id, qty, prevQty, sum: Math.round(qty * price), prevSum: Math.round(prevQty * price) };
      })
      .sort((x, y) => y.qty + y.prevQty - (x.qty + x.prevQty))
      .slice(0, 200);

    // --- точки: рейтинг, динамика, как часто вовремя ---
    const perShop = new Map<number, { qty: number; sum: number; prevQty: number; prevSum: number; subs: number; late: number; redDays: number }>();
    a.shopMeta.forEach((m) => perShop.set(m.id, { qty: 0, sum: 0, prevQty: 0, prevSum: 0, subs: 0, late: 0, redDays: 0 }));
    let subsAll = 0;
    let lateAll = 0;
    let minutesSum = 0;
    a.currentRows.forEach((row) => {
      const e = perShop.get(row.shop_id);
      if (!e) return;
      const t = rowTotals(row);
      e.qty += t.qty;
      e.sum += t.sum;
      e.subs += 1;
      const m = minutesOf(row.submitted_at);
      minutesSum += m;
      subsAll += 1;
      if (m > dlMin) {
        e.late += 1;
        lateAll += 1;
      }
    });
    a.previousRows.forEach((row) => {
      const e = perShop.get(row.shop_id);
      if (!e) return;
      const t = rowTotals(row);
      e.prevQty += t.qty;
      e.prevSum += t.sum;
    });
    const shopRanking = a.shopMeta.map((m) => {
      const e = perShop.get(m.id)!;
      return {
        shopId: m.id,
        name: m.name,
        qty: e.qty,
        sum: Math.round(e.sum),
        prevQty: e.prevQty,
        prevSum: Math.round(e.prevSum),
        submissions: e.subs,
        onTimePct: e.subs ? Math.round(((e.subs - e.late) / e.subs) * 100) : null,
      };
    });
    const timeliness = {
      deadline,
      submissions: subsAll,
      late: lateAll,
      onTimePct: subsAll ? Math.round(((subsAll - lateAll) / subsAll) * 100) : null,
      avgTime: subsAll ? hhmm(Math.round(minutesSum / subsAll)) : null,
    };

    // --- последние 6 недель: по дням недели, прогноз на завтра, 14 дней по точкам ---
    const today = almatyToday();
    const histStart = addDays(today, -42);
    const { startIso: histStartIso } = almatyDayRangeUtc(histStart);
    const { data: histRows, error: histErr } = await supabase
      .from('order_history')
      .select('shop_id, items, submitted_at')
      .in('shop_id', a.shopIds)
      .gte('submitted_at', histStartIso);
    if (histErr) throw histErr;
    const latest = new Map<string, any>();
    (histRows || []).forEach((row: any) => {
      const day = new Date(row.submitted_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
      const key = `${row.shop_id}:${day}`;
      const ex = latest.get(key);
      if (!ex || new Date(row.submitted_at) > new Date(ex.submitted_at)) latest.set(key, { ...row, day });
    });
    const days = Array.from(latest.values()).map((row) => ({ ...row, ...rowTotals(row), min: minutesOf(row.submitted_at) }));
    const perDay = new Map<string, { qty: number; sum: number }>();
    days.forEach((r) => {
      const d = perDay.get(r.day) || { qty: 0, sum: 0 };
      d.qty += r.qty;
      d.sum += r.sum;
      perDay.set(r.day, d);
    });
    // среднее по дням недели (пн..вс) за последние 28 дней без сегодняшнего
    const dowBuckets: { qty: number[]; sum: number[] }[] = Array.from({ length: 7 }, () => ({ qty: [], sum: [] }));
    const weekdayMon0 = (iso: string) => (almatyWeekdayIndex(iso) + 6) % 7;
    perDay.forEach((v, day) => {
      if (day >= today || day < addDays(today, -28) || v.qty <= 0) return;
      dowBuckets[weekdayMon0(day)].qty.push(v.qty);
      dowBuckets[weekdayMon0(day)].sum.push(v.sum);
    });
    const avgOf = (arr: number[]) => (arr.length ? Math.round(arr.reduce((n, x) => n + x, 0) / arr.length) : 0);
    const dowAvg = dowBuckets.map((b) => ({ qty: avgOf(b.qty), sum: avgOf(b.sum), days: b.qty.length }));
    const tomorrow = addDays(today, 1);
    const tb = dowBuckets[weekdayMon0(tomorrow)];
    // Берём до 4 последних таких же дней недели, выбросив явно нетипичные (день с тестовой или неполной заявкой).
    const median = (arr: number[]) => (arr.length ? [...arr].sort((x, y) => x - y)[Math.floor(arr.length / 2)] : 0);
    const recent = tb.qty.map((q, i) => ({ q, s: tb.sum[i] })).slice(-6);
    const med = median(recent.map((r) => r.q));
    const kept = recent.filter((r) => r.q >= med * 0.6 && r.q <= med * 1.6).slice(-4);
    const lastSame = kept.map((r) => r.q);
    const lastSameSum = kept.map((r) => r.s);
    const forecast =
      lastSame.length >= 2
        ? { date: tomorrow, qty: avgOf(lastSame), qtyMin: Math.min(...lastSame), qtyMax: Math.max(...lastSame), sum: avgOf(lastSameSum), samples: lastSame.length }
        : null;

    // Дни за выбранный период, когда заявка точки сильно отличалась от обычной (красные дни).
    const heatNow = await computeHeat(a.shopIds, a.rangeFrom, a.rangeTo);
    const redDaysByShop: Record<number, number> = {};
    heatNow.shops.forEach((h) => (redDaysByShop[h.shopId] = h.cells.filter((c) => c.status === 'red').length));

    // --- зарплата цеха на одну штуку (только для руководителя) ---
    let labor: { month: string; perPiece: number; payroll: number; qty: number } | null = null;
    if (a.withLabor) {
      const month = today.slice(0, 7);
      const monthQty = days.filter((r) => r.day.startsWith(month)).reduce((n, r) => n + r.qty, 0);
      const [{ data: sh }, { data: liveRows }] = await Promise.all([
        supabase.from('shifts').select('staff_id, rate').gte('work_date', `${month}-01`).lte('work_date', today),
        supabase.from('staff').select('id'),
      ]);
      const live = new Set((liveRows || []).map((r: any) => r.id));
      const payroll = (sh || []).filter((r: any) => live.has(r.staff_id)).reduce((n: number, r: any) => n + (Number(r.rate) || 0), 0);
      labor = { month, perPiece: monthQty > 0 ? Math.round(payroll / monthQty) : 0, payroll: Math.round(payroll), qty: monthQty };
    }

    return { products, shopRanking, redDaysByShop, timeliness, dowAvg, forecast, labor };
  }

  app.get('/api/analytics', async (req, res) => {
    try {
      const shopIds = String(req.query.shopIds || '')
        .split(',')
        .map((s) => parseInt(s, 10))
        .filter((n) => Number.isFinite(n));
      if (shopIds.length === 0) return res.status(400).json({ error: 'shopIds is required' });

      const isoRe = /^\d{4}-\d{2}-\d{2}$/;
      const isCustom = req.query.period === 'custom' && isoRe.test(String(req.query.from || '')) && isoRe.test(String(req.query.to || ''));
      const period: AnalyticsPeriod = isCustom
        ? 'custom'
        : (['day', 'week', 'month', 'year'] as const).includes(req.query.period as any)
        ? (req.query.period as AnalyticsPeriod)
        : 'day';
      const dateStr = isoRe.test(String(req.query.date || '')) ? String(req.query.date) : almatyToday();

      let current: { start: string; end: string; label: string };
      let previous: { start: string; end: string; label: string };
      if (isCustom) {
        let from = String(req.query.from);
        let to = String(req.query.to);
        if (to < from) [from, to] = [to, from];
        const nDays = Math.min(366, Math.round((new Date(`${to}T12:00:00+05:00`).getTime() - new Date(`${from}T12:00:00+05:00`).getTime()) / 86400000) + 1);
        const end = addDays(from, nDays);
        current = { start: from, end, label: `${formatDayMonth(from)} – ${formatDayMonth(addDays(end, -1))}` };
        previous = { start: addDays(from, -nDays), end: from, label: `предыдущие ${nDays} дн.` };
      } else {
        current = periodRange(period, dateStr);
        previous = previousPeriodRange(period, dateStr);
      }

      const { startIso: queryStartIso } = almatyDayRangeUtc(previous.start);
      const { startIso: currentStartIso } = almatyDayRangeUtc(current.start);
      const { startIso: queryEndIso } = almatyDayRangeUtc(current.end);

      const [{ data: rows, error: rowsErr }, { data: productRows, error: prodErr }, { data: shopRows }] = await Promise.all([
        supabase
          .from('order_history')
          .select('shop_id, items, manager_name, submitted_at')
          .in('shop_id', shopIds)
          .gte('submitted_at', queryStartIso)
          .lt('submitted_at', queryEndIso),
        supabase.from('products').select('id, name, price, category, category_label'),
        supabase.from('shops').select('id, address, district').in('id', shopIds),
      ]);
      if (rowsErr) throw rowsErr;
      if (prodErr) throw prodErr;

      const priceById = new Map<string, number>();
      const catById = new Map<string, { key: string; label: string }>();
      const nameById = new Map<string, string>();
      (productRows || []).forEach((p: any) => {
        priceById.set(p.id, Number(p.price) || 0);
        catById.set(p.id, { key: p.category || 'other', label: p.category_label || p.category || 'Другое' });
        nameById.set(p.id, p.name);
      });

      // Only the latest submission per (shop, Almaty day) counts — a resubmission replaces the
      // earlier one, same rule as /api/order-history/days.
      const latestByShopDay = new Map<string, any>();
      for (const row of rows || []) {
        const day = new Date(row.submitted_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
        const key = `${row.shop_id}:${day}`;
        const existing = latestByShopDay.get(key);
        if (!existing || new Date(row.submitted_at) > new Date(existing.submitted_at)) {
          latestByShopDay.set(key, row);
        }
      }
      const dedupedRows = Array.from(latestByShopDay.values());
      const currentRows = dedupedRows.filter((r) => new Date(r.submitted_at) >= new Date(currentStartIso));
      const previousRows = dedupedRows.filter((r) => new Date(r.submitted_at) < new Date(currentStartIso));

      const series = buildAnalyticsSeries(period, current.start, currentRows, priceById, current.end);

      let totalQty = 0;
      let totalSum = 0;
      const categoryQty = new Map<string, { label: string; qty: number }>();
      const productQty = new Map<string, number>();
      for (const row of currentRows) {
        Object.entries(row.items || {}).forEach(([pid, qtyVal]) => {
          const n = Number(qtyVal) || 0;
          // See the same guard in buildAnalyticsSeries — a real-world case this caught: a shop's
          // one submission from the old built-in demo catalog, still sitting in order_history
          // from before that catalog was removed, was inflating today's totals by 142 pcs under
          // a generic "Другое" category.
          if (n <= 0 || !priceById.has(pid)) return;
          totalQty += n;
          totalSum += n * (priceById.get(pid) || 0);
          const cat = catById.get(pid) || { key: 'other', label: 'Другое' };
          const c = categoryQty.get(cat.key) || { label: cat.label, qty: 0 };
          c.qty += n;
          categoryQty.set(cat.key, c);
          productQty.set(pid, (productQty.get(pid) || 0) + n);
        });
      }
      const categoryBreakdown = Array.from(categoryQty.entries())
        .map(([key, v]) => ({ category: key, label: v.label, qty: v.qty }))
        .sort((a, b) => b.qty - a.qty);
      const topProducts = Array.from(productQty.entries())
        .map(([id, qty]) => ({ id, name: nameById.get(id) || id, qty }))
        .sort((a, b) => b.qty - a.qty)
        .slice(0, 5);

      let prevQty = 0;
      let prevSum = 0;
      for (const row of previousRows) {
        Object.entries(row.items || {}).forEach(([pid, qtyVal]) => {
          const n = Number(qtyVal) || 0;
          if (n <= 0 || !priceById.has(pid)) return;
          prevQty += n;
          prevSum += n * (priceById.get(pid) || 0);
        });
      }
      const pct = (curr: number, prev: number) => (prev === 0 ? null : Math.round(((curr - prev) / prev) * 1000) / 10);

      let peakBucket: SeriesBucket | null = null;
      for (const s of series) {
        if (!peakBucket || s.sum > peakBucket.sum) peakBucket = s;
      }
      const peakLabel = period === 'day' ? 'Пиковый час' : period === 'year' ? 'Лучший месяц' : 'Лучший день';

      const shopMeta = (shopRows || []).map((r: any) => ({ id: r.id, name: (r.district || '').trim() || r.address || `Точка №${r.id}` }));
      const insights = await buildInsights({ shopIds, shopMeta, currentRows, previousRows, priceById, nameById, withLabor: req.query.labor === '1', rangeFrom: current.start, rangeTo: addDays(current.end, -1) > almatyToday() ? almatyToday() : addDays(current.end, -1) });

      let notSubmittedToday: { count: number; shopNames: string[] } | null = null;
      if (period === 'day' && dateStr === almatyToday()) {
        const { data: todayOrders } = await supabase
          .from('orders')
          .select('shop_id, status')
          .eq('order_date', dateStr)
          .in('shop_id', shopIds);
        const submittedSet = new Set(
          (todayOrders || []).filter((o: any) => o.status !== 'draft').map((o: any) => o.shop_id)
        );
        const missingShops = (shopRows || []).filter((s: any) => !submittedSet.has(s.id));
        notSubmittedToday = {
          count: missingShops.length,
          shopNames: missingShops.map((s: any) => (s.district || '').trim() || s.address || `Точка №${s.id}`),
        };
      }

      const last7Days = await buildLast7Days(shopIds);

      // Typical day for these points: the 30 days before the period shown, counting only days
      // that actually had orders (a day nobody ordered — early days of the network, a holiday —
      // would just drag the line down). Drawn on the chart so "above or below usual" is visible
      // at a glance. Latest submission per shop per day, same rule as everything above.
      let dailyAverage: { qty: number; sum: number; days: number } | null = null;
      {
        const { startIso: avgStartIso } = almatyDayRangeUtc(addDays(current.start, -30));
        const { data: avgRows, error: avgErr } = await supabase
          .from('order_history')
          .select('shop_id, items, submitted_at')
          .in('shop_id', shopIds)
          .gte('submitted_at', avgStartIso)
          .lt('submitted_at', currentStartIso);
        if (avgErr) throw avgErr;
        const latest = new Map<string, any>();
        for (const row of avgRows || []) {
          const day = new Date(row.submitted_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
          const key = `${row.shop_id}:${day}`;
          const prev = latest.get(key);
          if (!prev || new Date(row.submitted_at) > new Date(prev.submitted_at)) latest.set(key, { ...row, day });
        }
        const perDay = new Map<string, { qty: number; sum: number }>();
        for (const row of latest.values()) {
          const d = perDay.get(row.day) || { qty: 0, sum: 0 };
          Object.entries(row.items || {}).forEach(([pid, qtyVal]) => {
            const n = Number(qtyVal) || 0;
            if (n <= 0 || !priceById.has(pid)) return;
            d.qty += n;
            d.sum += n * (priceById.get(pid) || 0);
          });
          perDay.set(row.day, d);
        }
        const days = Array.from(perDay.values()).filter((d) => d.qty > 0);
        if (days.length > 0) {
          dailyAverage = {
            qty: Math.round(days.reduce((n, d) => n + d.qty, 0) / days.length),
            sum: Math.round(days.reduce((n, d) => n + d.sum, 0) / days.length),
            days: days.length,
          };
        }
      }

      res.json({
        period,
        range: current,
        dailyAverage,
        totals: { qty: totalQty, sum: Math.round(totalSum) },
        series,
        categoryBreakdown,
        topProducts,
        peak: peakBucket ? { label: peakLabel, bucketLabel: peakBucket.label, qty: peakBucket.qty, sum: peakBucket.sum } : null,
        notSubmittedToday,
        comparison: {
          label: previous.label,
          qty: prevQty,
          sum: Math.round(prevSum),
          deltaQtyPct: pct(totalQty, prevQty),
          deltaSumPct: pct(totalSum, prevSum),
        },
        last7Days,
        insights,
      });
    } catch (e) {
      console.error('Failed to compute analytics:', e);
      res.status(500).json({ error: 'Failed to compute analytics' });
    }
  });

  // Update order status (accept / reject / submitted)
  app.patch('/api/orders/:shopId/status', async (req, res) => {
    try {
      const shopId = parseInt(req.params.shopId, 10);
      const { status } = req.body;
      const timeStr = timeNow();

      const today = almatyToday();
      const { data: existingOrderRow } = await supabase
        .from('orders')
        .select('*')
        .eq('shop_id', shopId)
        .eq('order_date', today)
        .maybeSingle();

      let order: any;
      if (existingOrderRow) {
        order = orderFromDb(existingOrderRow);
        order.status = status;
        if (status === 'accepted') order.acceptedAt = timeStr;
      } else {
        const { data: shopRow } = await supabase.from('shops').select('*').eq('id', shopId).maybeSingle();
        const shop = shopRow ? shopFromDb(shopRow) : null;
        order = {
          shopId,
          orderDate: today,
          items: {},
          status: status || 'draft',
          managerName: shop?.manager || '',
          acceptedAt: status === 'accepted' ? timeStr : undefined,
        };
      }
      order.orderDate = today;

      const { error } = await supabase.from('orders').upsert(orderToDb(order));
      if (error) throw error;

      res.json({ success: true, order });

      // Keep the append-only history in sync with the final decision, so a past date's history
      // shows what actually happened (not just that something was submitted that day). Applies
      // only to the single most recent submission for this shop (found first, then updated by
      // id — an update() can't itself be ordered/limited, that would touch every past row).
      if (status === 'accepted' || status === 'rejected') {
        supabase
          .from('order_history')
          .select('id')
          .eq('shop_id', shopId)
          .order('submitted_at', { ascending: false })
          .limit(1)
          .then(({ data: rows, error: selectError }) => {
            if (selectError) {
              console.error(`Failed to find latest order_history row for shop ${shopId}:`, selectError);
              return;
            }
            if (!rows || rows.length === 0) return;
            return supabase
              .from('order_history')
              .update({ status, decided_at: new Date().toISOString() })
              .eq('id', rows[0].id);
          })
          .then((result) => {
            if (result && 'error' in result && result.error) {
              console.error(`Failed to sync order_history status for shop ${shopId}:`, result.error);
            }
          });
      }

      // Tell everyone with a stake in the decision: the manager who submitted it (otherwise
      // their device only finds out on its own next poll), plus the Owner and the production
      // managers, so a decision is visible to supervision without opening the app.
      if (status === 'accepted' || status === 'rejected') {
        notifyOrderDecision(shopId, status, order).catch((e) =>
          console.error(`Failed to notify about order decision for shop ${shopId}:`, e)
        );
      }
    } catch (e) {
      console.error('Failed to update order status:', e);
      res.status(500).json({ error: 'Failed to update order status' });
    }
  });

  // Owner/Admin: wipe a shop's current order entirely — for clearing out a stray/test entry
  // (e.g. accepted or rejected by mistake with nothing actually ordered), not a normal part of
  // daily use. The shop reverts to its default "never ordered" state; order_history is untouched.
  app.delete('/api/orders/:shopId', async (req, res) => {
    try {
      const shopId = parseInt(req.params.shopId, 10);
      const { error } = await supabase.from('orders').delete().eq('shop_id', shopId);
      if (error) throw error;
      res.json({ success: true });
    } catch (e) {
      console.error('Failed to delete order:', e);
      res.status(500).json({ error: 'Failed to delete order' });
    }
  });

  // ---------------------------------------------------------------------------------------
  // Timesheet (табель). One `shifts` row per person per day actually worked; `rate` is frozen
  // on the row so a later raise never rewrites past months' pay.
  // ---------------------------------------------------------------------------------------

  // Calendar-month bounds as plain YYYY-MM-DD, which is what a `date` column compares against.
  // No timezone maths needed: a date has no time, and month boundaries are the same everywhere.
  const monthRange = (month: string) => {
    const m = /^(\d{4})-(\d{2})$/.exec(month || '');
    if (!m) return null;
    const year = Number(m[1]);
    const mon = Number(m[2]);
    if (mon < 1 || mon > 12) return null;
    const pad = (n: number) => String(n).padStart(2, '0');
    const lastDay = new Date(Date.UTC(year, mon, 0)).getUTCDate();
    return { from: `${year}-${pad(mon)}-01`, to: `${year}-${pad(mon)}-${pad(lastDay)}` };
  };

  // Read the month's shifts — everyone's, or one person's with ?staffId=. Deliberately open,
  // like every other read in this app: there is no server-side identity for employees yet, and
  // gating this would only look like protection without being any.
  // ---- Посещение: «Я пришёл» ----
  // Where the workshop is: coordinates saved on the spot (not an address — maps disagree about
  // addresses) plus a radius. Stored in app_settings as JSON; null until someone sets it.
  const loadWorkshopLocation = async () => {
    const { data, error } = await supabase.from('app_settings').select('value').eq('key', 'workshop_location').maybeSingle();
    if (error) throw error;
    try {
      const v = data?.value ? JSON.parse(data.value) : null;
      if (v && Number.isFinite(v.lat) && Number.isFinite(v.lng)) {
        return { lat: Number(v.lat), lng: Number(v.lng), radius: Number(v.radius) > 0 ? Number(v.radius) : 150 };
      }
    } catch {
      /* fall through */
    }
    return null;
  };

  const distanceMetres = (aLat: number, aLng: number, bLat: number, bLng: number) => {
    const rad = (d: number) => (d * Math.PI) / 180;
    const dLat = rad(bLat - aLat);
    const dLng = rad(bLng - aLng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
    return Math.round(2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h))));
  };

  app.get('/api/attendance/location', async (_req, res) => {
    try {
      res.json({ location: await loadWorkshopLocation() });
    } catch (e) {
      console.error('Failed to load workshop location:', e);
      res.status(500).json({ error: 'Failed to load workshop location' });
    }
  });

  // Owner or «Заведующий производством», verified through Telegram initData. Without lat/lng
  // it only changes the radius of the point that is already saved.
  app.post('/api/attendance/location', async (req, res) => {
    try {
      const { initData, lat, lng, radius } = req.body || {};
      if (!(await canManageDeadline(String(initData || '')))) {
        return res.status(403).json({ error: 'Задать местоположение цеха может только владелец или заведующий производством' });
      }
      const r = radius == null ? null : Number(radius);
      if (r != null && !(r >= 30 && r <= 5000)) {
        return res.status(400).json({ error: 'Радиус — от 30 до 5000 метров' });
      }
      const existing = await loadWorkshopLocation();
      let next;
      if (lat != null || lng != null) {
        const la = Number(lat);
        const ln = Number(lng);
        if (!(la >= -90 && la <= 90 && ln >= -180 && ln <= 180)) {
          return res.status(400).json({ error: 'Некорректные координаты' });
        }
        next = { lat: la, lng: ln, radius: r ?? existing?.radius ?? 150 };
      } else if (existing && r != null) {
        next = { ...existing, radius: r };
      } else {
        return res.status(400).json({ error: 'Нужны координаты цеха' });
      }
      const { error } = await supabase
        .from('app_settings')
        .upsert({ key: 'workshop_location', value: JSON.stringify(next), updated_at: new Date().toISOString() });
      if (error) throw error;
      res.json({ success: true, location: next });
    } catch (e) {
      console.error('Failed to save workshop location:', e);
      res.status(500).json({ error: 'Не удалось сохранить. Попробуйте ещё раз.' });
    }
  });

  // The person marks their own arrival for today (Kazakhstan day): 1 or 0.5 shift. A repeat
  // call the same day never re-records the arrival — it only switches 1 ↔ 0.5 and re-prices.
  app.post('/api/attendance/check-in', async (req, res) => {
    try {
      const { staffId, units, lat, lng, accuracy } = req.body || {};
      const u = Number(units);
      if (!staffId || (u !== 1 && u !== 0.5)) {
        return res.status(400).json({ error: 'Выберите 1 смену или 0,5' });
      }
      const { data: staffRow, error: staffErr } = await supabase
        .from('staff')
        .select('id, name, role, shift_rate')
        .eq('id', staffId)
        .maybeSingle();
      if (staffErr) throw staffErr;
      if (!staffRow || staffRow.role !== 'employee') {
        return res.status(404).json({ error: 'Сотрудник не найден' });
      }

      const today = almatyToday();
      const { data: existing, error: existingErr } = await supabase
        .from('shifts')
        .select('*')
        .eq('staff_id', staffId)
        .eq('work_date', today)
        .maybeSingle();
      if (existingErr) throw existingErr;

      // Money for a full shift: the day's own frozen rate if it already exists (a manager may
      // have set it), otherwise the person's current tariff.
      const full = existing ? (Number(existing.rate) || 0) / (Number(existing.units ?? 1) || 1) : Number(staffRow.shift_rate) || 0;
      const row: Record<string, unknown> = {
        staff_id: staffId,
        work_date: today,
        rate: Math.round(full * u),
        units: u,
      };

      // The arrival itself is only accepted at the workshop: it needs the saved workshop point,
      // the person's own position, and the two to be within the radius. Switching 1 ↔ 0.5 later
      // the same day doesn't re-check — they've already been counted as present.
      const firstMark = !existing?.check_in_at;
      if (firstMark) {
        const place = await loadWorkshopLocation();
        if (!place) {
          return res.status(409).json({
            code: 'no_workshop',
            error: 'Местоположение цеха ещё не задано, отметиться пока нельзя. Сообщите управляющему.',
          });
        }
        const la = lat == null ? NaN : Number(lat);
        const ln = lng == null ? NaN : Number(lng);
        if (!(Number.isFinite(la) && Number.isFinite(ln) && Math.abs(la) <= 90 && Math.abs(ln) <= 180)) {
          return res.status(400).json({ code: 'no_geo', error: 'Нужна геолокация: включите её и повторите.' });
        }
        const distance = distanceMetres(la, ln, place.lat, place.lng);
        // GPS is rarely exact indoors, so the position's own reported error is forgiven — but only
        // up to 50 m, otherwise a bad fix would let anyone through.
        const slack = Math.min(Math.max(Number(accuracy) || 0, 0), 50);
        if (distance > place.radius + slack) {
          return res.status(403).json({
            code: 'too_far',
            error: `Вы не в цехе: до него ${distance < 1000 ? `${distance} м` : `${(distance / 1000).toFixed(1).replace('.', ',')} км`}, а отметиться можно в пределах ${place.radius} м.`,
          });
        }
        row.check_in_at = new Date().toISOString();
        row.check_in_lat = la;
        row.check_in_lng = ln;
        row.check_in_distance = distance;
      }

      const { data, error } = await supabase
        .from('shifts')
        .upsert(row, { onConflict: 'staff_id,work_date' })
        .select()
        .maybeSingle();
      if (error) {
        const msg = String(error.message || '');
        if (/units|check_in/i.test(msg)) {
          console.error('Attendance columns are missing — run supabase/schema.sql:', error);
          return res.status(503).json({ error: 'Отметка ещё не включена: нужно обновить базу. Сообщите управляющему.' });
        }
        throw error;
      }

      supabase
        .from('shift_changes')
        .insert({
          staff_id: staffId,
          staff_name: staffRow.name,
          work_date: today,
          action: 'set',
          rate: row.rate,
          actor_name: `${staffRow.name} (отметился сам, ${u === 1 ? '1 смена' : '0,5 смены'})`,
        })
        .then(({ error: logError }) => {
          if (logError) console.error('Failed to log a check-in:', logError);
        });

      res.json({ success: true, shift: data ? shiftFromDb(data) : null });
    } catch (e) {
      console.error('Failed to check in:', e);
      res.status(500).json({ error: 'Не удалось отметиться. Попробуйте ещё раз.' });
    }
  });

  // Журнал посещения за один день: смены этого дня вместе с данными отметки.
  app.get('/api/attendance', async (req, res) => {
    try {
      const date = String(req.query.date || almatyToday());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
      const [{ data, error }, location] = await Promise.all([
        supabase.from('shifts').select('*').eq('work_date', date),
        loadWorkshopLocation(),
      ]);
      if (error) throw error;
      const { data: liveRows } = await supabase.from('staff').select('id');
      const live = new Set((liveRows || []).map((r: any) => r.id));
      res.json({ date, location, shifts: (data || []).filter((s: any) => live.has(s.staff_id)).map(shiftFromDb) });
    } catch (e) {
      console.error('Failed to load attendance:', e);
      res.status(500).json({ error: 'Failed to load attendance' });
    }
  });

  app.get('/api/timesheet', async (req, res) => {
    try {
      const range = monthRange(String(req.query.month || ''));
      if (!range) return res.status(400).json({ error: 'month must be YYYY-MM' });

      let query = supabase
        .from('shifts')
        .select('*')
        .gte('work_date', range.from)
        .lte('work_date', range.to)
        .order('work_date', { ascending: true });

      const staffId = req.query.staffId ? String(req.query.staffId) : null;
      if (staffId) query = query.eq('staff_id', staffId);

      const { data, error } = await query;
      if (error) throw error;
      const month = String(req.query.month);
      if (staffId) return res.json({ shifts: (data || []).map(shiftFromDb), formerStaff: [], bonuses: await loadBonuses(month, staffId) });

      const { visible, formerStaff } = await splitFormerStaff(month, data || []);
      res.json({ shifts: visible.map(shiftFromDb), formerStaff, bonuses: await loadBonuses(month) });
    } catch (e) {
      console.error('Failed to load timesheet:', e);
      res.status(500).json({ error: 'Failed to load timesheet' });
    }
  });

  // Выбор точек «для просмотра». Территориальным управляющим, которым это включили (список в
  // app_settings → territorial_self_pick), можно из всех точек отметить те, данные которых хочется
  // видеть. Закрепление точки за управляющим и сообщения об отклонениях это не меняет.
  const watchKey = (staffId: string) => `territorial_watch:${staffId}`;
  async function selfPickEnabled(staffId: string): Promise<boolean> {
    const { data } = await supabase.from('app_settings').select('value').eq('key', 'territorial_self_pick').maybeSingle();
    try {
      const list = data?.value ? JSON.parse(data.value) : [];
      return Array.isArray(list) && list.map(String).includes(staffId);
    } catch {
      return false;
    }
  }
  app.get('/api/territorial-watch', async (req, res) => {
    try {
      const staffId = String(req.query.staffId || '');
      if (!staffId) return res.status(400).json({ error: 'staffId is required' });
      const enabled = await selfPickEnabled(staffId);
      let shopIds: number[] = [];
      if (enabled) {
        const { data } = await supabase.from('app_settings').select('value').eq('key', watchKey(staffId)).maybeSingle();
        try {
          const parsed = data?.value ? JSON.parse(data.value) : [];
          if (Array.isArray(parsed)) shopIds = parsed.map(Number).filter((n) => Number.isFinite(n));
        } catch {
          shopIds = [];
        }
      }
      res.json({ enabled, shopIds });
    } catch (e) {
      console.error('Failed to read the watch list:', e);
      res.status(500).json({ error: 'Failed to read the watch list' });
    }
  });
  app.post('/api/territorial-watch', async (req, res) => {
    try {
      const { staffId, shopIds, initData } = req.body || {};
      if (!staffId || !Array.isArray(shopIds)) return res.status(400).json({ error: 'staffId and shopIds are required' });
      if (!(await selfPickEnabled(String(staffId)))) return res.status(403).json({ error: 'Выбор точек для вас не включён.' });
      // Подтверждаем, что запрос от самого этого управляющего (или владельца) — по подписи Telegram.
      const botToken = process.env.TELEGRAM_BOT_TOKEN;
      const verified = botToken && initData ? verifyTelegramInitData(String(initData), botToken) : null;
      if (!verified || !verified.valid || verified.userId == null) {
        return res.status(403).json({ error: 'Нет подтверждения доступа. Откройте приложение через Telegram.' });
      }
      const isOwner = !!process.env.OWNER_TELEGRAM_ID && String(verified.userId) === String(process.env.OWNER_TELEGRAM_ID);
      const { data: person, error: personErr } = await supabase.from('staff').select('id, role, telegram_user_id').eq('id', String(staffId)).maybeSingle();
      if (personErr) throw personErr;
      if (!person || person.role !== 'territorial_manager') return res.status(404).json({ error: 'Территориальный управляющий не найден.' });
      if (!isOwner && String(person.telegram_user_id || '') !== String(verified.userId)) {
        return res.status(403).json({ error: 'Это выбор другого человека.' });
      }
      const { data: shopRows, error: shopErr } = await supabase.from('shops').select('id');
      if (shopErr) throw shopErr;
      const known = new Set((shopRows || []).map((r: any) => Number(r.id)));
      const clean = Array.from(new Set(shopIds.map(Number))).filter((n) => known.has(n));
      const { error } = await supabase.from('app_settings').upsert({ key: watchKey(String(staffId)), value: JSON.stringify(clean), updated_at: new Date().toISOString() });
      if (error) throw error;
      res.json({ success: true, shopIds: clean });
    } catch (e) {
      console.error('Failed to save the watch list:', e);
      res.status(500).json({ error: 'Не удалось сохранить. Попробуйте ещё раз.' });
    }
  });

  // Премия сотруднику за месяц — начисление к зарплате. Ставят владелец и заведующий производством.
  app.post('/api/timesheet/bonus', async (req, res) => {
    try {
      const { staffId, month, amount, initData } = req.body || {};
      if (!(await canManageDeadline(String(initData || '')))) {
        return res.status(403).json({ error: 'Премию могут ставить владелец и заведующий производством (откройте приложение через Telegram).' });
      }
      const value = Math.round(Number(amount));
      if (!staffId || !/^\d{4}-\d{2}$/.test(String(month || '')) || !Number.isFinite(value) || value < 0 || value > 100000000) {
        return res.status(400).json({ error: 'Укажите сотрудника, месяц и сумму премии (не меньше нуля).' });
      }
      const { data: person, error: personErr } = await supabase.from('staff').select('id').eq('id', String(staffId)).maybeSingle();
      if (personErr) throw personErr;
      if (!person) return res.status(404).json({ error: 'Сотрудник не найден.' });
      const key = bonusKey(String(month), String(staffId));
      if (value === 0) {
        const { error } = await supabase.from('app_settings').delete().eq('key', key);
        if (error) throw error;
      } else {
        const { error } = await supabase.from('app_settings').upsert({ key, value: String(value), updated_at: new Date().toISOString() });
        if (error) throw error;
      }
      res.json({ success: true, amount: value });
    } catch (e) {
      console.error('Failed to save a bonus:', e);
      res.status(500).json({ error: 'Не удалось сохранить премию. Попробуйте ещё раз.' });
    }
  });

  // Табель за месяц в Excel — та же таблица, что на экране: подразделения, дни, начислено, премия,
  // аванс и «к выдаче».
  app.get('/api/timesheet/export.xlsx', async (req, res) => {
    try {
      const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : almatyToday().slice(0, 7);
      const range = monthRange(month);
      if (!range) return res.status(400).json({ error: 'month must be YYYY-MM' });
      const [y, m] = month.split('-').map(Number);
      const nextMonth = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`;
      const { startIso } = almatyDayRangeUtc(`${month}-01`);
      const { startIso: endIso } = almatyDayRangeUtc(nextMonth);
      const [staffR, shiftsR, layoutR, advR] = await Promise.all([
        supabase.from('staff').select('*'),
        supabase.from('shifts').select('*').gte('work_date', range.from).lte('work_date', range.to),
        supabase.from('app_settings').select('value').eq('key', 'timesheet_layout').maybeSingle(),
        supabase.from('advance_requests').select('staff_id, amount').eq('status', 'approved').gte('created_at', startIso).lt('created_at', endIso),
      ]);
      for (const r of [staffR, shiftsR, advR]) if (r.error) throw r.error;
      const { visible, formerStaff } = await splitFormerStaff(month, shiftsR.data || []);
      const bonuses = await loadBonuses(month);
      const shifts = visible.map(shiftFromDb);
      const isCurrent = month === almatyToday().slice(0, 7);

      const live = (staffR.data || []).map(staffFromDb).filter((x: any) => x.role === 'employee');
      const employees = [...live, ...formerStaff.filter((f: any) => !live.some((x: any) => x.id === f.id))].sort((a: any, b: any) =>
        String(a.name).localeCompare(String(b.name), 'ru')
      );
      let layout: LayoutGroup[] | null = null;
      try {
        const parsed = layoutR.data?.value ? JSON.parse(layoutR.data.value) : null;
        layout = Array.isArray(parsed?.groups) ? parsed.groups : null;
      } catch {
        layout = null;
      }
      const groups = buildGroups(employees as any, layout);
      const byId = new Map(employees.map((x: any) => [x.id, x]));
      const advanceBy = new Map<string, number>();
      (advR.data || []).forEach((r: any) => advanceBy.set(r.staff_id, (advanceBy.get(r.staff_id) || 0) + (Number(r.amount) || 0)));

      const dayCount = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const days = Array.from({ length: dayCount }, (_, i) => i + 1);
      const WEEKDAYS = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
      const weekdayOf = (d: number) => new Date(`${month}-${String(d).padStart(2, '0')}T12:00:00+05:00`).getDay();
      const monthLabel = new Date(`${month}-15T12:00:00+05:00`).toLocaleDateString('ru-RU', { month: 'long', year: 'numeric', timeZone: 'Asia/Almaty' });

      const wb = new ExcelJS.Workbook();
      wb.creator = 'Master Bakery';
      const ws = wb.addWorksheet('Табель', {
        views: [{ state: 'frozen', xSplit: 3, ySplit: 3 }],
        pageSetup: { paperSize: 8 as unknown as ExcelJS.PaperSize, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
      });
      const lastCol = 3 + dayCount + 6;
      const thin: Partial<ExcelJS.Borders> = {
        top: { style: 'thin', color: { argb: 'FF94A3B8' } }, left: { style: 'thin', color: { argb: 'FF94A3B8' } },
        bottom: { style: 'thin', color: { argb: 'FF94A3B8' } }, right: { style: 'thin', color: { argb: 'FF94A3B8' } },
      };
      const fill = (argb: string): ExcelJS.Fill => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
      const box = (row: ExcelJS.Row) => { for (let c = 1; c <= lastCol; c++) row.getCell(c).border = thin; };

      ws.addRow([`Табель учёта рабочего времени за ${monthLabel}`]).font = { bold: true, size: 14 };
      ws.addRow([]);
      const head = ws.addRow(['№', 'ФИО', 'Должность', ...days.map((d) => d), 'Кол-во дней', 'Ставка', 'Начислено', 'Премия', 'Аванс', 'К выдаче']);
      head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      head.height = 32;
      head.eachCell((c, col) => {
        c.fill = fill(col > 3 && col <= 3 + dayCount && [0, 6].includes(weekdayOf(col - 3)) ? 'FF065F46' : 'FF059669');
        c.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      });
      box(head);
      const wk = ws.addRow(['', '', '', ...days.map((d) => WEEKDAYS[weekdayOf(d)]), '', '', '', '', '', '']);
      wk.font = { size: 8, color: { argb: 'FF64748B' } };
      wk.eachCell((c) => { c.alignment = { horizontal: 'center' }; });

      const money = (row: ExcelJS.Row, from: number) => { for (let c = from; c <= lastCol; c++) row.getCell(c).numFmt = '#,##0'; };
      const tot = { earned: 0, bonus: 0, advance: 0, payout: 0 };
      let no = 0;
      groups.forEach((g) => {
        const members = g.staffIds.map((id) => byId.get(id)).filter(Boolean) as any[];
        if (members.length === 0) return;
        const gh = ws.addRow(['', g.label]);
        gh.font = { bold: true };
        for (let c = 1; c <= lastCol; c++) gh.getCell(c).fill = fill('FFE0F2FE');
        box(gh);
        const sub = { earned: 0, bonus: 0, advance: 0, payout: 0 };
        members.forEach((mem) => {
          const mine = shifts.filter((x: any) => x.staffId === mem.id);
          const earned = mine.reduce((n: number, x: any) => n + (Number(x.rate) || 0), 0);
          const unitsSum = mine.reduce((n: number, x: any) => n + (Number(x.units ?? 1) || 1), 0);
          const bonus = bonuses[mem.id] || 0;
          const advance = advanceBy.get(mem.id) || 0;
          const payout = earned + bonus - advance;
          const rate = monthShiftRate(mine, mem.shiftRate, isCurrent);
          const cells = days.map((d) => {
            const sh = mine.find((x: any) => x.workDate === `${month}-${String(d).padStart(2, '0')}`);
            return sh ? Number(sh.units ?? 1) || 1 : '';
          });
          no += 1;
          const row = ws.addRow([no, mem.name, mem.position || '', ...cells, unitsSum || '', rate || '', earned || '', bonus || '', advance || '', earned || bonus || advance ? payout : '']);
          box(row);
          money(row, 3 + dayCount + 2);
          for (let c = 4; c <= 3 + dayCount; c++) {
            const cell = row.getCell(c);
            cell.alignment = { horizontal: 'center' };
            if (cell.value !== '' && cell.value !== null) cell.fill = fill(Number(cell.value) === 0.5 ? 'FFFDE68A' : 'FFD1FAE5');
          }
          row.getCell(3 + dayCount + 1).alignment = { horizontal: 'center' };
          const payCell = row.getCell(lastCol);
          payCell.font = { bold: true };
          if (earned || bonus || advance) payCell.fill = fill(payout > 0 ? 'FF86EFAC' : 'FFFCA5A5');
          sub.earned += earned; sub.bonus += bonus; sub.advance += advance; sub.payout += payout;
        });
        const sr = ws.addRow(['', `Итого: ${g.label.toLowerCase()}`, '', ...days.map(() => ''), '', '', sub.earned, sub.bonus, sub.advance, sub.payout]);
        sr.font = { bold: true };
        for (let c = 1; c <= lastCol; c++) sr.getCell(c).fill = fill('FFBAE6FD');
        box(sr);
        money(sr, 3 + dayCount + 2);
        tot.earned += sub.earned; tot.bonus += sub.bonus; tot.advance += sub.advance; tot.payout += sub.payout;
      });
      const fr = ws.addRow(['', 'ИТОГО ПО ЦЕХУ', '', ...days.map(() => ''), '', '', tot.earned, tot.bonus, tot.advance, tot.payout]);
      fr.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      for (let c = 1; c <= lastCol; c++) fr.getCell(c).fill = fill('FF1E293B');
      box(fr);
      money(fr, 3 + dayCount + 2);

      ws.getColumn(1).width = 5;
      ws.getColumn(2).width = 28;
      ws.getColumn(3).width = 22;
      for (let d = 1; d <= dayCount; d++) ws.getColumn(3 + d).width = 4.2;
      [11, 10, 13, 11, 11, 13].forEach((w, i) => (ws.getColumn(3 + dayCount + 1 + i).width = w));

      const buffer = await wb.xlsx.writeBuffer();
      const fileName = `Табель — ${monthLabel}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="timesheet-${month}.xlsx"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
      res.send(Buffer.from(buffer as ArrayBuffer));
    } catch (e) {
      console.error('Failed to export the timesheet:', e);
      res.status(500).json({ error: 'Не удалось собрать файл' });
    }
  });

  // Record or correct one shift. Reachable by the Owner or «Заведующий производством» — see
  // the comment above the endpoint definitions removed from requireOwner, below.
  app.post('/api/timesheet/shift', async (req, res) => {
    try {
      const { staffId, workDate, rate, note, actorName, units } = req.body || {};
      // Used to be requireOwner-only, back when Owner was the only reachable admin identity.
      // «Заведующий производством» now reaches this same screen (AdminView's "Табель" tile,
      // gated by the manage_personnel permission) and needs to actually be able to save a
      // shift, not just look at the tile — same UI-gated-only posture as personnel/catalog
      // edits elsewhere in this app.
      if (!staffId || !/^\d{4}-\d{2}-\d{2}$/.test(String(workDate || ''))) {
        return res.status(400).json({ error: 'staffId and workDate (YYYY-MM-DD) are required' });
      }
      const numericRate = Number(rate);
      if (!Number.isFinite(numericRate) || numericRate < 0) {
        return res.status(400).json({ error: 'rate must be a non-negative number' });
      }
      // Optional: 1 = full shift, 0.5 = half. Left out, the day keeps whatever it already had.
      // Курьеру ставят число точек за день (целое), остальным — 1 или 0,5.
      if (units != null) {
        const u = Number(units);
        if (!(u === 0.5 || (Number.isInteger(u) && u >= 1 && u <= 200))) {
          return res.status(400).json({ error: 'units must be 0.5 or a whole number from 1 to 200' });
        }
      }

      // Upsert on (staff_id, work_date) so re-recording the same day corrects that row rather
      // than adding a second one — the unique constraint makes double pay impossible anyway,
      // this just turns it into an update instead of an error.
      const { data, error } = await supabase
        .from('shifts')
        .upsert(
          {
            staff_id: staffId,
            work_date: workDate,
            rate: numericRate,
            note: note || null,
            ...(units != null ? { units: Number(units) } : {}),
          },
          { onConflict: 'staff_id,work_date' }
        )
        .select()
        .maybeSingle();
      if (error) throw error;

      // Fire-and-forget: who touched this person's pay, and when — see shift_changes in
      // schema.sql. Never blocks the write itself on the log succeeding.
      const { data: staffRow } = await supabase.from('staff').select('name').eq('id', staffId).maybeSingle();
      supabase.from('shift_changes').insert({
        staff_id: staffId,
        staff_name: staffRow?.name || staffId,
        work_date: workDate,
        action: 'set',
        rate: numericRate,
        actor_name: actorName || 'Неизвестно',
      }).then(({ error: logError }) => {
        if (logError) console.error('Failed to log a shift change:', logError);
      });

      res.json({ success: true, shift: data ? shiftFromDb(data) : null });
    } catch (e) {
      console.error('Failed to save shift:', e);
      res.status(500).json({ error: 'Failed to save shift' });
    }
  });

  // Tariff changed in the monthly grid: every shift this person already has in that month is
  // re-priced at the new rate (the grid reads «days × tariff», like the paper timesheet), while
  // other months keep the rate frozen on their shifts. Each re-priced day goes to the change log.
  app.post('/api/timesheet/month-rate', async (req, res) => {
    try {
      const { staffId, month, rate, actorName } = req.body || {};
      const range = monthRange(String(month || ''));
      const numericRate = Number(rate);
      if (!staffId || !range || !Number.isFinite(numericRate) || numericRate < 0) {
        return res.status(400).json({ error: 'staffId, month (YYYY-MM) and a non-negative rate are required' });
      }
      // Ставку пересчитывают только в текущем месяце; прошлые остаются со ставкой, по которой посчитаны.
      if (String(month) !== almatyToday().slice(0, 7)) {
        return res.status(400).json({ error: 'Ставку меняют только в текущем месяце — прошлые месяцы не пересчитываются.' });
      }
      const { data: current, error: currentErr } = await supabase
        .from('shifts')
        .select('*')
        .eq('staff_id', staffId)
        .gte('work_date', range.from)
        .lte('work_date', range.to);
      if (currentErr) throw currentErr;
      // A half shift (units 0.5) is re-priced at half of the new tariff, a full one at all of it.
      const idsByUnits = new Map<number, number[]>();
      (current || []).forEach((s: any) => {
        const u = Number(s.units ?? 1) || 1;
        idsByUnits.set(u, [...(idsByUnits.get(u) || []), s.id]);
      });
      const updated: any[] = [];
      for (const [u, ids] of idsByUnits) {
        const { data: part, error: partErr } = await supabase
          .from('shifts')
          .update({ rate: Math.round(numericRate * u) })
          .in('id', ids)
          .select();
        if (partErr) throw partErr;
        updated.push(...(part || []));
      }
      if (updated.length > 0) {
        const { data: staffRow } = await supabase.from('staff').select('name').eq('id', staffId).maybeSingle();
        supabase
          .from('shift_changes')
          .insert(
            updated.map((s: any) => ({
              staff_id: staffId,
              staff_name: staffRow?.name || staffId,
              work_date: s.work_date,
              action: 'set',
              rate: Number(s.rate),
              actor_name: actorName || 'Неизвестно',
            }))
          )
          .then(({ error: logError }) => {
            if (logError) console.error('Failed to log month re-pricing:', logError);
          });
      }
      res.json({ success: true, updated: updated.length, shifts: updated.map(shiftFromDb) });
    } catch (e) {
      console.error('Failed to re-price month shifts:', e);
      res.status(500).json({ error: 'Failed to re-price month shifts' });
    }
  });

  // Remove one shift (the person didn't work that day after all).
  app.delete('/api/timesheet/shift', async (req, res) => {
    try {
      const { staffId, workDate, actorName } = req.body || {};
      if (!staffId || !workDate) {
        return res.status(400).json({ error: 'staffId and workDate are required' });
      }
      const { error } = await supabase
        .from('shifts')
        .delete()
        .eq('staff_id', staffId)
        .eq('work_date', workDate);
      if (error) throw error;

      const { data: staffRow } = await supabase.from('staff').select('name').eq('id', staffId).maybeSingle();
      supabase.from('shift_changes').insert({
        staff_id: staffId,
        staff_name: staffRow?.name || staffId,
        work_date: workDate,
        action: 'delete',
        rate: null,
        actor_name: actorName || 'Неизвестно',
      }).then(({ error: logError }) => {
        if (logError) console.error('Failed to log a shift change:', logError);
      });

      res.json({ success: true });
    } catch (e) {
      console.error('Failed to delete shift:', e);
      res.status(500).json({ error: 'Failed to delete shift' });
    }
  });

  // The change log for one month — who set or removed a shift, and when. Read-only, same
  // openness as the rest of the timesheet reads.
  app.get('/api/timesheet/log', async (req, res) => {
    try {
      const range = monthRange(String(req.query.month || ''));
      if (!range) return res.status(400).json({ error: 'month must be YYYY-MM' });
      const { data, error } = await supabase
        .from('shift_changes')
        .select('*')
        .gte('work_date', range.from)
        .lte('work_date', range.to)
        .order('created_at', { ascending: false });
      if (error) throw error;
      res.json({
        entries: (data || []).map((r) => ({
          id: r.id,
          staffId: r.staff_id,
          staffName: r.staff_name,
          workDate: r.work_date,
          action: r.action,
          rate: r.rate,
          actorName: r.actor_name,
          createdAt: r.created_at,
        })),
      });
    } catch (e) {
      console.error('Failed to load shift change log:', e);
      res.status(500).json({ error: 'Failed to load shift change log' });
    }
  });

  // Send reminder notifications to all unsubmitted coffee shops. Owner-verified: this pushes
  // real Telegram messages out to every lagging point, so an open route here is a way to spam
  // the whole network from outside the app.
  // Fired by Vercel Cron at the deadline (see vercel.json). Nobody has to remember to press
  // anything, and it still runs on a morning when the Owner is asleep or away. Guarded by a
  // shared secret rather than a Telegram signature — a scheduler has no Telegram identity.
  const runDeadlineReminder = async (req: any, res: any) => {
    try {
      const secret = process.env.CRON_SECRET;
      const provided =
        (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || String(req.query?.key || '');
      if (!secret || provided !== secret) {
        return res.status(403).json({ error: 'Not allowed' });
      }
      // Ежедневный запуск Vercel остаётся страховкой, но сам больше не рассылает «вслепую»:
      // дедлайн теперь подвижный, и решает runDeadlineSchedule — так же, как и частая
      // проверка ниже, поэтому двух рассылок в один день не будет.
      res.json({ success: true, ...(await runDeadlineSchedule()) });
    } catch (e) {
      console.error('Deadline reminder failed:', e);
      res.status(500).json({ error: 'Deadline reminder failed' });
    }
  };
  // Vercel Cron issues a GET; POST is here so the run can be triggered by hand too.
  app.get('/api/cron/deadline-reminder', runDeadlineReminder);
  app.post('/api/cron/deadline-reminder', runDeadlineReminder);

  // Частая проверка от планировщика базы. Открыта без секрета намеренно: до дедлайна она
  // ничего не делает, после — отправляет напоминание не чаще раза в день, то есть ровно то,
  // что и так должно произойти. Посторонний вызов ничего сверх этого не даст.
  const runDeadlineTick = async (req: any, res: any) => {
    try {
      const dryRun = req.query?.dryRun === '1';
      const at = typeof req.query?.at === 'string' ? req.query.at : undefined;
      res.json({ success: true, ...(await runDeadlineSchedule({ dryRun, at })) });
    } catch (e) {
      console.error('Deadline tick failed:', e);
      res.status(500).json({ error: 'Deadline tick failed' });
    }
  };
  app.get('/api/cron/deadline-tick', runDeadlineTick);
  app.post('/api/cron/deadline-tick', runDeadlineTick);

  // ---- Задачи сотрудникам цеха ----
  // Руководитель (владелец или управляющий производством) ставит, проверяет, принимает; исполнитель
  // видит только свои и закрывает их доказательством. Личность — по подписи Telegram.
  const TASK_PROOFS_BUCKET = 'task-proofs';
  const escHtml = (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const taskInit = (req: any) => String(req.headers['x-telegram-init-data'] || req.query?.initData || '');
  const taskAdminOk = async (req: any, res: any): Promise<boolean> => {
    if (await canManageDeadline(taskInit(req))) return true;
    res.status(403).json({ error: 'Задачи ставит и проверяет только владелец или управляющий производством. Откройте приложение через Telegram.' });
    return false;
  };
  // Кто делает запрос как исполнитель: подписанный Telegram id должен совпасть с записью сотрудника.
  const taskVerifiedUserId = (req: any): string | null => {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    const init = taskInit(req);
    if (!botToken || !init) return null;
    const { valid, userId } = verifyTelegramInitData(init, botToken);
    return valid && userId != null ? String(userId) : null;
  };
  const taskStaffMatchesUser = async (staffId: string, userId: string | null): Promise<boolean> => {
    if (!userId) return false;
    const { data } = await supabase.from('staff').select('telegram_user_id').eq('id', staffId).maybeSingle();
    return !!data && String(data.telegram_user_id || '') === userId;
  };
  const taskTablesMissing = (e: any) =>
    /tasks|task_events/i.test(String(e?.message || '')) &&
    (e?.code === '42P01' || e?.code === 'PGRST205' || /does not exist|schema cache/i.test(String(e?.message || '')));
  const taskFail = (res: any, e: any, what: string) => {
    if (taskTablesMissing(e)) return res.status(503).json({ code: 'no_tables', error: 'Задачи ещё не включены: нужно выполнить SQL из инструкции в Supabase.' });
    console.error(`Tasks: failed to ${what}:`, e);
    return res.status(500).json({ error: `Не удалось ${what}. Попробуйте ещё раз.` });
  };
  const taskOut = (r: any) => ({
    id: Number(r.id),
    title: r.title,
    description: r.description || '',
    assigneeId: r.assignee_id,
    assigneeName: r.assignee_name,
    deadline: typeof r.deadline === 'string' ? r.deadline.slice(0, 10) : r.deadline,
    status: r.status,
    createdBy: r.created_by || '',
    createdAt: r.created_at,
    submittedAt: r.submitted_at,
    proofComment: r.proof_comment || '',
    proofLink: r.proof_link || '',
    proofFileUrl: r.proof_file_url || '',
    proofFileName: r.proof_file_name || '',
    returnedReason: r.returned_reason || '',
    returnedCount: Number(r.returned_count) || 0,
    acceptedBy: r.accepted_by || '',
    acceptedAt: r.accepted_at,
  });
  const taskEvent = (taskId: number, action: string, details: string, actor: string) => {
    supabase
      .from('task_events')
      .insert({ task_id: taskId, action, details, actor: actor || 'Неизвестно' })
      .then(({ error }) => {
        if (error) console.error('Failed to log a task event:', error);
      });
  };
  const taskNotify = async (chatIds: Iterable<string | null | undefined>, text: string) => {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) return;
    const send = makeSender(botToken, WEB_APP_URL);
    for (const id of chatIds) await send(id, text);
  };
  // Руководители, которым приходит «задача закрыта»: владелец и все заведующие производством.
  const taskReviewerIds = async (): Promise<Set<string>> => {
    const ids = new Set<string>(supervisorRecipientIds());
    const { data } = await supabase.from('staff').select('telegram_user_id, position, role').eq('position', 'Заведующий производством');
    (data || []).forEach((r: any) => r.telegram_user_id && ids.add(String(r.telegram_user_id)));
    return ids;
  };
  const taskAssigneeTelegram = async (assigneeId: string) => {
    const { data } = await supabase.from('staff').select('telegram_user_id').eq('id', assigneeId).maybeSingle();
    return data?.telegram_user_id ? String(data.telegram_user_id) : null;
  };
  const taskLoad = async (id: number) => {
    const { data, error } = await supabase.from('tasks').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    return data;
  };

  // Плитка у руководителя: сколько ждут проверки и сколько просрочено.
  app.get('/api/tasks/summary', async (req, res) => {
    if (!(await taskAdminOk(req, res))) return;
    try {
      const { data, error } = await supabase.from('tasks').select('status, deadline').neq('status', 'done');
      if (error) throw error;
      const today = almatyToday();
      const rows = data || [];
      res.json({
        review: rows.filter((r: any) => r.status === 'review').length,
        open: rows.filter((r: any) => r.status === 'open').length,
        overdue: rows.filter((r: any) => r.status === 'open' && String(r.deadline).slice(0, 10) < today).length,
      });
    } catch (e) {
      taskFail(res, e, 'загрузить задачи');
    }
  });

  app.get('/api/tasks', async (req, res) => {
    if (!(await taskAdminOk(req, res))) return;
    try {
      const { data, error } = await supabase.from('tasks').select('*').order('id', { ascending: false }).limit(400);
      if (error) throw error;
      res.json({ tasks: (data || []).map(taskOut) });
    } catch (e) {
      taskFail(res, e, 'загрузить задачи');
    }
  });

  // Мои задачи: исполнитель видит только свои (подпись Telegram должна совпасть с этим сотрудником);
  // руководитель может открыть кабинет любого сотрудника.
  app.get('/api/tasks/mine', async (req, res) => {
    try {
      const staffId = String(req.query?.staffId || '');
      if (!staffId) return res.status(400).json({ error: 'staffId is required' });
      const isAdmin = await canManageDeadline(taskInit(req));
      if (!isAdmin && !(await taskStaffMatchesUser(staffId, taskVerifiedUserId(req)))) {
        return res.status(403).json({ error: 'Свои задачи видны только самому сотруднику. Откройте приложение через Telegram.' });
      }
      const { data, error } = await supabase.from('tasks').select('*').eq('assignee_id', staffId).order('id', { ascending: false }).limit(100);
      if (error) throw error;
      res.json({ tasks: (data || []).map(taskOut) });
    } catch (e) {
      taskFail(res, e, 'загрузить задачи');
    }
  });

  app.get('/api/tasks/:id/events', async (req, res) => {
    if (!(await taskAdminOk(req, res))) return;
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
      const { data, error } = await supabase.from('task_events').select('*').eq('task_id', id).order('id', { ascending: false }).limit(60);
      if (error) throw error;
      res.json({ events: (data || []).map((e: any) => ({ id: Number(e.id), action: e.action, details: e.details || '', actor: e.actor || '', createdAt: e.created_at })) });
    } catch (e) {
      taskFail(res, e, 'загрузить журнал');
    }
  });

  const taskInput = async (body: any, { partial }: { partial: boolean }) => {
    const out: Record<string, any> = {};
    if (!partial || body.title !== undefined) {
      const title = String(body.title || '').trim().replace(/\s+/g, ' ').slice(0, 120);
      if (title.length < 2) return { error: 'Напишите, что нужно сделать' };
      out.title = title;
    }
    if (body.description !== undefined) out.description = String(body.description || '').trim().slice(0, 1500) || null;
    if (!partial || body.deadline !== undefined) {
      const d = String(body.deadline || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return { error: 'Выберите срок в календаре' };
      if (d < almatyToday()) return { error: 'Срок не может быть в прошлом' };
      out.deadline = d;
    }
    if (!partial || body.assigneeId !== undefined) {
      const { data } = await supabase.from('staff').select('id, name, role').eq('id', String(body.assigneeId || '')).maybeSingle();
      if (!data || data.role !== 'employee') return { error: 'Выберите ответственного из сотрудников цеха' };
      out.assignee_id = data.id;
      out.assignee_name = data.name;
    }
    return { value: out };
  };

  app.post('/api/tasks', async (req, res) => {
    if (!(await taskAdminOk(req, res))) return;
    try {
      const parsed = await taskInput(req.body || {}, { partial: false });
      if ('error' in parsed) return res.status(400).json({ error: parsed.error });
      const actor = String(req.body?.actorName || '');
      const { data, error } = await supabase.from('tasks').insert({ ...parsed.value, status: 'open', created_by: actor || null }).select().single();
      if (error) throw error;
      taskEvent(Number(data.id), 'create', `Поставлена: ${data.title} (срок ${data.deadline}), ответственный ${data.assignee_name}`, actor);
      res.json({ task: taskOut(data) });
      taskAssigneeTelegram(data.assignee_id)
        .then((tg) =>
          taskNotify(
            [tg],
            `📌 <b>Вам назначена задача</b>\n\n${escHtml(data.title)}` +
              (data.description ? `\n${escHtml(data.description)}` : '') +
              `\n\n📅 Срок: ${formatTaskDate(String(data.deadline))}\n👤 Поставил: ${escHtml(actor || 'руководитель')}\n\nОткройте «Мои задачи» в кабинете.`
          )
        )
        .catch((e) => console.error('Failed to notify the assignee about a new task:', e));
    } catch (e) {
      taskFail(res, e, 'поставить задачу');
    }
  });

  app.patch('/api/tasks/:id', async (req, res) => {
    if (!(await taskAdminOk(req, res))) return;
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
      const task = await taskLoad(id);
      if (!task) return res.status(404).json({ error: 'Задача не найдена' });
      if (task.status !== 'open') return res.status(409).json({ error: 'Менять можно только задачу в работе' });
      const parsed = await taskInput(req.body || {}, { partial: true });
      if ('error' in parsed) return res.status(400).json({ error: parsed.error });
      if (!Object.keys(parsed.value).length) return res.status(400).json({ error: 'Нечего менять' });
      const { data, error } = await supabase.from('tasks').update(parsed.value).eq('id', id).eq('status', 'open').select().maybeSingle();
      if (error) throw error;
      if (!data) return res.status(409).json({ error: 'Задачу уже закрыли, изменить нельзя' });
      const actor = String(req.body?.actorName || '');
      taskEvent(id, 'edit', 'Задача изменена', actor);
      res.json({ task: taskOut(data) });
      const reassigned = parsed.value.assignee_id && parsed.value.assignee_id !== task.assignee_id;
      const redated = parsed.value.deadline && parsed.value.deadline !== String(task.deadline).slice(0, 10);
      if (reassigned || redated) {
        taskAssigneeTelegram(data.assignee_id)
          .then((tg) =>
            taskNotify(
              [tg],
              reassigned
                ? `📌 <b>Вам назначена задача</b>\n\n${escHtml(data.title)}\n\n📅 Срок: ${formatTaskDate(String(data.deadline))}`
                : `📅 <b>Изменён срок задачи</b>\n\n${escHtml(data.title)}\n\nНовый срок: ${formatTaskDate(String(data.deadline))}`
            )
          )
          .catch((e) => console.error('Failed to notify about a changed task:', e));
      }
    } catch (e) {
      taskFail(res, e, 'изменить задачу');
    }
  });

  app.delete('/api/tasks/:id', async (req, res) => {
    if (!(await taskAdminOk(req, res))) return;
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
      const task = await taskLoad(id);
      if (!task) return res.status(404).json({ error: 'Задача не найдена' });
      if (task.status === 'done') return res.status(409).json({ error: 'Принятую задачу удалить нельзя' });
      const { error } = await supabase.from('tasks').delete().eq('id', id).neq('status', 'done');
      if (error) throw error;
      taskEvent(id, 'delete', `Задача удалена: ${task.title}`, String(req.body?.actorName || ''));
      res.json({ success: true });
    } catch (e) {
      taskFail(res, e, 'удалить задачу');
    }
  });

  // Исполнитель закрывает задачу: нужно доказательство — фото/файл или ссылка.
  app.post('/api/tasks/:id/submit', async (req, res) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
      const task = await taskLoad(id);
      if (!task) return res.status(404).json({ error: 'Задача не найдена' });
      if (!(await taskStaffMatchesUser(String(task.assignee_id), taskVerifiedUserId(req)))) {
        return res.status(403).json({ error: 'Закрыть задачу может только её исполнитель. Откройте приложение через Telegram.' });
      }
      if (task.status !== 'open') return res.status(409).json({ error: task.status === 'review' ? 'Задача уже ждёт проверки' : 'Задача уже принята' });

      const comment = String(req.body?.comment || '').trim().slice(0, 1000);
      const linkRaw = String(req.body?.link || '').trim();
      let link = '';
      if (linkRaw) {
        try {
          const u = new URL(/^https?:\/\//i.test(linkRaw) ? linkRaw : `https://${linkRaw}`);
          if (!/^https?:$/.test(u.protocol)) throw new Error('protocol');
          link = u.toString().slice(0, 500);
        } catch {
          return res.status(400).json({ error: 'Ссылка выглядит неверно. Проверьте и вставьте её целиком.' });
        }
      }
      let fileUrl = '';
      let fileName = '';
      const file = req.body?.file;
      if (file?.dataUrl) {
        const m = /^data:([^;]+);base64,(.+)$/s.exec(String(file.dataUrl));
        if (!m) return res.status(400).json({ error: 'Не удалось прочитать файл' });
        const mime = m[1];
        const ext = TASK_ALLOWED_MIME[mime];
        if (!ext) return res.status(400).json({ error: 'Такой тип файла не подходит. Прикрепите фото, PDF, документ Word или таблицу Excel, либо ссылку.' });
        const buf = Buffer.from(m[2], 'base64');
        if (buf.length > TASK_FILE_MAX_BYTES) return res.status(400).json({ error: 'Файл слишком большой (до 2,5 МБ). Сожмите его или дайте ссылку.' });
        fileName = String(file.name || `файл.${ext}`).replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 80);
        const path = `${id}/${Date.now()}.${ext}`;
        let up = await supabase.storage.from(TASK_PROOFS_BUCKET).upload(path, buf, { contentType: mime, cacheControl: '31536000' });
        if (up.error && /not found|does not exist/i.test(String(up.error.message))) {
          await supabase.storage.createBucket(TASK_PROOFS_BUCKET, { public: true });
          up = await supabase.storage.from(TASK_PROOFS_BUCKET).upload(path, buf, { contentType: mime, cacheControl: '31536000' });
        }
        if (up.error) throw up.error;
        fileUrl = supabase.storage.from(TASK_PROOFS_BUCKET).getPublicUrl(path).data.publicUrl;
      }
      if (!fileUrl && !link) return res.status(400).json({ error: 'Прикрепите фото или файл либо вставьте ссылку: это подтверждает, что задача выполнена.' });

      const { data, error } = await supabase
        .from('tasks')
        .update({
          status: 'review',
          submitted_at: new Date().toISOString(),
          proof_comment: comment || null,
          proof_link: link || null,
          proof_file_url: fileUrl || null,
          proof_file_name: fileName || null,
        })
        .eq('id', id)
        .eq('status', 'open')
        .select()
        .maybeSingle();
      if (error) throw error;
      if (!data) return res.status(409).json({ error: 'Задача уже закрыта' });
      taskEvent(id, 'submit', `Закрыта исполнителем: ${[fileName && 'файл ' + fileName, link && 'ссылка'].filter(Boolean).join(', ')}`, task.assignee_name);
      res.json({ task: taskOut(data) });

      const late = almatyToday() > String(data.deadline).slice(0, 10);
      taskReviewerIds()
        .then((ids) =>
          taskNotify(
            ids,
            `✅ <b>Задача закрыта: проверьте</b>\n\n${escHtml(data.title)}\n👤 Исполнитель: ${escHtml(data.assignee_name)}\n📅 Срок: ${formatTaskDate(String(data.deadline))}${late ? ' (закрыта с опозданием)' : ''}` +
              `\n📎 Подтверждение: ${[fileUrl && 'файл', link && 'ссылка'].filter(Boolean).join(' и ')}` +
              (comment ? `\n💬 ${escHtml(comment)}` : '') +
              `\n\nПринять или вернуть — в «Задачи» → «На проверке».`
          )
        )
        .catch((e) => console.error('Failed to notify reviewers about a closed task:', e));
    } catch (e) {
      taskFail(res, e, 'закрыть задачу');
    }
  });

  app.post('/api/tasks/:id/accept', async (req, res) => {
    if (!(await taskAdminOk(req, res))) return;
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
      const actor = String(req.body?.actorName || '');
      const { data, error } = await supabase
        .from('tasks')
        .update({ status: 'done', accepted_by: actor || null, accepted_at: new Date().toISOString() })
        .eq('id', id)
        .eq('status', 'review')
        .select()
        .maybeSingle();
      if (error) throw error;
      if (!data) return res.status(409).json({ error: 'Принять можно только задачу, которая ждёт проверки' });
      taskEvent(id, 'accept', 'Принята', actor);
      res.json({ task: taskOut(data) });
      taskAssigneeTelegram(data.assignee_id)
        .then((tg) => taskNotify([tg], `👍 <b>Задача принята</b>\n\n${escHtml(data.title)}\n\nСпасибо, она в выполненных.`))
        .catch((e) => console.error('Failed to notify the assignee about an accepted task:', e));
    } catch (e) {
      taskFail(res, e, 'принять задачу');
    }
  });

  app.post('/api/tasks/:id/reject', async (req, res) => {
    if (!(await taskAdminOk(req, res))) return;
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
      const reason = String(req.body?.reason || '').trim().slice(0, 500);
      if (reason.length < 3) return res.status(400).json({ error: 'Напишите, что нужно исправить' });
      const task = await taskLoad(id);
      if (!task) return res.status(404).json({ error: 'Задача не найдена' });
      const actor = String(req.body?.actorName || '');
      const { data, error } = await supabase
        .from('tasks')
        .update({
          status: 'open',
          returned_reason: reason,
          returned_count: (Number(task.returned_count) || 0) + 1,
          submitted_at: null,
          proof_comment: null,
          proof_link: null,
          proof_file_url: null,
          proof_file_name: null,
        })
        .eq('id', id)
        .eq('status', 'review')
        .select()
        .maybeSingle();
      if (error) throw error;
      if (!data) return res.status(409).json({ error: 'Вернуть можно только задачу, которая ждёт проверки' });
      taskEvent(id, 'reject', `Возвращена: ${reason}`, actor);
      res.json({ task: taskOut(data) });
      taskAssigneeTelegram(data.assignee_id)
        .then((tg) =>
          taskNotify([tg], `↩️ <b>Задача возвращена на доработку</b>\n\n${escHtml(data.title)}\n\n💬 ${escHtml(reason)}\n\n📅 Срок: ${formatTaskDate(String(data.deadline))}`)
        )
        .catch((e) => console.error('Failed to notify the assignee about a returned task:', e));
    } catch (e) {
      taskFail(res, e, 'вернуть задачу');
    }
  });

  // ---- Возмещение (подотчётные деньги) ----
  // Деньги: каждый запрос проверяет подпись Telegram и что человек — владелец или управляющий
  // производством. Черновик один; сохранённое возмещение не меняется, его остаток уходит в следующее.
  const reimbAccess = async (req: any, res: any): Promise<boolean> => {
    const initData = String(req.headers['x-telegram-init-data'] || req.query?.initData || '');
    if (await canManageDeadline(initData)) return true;
    res.status(403).json({ error: 'Возмещение доступно только владельцу и управляющему производством. Откройте приложение через Telegram.' });
    return false;
  };
  const reimbTablesMissing = (e: any) =>
    /reimbursement/i.test(String(e?.message || '')) &&
    (e?.code === '42P01' || e?.code === 'PGRST205' || /does not exist|schema cache/i.test(String(e?.message || '')));
  const reimbFail = (res: any, e: any, what: string) => {
    if (reimbTablesMissing(e)) {
      return res.status(503).json({ code: 'no_tables', error: 'Возмещение ещё не включено: нужно выполнить SQL из инструкции в Supabase.' });
    }
    console.error(`Reimbursement: failed to ${what}:`, e);
    return res.status(500).json({ error: `Не удалось ${what}. Попробуйте ещё раз.` });
  };
  const reimbLineOut = (r: any) => ({
    id: Number(r.id),
    reimbursementId: Number(r.reimbursement_id),
    kind: r.kind,
    who: r.who || '',
    title: r.title || '',
    amount: Number(r.amount) || 0,
    date: typeof r.line_date === 'string' ? r.line_date.slice(0, 10) : r.line_date,
    createdBy: r.created_by || '',
    category: r.category || '',
    subcategory: r.subcategory || '',
  });
  const reimbOut = (r: any, lines: any[], number = 0) => ({
    id: Number(r.id),
    number,
    status: r.status,
    openingBalance: Number(r.opening_balance) || 0,
    closingBalance: r.closing_balance == null ? null : Number(r.closing_balance),
    createdAt: r.created_at,
    savedAt: r.saved_at,
    createdBy: r.created_by || '',
    linesCount: lines.length,
    ...computeReimbursementTotals(Number(r.opening_balance) || 0, lines),
  });
  const reimbLog = (reimbursementId: number, action: string, details: string, actor: string) => {
    supabase
      .from('reimbursement_changes')
      .insert({ reimbursement_id: reimbursementId, action, details, actor: actor || 'Неизвестно' })
      .then(({ error }) => {
        if (error) console.error('Failed to log a reimbursement change:', error);
      });
  };
  const reimbNumber = async (id: number) => {
    const { count } = await supabase.from('reimbursements').select('id', { count: 'exact', head: true }).lte('id', id);
    return Number(count) || 0;
  };
  const reimbLoad = async (id: number) => {
    const [{ data: row, error }, { data: lines, error: lerr }] = await Promise.all([
      supabase.from('reimbursements').select('*').eq('id', id).maybeSingle(),
      supabase.from('reimbursement_lines').select('*').eq('reimbursement_id', id).order('line_date').order('id'),
    ]);
    if (error) throw error;
    if (lerr) throw lerr;
    return { row, lines: lines || [] };
  };

  // Правка сохранённого возмещения меняет его остаток, а он — «остаток с прошлого» следующих. Пересчитываем всю цепочку по порядку:
  // у каждого следующего возмещения начало = конец предыдущего, у сохранённых конец пересчитывается заново. Самый первый остаток (ручной) не трогаем.
  const reimbRecalcChain = async () => {
    const [{ data: rms, error: e1 }, { data: ls, error: e2 }] = await Promise.all([
      supabase.from('reimbursements').select('*').order('id'),
      supabase.from('reimbursement_lines').select('reimbursement_id, kind, amount'),
    ]);
    if (e1) throw e1;
    if (e2) throw e2;
    const by = new Map<number, any[]>();
    (ls || []).forEach((l: any) => by.set(Number(l.reimbursement_id), [...(by.get(Number(l.reimbursement_id)) || []), l]));
    let prevClosing: number | null = null;
    for (const r of rms || []) {
      const lines = by.get(Number(r.id)) || [];
      let opening = Number(r.opening_balance) || 0;
      const patch: Record<string, any> = {};
      if (prevClosing !== null && opening !== prevClosing) {
        opening = prevClosing;
        patch.opening_balance = opening;
      }
      const closing = computeReimbursementTotals(opening, lines).balance;
      if (r.status === 'saved' && Number(r.closing_balance) !== closing) patch.closing_balance = closing;
      if (Object.keys(patch).length) {
        const { error } = await supabase.from('reimbursements').update(patch).eq('id', r.id);
        if (error) throw error;
      }
      prevClosing = closing;
    }
  };

  app.get('/api/reimbursements', async (req, res) => {
    if (!(await reimbAccess(req, res))) return;
    try {
      const [{ data: rows, error }, { data: lines, error: lerr }] = await Promise.all([
        supabase.from('reimbursements').select('*').order('id', { ascending: false }),
        supabase.from('reimbursement_lines').select('reimbursement_id, kind, amount'),
      ]);
      if (error) throw error;
      if (lerr) throw lerr;
      const byParent = new Map<number, any[]>();
      (lines || []).forEach((l: any) => byParent.set(Number(l.reimbursement_id), [...(byParent.get(Number(l.reimbursement_id)) || []), l]));
      const total = (rows || []).length;
      res.json({ reimbursements: (rows || []).map((r: any, i: number) => reimbOut(r, byParent.get(Number(r.id)) || [], total - i)) });
    } catch (e) {
      reimbFail(res, e, 'загрузить возмещения');
    }
  });

  // Категории и подкатегории расходов (как в таблице бухгалтера). Лежат в app_settings одним JSON-списком:
  // название, цвет строки и подкатегории. Старые расходы хранят название текстом, поэтому правка
  // списка прошлые записи не меняет.
  type ReimbCat = { name: string; color: string; subs: string[] };
  const REIMB_COLORS = ['orange', 'yellow', 'green', 'blue', 'pink', 'indigo', 'purple', 'teal', 'gray'];
  const REIMB_DEFAULT_CATS: ReimbCat[] = [
    { name: 'ФОТ', color: 'orange', subs: ['Техперсонал (техничка)', 'Премии'] },
    { name: 'Ремонтные работы', color: 'yellow', subs: ['Ремонт и стройматериалы'] },
    { name: 'Оплата поставщикам', color: 'green', subs: ['Продукты'] },
    { name: 'Прочие расходы', color: 'blue', subs: ['Представительские расходы'] },
    { name: 'Расходы на помещение', color: 'pink', subs: ['Электроэнергия'] },
    { name: 'Программное обеспечение', color: 'indigo', subs: ['Подписки / облачные сервисы'] },
  ];
  const loadReimbCats = async (): Promise<ReimbCat[]> => {
    const { data } = await supabase.from('app_settings').select('value').eq('key', 'reimb_categories').maybeSingle();
    try {
      const v = data?.value ? JSON.parse(data.value) : null;
      if (Array.isArray(v) && v.length) return v;
    } catch {
      /* берём список по умолчанию */
    }
    return REIMB_DEFAULT_CATS;
  };

  // Отчёт за период: все строки всех возмещений (и черновика) одним списком. Пополнения зелёные,
  // расходы цветом категории, внизу подбивка. Остаток на начало = первый остаток + всё, что было до периода.
  app.get('/api/reimbursements/report.xlsx', async (req, res) => {
    if (!(await reimbAccess(req, res))) return;
    try {
      const from = String(req.query.from || '');
      const to = String(req.query.to || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return res.status(400).json({ error: 'Укажите период: с какого и по какое число.' });
      if (from > to) return res.status(400).json({ error: 'Дата «с» не может быть позже даты «по».' });
      const [{ data: rms, error: rerr }, { data: allLines, error: lerr }] = await Promise.all([
        supabase.from('reimbursements').select('id, opening_balance').order('id'),
        supabase.from('reimbursement_lines').select('*').order('line_date').order('id'),
      ]);
      if (rerr) throw rerr;
      if (lerr) throw lerr;
      const numberOf = new Map<number, number>();
      (rms || []).forEach((r: any, i: number) => numberOf.set(Number(r.id), i + 1));
      const firstOpening = rms && rms.length ? Number(rms[0].opening_balance) || 0 : 0;
      const day = (l: any) => String(l.line_date).slice(0, 10);
      let start = firstOpening;
      (allLines || []).filter((l: any) => day(l) < from).forEach((l: any) => (start += (l.kind === 'topup' ? 1 : -1) * Number(l.amount)));
      const inPeriod = (allLines || []).filter((l: any) => day(l) >= from && day(l) <= to);
      const topups = inPeriod.filter((l: any) => l.kind === 'topup').reduce((a: number, l: any) => a + Number(l.amount), 0);
      const expensesSum = inPeriod.filter((l: any) => l.kind === 'expense').reduce((a: number, l: any) => a + Number(l.amount), 0);
      const full = (iso: string) => iso.split('-').reverse().join('.');
      const cats = await loadReimbCats();
      const FILL: Record<string, string> = { orange: 'FFFFD6A5', yellow: 'FFFFF0B3', green: 'FFC9E7C9', blue: 'FFBFDDF2', pink: 'FFF2C8C2', indigo: 'FFD3DCF7', purple: 'FFE2D4F5', teal: 'FFC5E8E4', gray: 'FFE5E7EB' };
      const fillOf = (name: string) => FILL[cats.find((c) => c.name === name)?.color || 'gray'] || FILL.gray;
      const border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } } as const;
      const wb = new ExcelJS.Workbook();
      wb.creator = 'Master Bakery';
      const ws = wb.addWorksheet('Отчёт', { pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
      ws.addRow([`Отчёт о возмещениях: ${full(from)} – ${full(to)}`]).font = { bold: true, size: 13 };
      ws.addRow([]);
      const head = ws.addRow(['Дата', 'Возмещение', 'Категория', 'На что', 'Сумма']);
      head.font = { bold: true };
      head.eachCell((c) => { c.border = border; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } }; });
      inPeriod.forEach((l: any) => {
        const isTop = l.kind === 'topup';
        const r = ws.addRow([full(day(l)), `№${numberOf.get(Number(l.reimbursement_id)) || ''}`, isTop ? 'Пополнение' : l.category || '', isTop ? (l.title && l.title !== 'Пополнение' ? l.title : 'Получено подотчётом') : l.title || '', Number(l.amount)]);
        r.getCell(5).numFmt = isTop ? '+#,##0' : '#,##0';
        r.eachCell((c) => {
          c.border = border;
          c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: isTop ? 'FF7FD39B' : fillOf(l.category || '') } };
          if (isTop) c.font = { bold: true, color: { argb: 'FF0B4A2E' } };
        });
      });
      if (!inPeriod.length) ws.addRow(['За этот период записей нет.']);
      ws.addRow([]);
      const summary: [string, number, string][] = [
        ['Остаток на начало периода', start, '#,##0;[Red]-#,##0'],
        ['Пополнения', topups, '+#,##0'],
        ['Расходы', -expensesSum, '#,##0;[Red]-#,##0'],
        ['Остаток на конец периода', start + topups - expensesSum, '#,##0;[Red]-#,##0'],
      ];
      summary.forEach(([label, value, fmt]) => {
        const r = ws.addRow(['', '', '', label, value]);
        r.font = { bold: true };
        r.getCell(5).numFmt = fmt;
      });
      [12, 14, 28, 46, 16].forEach((w, i) => (ws.getColumn(i + 1).width = w));
      ws.views = [{ state: 'frozen', ySplit: 3 }];

      const byCat = new Map<string, number>();
      inPeriod.filter((l: any) => l.kind === 'expense').forEach((l: any) => byCat.set(l.category || 'Без категории', (byCat.get(l.category || 'Без категории') || 0) + Number(l.amount)));
      if (byCat.size > 0) {
        const ws2 = wb.addWorksheet('По категориям');
        ws2.addRow(['Категория', 'Сумма, ₸', 'Доля']).font = { bold: true };
        Array.from(byCat.entries()).sort((a, b) => b[1] - a[1]).forEach(([name, value]) => {
          const r = ws2.addRow([name, value, expensesSum ? value / expensesSum : 0]);
          r.getCell(2).numFmt = '#,##0';
          r.getCell(3).numFmt = '0.0%';
          r.eachCell((c) => (c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillOf(name) } }));
        });
        const tr = ws2.addRow(['Итого', expensesSum, 1]);
        tr.font = { bold: true };
        tr.getCell(2).numFmt = '#,##0';
        tr.getCell(3).numFmt = '0%';
        [34, 16, 10].forEach((w, i) => (ws2.getColumn(i + 1).width = w));
      }
      const buffer = await wb.xlsx.writeBuffer();
      const fileName = `Отчёт о возмещениях ${full(from)} – ${full(to)}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="reimbursements-report.xlsx"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
      res.send(Buffer.from(buffer as ArrayBuffer));
    } catch (e) {
      reimbFail(res, e, 'собрать отчёт');
    }
  });

  app.get('/api/reimbursements/categories', async (req, res) => {
    if (!(await reimbAccess(req, res))) return;
    try {
      res.json({ categories: await loadReimbCats() });
    } catch (e) {
      reimbFail(res, e, 'загрузить категории');
    }
  });
  app.post('/api/reimbursements/categories', async (req, res) => {
    if (!(await reimbAccess(req, res))) return;
    try {
      const raw = req.body?.categories;
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > 40) return res.status(400).json({ error: 'Нужна хотя бы одна категория (не больше 40).' });
      const seen = new Set<string>();
      const clean: ReimbCat[] = [];
      for (const c of raw) {
        const name = String(c?.name || '').trim().replace(/\s+/g, ' ').slice(0, 40);
        if (name.length < 2) return res.status(400).json({ error: 'Название категории — не короче двух букв.' });
        if (seen.has(name.toLowerCase())) return res.status(400).json({ error: `Категория «${name}» уже есть.` });
        seen.add(name.toLowerCase());
        const subs = Array.from(new Set((Array.isArray(c?.subs) ? c.subs : []).map((x: any) => String(x || '').trim().replace(/\s+/g, ' ').slice(0, 60)).filter((x: string) => x.length >= 2))).slice(0, 40) as string[];
        clean.push({ name, color: REIMB_COLORS.includes(c?.color) ? c.color : 'gray', subs });
      }
      const { error } = await supabase.from('app_settings').upsert({ key: 'reimb_categories', value: JSON.stringify(clean), updated_at: new Date().toISOString() });
      if (error) throw error;
      res.json({ categories: clean });
    } catch (e) {
      reimbFail(res, e, 'сохранить категории');
    }
  });

  app.get('/api/reimbursements/:id', async (req, res) => {
    if (!(await reimbAccess(req, res))) return;
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
      const { row, lines } = await reimbLoad(id);
      if (!row) return res.status(404).json({ error: 'Возмещение не найдено' });
      const { data: log } = await supabase
        .from('reimbursement_changes')
        .select('*')
        .eq('reimbursement_id', id)
        .order('id', { ascending: false })
        .limit(60);
      const { count: upTo } = await supabase.from('reimbursements').select('id', { count: 'exact', head: true }).lte('id', id);
      res.json({
        reimbursement: reimbOut(row, lines, Number(upTo) || 0),
        lines: lines.map(reimbLineOut),
        log: (log || []).map((l: any) => ({ id: Number(l.id), action: l.action, details: l.details || '', actor: l.actor || '', createdAt: l.created_at })),
      });
    } catch (e) {
      reimbFail(res, e, 'загрузить возмещение');
    }
  });

  // «Добавить новое возмещение»: открывает черновик с остатком прошлого сохранённого возмещения.
  // Если черновик уже есть, возвращает его (второго не бывает).
  app.post('/api/reimbursements', async (req, res) => {
    if (!(await reimbAccess(req, res))) return;
    try {
      const actor = String(req.body?.actorName || '');
      const { data: existing, error: exErr } = await supabase.from('reimbursements').select('*').eq('status', 'draft').limit(1);
      if (exErr) throw exErr;
      if (existing && existing.length) {
        const { row, lines } = await reimbLoad(Number(existing[0].id));
        return res.json({ reimbursement: reimbOut(row, lines, await reimbNumber(Number(row.id))), existed: true });
      }
      const { data: last, error: lastErr } = await supabase
        .from('reimbursements')
        .select('closing_balance')
        .eq('status', 'saved')
        .order('saved_at', { ascending: false })
        .limit(1);
      if (lastErr) throw lastErr;
      const opening = last && last.length ? Number(last[0].closing_balance) || 0 : 0;
      const { data: created, error } = await supabase
        .from('reimbursements')
        .insert({ status: 'draft', opening_balance: opening, created_by: actor || null })
        .select()
        .single();
      if (error) {
        if ((error as any).code === '23505') {
          const { data: again } = await supabase.from('reimbursements').select('*').eq('status', 'draft').limit(1);
          if (again && again.length) {
            const { row, lines } = await reimbLoad(Number(again[0].id));
            return res.json({ reimbursement: reimbOut(row, lines, await reimbNumber(Number(row.id))), existed: true });
          }
        }
        throw error;
      }
      reimbLog(Number(created.id), 'create', `Открыто возмещение, остаток с прошлого ${opening.toLocaleString('ru-RU')} ₸`, actor);
      res.json({ reimbursement: reimbOut(created, [], await reimbNumber(Number(created.id))), existed: false });
    } catch (e) {
      reimbFail(res, e, 'открыть возмещение');
    }
  });

  // Остаток с прошлого можно ввести руками только один раз: у самого первого возмещения.
  app.patch('/api/reimbursements/:id', async (req, res) => {
    if (!(await reimbAccess(req, res))) return;
    try {
      const id = parseInt(req.params.id, 10);
      const value = Number(req.body?.openingBalance);
      if (!Number.isFinite(id) || !Number.isFinite(value) || Math.abs(value) > 1e9) {
        return res.status(400).json({ error: 'Введите остаток числом' });
      }
      const { row } = await reimbLoad(id);
      if (!row) return res.status(404).json({ error: 'Возмещение не найдено' });
      if (row.status !== 'draft') return res.status(409).json({ error: 'Сохранённое возмещение изменить нельзя' });
      const { count, error: cErr } = await supabase.from('reimbursements').select('id', { count: 'exact', head: true }).eq('status', 'saved');
      if (cErr) throw cErr;
      if ((count || 0) > 0) return res.status(409).json({ error: 'Остаток берётся из прошлого возмещения и вручную не меняется' });
      const rounded = Math.round(value);
      const { error } = await supabase.from('reimbursements').update({ opening_balance: rounded }).eq('id', id).eq('status', 'draft');
      if (error) throw error;
      reimbLog(id, 'opening', `Остаток с прошлого задан вручную: ${rounded.toLocaleString('ru-RU')} ₸`, String(req.body?.actorName || ''));
      const loaded = await reimbLoad(id);
      res.json({ reimbursement: reimbOut(loaded.row, loaded.lines, await reimbNumber(id)) });
    } catch (e) {
      reimbFail(res, e, 'сохранить остаток');
    }
  });

  app.post('/api/reimbursements/:id/lines', async (req, res) => {
    if (!(await reimbAccess(req, res))) return;
    try {
      const id = parseInt(req.params.id, 10);
      const { kind, who, title, amount, date, actorName, category, subcategory } = req.body || {};
      if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
      if (kind !== 'expense' && kind !== 'topup') return res.status(400).json({ error: 'Выберите: расход или пополнение' });
      const sum = Math.round(Number(amount));
      if (!Number.isFinite(sum) || sum <= 0 || sum > 1e9) return res.status(400).json({ error: 'Сумма должна быть больше нуля' });
      const day = String(date || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: 'Укажите дату' });
      if (day > almatyToday()) return res.status(400).json({ error: 'Дата не может быть в будущем' });
      const cleanTitle = String(title || '').trim().replace(/\s+/g, ' ').slice(0, 120);
      const cleanWho = String(who || '').trim().replace(/\s+/g, ' ').slice(0, 60);
      const cleanCat = String(category || '').trim().replace(/\s+/g, ' ').slice(0, 60);
      const cleanSub = String(subcategory || '').trim().replace(/\s+/g, ' ').slice(0, 60);
      if (kind === 'expense') {
        if (cleanTitle.length < 2) return res.status(400).json({ error: 'Напишите, на что потрачено' });
      }
      const { row, lines } = await reimbLoad(id);
      if (!row) return res.status(404).json({ error: 'Возмещение не найдено' });
      if (row.status !== 'draft' && req.body?.editSaved !== true) return res.status(409).json({ error: 'Сохранённое возмещение изменить нельзя' });
      if (
        kind === 'expense' &&
        lines.some((l: any) => l.kind === 'expense' && l.title === cleanTitle && Number(l.amount) === sum && String(l.line_date).slice(0, 10) === day && (l.category || '') === cleanCat)
      ) {
        return res.status(409).json({ error: 'Такой расход уже внесён: проверьте, не добавляли ли вы его раньше' });
      }
      const base = {
        reimbursement_id: id,
        kind,
        who: kind === 'expense' && cleanWho ? cleanWho : null,
        title: kind === 'topup' ? cleanTitle || 'Пополнение' : cleanTitle,
        amount: sum,
        line_date: day,
        created_by: String(actorName || '') || null,
      };
      const withCats: Record<string, any> = kind === 'expense' ? { ...base, category: cleanCat || null, subcategory: cleanSub || null } : base;
      let ins = await supabase
        .from('reimbursement_lines')
        .insert(withCats)
        .select()
        .single();
      let warning: string | undefined;
      // В базе ещё нет колонок категорий (не выполнен SQL): сохраняем расход без них и говорим об этом.
      if (ins.error && /category|subcategory/i.test(String(ins.error.message || ''))) {
        warning = 'no_category_columns';
        ins = await supabase.from('reimbursement_lines').insert(base).select().single();
      }
      if (ins.error) throw ins.error;
      const data = ins.data;
      reimbLog(id, kind === 'expense' ? 'add_expense' : 'add_topup', kind === 'expense' ? `Добавлена строка «${cleanTitle}», ${sum.toLocaleString('ru-RU')} ₸${cleanCat ? ', ' + cleanCat : ', без категории'}` : `Добавлено пополнение ${sum.toLocaleString('ru-RU')} ₸${cleanTitle && cleanTitle !== 'Пополнение' ? ` («${cleanTitle}»)` : ''}`, String(actorName || ''));
      if (row.status === 'saved') {
        await reimbRecalcChain();
        reimbLog(id, 'edit_saved', 'Правка сохранённого возмещения: остаток пересчитан', String(actorName || ''));
      }
      res.json({ line: reimbLineOut(data), ...(warning ? { warning } : {}) });
    } catch (e) {
      reimbFail(res, e, 'добавить строку');
    }
  });

  app.patch('/api/reimbursements/:id/lines/:lineId', async (req, res) => {
    if (!(await reimbAccess(req, res))) return;
    try {
      const id = parseInt(req.params.id, 10);
      const lineId = parseInt(req.params.lineId, 10);
      if (!Number.isFinite(id) || !Number.isFinite(lineId)) return res.status(400).json({ error: 'bad id' });
      const { row, lines } = await reimbLoad(id);
      if (!row) return res.status(404).json({ error: 'Возмещение не найдено' });
      if (row.status !== 'draft' && req.body?.editSaved !== true) return res.status(409).json({ error: 'Чтобы править сохранённое возмещение, нажмите «Редактировать».' });
      const line = lines.find((l: any) => Number(l.id) === lineId);
      if (!line) return res.status(404).json({ error: 'Строка не найдена' });
      const b = req.body || {};
      const patch: Record<string, any> = {};
      const changes: string[] = [];
      const fmt = (n: number) => Number(n).toLocaleString('ru-RU') + ' ₸';
      if (b.amount !== undefined) {
        const sum = Math.round(Number(b.amount));
        if (!Number.isFinite(sum) || sum <= 0 || sum > 1e9) return res.status(400).json({ error: 'Сумма должна быть больше нуля' });
        if (sum !== Number(line.amount)) { patch.amount = sum; changes.push(`сумма ${fmt(line.amount)} → ${fmt(sum)}`); }
      }
      if (b.date !== undefined) {
        const day = String(b.date || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return res.status(400).json({ error: 'Укажите дату' });
        if (day > almatyToday()) return res.status(400).json({ error: 'Дата не может быть в будущем' });
        if (day !== String(line.line_date).slice(0, 10)) { patch.line_date = day; changes.push(`дата ${String(line.line_date).slice(0, 10).split('-').reverse().join('.')} → ${day.split('-').reverse().join('.')}`); }
      }
      if (b.title !== undefined) {
        const t = String(b.title || '').trim().replace(/\s+/g, ' ').slice(0, 120);
        if (line.kind === 'expense' && t.length < 2) return res.status(400).json({ error: 'Напишите, на что потрачено' });
        if (t !== (line.title || '')) { patch.title = t || (line.kind === 'topup' ? 'Пополнение' : ''); changes.push(`название «${line.title || '—'}» → «${t || '—'}»`); }
      }
      if (b.category !== undefined && line.kind === 'expense') {
        const c = String(b.category || '').trim().replace(/\s+/g, ' ').slice(0, 60);
        if (c !== (line.category || '')) { patch.category = c || null; changes.push(`категория ${line.category || 'без категории'} → ${c || 'без категории'}`); }
      }
      if (!Object.keys(patch).length) return res.json({ line: reimbLineOut(line), unchanged: true });
      const { data, error } = await supabase.from('reimbursement_lines').update(patch).eq('id', lineId).eq('reimbursement_id', id).select().single();
      if (error) throw error;
      const actor = String(b.actorName || '');
      reimbLog(id, 'edit_line', `Изменена строка «${line.title || 'Пополнение'}»: ${changes.join('; ')}${row.status === 'saved' ? ' (после сохранения)' : ''}`, actor);
      if (row.status === 'saved' && (patch.amount !== undefined || patch.line_date !== undefined)) await reimbRecalcChain();
      res.json({ line: reimbLineOut(data) });
    } catch (e) {
      reimbFail(res, e, 'изменить строку');
    }
  });

  app.delete('/api/reimbursements/:id/lines/:lineId', async (req, res) => {
    if (!(await reimbAccess(req, res))) return;
    try {
      const id = parseInt(req.params.id, 10);
      const lineId = parseInt(req.params.lineId, 10);
      if (!Number.isFinite(id) || !Number.isFinite(lineId)) return res.status(400).json({ error: 'bad id' });
      const { row, lines } = await reimbLoad(id);
      if (!row) return res.status(404).json({ error: 'Возмещение не найдено' });
      if (row.status !== 'draft' && req.body?.editSaved !== true && req.query?.editSaved !== '1') return res.status(409).json({ error: 'Сохранённое возмещение изменить нельзя' });
      const line = lines.find((l: any) => Number(l.id) === lineId);
      if (!line) return res.status(404).json({ error: 'Строка не найдена' });
      const { error } = await supabase.from('reimbursement_lines').delete().eq('id', lineId).eq('reimbursement_id', id);
      if (error) throw error;
      reimbLog(id, 'delete_line', line.kind === 'expense' ? `Удалена строка «${line.title}», ${Number(line.amount).toLocaleString('ru-RU')} ₸${line.category ? ', ' + line.category : ''}` : `Удалено пополнение ${Number(line.amount).toLocaleString('ru-RU')} ₸`, String(req.body?.actorName || req.query?.actorName || ''));
      if (row.status === 'saved') {
        await reimbRecalcChain();
        reimbLog(id, 'edit_saved', 'Правка сохранённого возмещения: остаток пересчитан', String(req.body?.actorName || req.query?.actorName || ''));
      }
      res.json({ success: true });
    } catch (e) {
      reimbFail(res, e, 'удалить строку');
    }
  });

  // «Сохранить возмещение»: фиксирует остаток; он станет «остатком с прошлого» следующего.
  app.post('/api/reimbursements/:id/save', async (req, res) => {
    if (!(await reimbAccess(req, res))) return;
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
      const { row, lines } = await reimbLoad(id);
      if (!row) return res.status(404).json({ error: 'Возмещение не найдено' });
      if (row.status !== 'draft') return res.status(409).json({ error: 'Это возмещение уже сохранено' });
      if (!lines.length) return res.status(400).json({ error: 'Добавьте хотя бы один расход или пополнение' });
      const totals = computeReimbursementTotals(Number(row.opening_balance) || 0, lines);
      const { data, error } = await supabase
        .from('reimbursements')
        .update({ status: 'saved', closing_balance: totals.balance, saved_at: new Date().toISOString() })
        .eq('id', id)
        .eq('status', 'draft')
        .select()
        .maybeSingle();
      if (error) throw error;
      if (!data) return res.status(409).json({ error: 'Это возмещение уже сохранено' });
      reimbLog(id, 'save', `Возмещение сохранено, остаток ${totals.balance.toLocaleString('ru-RU')} ₸`, String(req.body?.actorName || ''));
      res.json({ reimbursement: reimbOut(data, lines, await reimbNumber(id)) });
    } catch (e) {
      reimbFail(res, e, 'сохранить возмещение');
    }
  });

  // Отменить черновик целиком (сохранённое удалить нельзя).
  app.delete('/api/reimbursements/:id', async (req, res) => {
    if (!(await reimbAccess(req, res))) return;
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
      const { row, lines } = await reimbLoad(id);
      if (!row) return res.status(404).json({ error: 'Возмещение не найдено' });
      if (row.status !== 'draft') return res.status(409).json({ error: 'Сохранённое возмещение удалить нельзя' });
      const { error } = await supabase.from('reimbursements').delete().eq('id', id).eq('status', 'draft');
      if (error) throw error;
      reimbLog(id, 'cancel', `Черновик отменён (строк было: ${lines.length})`, String(req.body?.actorName || ''));
      res.json({ success: true });
    } catch (e) {
      reimbFail(res, e, 'отменить черновик');
    }
  });

  // Выгрузка в вашем виде: дата, строки «кто, название, сумма, дата», строка расчёта.
  app.get('/api/reimbursements/:id/export.xlsx', async (req, res) => {
    if (!(await reimbAccess(req, res))) return;
    try {
      const id = parseInt(req.params.id, 10);
      if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
      const { row, lines } = await reimbLoad(id);
      if (!row) return res.status(404).json({ error: 'Возмещение не найдено' });
      const opening = Number(row.opening_balance) || 0;
      const totals = computeReimbursementTotals(opening, lines);
      const short = (iso: string) => {
        const [y, m, d] = String(iso).slice(0, 10).split('-');
        return `${Number(d)}.${Number(m)}.${y.slice(2)}`;
      };
      const reportDate = (row.saved_at ? new Date(row.saved_at) : new Date()).toLocaleDateString('ru-RU', { timeZone: 'Asia/Almaty' });

      const wb = new ExcelJS.Workbook();
      wb.creator = 'Master Bakery';
      const cats = await loadReimbCats();
      const FILL: Record<string, string> = { orange: 'FFFFD6A5', yellow: 'FFFFF0B3', green: 'FFC9E7C9', blue: 'FFBFDDF2', pink: 'FFF2C8C2', indigo: 'FFD3DCF7', purple: 'FFE2D4F5', teal: 'FFC5E8E4', gray: 'FFE5E7EB' };
      const fillOf = (name: string) => FILL[cats.find((c) => c.name === name)?.color || 'gray'] || FILL.gray;
      const ws = wb.addWorksheet(`Возмещение ${await reimbNumber(id)}`, { pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
      ws.addRow(['', '', '', reportDate]);
      const border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } } as const;
      lines
        .filter((l: any) => l.kind === 'expense')
        .forEach((l: any) => {
          const r = ws.addRow([l.category || '', l.title || '', Number(l.amount), short(l.line_date)]);
          r.getCell(3).numFmt = '#,##0';
          r.eachCell((c) => {
            c.border = border;
            c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillOf(l.category || '') } };
          });
        });
      ws.addRow([]);
      const f = ws.addRow(['', reimbursementFormula(opening, totals)]);
      f.font = { bold: true };
      ws.addRow([]);
      const summary: [string, number][] = [
        ['Остаток с прошлого', opening],
        ['Пополнения', totals.topups],
        ['Расходы', totals.expenses],
        ['Остаток', totals.balance],
      ];
      summary.forEach(([label, value], i) => {
        const r = ws.addRow(['', label, value]);
        r.getCell(3).numFmt = '#,##0;[Red]-#,##0';
        if (i === summary.length - 1) r.font = { bold: true };
      });
      const tops = lines.filter((l: any) => l.kind === 'topup');
      if (tops.length) {
        ws.addRow([]);
        ws.addRow(['', 'Пополнения']).font = { bold: true };
        tops.forEach((l: any) => {
          const r = ws.addRow(['', l.title || 'Пополнение', Number(l.amount), short(l.line_date)]);
          r.getCell(3).numFmt = '#,##0';
        });
      }
      [26, 52, 14, 11].forEach((w, i) => (ws.getColumn(i + 1).width = w));

      // Лист «По категориям»: сколько ушло на каждую категорию
      const byCat = new Map<string, number>();
      lines.filter((l: any) => l.kind === 'expense').forEach((l: any) => byCat.set(l.category || 'Без категории', (byCat.get(l.category || 'Без категории') || 0) + Number(l.amount)));
      if (byCat.size > 0) {
        const ws2 = wb.addWorksheet('По категориям');
        const h = ws2.addRow(['Категория', 'Сумма, ₸', 'Доля']);
        h.font = { bold: true };
        Array.from(byCat.entries()).sort((a, b) => b[1] - a[1]).forEach(([name, value]) => {
          const r = ws2.addRow([name, value, totals.expenses ? value / totals.expenses : 0]);
          r.getCell(2).numFmt = '#,##0';
          r.getCell(3).numFmt = '0.0%';
          r.eachCell((c) => (c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fillOf(name) } }));
        });
        const tr = ws2.addRow(['Итого', totals.expenses, 1]);
        tr.font = { bold: true };
        tr.getCell(2).numFmt = '#,##0';
        tr.getCell(3).numFmt = '0%';
        [34, 16, 10].forEach((w, i) => (ws2.getColumn(i + 1).width = w));
      }

      const buffer = await wb.xlsx.writeBuffer();
      const fileName = `Возмещение ${await reimbNumber(id)} — ${reportDate}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="reimbursement-${id}.xlsx"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
      res.send(Buffer.from(buffer as ArrayBuffer));
    } catch (e) {
      reimbFail(res, e, 'собрать файл');
    }
  });

  // Свои должности внутренних сотрудников: к встроенным добавляет владелец / заведующий.
  // Хранится в app_settings одним JSON-списком только пользовательских названий.
  const loadCustomPositions = async (): Promise<string[]> => {
    const { data, error } = await supabase.from('app_settings').select('value').eq('key', 'employee_positions').maybeSingle();
    if (error) throw error;
    try {
      const v = data?.value ? JSON.parse(data.value) : [];
      return Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : [];
    } catch {
      return [];
    }
  };

  app.get('/api/settings/employee-positions', async (_req, res) => {
    try {
      res.json({ positions: await loadCustomPositions() });
    } catch (e) {
      console.error('Failed to load positions:', e);
      res.status(500).json({ error: 'Failed to load positions' });
    }
  });

  app.post('/api/settings/employee-positions', async (req, res) => {
    try {
      const { add, remove } = req.body || {};
      const current = await loadCustomPositions();
      const clean = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ');
      let next = current;
      if (add != null) {
        const name = clean(add);
        if (name.length < 2 || name.length > 40) {
          return res.status(400).json({ error: 'Название должности — от 2 до 40 символов' });
        }
        const exists = [...BASE_EMPLOYEE_POSITIONS, ...current].some((p) => p.toLowerCase() === name.toLowerCase());
        if (exists) return res.status(400).json({ error: 'Такая должность уже есть' });
        if (current.length >= 50) return res.status(400).json({ error: 'Слишком много своих должностей' });
        next = [...current, name];
      } else if (remove != null) {
        const name = clean(remove);
        if (!current.includes(name)) return res.status(404).json({ error: 'Такой должности нет' });
        // Positions people still hold can't disappear from under them.
        const { count, error: usedErr } = await supabase
          .from('staff')
          .select('id', { count: 'exact', head: true })
          .eq('position', name);
        if (usedErr) throw usedErr;
        if ((count || 0) > 0) {
          return res.status(409).json({ error: `Должность занята: у ${count} сотрудн. она указана. Сначала смените им должность.` });
        }
        next = current.filter((p) => p !== name);
      } else {
        return res.status(400).json({ error: 'add or remove is required' });
      }
      const { error } = await supabase
        .from('app_settings')
        .upsert({ key: 'employee_positions', value: JSON.stringify(next), updated_at: new Date().toISOString() });
      if (error) throw error;
      res.json({ success: true, positions: next });
    } catch (e) {
      console.error('Failed to save positions:', e);
      res.status(500).json({ error: 'Не удалось сохранить. Попробуйте ещё раз.' });
    }
  });

  // Порядок строк и подразделения табеля. Только отображение: смены, ставки и авансы
  // привязаны к сотруднику, а не к подразделению, поэтому перестановка ничего не пересчитывает.
  app.get('/api/settings/timesheet-layout', async (_req, res) => {
    try {
      const { data, error } = await supabase.from('app_settings').select('value').eq('key', 'timesheet_layout').maybeSingle();
      if (error) throw error;
      let layout = null;
      try {
        layout = data?.value ? JSON.parse(data.value) : null;
      } catch {
        layout = null;
      }
      res.json({ layout });
    } catch (e) {
      console.error('Failed to load timesheet layout:', e);
      res.status(500).json({ error: 'Failed to load timesheet layout' });
    }
  });

  app.post('/api/settings/timesheet-layout', async (req, res) => {
    try {
      const groups = req.body?.layout?.groups;
      if (!Array.isArray(groups) || groups.length === 0 || groups.length > 50) {
        return res.status(400).json({ error: 'Нужно хотя бы одно подразделение' });
      }
      // Only real staff ids, so a layout saved from a half-loaded screen can't store junk.
      const { data: staffRows, error: staffErr } = await supabase.from('staff').select('id');
      if (staffErr) throw staffErr;
      const known = new Set((staffRows || []).map((r: any) => String(r.id)));
      const seen = new Set<string>();
      const clean = [];
      for (const g of groups) {
        const label = String(g?.label || '').trim().slice(0, 60);
        if (!label) return res.status(400).json({ error: 'У подразделения должно быть название' });
        const staffIds = (Array.isArray(g?.staffIds) ? g.staffIds : [])
          .map((id: unknown) => String(id))
          .filter((id: string) => known.has(id) && !seen.has(id) && (seen.add(id), true));
        clean.push({ id: String(g?.id || `grp-${Date.now()}-${clean.length}`).slice(0, 80), label, staffIds });
      }
      const layout = { groups: clean };
      const { error } = await supabase
        .from('app_settings')
        .upsert({ key: 'timesheet_layout', value: JSON.stringify(layout), updated_at: new Date().toISOString() });
      if (error) throw error;
      res.json({ success: true, layout });
    } catch (e) {
      console.error('Failed to save timesheet layout:', e);
      res.status(500).json({ error: 'Не удалось сохранить. Попробуйте ещё раз.' });
    }
  });

  app.post('/api/settings/order-deadline', async (req, res) => {
    try {
      const { initData, deadline } = req.body || {};
      if (!DEADLINE_RE.test(String(deadline || ''))) {
        return res.status(400).json({ error: 'Укажите время в формате ЧЧ:ММ, например 10:30' });
      }
      if (!(await canManageDeadline(String(initData || '')))) {
        return res.status(403).json({ error: 'Менять время приёма может только владелец или заведующий производством' });
      }
      const { error } = await supabase
        .from('app_settings')
        .upsert({ key: 'order_deadline', value: deadline, updated_at: new Date().toISOString() });
      if (error) throw error;
      res.json({ success: true, orderDeadline: deadline });
    } catch (e) {
      console.error('Failed to save order deadline:', e);
      res.status(500).json({ error: 'Не удалось сохранить время. Попробуйте ещё раз.' });
    }
  });

  app.post('/api/reminders/send-all', async (req, res) => {
    try {
      if (!requireOwner(req.body?.initData)) {
        return res.status(403).json({ error: 'Not allowed to send reminders' });
      }
      const { lagging } = await remindLaggingShops({ automatic: false });

      const { data: allNotifications, error: selectError } = await supabase
        .from('notifications')
        .select('*')
        .order('created_at', { ascending: false });
      if (selectError) throw selectError;

      res.json({
        success: true,
        sentCount: lagging.length,
        unsubmittedShops: lagging.map((s: any) => s.name),
        notifications: (allNotifications || []).map(notificationFromDb),
      });
    } catch (e) {
      console.error('Failed to send reminders:', e);
      res.status(500).json({ error: 'Failed to send reminders' });
    }
  });

  // AI Order Express Analysis Endpoint
  app.post('/api/ai/analyze-order', async (req, res) => {
    try {
      const { shopId, items } = req.body;
      const { data: shopRow, error: shopError } = await supabase
        .from('shops')
        .select('*')
        .eq('id', shopId)
        .maybeSingle();
      if (shopError) throw shopError;
      if (!shopRow) {
        return res.status(404).json({ error: 'Shop not found' });
      }
      const shop = shopFromDb(shopRow);

      const { data: productRows, error: productsError } = await supabase.from('products').select('*');
      if (productsError) throw productsError;
      const products = (productRows || []).map(productFromDb);

      let totalPcs = 0;
      let totalCost = 0;
      const orderDetails: string[] = [];

      Object.entries(items || {}).forEach(([pId, qtyVal]) => {
        const qty = Number(qtyVal) || 0;
        const product = products.find((p) => p.id === pId);
        if (product && qty > 0) {
          totalPcs += qty;
          totalCost += qty * product.price;
          const avg = shop.historicalAvg[pId] || 10;
          orderDetails.push(
            `- ${product.name}: ${qty} ${product.unit} (среднее обычно: ${avg} ${product.unit}, цена: ${product.price} ₸)`
          );
        }
      });

      const ai = getClaudeClient();
      if (ai) {
        try {
          const prompt = `
Ты — ИИ-ассистент сети 27 кофеен "Master Coffee".
Проанализируй текущий заказ витрины для кофейни: "${shop.name}" (Менеджер: ${shop.manager}).
Суммарно заказано: ${totalPcs} шт, Общая сумма: ${totalCost.toLocaleString('ru-RU')} ₸.

Состав заказа:
${orderDetails.join('\n')}

Сформируй краткий профессиональный экспертный вывод на русском языке:
1. Оценка сбалансированности заказа (Завтраки/Выпечка/Десерты/Сэндвичи).
2. Предупреждение о рисках списания по скоропортящимся позициям (салаты/боулы со сроком 24 ч).
3. 2 релевантных совета по оптимизации витрины к сегодняшнему дню.

Отвечай четко, емко, без рекламы.
          `;

          const response = await ai.messages.create({
            model: 'claude-opus-5',
            max_tokens: 1024,
            messages: [{ role: 'user', content: prompt }],
          });
          const textBlock = response.content.find((b): b is Anthropic.TextBlock => b.type === 'text');

          const analysisText = textBlock?.text || 'Анализ завершен успешно.';
          return res.json({ success: true, analysisText, totalPcs, totalCost });
        } catch (err: any) {
          console.error('Claude API error:', err);
        }
      }

      // Smart algorithmic fallback if ANTHROPIC_API_KEY is not configured
      const analysisText = `
📊 **Экспресс-анализ заказа витрины для ${shop.name}:**

• **Объем и сумма:** Заказано ${totalPcs} ед. на сумму **${totalCost.toLocaleString('ru-RU')} ₸**.
• **Баланс категорий:** Заказ покрывает основные потребности витрины. Свежая выпечка и сэндвичи составляют основу утреннего трафика.
• **Сроки годности:** Обратите внимание на позиции со сроком 24 ч (Салаты и Боулы). Рекомендуется выставлять их в первую очередь на фронтальную зону витрины.
• **Рекомендация ИИ:** Проверьте динамику продаж к 14:00 для своевременного перераспределения продукции.
      `;

      return res.json({ success: true, analysisText, totalPcs, totalCost });
    } catch (e) {
      console.error('Failed to analyze order:', e);
      res.status(500).json({ error: 'Failed to analyze order' });
    }
  });

  // AI Total Procurement Insights Endpoint
  app.post('/api/ai/predictive-procurement', async (req, res) => {
    try {
      const [{ data: orderRows, error: ordersError }, { data: productRows, error: productsError }] = await Promise.all([
        supabase.from('orders').select('*').eq('order_date', almatyToday()),
        supabase.from('products').select('*'),
      ]);
      if (ordersError) throw ordersError;
      if (productsError) throw productsError;

      const products = (productRows || []).map(productFromDb);
      const orders = (orderRows || []).map(orderFromDb);

      const categoryTotals: Record<string, number> = {
        breakfasts: 0,
        bakery: 0,
        sandwiches: 0,
        desserts: 0,
      };
      const productTotals: Record<string, number> = {};
      let grandTotalPcs = 0;
      let grandTotalCost = 0;
      let submittedShopsCount = 0;

      orders.forEach((order) => {
        if (order.status === 'submitted' || order.status === 'accepted') {
          submittedShopsCount++;
          Object.entries(order.items || {}).forEach(([pId, qtyVal]) => {
            const qty = Number(qtyVal) || 0;
            const p = products.find((prod) => prod.id === pId);
            if (p && qty > 0) {
              productTotals[pId] = (productTotals[pId] || 0) + qty;
              categoryTotals[p.department] = (categoryTotals[p.department] || 0) + qty;
              grandTotalPcs += qty;
              grandTotalCost += qty * p.price;
            }
          });
        }
      });

      const ai = getClaudeClient();
      if (ai) {
        try {
          const prompt = `
Ты — главная ИИ-система управления производством сети 27 кофеен "Master Coffee".
Сводные данные закупа на сегодня:
- Подано заявок: ${submittedShopsCount} из 27 кофеен.
- Общий объем производства: ${grandTotalPcs} шт.
- Общая стоимость витринной продукции: ${grandTotalCost.toLocaleString('ru-RU')} ₸.

Разбивка по цехам:
- Цех Завтраков: ${categoryTotals.breakfasts} шт
- Цех Выпечки: ${categoryTotals.bakery} шт
- Цех Сэндвичей: ${categoryTotals.sandwiches} шт
- Кондитерский цех (Десерты): ${categoryTotals.desserts} шт

Позиции:
${products.map((p) => `- ${p.name}: ${productTotals[p.id] || 0} ${p.unit}`).join('\n')}

Дай профессиональное ИИ-заключение для шеф-повара и начальника производства:
1. Анализ нагрузки на цеха.
2. Рекомендации по закупке сырья (мука, сливки, семга, курятина).
3. Советы по минимизации брака при логистике.
          `;

          const response = await ai.messages.create({
            model: 'claude-opus-5',
            max_tokens: 1024,
            messages: [{ role: 'user', content: prompt }],
          });
          const textBlock = response.content.find((b): b is Anthropic.TextBlock => b.type === 'text');

          return res.json({
            success: true,
            report: textBlock?.text,
            categoryTotals,
            grandTotalPcs,
            grandTotalCost,
            submittedShopsCount,
          });
        } catch (e) {
          console.error('Claude API error:', e);
        }
      }

      // Algorithmic fallback report
      const report = `
🏭 **Предиктивный отчет производства сети 27 кофеен:**

• **Статус подачи:** ${submittedShopsCount} из 27 точек подали финальные заявки.
• **Общая загрузка цехов:** ${grandTotalPcs} шт (Общая стоимость: ${grandTotalCost.toLocaleString('ru-RU')} ₸).
• **Загрузка по цехам:**
  🥐 Выпечка: ${categoryTotals.bakery} шт (Пиковая нагрузка 04:00 - 07:00)
  🥪 Сэндвичи: ${categoryTotals.sandwiches} шт
  🥗 Завтраки: ${categoryTotals.breakfasts} шт
  🍰 Десерты: ${categoryTotals.desserts} шт

• **Рекомендации по закупке и цехам:**
  1. Заготовить масляный замес под круассаны с учетом +10% резерва на выпечку.
  2. Порционирование семги и соусов произвести с температурным режимом +2..+4°C.
  3. Отгрузку провести 2 рейсами (Северная и Южная петля).
      `;

      return res.json({
        success: true,
        report,
        categoryTotals,
        grandTotalPcs,
        grandTotalCost,
        submittedShopsCount,
      });
    } catch (e) {
      console.error('Failed to build procurement report:', e);
      res.status(500).json({ error: 'Failed to build procurement report' });
    }
  });

  return app;
}
