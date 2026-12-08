import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus, ChevronLeft, ChevronRight, Trash2, FileSpreadsheet, Loader2, Wallet, History, CheckCircle2, Settings, X } from 'lucide-react';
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
const WHO_KEY = 'mc-bekary-reimb-who';
const CAT_KEY = 'mc-bekary-reimb-cat';
const SUB_KEY = 'mc-bekary-reimb-sub';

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
  const [openId, setOpenId] = useState<number | null>(null);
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
        className="w-full min-h-[64px] rounded-2xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white shadow-sm flex items-center justify-center gap-3 transition-all"
      >
        {isCreating ? <Loader2 className="w-5 h-5 animate-spin" /> : <Plus className="w-6 h-6" />}
        <span className="text-left">
          <span className="block text-sm font-black uppercase tracking-wider">
            {draft ? `Продолжить возмещение №${draft.number}` : 'Добавить новое возмещение'}
          </span>
          <span className="block text-[11px] opacity-85">
            {draft ? 'Черновик ещё не сохранён' : 'Остаток с прошлого подставится сам'}
          </span>
        </span>
      </button>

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
                className="w-full text-left px-4 py-3 flex items-center gap-3 hover:bg-slate-50 active:bg-slate-100"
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

  const [who, setWho] = useState(() => {
    try {
      return window.localStorage.getItem(WHO_KEY) || '';
    } catch {
      return '';
    }
  });
  const [category, setCategory] = useState(() => readLs(CAT_KEY));
  const [subcategory, setSubcategory] = useState(() => readLs(SUB_KEY));
  const [cats, setCats] = useState<Cat[]>([]);
  const [showCats, setShowCats] = useState(false);
  const [newCat, setNewCat] = useState('');
  const [newSub, setNewSub] = useState<Record<string, string>>({});
  const [title, setTitle] = useState('');
  const titleRef = useRef<HTMLInputElement>(null);
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(almatyToday());
  const [topAmount, setTopAmount] = useState('');
  const [topNote, setTopNote] = useState('');
  const [topDate, setTopDate] = useState(almatyToday());

  const names = useMemo(() => {
    const set = new Set<string>();
    staff.filter((s) => s.role === 'employee').forEach((s) => set.add(s.name));
    lines.forEach((l) => l.who && set.add(l.who));
    return [...set];
  }, [staff, lines]);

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
  const totals = useMemo(() => computeReimbursementTotals(rm?.openingBalance || 0, lines), [rm?.openingBalance, lines]);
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

  const addLine = (kind: 'expense' | 'topup') =>
    run(async () => {
      const body =
        kind === 'expense'
          ? { kind, who, title, amount: Number(amount.replace(/\s/g, '').replace(',', '.')), date, category, subcategory }
          : { kind, title: topNote, amount: Number(topAmount.replace(/\s/g, '').replace(',', '.')), date: topDate };
      const d = await api<{ line: ReimbursementLine; warning?: string }>(`/${id}/lines`, { method: 'POST', body });
      setLines((prev) => [...prev, d.line]);
      if (d.warning === 'no_category_columns') setMsg('Расход добавлен, но категория не сохранилась: в базе ещё нет колонок для категорий (нужно выполнить SQL).');
      if (kind === 'expense') {
        writeLs(WHO_KEY, who.trim());
        writeLs(CAT_KEY, category);
        writeLs(SUB_KEY, subcategory);
        setTitle('');
        setAmount('');
        // Расходов за раз 5–15: на компьютере курсор сразу возвращается в «на что потратил».
        if (window.matchMedia?.('(pointer: fine)').matches) setTimeout(() => titleRef.current?.focus(), 0);
      } else {
        setTopAmount('');
        setTopNote('');
        setShowTopup(false);
      }
    });

  const removeLine = (l: ReimbursementLine) =>
    run(async () => {
      await api(`/${id}/lines/${l.id}`, { method: 'DELETE', body: {} });
      setLines((prev) => prev.filter((x) => x.id !== l.id));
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
      await load();
    });

  const cancelDraft = () =>
    run(async () => {
      await api(`/${id}`, { method: 'DELETE', body: {} });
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
  const onEnter = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !busy) {
      e.preventDefault();
      addLine('expense');
    }
  };

  return (
    <div className="max-w-5xl mx-auto space-y-3 pb-24">
      <div className="flex items-center justify-between gap-2">
        <button onClick={onBack} className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white text-sm font-bold flex items-center gap-1">
          <ChevronLeft className="w-4 h-4" /> К истории
        </button>
        <div className="text-right min-w-0">
          <h3 className="text-sm font-black text-slate-900">
            Возмещение №{rm.number} {isDraft ? '· черновик' : '· сохранено'}
          </h3>
          <p className="text-[11px] text-slate-500">{isoLong(dateOf(rm.savedAt || rm.createdAt))}</p>
        </div>
      </div>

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
            {isDraft && (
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
                  {isDraft && (
                    <button onClick={() => removeLine(l)} disabled={busy} aria-label="Удалить пополнение" className="w-7 h-7 rounded-lg text-slate-300 hover:text-rose-600 flex items-center justify-center">
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </span>
              </div>
            ))}
          </div>
        )}

        {isDraft && showTopup && (
          <div className="mt-3 pt-3 border-t border-slate-100 grid grid-cols-[1fr_1fr] gap-2">
            <input value={topAmount} onChange={(e) => setTopAmount(e.target.value)} inputMode="numeric" placeholder="сумма, ₸" className={input} id="input-topup-amount" aria-label="Сумма пополнения" />
            <input type="date" value={topDate} max={almatyToday()} onChange={(e) => setTopDate(e.target.value)} className={input} aria-label="Дата пополнения" />
            <input value={topNote} onChange={(e) => setTopNote(e.target.value)} placeholder="комментарий (необязательно)" className={`${input} col-span-2`} aria-label="Комментарий" />
            <button id="btn-save-topup" onClick={() => addLine('topup')} disabled={busy} className="col-span-2 min-h-[46px] rounded-xl bg-emerald-600 text-white text-sm font-bold disabled:opacity-50">
              Добавить пополнение
            </button>
          </div>
        )}
      </div>

      {/* Расходы: как в таблице бухгалтера. Категория, подкатегория, кто, на что, сумма; строка цветом категории */}
      <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden" id="reimb-expenses">
        <div className="px-4 py-2.5 border-b border-slate-100 flex items-center gap-2 text-slate-600">
          <Wallet className="w-4 h-4" />
          <h3 className="text-xs font-black uppercase tracking-wider">Расходы</h3>
          {isDraft && <span className="ml-auto text-[10px] text-slate-400 hidden md:inline">заполните строку и нажмите Enter</span>}
          {isDraft && (
            <button
              id="btn-edit-categories"
              onClick={() => setShowCats((v) => !v)}
              className={`md:ml-3 ml-auto shrink-0 flex items-center gap-1 text-[11px] font-bold px-2 py-1.5 rounded-lg border ${showCats ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-slate-600 border-slate-200'}`}
            >
              <Settings className="w-3.5 h-3.5" /> Категории
            </button>
          )}
        </div>

        {isDraft && showCats && (
          <div id="reimb-cats-panel" className="px-3 py-3 bg-slate-50 border-b border-slate-100 space-y-2.5">
            {cats.map((c) => (
              <div key={c.name} className="rounded-xl border border-slate-200 bg-white p-2.5">
                <div className="flex items-center gap-2">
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
                <div className="flex flex-wrap gap-1.5 mt-2">
                  {c.subs.map((sub) => (
                    <span key={sub} className="inline-flex items-center gap-1 text-[11px] font-semibold bg-slate-100 text-slate-700 rounded-full pl-2.5 pr-1 py-1">
                      {sub}
                      <button onClick={() => saveCats(cats.map((x) => (x.name === c.name ? { ...x, subs: x.subs.filter((y) => y !== sub) } : x)))} aria-label={`Убрать ${sub}`} className="w-4 h-4 rounded-full hover:bg-slate-200 flex items-center justify-center">
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  ))}
                  <input
                    value={newSub[c.name] || ''}
                    onChange={(e) => setNewSub((m) => ({ ...m, [c.name]: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      const v = (newSub[c.name] || '').trim();
                      if (v.length < 2 || c.subs.some((x) => x.toLowerCase() === v.toLowerCase())) return;
                      saveCats(cats.map((x) => (x.name === c.name ? { ...x, subs: [...x.subs, v] } : x)));
                      setNewSub((m) => ({ ...m, [c.name]: '' }));
                    }}
                    placeholder="+ подкатегория, Enter"
                    className="text-[11px] min-w-[140px] flex-1 border border-dashed border-slate-300 rounded-full px-2.5 py-1 bg-white focus:outline-none focus:border-indigo-400"
                  />
                </div>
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
          <div className="hidden md:grid md:grid-cols-[128px_minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,0.8fr)_minmax(0,1.6fr)_112px_40px] gap-x-2 px-3 py-2 bg-slate-50 text-[9px] font-black uppercase tracking-wider text-slate-400 border-b border-slate-100">
            <span>Число</span>
            <span>Категория</span>
            <span>Подкатегория</span>
            <span>Кто</span>
            <span>На что потратил</span>
            <span className="text-right">Сумма</span>
            <span />
          </div>

          {isDraft && (
            <div id="reimb-add-row" className="order-first md:order-none grid grid-cols-2 md:grid-cols-[128px_minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,0.8fr)_minmax(0,1.6fr)_112px_40px] gap-2 px-3 py-2.5 bg-indigo-50/50 border-b border-indigo-100">
              <input type="date" value={date} max={almatyToday()} onChange={(e) => setDate(e.target.value)} onKeyDown={onEnter} aria-label="Число" className={rowInput} />
              <select
                id="input-category"
                value={category}
                onChange={(e) => {
                  setCategory(e.target.value);
                  setSubcategory('');
                }}
                aria-label="Категория"
                className={rowInput}
              >
                <option value="">категория</option>
                {cats.map((c) => (
                  <option key={c.name} value={c.name}>{c.name}</option>
                ))}
                {category && !cats.some((c) => c.name === category) && <option value={category}>{category}</option>}
              </select>
              <select id="input-subcategory" value={subcategory} onChange={(e) => setSubcategory(e.target.value)} aria-label="Подкатегория" className={rowInput} disabled={!category}>
                <option value="">подкатегория</option>
                {(cats.find((c) => c.name === category)?.subs || []).map((x) => (
                  <option key={x} value={x}>{x}</option>
                ))}
                {subcategory && !(cats.find((c) => c.name === category)?.subs || []).includes(subcategory) && <option value={subcategory}>{subcategory}</option>}
              </select>
              <input id="input-who" value={who} onChange={(e) => setWho(e.target.value)} onKeyDown={onEnter} list="reimb-names" placeholder="кто" aria-label="Кто потратил" className={rowInput} autoComplete="off" />
              <datalist id="reimb-names">
                {names.map((n) => (
                  <option key={n} value={n} />
                ))}
              </datalist>
              <input id="input-title" ref={titleRef} value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={onEnter} placeholder="на что потратил" aria-label="На что потратил" className={`${rowInput} col-span-2 md:col-span-1`} autoComplete="off" />
              <input id="input-amount" value={amount} onChange={(e) => setAmount(e.target.value)} onKeyDown={onEnter} inputMode="numeric" placeholder="сумма, ₸" aria-label="Сумма" className={`${rowInput} md:text-right`} />
              <button id="btn-add-expense" onClick={() => addLine('expense')} disabled={busy} aria-label="Добавить расход" className="min-h-[42px] rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-sm font-bold flex items-center justify-center gap-1.5">
                {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                <span className="md:hidden">Добавить</span>
              </button>
            </div>
          )}

          {sortedExpenses.length === 0 ? (
            <p className="px-4 py-5 text-center text-sm text-slate-400">Расходов пока нет.</p>
          ) : (
            <div>
              {sortedExpenses.map((l) => {
                const bg = COLOR_BG[cats.find((c) => c.name === l.category)?.color || 'gray'] || COLOR_BG.gray;
                const del = isDraft ? (
                  <button onClick={() => removeLine(l)} disabled={busy} aria-label={`Удалить расход: ${l.title}`} className="w-7 h-7 justify-self-end rounded-lg text-slate-400 hover:text-rose-600 flex items-center justify-center">
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                ) : null;
                return (
                  <div key={l.id} data-expense-row className={`${bg} border-b border-white/70 text-xs`}>
                    {/* компьютер: всё в одну строку, как в таблице */}
                    <div className="hidden md:grid md:grid-cols-[128px_minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,0.8fr)_minmax(0,1.6fr)_112px_40px] gap-x-2 px-3 py-2 items-center">
                      <span className="text-slate-600 tabular-nums">{fullDate(l.date)}</span>
                      <span className="font-bold text-slate-900 break-words">{l.category || '—'}</span>
                      <span className="text-slate-800 break-words">{l.subcategory || ''}</span>
                      <span className="font-semibold text-slate-900 break-words">{l.who}</span>
                      <span className="text-slate-800 break-words">{l.title}</span>
                      <span className="text-right font-black tabular-nums text-slate-900">{l.amount.toLocaleString('ru-RU')}</span>
                      {del || <span />}
                    </div>
                    {/* телефон: две строки */}
                    <div className="md:hidden px-3 py-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <span className="min-w-0 text-[11px] text-slate-600">
                          {shortDate(l.date)} · <b className="text-slate-900">{l.category || 'без категории'}</b>
                          {l.subcategory ? ` › ${l.subcategory}` : ''}
                        </span>
                        <span className="shrink-0 font-black tabular-nums text-slate-900 text-sm">{money(l.amount)}</span>
                      </div>
                      <div className="flex items-center justify-between gap-2 mt-0.5">
                        <span className="min-w-0 text-slate-800 break-words">
                          <b>{l.who}</b> — {l.title}
                        </span>
                        {del}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <div className="px-4 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-between" id="reimb-expenses-total">
          <span className="text-xs font-black uppercase tracking-wider text-slate-500">Итого расходов</span>
          <span className="text-base font-black tabular-nums text-slate-900">{money(totals.expenses)}</span>
        </div>
      </div>

      {/* Остаток сразу подсчитывается */}
      <div className={`rounded-2xl border p-4 ${totals.balance < 0 ? 'bg-rose-50 border-rose-200' : 'bg-emerald-50 border-emerald-200'}`} id="reimb-balance">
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
              <button id="btn-save-reimbursement" onClick={() => setConfirm('save')} disabled={busy || lines.length === 0} className="w-full min-h-[52px] rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white text-sm font-black uppercase tracking-wider flex items-center justify-center gap-2">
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
                <p className="text-slate-400 mt-0.5">
                  {l.actor} · {new Date(l.createdAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Almaty' })}
                </p>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
};
