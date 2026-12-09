import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pencil, Plus, ChevronLeft, ChevronRight, Trash2, FileSpreadsheet, Loader2, Wallet, History, CheckCircle2, Settings, X } from 'lucide-react';
import { useTelegramBackButton } from '../hooks/useTelegramBackButton';
import {
  Reimbursement, ReimbursementLine, ReimbursementLogEntry, computeReimbursementTotals,
} from '../lib/reimbursement';
import { StaffMember } from '../types';

interface ReimbursementManagerProps {
  telegramInitData: string;
  actorName: string;
  staff: StaffMember[];
}

const almatyToday = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
const MON = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const isoLong = (iso: string) => {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${Number(d)} ${MON[Number(m) - 1]} ${y}`;
};
const dateOf = (iso: string) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Asia/Almaty' });
const money = (n: number) => `${n < 0 ? '−' : ''}${Math.abs(Math.round(n)).toLocaleString('ru-RU')} ₸`;
const CAT_KEY = 'mc-bekary-reimb-cat';
const EDITING_KEY = 'mc-bekary-reimb-editing';
const rowsKey = (id: number) => `mc-bekary-reimb-rows-${id}`;
// Содержимое строки, которую ещё заполняют. Хранится на устройстве, чтобы не пропасть, если приложение свернули.
interface RowDraft {
  date: string;
  category: string;
  title: string;
  amount: string;
}
const NO_CAT = '__none__'; // явный выбор «без категории»
const emptyRow = (): RowDraft => ({ date: almatyToday(), category: '', title: '', amount: '' });

// Категории расходов, как в таблице бухгалтера: у каждой свой цвет строки.
interface Cat {
  name: string;
  color: string;
  subs: string[];
}
const COLOR_BG: Record<string, string> = {
  orange: 'bg-orange-100', yellow: 'bg-amber-100', green: 'bg-emerald-100', blue: 'bg-sky-100', pink: 'bg-rose-100',
  indigo: 'bg-indigo-100', purple: 'bg-violet-100', teal: 'bg-teal-100', gray: 'bg-slate-100',
};
const COLOR_DOT: Record<string, string> = {
  orange: 'bg-orange-400', yellow: 'bg-amber-400', green: 'bg-emerald-500', blue: 'bg-sky-400', pink: 'bg-rose-400',
  indigo: 'bg-indigo-400', purple: 'bg-violet-400', teal: 'bg-teal-500', gray: 'bg-slate-400',
};
const COLOR_NAME: Record<string, string> = {
  orange: 'оранжевый', yellow: 'жёлтый', green: 'зелёный', blue: 'голубой', pink: 'розовый',
  indigo: 'сине-фиолетовый', purple: 'сиреневый', teal: 'бирюзовый', gray: 'серый',
};
const readLs = (k: string) => {
  try {
    return window.localStorage.getItem(k) || '';
  } catch {
    return '';
  }
};
const writeLs = (k: string, v: string) => {
  try {
    window.localStorage.setItem(k, v);
  } catch {
    /* ignore */
  }
};

type Api = <T = any>(path: string, init?: { method?: string; body?: unknown }) => Promise<T>;

export const ReimbursementManager: React.FC<ReimbursementManagerProps> = ({ telegramInitData, actorName, staff }) => {
  const [list, setList] = useState<Reimbursement[] | null>(null);
  const [error, setError] = useState<{ text: string; noTables?: boolean } | null>(null);
  const [openId, setOpenId] = useState<number | null>(() => Number(readLs(EDITING_KEY)) || null);
  useEffect(() => {
    writeLs(EDITING_KEY, openId === null ? '' : String(openId));
  }, [openId]);
  // Закрыли раздел сами: при следующем запуске он не откроется. Если приложение свернули и его выгрузило, метка остаётся.
  useEffect(() => () => writeLs(EDITING_KEY, ''), []);
  const [isCreating, setIsCreating] = useState(false);

  const api = useCallback<Api>(
    (async (path: string, init?: { method?: string; body?: unknown }) => {
      const res = await fetch(`/api/reimbursements${path}`, {
        method: init?.method || 'GET',
        headers: { 'Content-Type': 'application/json', 'x-telegram-init-data': telegramInitData },
        body: init?.body !== undefined ? JSON.stringify({ ...(init.body as object), actorName }) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const e: any = new Error(data?.error || 'Не удалось выполнить. Попробуйте ещё раз.');
        e.code = data?.code;
        throw e;
      }
      return data;
    }) as Api,
    [telegramInitData, actorName]
  );

  const loadList = useCallback(async () => {
    try {
      const data = await api<{ reimbursements: Reimbursement[] }>('');
      setList(data.reimbursements);
      setError(null);
    } catch (e: any) {
      setList([]);
      setError({ text: e.message, noTables: e.code === 'no_tables' });
    }
  }, [api]);

  useEffect(() => {
    loadList();
  }, [loadList]);

  useTelegramBackButton(openId !== null, () => {
    setOpenId(null);
    loadList();
  });

  const draft = list?.find((r) => r.status === 'draft') || null;

  const startNew = async () => {
    setIsCreating(true);
    try {
      const data = await api<{ reimbursement: Reimbursement }>('', { method: 'POST', body: {} });
      setOpenId(data.reimbursement.id);
    } catch (e: any) {
      setError({ text: e.message, noTables: e.code === 'no_tables' });
    } finally {
      setIsCreating(false);
    }
  };

  if (openId !== null) {
    return (
      <Editor
        id={openId}
        api={api}
        telegramInitData={telegramInitData}
        staff={staff}
        onBack={() => {
          setOpenId(null);
          loadList();
        }}
      />
    );
  }

  return (
    <div className="max-w-2xl mx-auto space-y-3">
      {error && (
        <div className={`rounded-xl border px-4 py-3 text-sm ${error.noTables ? 'bg-amber-50 border-amber-200 text-amber-950' : 'bg-rose-50 border-rose-200 text-rose-900'}`}>
          <p className="font-bold">{error.text}</p>
          {error.noTables && (
            <p className="mt-1 text-xs">Таблицы для возмещения ещё не созданы. Нужно один раз выполнить SQL в Supabase: сообщите разработчику.</p>
          )}
        </div>
      )}

      <button
        id="btn-new-reimbursement"
        onClick={startNew}
        disabled={isCreating || (error?.noTables ?? false) || list === null}
        className={`w-full min-h-[64px] rounded-2xl disabled:opacity-50 shadow-sm flex items-center justify-center gap-3 transition-all ${draft ? 'bg-amber-400 hover:bg-amber-500 text-amber-950' : 'bg-indigo-600 hover:bg-indigo-700 text-white'}`}
      >
        {isCreating ? <Loader2 className="w-5 h-5 animate-spin" /> : <Plus className="w-6 h-6" />}
        <span className="text-left">
          <span className="block text-sm font-black uppercase tracking-wider">
            {draft ? `Продолжить возмещение №${draft.number}` : 'Добавить новое возмещение'}
          </span>
          <span className="block text-[11px] opacity-85">
            {draft ? 'Черновик: не сохранён, пока не нажмёте «Сохранить возмещение»' : 'Остаток с прошлого подставится сам'}
          </span>
        </span>
      </button>

      <ReportCard telegramInitData={telegramInitData} />

      <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-100 flex items-center gap-2 text-slate-600">
          <History className="w-4 h-4" />
          <h3 className="text-xs font-black uppercase tracking-wider">История возмещений</h3>
        </div>
        {list === null ? (
          <p className="px-4 py-8 text-center text-sm text-slate-400">Загружаем…</p>
        ) : list.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-slate-400">
            Пока нет ни одного возмещения. Нажмите «Добавить новое возмещение», чтобы начать.
          </p>
        ) : (
          <div id="reimbursement-history" className="divide-y divide-slate-100">
            {list.map((r) => (
              <button
                key={r.id}
                onClick={() => setOpenId(r.id)}
                className={`w-full text-left px-4 py-3 flex items-center gap-3 active:bg-slate-100 ${r.status === 'draft' ? 'bg-amber-50 hover:bg-amber-100/70 border-l-4 border-amber-400' : 'hover:bg-slate-50'}`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-black text-slate-900">Возмещение №{r.number}</span>
                    {r.status === 'draft' && (
                      <span className="text-[10px] font-black uppercase px-1.5 py-0.5 rounded bg-amber-100 text-amber-800">черновик</span>
                    )}
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5">{isoLong(dateOf(r.savedAt || r.createdAt))}</p>
                  <p className="text-xs text-slate-500 tabular-nums mt-0.5">
                    Расходы {money(r.expenses)} · пополнения {money(r.topups)}
                  </p>
                </div>
                <div className="text-right shrink-0">
                  <span className="block text-[10px] font-black uppercase text-slate-400">Остаток</span>
                  <span className={`text-sm font-black tabular-nums ${r.balance < 0 ? 'text-rose-600' : 'text-emerald-700'}`}>{money(r.balance)}</span>
                </div>
                <ChevronRight className="w-4 h-4 text-slate-300 shrink-0" />
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

interface EditorProps {
  id: number;
  api: Api;
  telegramInitData: string;
  staff: StaffMember[];
  onBack: () => void;
}

const shortDate = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(2, 4)}`;
const fullDate = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;

interface BlankRowProps {
  index: number;
  value: RowDraft;
  onChange: (v: RowDraft) => void;
  cats: Cat[];
  defaultCat: string;
  busy: boolean;
  onSave: (row: { title: string; amount: number; date: string; category: string }) => Promise<boolean>;
  onRemove: () => void;
  canRemove: boolean;
}

// Одна пустая строка таблицы: как только заполнена и фокус ушёл из неё (Tab, Enter, нажатие в другом месте), добавляется сама.
const BlankRow: React.FC<BlankRowProps> = ({ index, value, onChange, cats, defaultCat, busy, onSave, onRemove, canRemove }) => {
  const [touched, setTouched] = useState(false);
  const { date, category, title, amount } = value;
  const setDate = (v: string) => onChange({ ...value, date: v });
  const setCategory = (v: string) => onChange({ ...value, category: v });
  const setTitle = (v: string) => onChange({ ...value, title: v });
  const setAmount = (v: string) => onChange({ ...value, amount: v });
  const saving = useRef(false);
  const rowInput = 'w-full min-w-0 px-2.5 min-h-[42px] text-sm border border-slate-300 rounded-xl bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500';
  const cat = category === NO_CAT ? '' : category || defaultCat;
  const amountNum = Number(amount.replace(/\s/g, '').replace(',', '.'));
  const complete = title.trim().length >= 2 && Number.isFinite(amountNum) && amountNum > 0 && !!date;
  const empty = !title.trim() && !amount.trim();
  const missing: string[] = [];
  if (title.trim().length < 2) missing.push('на что потратил');
  if (!(Number.isFinite(amountNum) && amountNum > 0)) missing.push('сумму');
  const save = async () => {
    if (!complete || busy || saving.current) return;
    saving.current = true;
    const ok = await onSave({ title: title.trim(), amount: amountNum, date, category: cat });
    saving.current = false;
    if (ok) {
      onChange({ date, category: '', title: '', amount: '' });
      // Расходов за раз 5–15: на компьютере курсор переходит в первую свободную строку.
      if (window.matchMedia?.('(pointer: fine)').matches) {
        setTimeout(() => {
          const next = Array.from(document.querySelectorAll<HTMLInputElement>('[data-blank-title]')).find((el) => !el.value);
          next?.focus();
        }, 50);
      }
    }
  };
  const onEnter = (e: React.KeyboardEvent) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    save();
  };
  const onLeave = (e: React.FocusEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setTouched(!complete && !empty);
    save();
  };
  // Корзинка: заполненную строку очищает, пустую убирает совсем.
  const trash = () => {
    setTouched(false);
    if (empty) onRemove();
    else onChange({ date, category: '', title: '', amount: '' });
  };
  return (
    <div
      data-blank-row
      id={index === 0 ? 'reimb-add-row' : undefined}
      onBlur={onLeave}
      className={`${index === 0 ? 'order-first md:order-none grid' : 'hidden md:grid'} grid-cols-2 md:grid-cols-[128px_minmax(0,1.2fr)_minmax(0,2.4fr)_112px_40px] gap-2 px-3 py-2 bg-white border-t border-slate-100`}
    >
      <input type="date" value={date} max={almatyToday()} onChange={(e) => setDate(e.target.value)} onKeyDown={onEnter} aria-label="Число" className={rowInput} />
      <select id={index === 0 ? 'input-category' : undefined} value={category === NO_CAT ? NO_CAT : cat} onChange={(e) => setCategory(e.target.value)} aria-label="Категория" className={rowInput}>
        <option value="">категория</option>
        <option value={NO_CAT}>без категории</option>
        {cats.map((c) => (
          <option key={c.name} value={c.name}>{c.name}</option>
        ))}
        {cat && !cats.some((c) => c.name === cat) && <option value={cat}>{cat}</option>}
      </select>
      <input id={index === 0 ? 'input-title' : undefined} data-blank-title value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={onEnter} placeholder="на что потратил" aria-label="На что потратил" className={`${rowInput} col-span-2 md:col-span-1`} autoComplete="off" />
      <input id={index === 0 ? 'input-amount' : undefined} value={amount} onChange={(e) => setAmount(e.target.value)} onKeyDown={onEnter} inputMode="numeric" enterKeyHint="done" placeholder="сумма, ₸" aria-label="Сумма" className={`${rowInput} md:text-right`} />
      <button
        id={index === 0 ? 'btn-clear-row' : undefined}
        onClick={trash}
        disabled={empty && !canRemove}
        aria-label={empty ? 'Убрать пустую строку' : 'Очистить строку'}
        className="hidden md:flex min-h-[42px] rounded-xl text-slate-400 hover:text-rose-600 disabled:opacity-30 items-center justify-center"
      >
        <Trash2 className="w-4 h-4" />
      </button>
      {touched && !complete && !empty && (
        <p data-row-hint className="col-span-2 md:col-span-5 text-[11px] font-bold text-rose-700">
          Строка не добавлена: не указали {missing.join(', ')}.
        </p>
      )}
      {complete && (
        <button
          id={index === 0 ? 'btn-add-expense' : undefined}
          onClick={save}
          disabled={busy}
          className="md:hidden min-h-[44px] rounded-xl bg-emerald-600 disabled:opacity-50 text-white text-sm font-bold flex items-center justify-center gap-1.5 col-span-2"
        >
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />} Добавить строку
        </button>
      )}
    </div>
  );
};

interface EditableRowProps {
  line: ReimbursementLine;
  cats: Cat[];
  busy: boolean;
  onPatch: (l: ReimbursementLine, patch: { category?: string; title?: string; amount?: number; date?: string }) => Promise<boolean>;
  onDelete: (l: ReimbursementLine) => void;
}

// Строка сохранённого возмещения в режиме правки: меняете поле, и при уходе из строки (или выборе категории) оно сохраняется.
const EditableRow: React.FC<EditableRowProps> = ({ line, cats, busy, onPatch, onDelete }) => {
  const [date, setDate] = useState(line.date);
  const [category, setCategory] = useState(line.category || '');
  const [title, setTitle] = useState(line.title);
  const [amount, setAmount] = useState(String(line.amount));
  useEffect(() => {
    setDate(line.date);
    setCategory(line.category || '');
    setTitle(line.title);
    setAmount(String(line.amount));
  }, [line.date, line.category, line.title, line.amount]);
  const rowInput = 'w-full min-w-0 px-2.5 min-h-[40px] text-sm border border-slate-300/80 rounded-xl bg-white/90 text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500';
  const bg = COLOR_BG[cats.find((c) => c.name === category)?.color || 'gray'] || COLOR_BG.gray;
  const revert = () => {
    setDate(line.date);
    setCategory(line.category || '');
    setTitle(line.title);
    setAmount(String(line.amount));
  };
  const save = async (over?: { category?: string }) => {
    const next = { category: over?.category ?? category, title: title.trim(), amount: Number(amount.replace(/\s/g, '').replace(',', '.')), date };
    if (next.title.length < 2 || !(next.amount > 0) || !next.date) return revert();
    const patch: { category?: string; title?: string; amount?: number; date?: string } = {};
    if (next.category !== (line.category || '')) patch.category = next.category;
    if (next.title !== line.title) patch.title = next.title;
    if (next.amount !== line.amount) patch.amount = next.amount;
    if (next.date !== line.date) patch.date = next.date;
    if (!Object.keys(patch).length) return;
    if (!(await onPatch(line, patch))) revert();
  };
  return (
    <div
      data-expense-row
      data-editable-row
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        save();
      }}
      className={`${bg} border-b border-white/70 grid grid-cols-2 md:grid-cols-[128px_minmax(0,1.2fr)_minmax(0,2.4fr)_112px_40px] gap-2 px-3 py-2`}
    >
      <input type="date" value={date} max={almatyToday()} onChange={(e) => setDate(e.target.value)} aria-label="Число" className={rowInput} />
      <select
        value={category}
        onChange={(e) => {
          setCategory(e.target.value);
          save({ category: e.target.value });
        }}
        aria-label="Категория"
        className={rowInput}
      >
        <option value="">без категории</option>
        {cats.map((c) => (
          <option key={c.name} value={c.name}>{c.name}</option>
        ))}
        {category && !cats.some((c) => c.name === category) && <option value={category}>{category}</option>}
      </select>
      <input value={title} onChange={(e) => setTitle(e.target.value)} aria-label="На что потратил" className={`${rowInput} col-span-2 md:col-span-1`} autoComplete="off" />
      <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="numeric" aria-label="Сумма" className={`${rowInput} md:text-right`} />
      <button onClick={() => onDelete(line)} disabled={busy} aria-label={`Удалить строку: ${line.title}`} className="min-h-[40px] rounded-xl text-slate-500 hover:text-rose-600 hover:bg-white/70 flex items-center justify-center justify-self-end md:justify-self-stretch">
        <Trash2 className="w-4 h-4" />
      </button>
    </div>
  );
};

// Отчёт за период одним Excel-списком: расходы цветом категории, пополнения зелёные, внизу подбивка.
const monthStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), 1);
const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const ReportCard = ({ telegramInitData }: { telegramInitData: string }) => {
  const today = almatyToday();
  const now = new Date(`${today}T12:00:00`);
  const presets: Record<string, [string, string]> = {
    this: [isoDay(monthStart(now)), today],
    prev: [isoDay(new Date(now.getFullYear(), now.getMonth() - 1, 1)), isoDay(new Date(now.getFullYear(), now.getMonth(), 0))],
  };
  const [mode, setMode] = useState<'this' | 'prev' | 'custom'>('this');
  const [from, setFrom] = useState(presets.this[0]);
  const [to, setTo] = useState(presets.this[1]);
  const choose = (m: 'this' | 'prev' | 'custom') => {
    setMode(m);
    if (m !== 'custom') {
      setFrom(presets[m][0]);
      setTo(presets[m][1]);
    }
  };
  const bad = !from || !to || from > to;
  const download = () => {
    if (bad) return;
    const url = `${window.location.origin}/api/reimbursements/report.xlsx?from=${from}&to=${to}&initData=${encodeURIComponent(telegramInitData)}`;
    const fileName = `Отчёт о возмещениях ${fullDate(from)} – ${fullDate(to)}.xlsx`;
    const tg = (window as any).Telegram?.WebApp;
    if (typeof tg?.downloadFile === 'function') return tg.downloadFile({ url, file_name: fileName });
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
  const chip = (on: boolean) => `min-h-[40px] px-3 rounded-full border text-xs font-bold ${on ? 'bg-emerald-600 border-emerald-600 text-white' : 'bg-white border-slate-200 text-slate-600'}`;
  const dateInput = 'min-h-[42px] px-2.5 text-sm border border-slate-300 rounded-xl bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500';
  return (
    <div id="reimb-report" className="bg-white rounded-2xl border border-slate-200 p-3 space-y-2.5">
      <div className="flex items-center gap-2 text-slate-600">
        <FileSpreadsheet className="w-4 h-4" />
        <h3 className="text-xs font-black uppercase tracking-wider">Отчёт о возмещениях</h3>
      </div>
      <div className="flex flex-wrap gap-2">
        <button id="report-this" onClick={() => choose('this')} className={chip(mode === 'this')}>Этот месяц</button>
        <button id="report-prev" onClick={() => choose('prev')} className={chip(mode === 'prev')}>Прошлый месяц</button>
        <button id="report-custom" onClick={() => choose('custom')} className={chip(mode === 'custom')}>Свой период</button>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
        <input id="report-from" type="date" value={from} max={to || today} onChange={(e) => { setFrom(e.target.value); setMode('custom'); }} aria-label="Период с" className={dateInput} />
        <span>—</span>
        <input id="report-to" type="date" value={to} min={from} onChange={(e) => { setTo(e.target.value); setMode('custom'); }} aria-label="Период по" className={dateInput} />
      </div>
      <button
        id="btn-download-report"
        onClick={download}
        disabled={bad}
        className="w-full min-h-[46px] rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-sm font-black uppercase tracking-wider flex items-center justify-center gap-2"
      >
        <FileSpreadsheet className="w-4 h-4" /> Скачать Excel
      </button>
      <p className="text-[11px] text-slate-400">В отчёт войдут все возмещения за период, в том числе черновик. Пополнения зелёные, внизу итоги.</p>
    </div>
  );
};

const Editor = ({ id, api, telegramInitData, staff, onBack }: EditorProps) => {
  const [rm, setRm] = useState<Reimbursement | null>(null);
  const [lines, setLines] = useState<ReimbursementLine[]>([]);
  const [log, setLog] = useState<ReimbursementLogEntry[]>([]);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [showTopup, setShowTopup] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [confirm, setConfirm] = useState<'save' | 'cancel' | null>(null);
  const [openingInput, setOpeningInput] = useState('');
  const [showOpening, setShowOpening] = useState(false);

  const [lastCat, setLastCat] = useState(() => readLs(CAT_KEY));
  const [extraBlocks, setExtraBlocks] = useState(0);
  const [removedBlanks, setRemovedBlanks] = useState(0);
  const [saveMsg, setSaveMsg] = useState('');
  const [editing, setEditing] = useState(false);
  const lastErr = useRef('');
  const [rowDrafts, setRowDrafts] = useState<RowDraft[]>(() => {
    try {
      const v = JSON.parse(window.localStorage.getItem(rowsKey(id)) || '[]');
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  });
  const getRow = (i: number): RowDraft => ({ ...emptyRow(), ...(rowDrafts[i] || {}) });
  const setRow = (i: number, v: RowDraft) =>
    setRowDrafts((prev) => {
      const next = [...prev];
      while (next.length <= i) next.push(emptyRow());
      next[i] = v;
      return next;
    });
  useEffect(() => {
    writeLs(rowsKey(id), JSON.stringify(rowDrafts));
  }, [id, rowDrafts]);
  const clearRowDrafts = () => {
    try {
      window.localStorage.removeItem(rowsKey(id));
    } catch {
      /* ignore */
    }
  };
  const [cats, setCats] = useState<Cat[]>([]);
  const [showCats, setShowCats] = useState(false);
  const [newCat, setNewCat] = useState('');
  const [topAmount, setTopAmount] = useState('');
  const [topNote, setTopNote] = useState('');
  const [topDate, setTopDate] = useState(almatyToday());

  useEffect(() => {
    api<{ categories: Cat[] }>('/categories')
      .then((d) => setCats(d.categories))
      .catch(() => {});
  }, [api]);

  const saveCats = async (next: Cat[]) => {
    const before = cats;
    setCats(next);
    try {
      const d = await api<{ categories: Cat[] }>('/categories', { method: 'POST', body: { categories: next } });
      setCats(d.categories);
    } catch (e: any) {
      setCats(before);
      setMsg(e.message);
    }
  };

  const load = useCallback(async () => {
    try {
      const d = await api<{ reimbursement: Reimbursement; lines: ReimbursementLine[]; log: ReimbursementLogEntry[] }>(`/${id}`);
      setRm(d.reimbursement);
      setLines(d.lines);
      setLog(d.log);
      setLoadError('');
    } catch (e: any) {
      setLoadError(e.message);
    }
  }, [api, id]);

  useEffect(() => {
    load();
  }, [load]);

  const isDraft = rm?.status === 'draft';
  // Можно вносить и править строки: пока это черновик или включён режим правки сохранённого.
  const canEdit = isDraft || editing;
  const baseTotals = useMemo(() => computeReimbursementTotals(rm?.openingBalance || 0, lines), [rm?.openingBalance, lines]);
  // Сумма строк, которые вы вносите прямо сейчас: остаток считается сразу, не дожидаясь, пока строка добавится.
  const rowAmount = (r?: RowDraft) => {
    const n = Number((r?.amount || '').replace(/\s/g, '').replace(',', '.'));
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const pending = rowDrafts.reduce((a, r) => a + rowAmount(r), 0);
  const pendingCount = rowDrafts.filter((r) => rowAmount(r) > 0).length;
  const totals = { ...baseTotals, expenses: baseTotals.expenses + pending, balance: baseTotals.balance - pending };
  const expenses = lines.filter((l) => l.kind === 'expense');
  const topups = lines.filter((l) => l.kind === 'topup');
  // Остаток вводят руками только у самого первого возмещения: у остальных он идёт из прошлого.
  const [isFirst, setIsFirst] = useState(false);
  const [prevNo, setPrevNo] = useState<number | null>(null);
  useEffect(() => {
    api<{ reimbursements: Reimbursement[] }>('')
      .then((d) => {
        setIsFirst(!d.reimbursements.some((r) => r.status === 'saved'));
        setPrevNo(d.reimbursements.find((r) => r.status === 'saved' && r.id < id)?.number ?? null);
      })
      .catch(() => {});
  }, [api, id, rm?.status]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMsg('');
    try {
      await fn();
    } catch (e: any) {
      setMsg(e.message);
    } finally {
      setBusy(false);
    }
  };

  // Строка расхода сохраняется из пустой строки таблицы и возвращает true, если добавилась.
  const addExpense = async (row: { title: string; amount: number; date: string; category: string }): Promise<boolean> => {
    setBusy(true);
    setMsg('');
    try {
      const d = await api<{ line: ReimbursementLine; warning?: string }>(`/${id}/lines`, { method: 'POST', body: { kind: 'expense', ...row, editSaved: !isDraft } });
      setLines((prev) => [...prev, d.line]);
      if (!isDraft) load();
      if (d.warning === 'no_category_columns') setMsg('Расход добавлен, но категория не сохранилась: в базе ещё нет колонок для категорий (нужно выполнить SQL).');
      writeLs(CAT_KEY, row.category);
      setLastCat(row.category);
      api<{ log: ReimbursementLogEntry[] }>(`/${id}`).then((x) => setLog(x.log)).catch(() => {});
      return true;
    } catch (e: any) {
      setMsg(e.message);
      lastErr.current = e.message;
      return false;
    } finally {
      setBusy(false);
    }
  };

  // Правка поля уже внесённой строки (категория, название, сумма, дата).
  const patchLine = async (l: ReimbursementLine, patch: { category?: string; title?: string; amount?: number; date?: string }): Promise<boolean> => {
    setBusy(true);
    setMsg('');
    try {
      const d = await api<{ line: ReimbursementLine }>(`/${id}/lines/${l.id}`, { method: 'PATCH', body: { ...patch, editSaved: !isDraft } });
      setLines((prev) => prev.map((x) => (x.id === l.id ? d.line : x)));
      await load();
      return true;
    } catch (e: any) {
      setMsg(e.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const addTopup = () =>
    run(async () => {
      const body = { kind: 'topup', title: topNote, amount: Number(topAmount.replace(/\s/g, '').replace(',', '.')), date: topDate, editSaved: !isDraft };
      const d = await api<{ line: ReimbursementLine }>(`/${id}/lines`, { method: 'POST', body });
      setLines((prev) => [...prev, d.line]);
      if (!isDraft) load();
      setTopAmount('');
      setTopNote('');
      setShowTopup(false);
    });

  const removeLine = (l: ReimbursementLine) =>
    run(async () => {
      await api(`/${id}/lines/${l.id}`, { method: 'DELETE', body: { editSaved: !isDraft } });
      setLines((prev) => prev.filter((x) => x.id !== l.id));
      if (!isDraft) await load();
    });

  const saveOpening = () =>
    run(async () => {
      const d = await api<{ reimbursement: Reimbursement }>(`/${id}`, {
        method: 'PATCH',
        body: { openingBalance: Number(openingInput.replace(/\s/g, '').replace(',', '.').replace('−', '-')) },
      });
      setRm(d.reimbursement);
      setOpeningInput('');
      setShowOpening(false);
    });

  const finish = () =>
    run(async () => {
      const d = await api<{ reimbursement: Reimbursement }>(`/${id}/save`, { method: 'POST', body: {} });
      setRm(d.reimbursement);
      setConfirm(null);
      clearRowDrafts();
      await load();
    });

  const cancelDraft = () =>
    run(async () => {
      await api(`/${id}`, { method: 'DELETE', body: {} });
      clearRowDrafts();
      onBack();
    });

  const download = () => {
    const url = `${window.location.origin}/api/reimbursements/${id}/export.xlsx?initData=${encodeURIComponent(telegramInitData)}`;
    const fileName = `Возмещение ${rm?.number ?? id}.xlsx`;
    const tg = (window as any).Telegram?.WebApp;
    if (typeof tg?.downloadFile === 'function') return tg.downloadFile({ url, file_name: fileName });
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  if (loadError) {
    return (
      <div className="max-w-2xl mx-auto space-y-3">
        <button onClick={onBack} className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white text-sm font-bold flex items-center gap-1">
          <ChevronLeft className="w-4 h-4" /> К истории
        </button>
        <p className="rounded-xl bg-rose-50 border border-rose-200 text-rose-900 px-4 py-3 text-sm font-bold">{loadError}</p>
      </div>
    );
  }
  if (!rm) return <p className="text-center text-sm text-slate-400 py-10">Загружаем…</p>;

  const sortedExpenses = [...expenses].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  const input =
    'w-full px-3 min-h-[46px] text-base border border-slate-300 rounded-xl bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500';
  const label = 'block text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-1';
  const rowInput = 'w-full min-w-0 px-2.5 min-h-[42px] text-sm border border-slate-300 rounded-xl bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500';
  // Пустых строк всегда столько, чтобы вместе с внесёнными было не меньше 5; «+ ещё 5 строк» добавляет следующие.
  const lastFilled = rowDrafts.reduce((acc, r, i) => (r && (r.title?.trim() || r.amount?.trim()) ? i : acc), -1);
  const blankCount = Math.max(1, Math.max(Math.max(1, 5 - sortedExpenses.length) + extraBlocks * 5 - removedBlanks, lastFilled + 1));
  const removeBlank = (i: number) => {
    setRowDrafts((prev) => prev.filter((_, j) => j !== i));
    setRemovedBlanks((n) => n + 1);
  };

  // «Сохранить возмещение»: сначала добавляем все заполненные строки, а если какая-то заполнена не до конца, говорим, чего не хватает.
  const startSave = async () => {
    setSaveMsg('');
    const problems: string[] = [];
    let added = 0;
    for (let i = 0; i < rowDrafts.length; i++) {
      const r = rowDrafts[i];
      if (!r || (!r.title.trim() && !r.amount.trim())) continue;
      const cat = r.category === NO_CAT ? '' : r.category || lastCat;
      const amountN = rowAmount(r);
      const miss: string[] = [];
      if (r.title.trim().length < 2) miss.push('на что потратил');
      if (!amountN) miss.push('сумму');
      const what = r.title.trim() ? `«${r.title.trim()}»` : `с суммой ${r.amount.trim()}`;
      if (miss.length) {
        problems.push(`в строке ${what} не указали ${miss.join(', ')}`);
        continue;
      }
      lastErr.current = '';
      const ok = await addExpense({ title: r.title.trim(), amount: amountN, date: r.date || almatyToday(), category: cat });
      if (!ok) {
        setSaveMsg(`Не удалось добавить строку ${what}: ${lastErr.current || 'ошибка связи, попробуйте ещё раз'}`);
        return;
      }
      added++;
      setRow(i, { date: r.date, category: '', title: '', amount: '' });
    }
    if (problems.length) {
      setSaveMsg(`Не могу сохранить: ${problems.join('; ')}. Заполните строку или очистите её корзинкой.`);
      return;
    }
    if (lines.length + added === 0) {
      setSaveMsg('Не могу сохранить: в возмещении нет ни одной строки расхода или пополнения.');
      return;
    }
    setConfirm('save');
  };
  return (
    <div className="max-w-5xl mx-auto space-y-3 pb-24">
      <div className="flex items-center justify-between gap-2">
        <button onClick={onBack} className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white text-sm font-bold flex items-center gap-1">
          <ChevronLeft className="w-4 h-4" /> К истории
        </button>
        <div className="text-right min-w-0">
          <h3 className="text-sm font-black text-slate-900">
            Возмещение №{rm.number}{' '}
            {isDraft ? <span className="text-[10px] font-black uppercase px-1.5 py-0.5 rounded bg-amber-300 text-amber-950 align-middle">черновик</span> : '· сохранено'}
          </h3>
          <p className="text-[11px] text-slate-500">{isoLong(dateOf(rm.savedAt || rm.createdAt))}</p>
        </div>
      </div>

      {!isDraft && !editing && (
        <button
          id="btn-edit-saved"
          onClick={() => setEditing(true)}
          className="w-full min-h-[46px] rounded-xl border-2 border-amber-400 bg-amber-50 text-amber-950 text-sm font-black uppercase tracking-wider flex items-center justify-center gap-2 hover:bg-amber-100"
        >
          <Pencil className="w-4 h-4" /> Редактировать возмещение
        </button>
      )}
      {!isDraft && editing && (
        <div id="reimb-edit-banner" className="rounded-xl bg-amber-100 border border-amber-300 text-amber-950 px-4 py-3 space-y-2">
          <p className="text-xs font-bold">
            Режим правки. Меняйте категорию, название, сумму или дату прямо в строке, можно удалять и добавлять строки. Если меняется сумма, остаток этого и следующих возмещений пересчитается сам. Каждая правка попадает в журнал.
          </p>
          <button
            id="btn-finish-editing"
            onClick={async () => {
              setEditing(false);
              await load();
            }}
            className="w-full min-h-[44px] rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-black uppercase tracking-wider"
          >
            Готово
          </button>
        </div>
      )}
      {isDraft && (
        <p id="reimb-draft-banner" className="rounded-xl bg-amber-100 border border-amber-300 text-amber-950 px-4 py-2 text-xs font-bold">
          Черновик: всё, что вы вносите, запоминается. Возмещение считается готовым, только когда вы нажмёте «Сохранить возмещение» внизу.
        </p>
      )}

      {msg && <p className="rounded-xl bg-rose-50 border border-rose-200 text-rose-900 px-4 py-2.5 text-sm font-bold">{msg}</p>}

      {/* Сверху коротко: остаток с прошлого и сколько получено ещё */}
      <div className="bg-white rounded-2xl border border-slate-200 p-3">
        <div className="grid grid-cols-2 divide-x divide-slate-100">
          <div className="pr-3 min-w-0" id="reimb-opening">
            <span className="text-[10px] font-black uppercase tracking-wider text-slate-400">Остаток с прошлого</span>
            <p className={`text-xl font-black tabular-nums mt-0.5 ${rm.openingBalance < 0 ? 'text-rose-600' : 'text-slate-900'}`}>{money(rm.openingBalance)}</p>
            {prevNo ? (
              <p className="text-[11px] text-slate-400 mt-0.5">из возмещения №{prevNo}</p>
            ) : isDraft && isFirst ? (
              <button onClick={() => setShowOpening((v) => !v)} className="mt-1 text-[11px] font-bold text-indigo-700 underline underline-offset-2">
                {showOpening ? 'скрыть' : 'указать остаток'}
              </button>
            ) : (
              <p className="text-[11px] text-slate-400 mt-0.5">первое возмещение</p>
            )}
          </div>
          <div className="pl-3 min-w-0" id="reimb-topups">
            <span className="text-[10px] font-black uppercase tracking-wider text-slate-400">Получено ещё</span>
            <p className="text-xl font-black tabular-nums mt-0.5 text-emerald-700">{totals.topups ? `+${money(totals.topups)}` : money(0)}</p>
            {canEdit && (
              <button id="btn-add-topup" onClick={() => setShowTopup((v) => !v)} className="mt-1 text-[11px] font-bold text-emerald-700 underline underline-offset-2">
                {showTopup ? 'скрыть' : '+ мне дали подотчёт'}
              </button>
            )}
          </div>
        </div>

        {isDraft && isFirst && showOpening && (
          <div className="flex gap-2 mt-3 pt-3 border-t border-slate-100">
            <input
              value={openingInput}
              onChange={(e) => setOpeningInput(e.target.value)}
              inputMode="text"
              placeholder="остаток, например −148415"
              className={input}
              aria-label="Остаток с прошлого"
            />
            <button onClick={saveOpening} disabled={busy || !openingInput.trim()} className="shrink-0 px-4 rounded-xl bg-slate-800 text-white text-xs font-bold disabled:opacity-40">
              Задать
            </button>
          </div>
        )}

        {topups.length > 0 && (
          <div className="mt-3 pt-2 border-t border-slate-100 space-y-1">
            {topups.map((l) => (
              <div key={l.id} className="flex items-center justify-between gap-2 text-xs text-slate-600">
                <span className="min-w-0 truncate">
                  {shortDate(l.date)}
                  {l.title && l.title !== 'Пополнение' ? ` · ${l.title}` : ' · пополнение'}
                </span>
                <span className="flex items-center gap-1 shrink-0 font-bold tabular-nums text-emerald-700">
                  +{money(l.amount)}
                  {canEdit && (
                    <button onClick={() => removeLine(l)} disabled={busy} aria-label="Удалить пополнение" className="w-7 h-7 rounded-lg text-slate-300 hover:text-rose-600 flex items-center justify-center">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </span>
              </div>
            ))}
          </div>
        )}

        {canEdit && showTopup && (
          <div className="mt-3 pt-3 border-t border-slate-100 grid grid-cols-[1fr_1fr] gap-2">
            <input value={topAmount} onChange={(e) => setTopAmount(e.target.value)} inputMode="numeric" placeholder="сумма, ₸" className={input} id="input-topup-amount" aria-label="Сумма пополнения" />
            <input type="date" value={topDate} max={almatyToday()} onChange={(e) => setTopDate(e.target.value)} className={input} aria-label="Дата пополнения" />
            <input value={topNote} onChange={(e) => setTopNote(e.target.value)} placeholder="комментарий (необязательно)" className={`${input} col-span-2`} aria-label="Комментарий" />
            <button id="btn-save-topup" onClick={addTopup} disabled={busy} className="col-span-2 min-h-[46px] rounded-xl bg-emerald-600 text-white text-sm font-bold disabled:opacity-50">
              Добавить пополнение
            </button>
          </div>
        )}
      </div>

      {/* Расходы: как в таблице бухгалтера. Категория, кто, на что, сумма; строка цветом категории.
          Новая строка внизу добавляется сама, когда заполнена; у готовой строки справа корзинка. */}
      <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden" id="reimb-expenses">
        <div className="px-4 py-2.5 border-b border-slate-100 flex items-center gap-2 text-slate-600">
          <Wallet className="w-4 h-4" />
          <h3 className="text-xs font-black uppercase tracking-wider">Расходы</h3>
          {canEdit && <span className="ml-auto text-[10px] text-slate-400 hidden md:inline">строка добавится сама, когда заполните её</span>}
          {canEdit && (
            <button
              id="btn-edit-categories"
              onClick={() => setShowCats((v) => !v)}
              className={`md:ml-3 ml-auto shrink-0 flex items-center gap-1 text-[11px] font-bold px-2 py-1.5 rounded-lg border ${showCats ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-slate-600 border-slate-200'}`}
            >
              <Settings className="w-3.5 h-3.5" /> Категории
            </button>
          )}
        </div>

        {canEdit && showCats && (
          <div id="reimb-cats-panel" className="px-3 py-3 bg-slate-50 border-b border-slate-100 space-y-2">
            {cats.map((c) => (
              <div key={c.name} className="rounded-xl border border-slate-200 bg-white p-2.5 flex items-center gap-2">
                <span className={`w-3.5 h-3.5 rounded-full shrink-0 ${COLOR_DOT[c.color] || COLOR_DOT.gray}`} />
                <span className="font-bold text-sm text-slate-900 flex-1 min-w-0 truncate">{c.name}</span>
                <select
                  value={c.color}
                  onChange={(e) => saveCats(cats.map((x) => (x.name === c.name ? { ...x, color: e.target.value } : x)))}
                  aria-label={`Цвет категории ${c.name}`}
                  className="text-xs border border-slate-200 rounded-lg px-1.5 py-1 bg-white"
                >
                  {Object.keys(COLOR_NAME).map((k) => (
                    <option key={k} value={k}>{COLOR_NAME[k]}</option>
                  ))}
                </select>
                <button
                  onClick={() => window.confirm(`Убрать категорию «${c.name}» из списка? Прошлые расходы останутся как есть.`) && saveCats(cats.filter((x) => x.name !== c.name))}
                  disabled={cats.length <= 1}
                  aria-label={`Убрать категорию ${c.name}`}
                  className="w-8 h-8 rounded-lg text-slate-300 hover:text-rose-600 disabled:opacity-30 flex items-center justify-center"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
            <div className="flex gap-2">
              <input value={newCat} onChange={(e) => setNewCat(e.target.value)} placeholder="новая категория" className={rowInput} />
              <button
                onClick={() => {
                  const v = newCat.trim();
                  if (v.length < 2 || cats.some((x) => x.name.toLowerCase() === v.toLowerCase())) return;
                  const used = new Set(cats.map((x) => x.color));
                  const color = Object.keys(COLOR_NAME).find((k) => !used.has(k)) || 'gray';
                  saveCats([...cats, { name: v, color, subs: [] }]);
                  setNewCat('');
                }}
                className="shrink-0 px-4 rounded-xl bg-slate-800 text-white text-xs font-bold"
              >
                Добавить
              </button>
            </div>
          </div>
        )}

        <div id="reimb-expense-list" className="flex flex-col">
          <div className="hidden md:grid md:grid-cols-[128px_minmax(0,1.2fr)_minmax(0,2.4fr)_112px_40px] gap-x-2 px-3 py-2 bg-slate-50 text-[9px] font-black uppercase tracking-wider text-slate-400 border-b border-slate-100">
            <span>Число</span>
            <span>Категория</span>
            <span>На что потратил</span>
            <span className="text-right">Сумма</span>
            <span />
          </div>

          {sortedExpenses.length === 0 && !canEdit && <p className="px-4 py-5 text-center text-sm text-slate-400">Расходов нет.</p>}
          {sortedExpenses.map((l) => {
            if (editing) return <EditableRow key={l.id} line={l} cats={cats} busy={busy} onPatch={patchLine} onDelete={removeLine} />;
            const bg = COLOR_BG[cats.find((c) => c.name === l.category)?.color || 'gray'] || COLOR_BG.gray;
            const del = canEdit ? (
              <button onClick={() => removeLine(l)} disabled={busy} aria-label={`Удалить строку: ${l.title}`} className="w-8 h-8 justify-self-end rounded-lg text-slate-500 hover:text-rose-600 hover:bg-white/70 flex items-center justify-center">
                <Trash2 className="w-4 h-4" />
              </button>
            ) : null;
            return (
              <div key={l.id} data-expense-row className={`${bg} border-b border-white/70 text-xs`}>
                {/* компьютер: всё в одну строку, как в таблице */}
                <div className="hidden md:grid md:grid-cols-[128px_minmax(0,1.2fr)_minmax(0,2.4fr)_112px_40px] gap-x-2 px-3 py-2 items-center">
                  <span className="text-slate-600 tabular-nums">{fullDate(l.date)}</span>
                  <span className="font-bold text-slate-900 break-words">{l.category || '—'}</span>
                  <span className="text-slate-800 break-words">{l.title}</span>
                  <span className="text-right font-black tabular-nums text-slate-900">{l.amount.toLocaleString('ru-RU')}</span>
                  {del || <span />}
                </div>
                {/* телефон: две строки */}
                <div className="md:hidden px-3 py-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <span className="min-w-0 text-[11px] text-slate-600">
                      {shortDate(l.date)} · <b className="text-slate-900">{l.category || 'без категории'}</b>
                    </span>
                    <span className="shrink-0 font-black tabular-nums text-slate-900 text-sm">{money(l.amount)}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2 mt-0.5">
                    <span className="min-w-0 text-slate-800 break-words">
                      {l.title}
                    </span>
                    {del}
                  </div>
                </div>
              </div>
            );
          })}

          {canEdit &&
            Array.from({ length: blankCount }, (_, i) => (
              <BlankRow key={i} index={i} value={getRow(i)} onChange={(v) => setRow(i, v)} cats={cats} defaultCat={lastCat} busy={busy} onSave={addExpense} onRemove={() => removeBlank(i)} canRemove={blankCount > 1} />
            ))}
          {canEdit && (
            <button
              id="btn-more-rows"
              onClick={() => setExtraBlocks((n) => n + 1)}
              className="hidden md:block mx-3 my-2 min-h-[40px] rounded-xl border border-dashed border-emerald-400 text-emerald-700 text-xs font-bold hover:bg-emerald-50"
            >
              + ещё 5 строк
            </button>
          )}
        </div>
        <div className="px-4 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-between" id="reimb-expenses-total">
          <span className="text-xs font-black uppercase tracking-wider text-slate-500">Итого расходов</span>
          <span className="text-base font-black tabular-nums text-slate-900">{money(totals.expenses)}</span>
        </div>
      </div>

      {/* Остаток сразу подсчитывается */}
      <div className={`rounded-2xl border p-4 ${totals.balance < 0 ? 'bg-rose-50 border-rose-200' : 'bg-emerald-50 border-emerald-200'}`} id="reimb-balance">
        {pendingCount > 0 && <p className="text-[11px] font-bold text-amber-800 mb-1">В остаток уже входят строки, которые вы вносите ({pendingCount}): {money(pending)}</p>}
        <p className="text-xs text-slate-600 tabular-nums">
          {money(rm.openingBalance)} {totals.topups ? `+ ${money(totals.topups)}` : ''} − {money(totals.expenses)}
        </p>
        <div className="flex items-baseline justify-between gap-2 mt-1">
          <span className="text-xs font-black uppercase tracking-wider text-slate-500">{isDraft ? 'Остаток сейчас' : 'Остаток'}</span>
          <span className={`text-3xl font-black tabular-nums ${totals.balance < 0 ? 'text-rose-600' : 'text-emerald-700'}`}>{money(totals.balance)}</span>
        </div>
        <p className="text-[11px] text-slate-600 mt-1.5">
          {totals.balance < 0 ? 'Перерасход. ' : ''}
          {isDraft ? 'Станет «остатком с прошлого» в следующем возмещении.' : 'Передан в следующее возмещение.'}
        </p>
      </div>

      {isDraft ? (
        <div className="space-y-2">
          {confirm === 'save' ? (
            <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 space-y-2.5" id="reimb-confirm-save">
              <p className="text-sm font-bold text-amber-950">Сохранить возмещение №{rm.number}?</p>
              <p className="text-xs text-amber-900">
                После сохранения править его нельзя. Остаток {money(totals.balance)} станет «остатком с прошлого» в следующем возмещении.
              </p>
              <div className="flex gap-2">
                <button id="btn-confirm-save" onClick={finish} disabled={busy} className="flex-1 min-h-[48px] rounded-xl bg-indigo-600 text-white text-sm font-bold disabled:opacity-50">
                  Да, сохранить
                </button>
                <button onClick={() => setConfirm(null)} className="min-h-[48px] px-4 rounded-xl border border-slate-300 bg-white text-sm font-bold">
                  Нет
                </button>
              </div>
            </div>
          ) : confirm === 'cancel' ? (
            <div className="rounded-2xl border border-rose-300 bg-rose-50 p-4 space-y-2.5">
              <p className="text-sm font-bold text-rose-950">Отменить черновик целиком?</p>
              <p className="text-xs text-rose-900">Все внесённые расходы и пополнения этого черновика будут удалены.</p>
              <div className="flex gap-2">
                <button onClick={cancelDraft} disabled={busy} className="flex-1 min-h-[48px] rounded-xl bg-rose-600 text-white text-sm font-bold disabled:opacity-50">
                  Да, отменить
                </button>
                <button onClick={() => setConfirm(null)} className="min-h-[48px] px-4 rounded-xl border border-slate-300 bg-white text-sm font-bold">
                  Нет
                </button>
              </div>
            </div>
          ) : (
            <>
              {saveMsg && <p id="reimb-save-msg" className="rounded-xl bg-rose-50 border border-rose-200 text-rose-900 px-4 py-2.5 text-sm font-bold">{saveMsg}</p>}
              <button id="btn-save-reimbursement" onClick={startSave} disabled={busy} className="w-full min-h-[52px] rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-sm font-black uppercase tracking-wider flex items-center justify-center gap-2">
                <CheckCircle2 className="w-5 h-5" /> Сохранить возмещение
              </button>
              <button onClick={() => setConfirm('cancel')} className="w-full min-h-[44px] rounded-xl border border-slate-300 bg-white text-slate-600 text-xs font-bold uppercase tracking-wider">
                Отменить черновик
              </button>
            </>
          )}
        </div>
      ) : (
        <button id="btn-export-reimbursement" onClick={download} className="w-full min-h-[52px] rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-black uppercase tracking-wider flex items-center justify-center gap-2">
          <FileSpreadsheet className="w-5 h-5" /> Скачать Excel
        </button>
      )}

      <button onClick={() => setShowLog((v) => !v)} className="w-full min-h-[44px] rounded-xl border border-slate-200 bg-white text-slate-500 text-xs font-bold uppercase tracking-wider">
        {showLog ? 'Скрыть журнал изменений' : `Журнал изменений (${log.length})`}
      </button>
      {showLog && (
        <div className="bg-white rounded-2xl border border-slate-200 divide-y divide-slate-100">
          {log.length === 0 ? (
            <p className="px-4 py-4 text-sm text-slate-400">Записей пока нет.</p>
          ) : (
            log.map((l) => (
              <div key={l.id} className="px-4 py-2.5 text-xs">
                <p className="font-bold text-slate-800">{l.details || l.action}</p>
                <p className="text-slate-500 mt-0.5">
                  <b className="text-slate-700">{l.actor || '—'}</b> · {new Date(l.createdAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Almaty' })}
                </p>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
};
