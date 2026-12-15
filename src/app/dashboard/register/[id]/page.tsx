'use client';

import { productTitle, genericLine, brandOf } from '@/lib/product-name';
import { useCallback, useEffect, useMemo, useRef, useState, use } from 'react';
import Link from 'next/link';
import { ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, Download, Plus, Printer, PencilLine, Trash2, Repeat, X, BellRing, StickyNote, Archive } from 'lucide-react';
import { api } from '@/lib/api';
import { can } from '@/lib/roles';
import { canWrite } from '@/lib/stripe';
import { Modal } from '@/components/modal';
import { useStaff, useCan } from '@/components/dashboard/staff-context';
import { EntryForm, type EntryType } from '@/components/dashboard/entry-form';
import { StockCheckButton } from '@/components/dashboard/stock-check';
import { QuarantinePanel } from '@/components/dashboard/quarantine';
import { RepeatSupplies, type SupplyLine } from '@/components/dashboard/repeat-supplies';
import { SignatureImage } from '@/components/dashboard/witness-signature';
import { ReminderForm } from '@/components/dashboard/reminder-form';

const LINES_PER_PAGE = 16;

interface Raw {
  id: string; seq: number; entry_type: EntryType; transaction_date: string; recorded_at: string; quantity: string;
  supplier_name: string | null; supplier_address: string | null; recipient_name: string | null; recipient_address: string | null;
  prescriber_name: string | null; prescriber_address: string | null; authority_to_possess: string | null; prescription_ref: string | null;
  witness_name: string | null; witness_role: string | null; corrects_entry_id: string | null; correction_reason: string | null;
  witness_signature?: string | null; witness_id_number?: string | null;
  recorded_by_staff_id: string; source: string; notes: string | null;
}
interface Ledger extends Raw { running_balance: string; correction_count: number }
interface Person { id: string; full_name: string; psi_number: string | null }
/** A completed stock check, shown as its own line in the book. */
interface Check { id: string; counted: string | number; register_balance: string | number; notes: string | null; checked_by_staff_id: string | null; checked_by_name: string; checked_at: string; count_started_at?: string | null }

/** One printed line of the book. */
interface Line {
  key: string;
  raw: Raw;
  struck: boolean;
  balance: string | null;
  footnote: number | null;
  correctable: boolean;
  check?: Check;
}

const fmtDate = (d: string) => new Date(d + (d.length === 10 ? 'T00:00:00' : '')).toLocaleDateString('en-IE', { day: '2-digit', month: '2-digit', year: '2-digit' });
/** Local calendar day (yyyy-mm-dd) of a date or timestamp. */
const dayOf = (d: string) => {
  if (d.length === 10) return d;
  const t = new Date(d);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
};
const todayISO = () => dayOf(new Date().toISOString());
const lineDay = (l: Line) => dayOf(l.check ? l.check.checked_at : l.raw.transaction_date);
type PrintSel = { kind: 'all' } | { kind: 'page' } | { kind: 'range'; from: string; to: string };
const fmtQty = (q: string | number) => Number(q).toLocaleString('en-IE', { maximumFractionDigits: 3 });

function partyCell(r: Raw) {
  if (r.entry_type === 'receipt') return { name: r.supplier_name, address: r.supplier_address };
  if (r.entry_type === 'destruction') return { name: 'DESTROYED', address: `Witness: ${r.witness_name} (${r.witness_role}${r.witness_id_number ? `, Garda no. ${r.witness_id_number}` : ''})` };
  if (r.entry_type === 'adjustment_in' || r.entry_type === 'adjustment_out') return { name: 'STOCK ADJUSTMENT', address: `After stock check: ${r.entry_type === 'adjustment_in' ? 'added to' : 'removed from'} balance` };
  if (r.entry_type === 'patient_return') return { name: `Patient return: ${r.recipient_name}`, address: 'Not pharmacy stock' };
  if (r.entry_type === 'patient_return_destruction') return { name: 'PATIENT RETURN DESTROYED', address: `Witness: ${r.witness_name} (${r.witness_role})` };
  return { name: r.recipient_name, address: r.recipient_address };
}

/** A late entry's notes are "Late entry: <reason>" then any other notes after " · ". */
function splitLate(notes: string | null | undefined): { reason: string | null; rest: string | null } {
  if (!notes?.startsWith('Late entry: ')) return { reason: null, rest: notes ?? null };
  const body = notes.slice('Late entry: '.length);
  const i = body.indexOf(' · ');
  return i < 0 ? { reason: body, rest: null } : { reason: body.slice(0, i), rest: body.slice(i + 3) };
}

function authorityCell(r: Raw) {
  const { rest } = splitLate(r.notes); // the late-entry reason goes in a footnote instead
  if (r.entry_type === 'receipt' || r.entry_type.startsWith('adjustment')) return rest ?? '';
  return [r.authority_to_possess || (r.prescriber_name ? `Rx: ${r.prescriber_name}` : ''), r.prescription_ref].filter(Boolean).join(' · ');
}

export default function RegisterBook(props: { params: Promise<{ id: string }> }) {
  const params = use(props.params);
  const { staff, pharmacy, refresh } = useStaff();
  const canDo = useCan();
  const [data, setData] = useState<{ register: any; ledger: Ledger[]; entries: Raw[]; staff: Person[]; checks?: Check[] } | null>(null);
  const [opened, setOpened] = useState(false);
  const [page, setPage] = useState(0);
  const [adding, setAdding] = useState(false);
  const [addType, setAddType] = useState<EntryType | undefined>(undefined);
  useEffect(() => {
    const n = new URLSearchParams(window.location.search).get('new') as EntryType | null;
    if (n && ['receipt', 'supply', 'destruction', 'patient_return'].includes(n)) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- browser-only state (storage, URL, fetched data) read after hydration
      setAddType(n);
      setAdding(true);
      window.history.replaceState(null, '', window.location.pathname);
    }
  }, []);
  const [correcting, setCorrecting] = useState<Raw | null>(null);
  // Excel-style selection of supply lines → "Repeat for today" (typical repeat prescriptions).
  const [selected, setSelected] = useState<string[]>([]);
  const [anchor, setAnchor] = useState<string | null>(null);
  // Phones and tablets: press and hold a supply line to start selecting, then tap to add more.
  // (A plain tap does nothing until then, so scrolling the book never selects lines by accident.)
  const [touch, setTouch] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- browser-only state (storage, URL, fetched data) read after hydration
    setTouch(window.matchMedia('(pointer: coarse)').matches);
  }, []);
  const [selecting, setSelecting] = useState(false); // the Select button: taps select lines
  const press = useRef<{ timer?: ReturnType<typeof setTimeout>; x: number; y: number; fired: boolean }>({ x: 0, y: 0, fired: false });
  const [repeating, setRepeating] = useState(false);
  const [reminding, setReminding] = useState(false);
  // Printing: the whole book (also what Ctrl+P gives), this page, or a date range, chosen from a small menu
  const [printSel, setPrintSel] = useState<PrintSel>({ kind: 'all' });
  const [printMenu, setPrintMenu] = useState(false);
  const [printAsk, setPrintAsk] = useState(0);
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  useEffect(() => {
    if (!printAsk) return;
    const t = setTimeout(() => window.print(), 60); // after the print view has re-rendered
    return () => clearTimeout(t);
  }, [printAsk]);
  useEffect(() => {
    const reset = () => setPrintSel({ kind: 'all' });
    window.addEventListener('afterprint', reset);
    return () => window.removeEventListener('afterprint', reset);
  }, []);
  const printNow = (sel: PrintSel) => { setPrintSel(sel); setPrintMenu(false); setPrintAsk((n) => n + 1); };

  const load = useCallback(async () => {
    const d = await api(`/api/registers/${params.id}`);
    setData(d);
    return d;
  }, [params.id]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- browser-only state (storage, URL, fetched data) read after hydration
    load().then(() => setTimeout(() => setOpened(true), 700));
  }, [load]);

  // Build book lines: an original that was corrected is shown struck through (still
  // legible) followed by its correction(s); footnotes explain who/when/why (FR11, NFR5).
  const { lines, footnotes, balance } = useMemo(() => {
    if (!data) return { lines: [] as Line[], footnotes: [] as { n: number; text: string }[], balance: 0 };
    const ledgerById = new Map(data.ledger.map((l) => [l.id, l]));
    const correctionsFor = new Map<string, Raw[]>();
    for (const e of data.entries) if (e.entry_type === 'correction' && e.corrects_entry_id) {
      const arr = correctionsFor.get(e.corrects_entry_id) ?? [];
      arr.push(e);
      correctionsFor.set(e.corrects_entry_id, arr);
    }
    const people = new Map(data.staff.map((p) => [p.id, p]));
    const out: Line[] = [];
    const notes: { n: number; text: string }[] = [];
    const stamp = (iso: string) => new Date(iso).toLocaleString('en-IE', { dateStyle: 'short', timeStyle: 'short' });
    // Late entry (dated more than a day before it was written): a footnote saying when, who and why.
    const lateFootnote = (e: Raw) => {
      const { reason } = splitLate(e.notes);
      if (!reason) return null;
      const who = people.get(e.recorded_by_staff_id);
      const n = notes.length + 1;
      notes.push({ n, text: `Line ${e.seq}: late entry. Transaction dated ${fmtDate(e.transaction_date)}, entered ${stamp(e.recorded_at)} by ${who?.full_name ?? 'unknown'}${who?.psi_number ? ` (PSI ${who.psi_number})` : ''}. Reason: ${reason}` });
      return n;
    };
    // Completed stock checks go in the book at the point they were counted, after the entries made before them
    const pending = [...(data.checks ?? [])].sort((a, b) => a.checked_at.localeCompare(b.checked_at));
    const flushChecks = (before: string | null) => {
      while (pending.length && (before === null || pending[0].checked_at < before)) {
        const c = pending.shift()!;
        out.push({ key: `check-${c.id}`, raw: { id: c.id, seq: 0, entry_type: 'stock_check' as EntryType, transaction_date: c.checked_at, recorded_at: c.checked_at, quantity: '0', recorded_by_staff_id: c.checked_by_staff_id ?? '' } as Raw, struck: false, balance: null, footnote: null, correctable: false, check: c });
      }
    };
    for (const e of data.entries) {
      if (e.entry_type === 'correction') continue;
      flushChecks(e.recorded_at);
      const led = ledgerById.get(e.id);
      const corrs = correctionsFor.get(e.id) ?? [];
      const late = lateFootnote(e);
      if (!corrs.length) {
        out.push({ key: e.id, raw: e, struck: false, balance: led?.running_balance ?? null, footnote: late, correctable: true });
        continue;
      }
      out.push({ key: e.id, raw: e, struck: true, balance: null, footnote: late, correctable: false });
      corrs.forEach((c, i) => {
        const last = i === corrs.length - 1;
        const n = notes.length + 1;
        const who = people.get(c.recorded_by_staff_id);
        const prev = i === 0 ? e : corrs[i - 1];
        notes.push({
          n,
          text: `Line ${e.seq} corrected ${stamp(c.recorded_at)} by ${who?.full_name ?? 'unknown'}${who?.psi_number ? ` (PSI ${who.psi_number})` : ''}. Amount ${fmtQty(prev.quantity)} → ${fmtQty(c.quantity)}. Reason: ${c.correction_reason}`,
        });
        // A correction row carries the corrected values plus the original's type.
        out.push({ key: c.id, raw: { ...c, entry_type: e.entry_type }, struck: !last, balance: last ? led?.running_balance ?? null : null, footnote: n, correctable: false });
      });
      // Allow a further correction of the original via its latest version.
      out[out.length - 1].correctable = true;
      out[out.length - 1].raw = { ...out[out.length - 1].raw, id: e.id, seq: e.seq };
    }
    flushChecks(null);
    const bal = data.ledger.length ? Number(data.ledger[data.ledger.length - 1].running_balance) : 0;
    return { lines: out, footnotes: notes, balance: bal };
  }, [data]);

  const pages = Math.max(1, Math.ceil(lines.length / LINES_PER_PAGE));
  // eslint-disable-next-line react-hooks/set-state-in-effect -- browser-only state (storage, URL, fetched data) read after hydration
  useEffect(() => setPage(pages - 1), [pages]); // open at the current page, like the paper book
  const pageLines = lines.slice(page * LINES_PER_PAGE, (page + 1) * LINES_PER_PAGE);
  const pageNotes = footnotes.filter((f) => pageLines.some((l) => l.footnote === f.n));
  const people = new Map((data?.staff ?? []).map((p) => [p.id, p]));
  const firstDay = lines.length ? lineDay(lines[0]) : todayISO();
  // What goes on paper: the chosen lines, the balance brought forward into them, and their footnotes
  const printIdx = lines.map((l, i) => ({ l, i })).filter(({ l, i }) =>
    printSel.kind === 'all' ? true
      : printSel.kind === 'page' ? i >= page * LINES_PER_PAGE && i < (page + 1) * LINES_PER_PAGE
        : lineDay(l) >= printSel.from && lineDay(l) <= printSel.to);
  const printLines = printIdx.map((x) => x.l);
  const startAt = printIdx.length ? printIdx[0].i : printSel.kind === 'range' ? lines.findIndex((l) => lineDay(l) > printSel.to) : lines.length;
  const broughtForward = printSel.kind === 'all' ? null
    : [...lines.slice(0, startAt < 0 ? lines.length : startAt)].reverse().find((l) => l.balance !== null)?.balance ?? '0';
  const printNotes = footnotes.filter((f) => printLines.some((l) => l.footnote === f.n));
  const printBalance = [...printLines].reverse().find((l) => l.balance !== null)?.balance ?? broughtForward ?? String(balance);

  if (!data) return <p className="text-muted-foreground">Opening register…</p>;
  const p = data.register.product;
  const mayRecord = staff && can.record(staff.role) && canWrite(pharmacy?.subscription_status);
  // Technicians (if allowed in Settings) draft lines for a pharmacist to sign
  const mayDraft = !!staff && !can.record(staff.role) && canDo('draftEntries') && canWrite(pharmacy?.subscription_status);
  const mayCheck = !!staff && canDo('stockCheck') && canWrite(pharmacy?.subscription_status);
  const selectable = (l: Line) => !!mayRecord && !l.struck && l.raw.entry_type === 'supply';
  const pickable = lines.filter(selectable);
  const choose = (l: Line, e: React.MouseEvent) => {
    if (!selectable(l) || (e.target as HTMLElement).closest('button,a,input')) return;
    if (touch) {
      if (press.current.fired) { press.current.fired = false; return; } // the tap that ended a long press
      if (!selected.length && !selecting) return; // not selecting yet: Select, or press and hold, starts it
    }
    if (e.shiftKey && anchor) {
      const keys = pickable.map((x) => x.key);
      const [a, b] = [keys.indexOf(anchor), keys.indexOf(l.key)].sort((x, y) => x - y);
      if (a >= 0 && b >= 0) { setSelected((cur) => [...new Set([...cur, ...keys.slice(a, b + 1)])]); return; }
    }
    setSelected((cur) => (cur.includes(l.key) ? cur.filter((k) => k !== l.key) : [...cur, l.key]));
    setAnchor(l.key);
  };
  const startPress = (l: Line, e: React.TouchEvent) => {
    if (!selectable(l) || (e.target as HTMLElement).closest('button,a,input')) return;
    const t = e.touches[0];
    clearTimeout(press.current.timer);
    press.current = { x: t.clientX, y: t.clientY, fired: false, timer: setTimeout(() => {
      press.current.fired = true;
      if ('vibrate' in navigator) navigator.vibrate?.(25);
      setSelected((cur) => (cur.includes(l.key) ? cur : [...cur, l.key]));
      setAnchor(l.key);
    }, 450) };
  };
  const movePress = (e: React.TouchEvent) => {
    const t = e.touches[0];
    if (Math.abs(t.clientX - press.current.x) > 10 || Math.abs(t.clientY - press.current.y) > 10) clearTimeout(press.current.timer);
  };
  const endPress = () => {
    clearTimeout(press.current.timer);
    // Some phones send a tap after a long press and some don't: swallow it only if it comes straight away.
    if (press.current.fired) setTimeout(() => { press.current.fired = false; }, 400);
  };
  const chosenLines: SupplyLine[] = lines.filter((l) => selected.includes(l.key)).map((l) => ({ ...(l.raw as any), id: l.raw.corrects_entry_id ?? l.raw.id }));

  return (
    <div>
      <div className="no-print mb-4 flex flex-wrap items-center justify-between gap-3">
        <Link href="/dashboard" className="btn-ghost -ml-3"><ArrowLeft className="h-4 w-4" /> All registers</Link>
        <div className="flex flex-wrap gap-2">
          <a href={`/api/registers/${params.id}/export`} className="btn-secondary"><Download className="h-4 w-4" /> <span className="hidden sm:inline">Export</span> CSV</a>
          <div className="relative">
            <button onClick={() => { setPrintMenu((o) => !o); setRange((r) => r ?? { from: firstDay, to: todayISO() }); }} className="btn-secondary" aria-expanded={printMenu} aria-haspopup="dialog">
              <Printer className="h-4 w-4" /> Print <ChevronDown className="h-3.5 w-3.5 opacity-60" />
            </button>
            {printMenu && (
              <>
                <button className="fixed inset-0 z-30 cursor-default" aria-label="Close print menu" onClick={() => setPrintMenu(false)} />
                <div role="dialog" aria-label="Print" className="absolute right-0 z-40 mt-2 w-72 rounded-xl border border-border bg-card p-2 text-sm shadow-xl"
                  onKeyDown={(e) => { if (e.key === 'Escape') setPrintMenu(false); }}>
                  <button onClick={() => printNow({ kind: 'all' })} className="w-full rounded-lg px-3 py-2 text-left hover:bg-muted">
                    <span className="font-semibold">Whole register</span><span className="block text-xs text-muted-foreground">Every line, {lines.length} in all</span>
                  </button>
                  {pages > 1 && (
                    <button onClick={() => printNow({ kind: 'page' })} className="w-full rounded-lg px-3 py-2 text-left hover:bg-muted">
                      <span className="font-semibold">This page</span><span className="block text-xs text-muted-foreground">Page {page + 1} of {pages}</span>
                    </button>
                  )}
                  <form className="mt-1 border-t border-border px-3 pb-1 pt-3" onSubmit={(e) => { e.preventDefault(); if (range && range.from <= range.to) printNow({ kind: 'range', ...range }); }}>
                    <p className="font-semibold">Date range</p>
                    <div className="mt-2 grid grid-cols-2 gap-2">
                      <label className="text-xs text-muted-foreground">From<input type="date" className="input mt-1 w-full" value={range?.from ?? ''} max={range?.to} required onChange={(e) => setRange((r) => ({ from: e.target.value, to: r?.to ?? todayISO() }))} /></label>
                      <label className="text-xs text-muted-foreground">To<input type="date" className="input mt-1 w-full" value={range?.to ?? ''} min={range?.from} required onChange={(e) => setRange((r) => ({ from: r?.from ?? firstDay, to: e.target.value }))} /></label>
                    </div>
                    <button type="submit" className="btn-primary mt-3 w-full justify-center" disabled={!range || range.from > range.to}><Printer className="h-4 w-4" /> Print range</button>
                  </form>
                </div>
              </>
            )}
          </div>
          {data.entries.length === 0 && staff && canDo('openRegister') && (
            <button onClick={async () => {
              if (!confirm('Remove this unused CD book? It has no entries.')) return;
              try { await api(`/api/registers/${params.id}`, { method: 'DELETE' }); window.location.href = '/dashboard'; }
              catch (e: any) { alert(e?.message ?? 'Could not remove it'); }
            }} className="btn-ghost text-destructive"><Trash2 className="h-4 w-4" /> Remove book</button>
          )}
          {data.entries.length === 1 && data.entries[0].entry_type === 'receipt' && !data.register?.closed_at && mayRecord && staff && can.manageStaff(staff.role) && (
            <button onClick={async () => {
              const reason = prompt('Close this book as opened in error?\n\nIts only line (the balance brought forward) is corrected to 0, struck through but still visible, signed by you; then the book is closed and leaves the shelf. It stays in the audit trail and exports.\n\nReason:', 'Book opened in error: duplicate of another register');
              if (!reason || reason.trim().length < 5) return;
              try {
                const first = data.entries[0];
                await api('/api/entries', { method: 'POST', json: { register_id: params.id, entry_type: 'correction', corrects_entry_id: first.id, correction_reason: reason.trim(), quantity: 0, transaction_date: first.transaction_date } });
                await api(`/api/registers/${params.id}/close`, { method: 'POST', json: { reason: reason.trim() } });
                window.location.href = '/dashboard';
              } catch (e: any) { alert(e?.message ?? 'Could not close it'); }
            }} className="btn-ghost text-destructive"><Archive className="h-4 w-4" /> Close book opened in error</button>
          )}
          {data.entries.length > 0 && Number(balance) === 0 && !data.register?.closed_at && staff && can.manageStaff(staff.role) && (
            <button onClick={async () => {
              const reason = prompt('Close this book? It stays readable, printable and in exports for inspection, but takes no new entries.\n\nReason (e.g. "Opened in error: duplicate of the Methadone Rowex book" or "Product no longer stocked"):');
              if (!reason || reason.trim().length < 5) return;
              try { await api(`/api/registers/${params.id}/close`, { method: 'POST', json: { reason: reason.trim() } }); window.location.href = '/dashboard'; }
              catch (e: any) { alert(e?.message ?? 'Could not close it'); }
            }} className="btn-ghost"><Archive className="h-4 w-4" /> Close book</button>
          )}
          {touch && mayRecord && pickable.length > 0 && (
            <button onClick={() => { if (selecting || selected.length) { setSelecting(false); setSelected([]); } else setSelecting(true); }}
              className={`btn-secondary ${selecting || selected.length ? 'ring-2 ring-brand' : ''}`} aria-pressed={selecting || selected.length > 0}>
              {selecting || selected.length ? <><X className="h-4 w-4" /> Cancel</> : <><Repeat className="h-4 w-4" /> Select</>}
            </button>
          )}
          <StockCheckButton registerId={params.id} unit={p.unit} balance={Number(balance)} canRecord={mayCheck} canAmend={!!mayRecord} onChanged={load} />
          <Link href={`/dashboard/notes?register_id=${params.id}`} className="btn-secondary"><StickyNote className="h-4 w-4" /> Notes</Link>
          <QuarantinePanel registerId={params.id} unit={p.unit} balance={Number(balance)} canRecord={!!mayRecord} onChanged={load} />
          {(mayRecord || mayDraft) && <button onClick={() => setAdding(true)} className="btn-primary"><Plus className="h-4 w-4" /> {mayRecord ? 'New entry' : 'Draft entry'}</button>}
        </div>
      </div>

      {touch && mayRecord && pickable.length > 0 && selected.length === 0 && (
        <p className="no-print mb-2 text-xs text-muted-foreground">{selecting ? <>Tap the supply lines to repeat, then <b className="text-foreground">Repeat for today</b>.</> : <>Repeat a supply: tap <b className="text-foreground">Select</b> (or press and hold a line), tap the lines, then <b className="text-foreground">Repeat for today</b>.</>}</p>
      )}
      <div className="book-stage print:hidden">
        <div className={`book ${opened ? 'open' : ''}`}>
          {/* Cover: the PharmacyCDReg.ie register book */}
          <div className="book-cover no-print !bottom-auto aspect-[1600/1127] overflow-hidden bg-[#eceef0]" aria-hidden={opened}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/previews/register-cover.webp" alt="" className="h-full w-full object-cover" />
          </div>

          {/* Pages */}
          <div className="book-pages">
            <article key={page} className="print-page page-turn overflow-hidden rounded-lg bg-[rgb(var(--paper))] shadow-[0_20px_40px_-20px_rgba(0,0,0,.35)] ring-1 ring-border">
              <div className="flex">
                <div className="hidden w-3 flex-shrink-0 bg-gradient-to-r from-slate-300/70 to-transparent dark:from-black/40 sm:block" aria-hidden />
                <div className="min-w-0 flex-1 p-4 sm:p-6">
                  <header className="mb-4 grid gap-1 text-[rgb(var(--ink))]">
                    <p className="text-sm font-bold uppercase sm:text-base">Class of drug (drug name): <span className="font-semibold normal-case underline decoration-dotted underline-offset-4">{p.class_name}</span></p>
                    <p className="text-sm font-bold uppercase sm:text-base">Product: <span className="text-lg font-extrabold normal-case underline decoration-dotted underline-offset-4 sm:text-xl">{productTitle(p)}</span>{genericLine(p) && <span className="ml-2 text-xs font-medium normal-case text-muted-foreground">({genericLine(p)})</span>}</p>
                    <p className="text-xs text-muted-foreground">Schedule {p.schedule}{p.schedule_paragraph ? ` (${p.schedule_paragraph})` : ''}{p.parent ? ` · stereoisomer of ${p.parent.drug_name}, recorded in its part of the register` : ''} · counted in {p.unit} · current balance <b className="text-[rgb(var(--ink))]">{fmtQty(balance)} {p.unit}</b></p>
                  </header>

                  <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
                    <table className="register-table min-w-[860px]">
                      <thead>
                        <tr>
                          <th rowSpan={2} className="w-[78px]">Date<small>on which supply received or transaction effected</small></th>
                          <th rowSpan={2}>Name and address of person from whom obtained <small>(e.g. wholesaler)</small> or to whom supplied <small>(e.g. patient)</small></th>
                          <th rowSpan={2} className="w-[190px]">Authority of person supplied to be in possession<small>(prescription / requisition reference, prescriber&apos;s name, reference number)</small></th>
                          <th colSpan={2}>Amount</th>
                          <th rowSpan={2} className="w-[86px]">Stock balance</th>
                          <th rowSpan={2} className="w-[130px]">Pharmacist<small>(registration number)</small></th>
                          {mayRecord && <th rowSpan={2} className="no-print w-[40px]"><span className="sr-only">Correct</span></th>}
                        </tr>
                        <tr><th className="w-[70px]">Obtained</th><th className="w-[70px]">Supplied</th></tr>
                      </thead>
                      <tbody>
                        {pageLines.map((l) => {
                          if (l.check) return <CheckRow key={l.key} c={l.check} unit={p.unit} who={l.check.checked_by_staff_id ? people.get(l.check.checked_by_staff_id) : undefined} withAction={!!mayRecord} />;
                          const r = l.raw;
                          return (
                            <tr key={l.key} onClick={(e) => choose(l, e)} aria-selected={selected.includes(l.key) || undefined}
                              onTouchStart={(e) => startPress(l, e)} onTouchMove={movePress} onTouchEnd={endPress} onTouchCancel={endPress}
                              onContextMenu={(e) => { if (touch && selectable(l)) e.preventDefault(); }}
                              title={selectable(l) && !touch ? 'Click to select · Shift-click for a range · then “Repeat for today”' : undefined}
                              className={`${selectable(l) ? 'cursor-pointer select-none [-webkit-touch-callout:none]' : ''} ${selected.includes(l.key) ? 'bg-brand/15 outline outline-2 -outline-offset-2 outline-brand' : r.entry_type.includes('patient_return') ? 'bg-sky-50/60 dark:bg-sky-950/30' : r.entry_type === 'destruction' ? 'bg-amber-50/60 dark:bg-amber-950/20' : r.entry_type.startsWith('adjustment') ? 'bg-violet-50/70 dark:bg-violet-950/30' : selectable(l) ? 'hover:bg-brand/5' : ''}`}>
                              <LineCells l={l} people={people} />
                              {mayRecord && (
                                <td className="no-print text-center">
                                  {l.correctable && (
                                    <button onClick={() => setCorrecting({ ...r, id: r.corrects_entry_id ?? r.id })} className="rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground" title={`Correct line ${r.seq}`} aria-label={`Correct line ${r.seq}`}>
                                      <PencilLine className="h-4 w-4" />
                                    </button>
                                  )}
                                </td>
                              )}
                            </tr>
                          );
                        })}
                        {/* Ruled empty lines so the page looks like the book */}
                        {Array.from({ length: Math.max(0, LINES_PER_PAGE - pageLines.length) }).map((_, i) => (
                          <tr key={`empty-${i}`} aria-hidden={!(mayRecord || mayDraft)}
                            onClick={mayRecord || mayDraft ? () => { setAddType(undefined); setAdding(true); } : undefined}
                            className={mayRecord || mayDraft ? 'group cursor-pointer hover:bg-brand/5' : undefined}
                            title={mayRecord ? 'Add the next entry' : undefined}>
                            <td />
                            <td>{mayRecord && <span className={`no-print text-sm font-semibold text-primary ${i === 0 ? 'opacity-70' : 'opacity-0'} group-hover:opacity-100`}>+ {i === 0 ? 'Add the next entry here' : 'Add entry'}</span>}</td>
                            <td /><td /><td /><td /><td />{mayRecord && <td className="no-print" />}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className="mt-4 grid gap-3 text-[rgb(var(--ink))] sm:grid-cols-[1fr_auto]">
                    <div>
                      <p className="text-xs font-bold uppercase">Footnotes:</p>
                      <div className="mt-1 min-h-[44px] rounded border border-[rgb(var(--rule)/.7)] p-2 text-xs leading-relaxed">
                        {pageNotes.length ? pageNotes.map((f) => <p key={f.n}><b className="text-red-600">{f.n}</b> {f.text}</p>) : <span className="text-muted-foreground">-</span>}
                      </div>
                    </div>
                  </div>

                  <footer className="mt-4 flex items-center justify-between text-xs text-muted-foreground">
                    <span>Continued from page <b className="inline-block min-w-[28px] rounded border border-[rgb(var(--rule))] px-1 text-center text-[rgb(var(--ink))]">{page > 0 ? page : '-'}</b></span>
                    <span className="font-bold tracking-widest text-[rgb(var(--ink))]">PAGE {page + 1}</span>
                    <span>Continued on page <b className="inline-block min-w-[28px] rounded border border-[rgb(var(--rule))] px-1 text-center text-[rgb(var(--ink))]">{page < pages - 1 ? page + 2 : '-'}</b></span>
                  </footer>
                </div>
              </div>
            </article>

            <div className="no-print mt-4 flex items-center justify-center gap-3">
              <button className="btn-secondary" disabled={page === 0} onClick={() => setPage((x) => x - 1)} aria-label="Previous page"><ChevronLeft className="h-5 w-5" /></button>
              <span className="text-sm tabular-nums text-muted-foreground">Page {page + 1} of {pages}</span>
              <button className="btn-secondary" disabled={page >= pages - 1} onClick={() => setPage((x) => x + 1)} aria-label="Next page"><ChevronRight className="h-5 w-5" /></button>
            </div>
          </div>
        </div>
      </div>

      {/* Print view: one table, the drug's title and the column headings repeated at the top of every
          printed page (thead repeats), smaller type so more lines fit. Not shown on screen. */}
      <section className="print-register hidden print:block" aria-hidden>
        <table className="register-table">
          <thead>
            <tr>
              <th colSpan={7} className="print-title">
                <div className="flex items-baseline justify-between gap-4">
                  <span><b>CLASS OF DRUG:</b> {p.class_name} &nbsp;·&nbsp; <b>PRODUCT:</b> <span className="print-product">{productTitle(p)}</span>{genericLine(p) && <> ({genericLine(p)})</>}</span>
                  <span className="whitespace-nowrap">{pharmacy?.name}</span>
                </div>
                <div className="flex items-baseline justify-between gap-4 font-normal">
                  <span>Schedule {p.schedule}{p.schedule_paragraph ? ` (${p.schedule_paragraph})` : ''} · counted in {p.unit}{p.parent ? ` · stereoisomer of ${p.parent.drug_name}` : ''}</span>
                  <span className="whitespace-nowrap">
                    {printSel.kind === 'range' ? <>Entries {fmtDate(printSel.from)} to {fmtDate(printSel.to)} · balance at {fmtDate(printSel.to)}: <b>{fmtQty(printBalance)} {p.unit}</b></>
                      : printSel.kind === 'page' ? <>Page {page + 1} of {pages} · balance: <b>{fmtQty(printBalance)} {p.unit}</b></>
                        : <>Whole register · current balance: <b>{fmtQty(balance)} {p.unit}</b></>}
                    {' '}· printed {fmtDate(todayISO())}
                  </span>
                </div>
              </th>
            </tr>
            <tr>
              <th rowSpan={2} className="w-[62px]">Date</th>
              <th rowSpan={2}>Name and address of person from whom obtained or to whom supplied</th>
              <th rowSpan={2} className="w-[170px]">Authority of person supplied<small>(prescription / requisition, prescriber)</small></th>
              <th colSpan={2}>Amount</th>
              <th rowSpan={2} className="w-[64px]">Stock balance</th>
              <th rowSpan={2} className="w-[120px]">Pharmacist<small>(PSI number)</small></th>
            </tr>
            <tr><th className="w-[56px]">Obtained</th><th className="w-[56px]">Supplied</th></tr>
          </thead>
          <tbody>
            {broughtForward !== null && (
              <tr><td /><td colSpan={4} className="italic">Balance brought forward</td><td className="text-right font-bold tabular-nums">{fmtQty(broughtForward)}</td><td /></tr>
            )}
            {printLines.map((l) => l.check
              ? <CheckRow key={l.key} c={l.check} unit={p.unit} who={l.check.checked_by_staff_id ? people.get(l.check.checked_by_staff_id) : undefined} withAction={false} />
              : <tr key={l.key}><LineCells l={l} people={people} /></tr>)}
            {!printLines.length && <tr><td colSpan={7} className="text-center italic">No entries in this date range.</td></tr>}
          </tbody>
        </table>
        {printNotes.length > 0 && (
          <div className="print-notes">
            <p><b>Footnotes</b></p>
            {printNotes.map((f) => <p key={f.n}><b>{f.n}</b> {f.text}</p>)}
          </div>
        )}
      </section>

      {/* Mobile floating add button */}
      {mayRecord && (
        <button onClick={() => setAdding(true)} className="no-print fixed bottom-24 right-4 z-20 flex h-14 w-14 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-xl lg:hidden" aria-label="New entry">
          <Plus className="h-7 w-7" />
        </button>
      )}

      {selected.length > 0 && !repeating && (
        <div className="no-print fixed inset-x-0 bottom-24 z-30 flex justify-center px-4 lg:bottom-6">
          <div className="flex items-center gap-2 rounded-full bg-foreground px-3 py-2 text-sm text-background shadow-2xl">
            <span className="px-2 font-semibold">{selected.length} selected</span>
            <button onClick={() => setRepeating(true)} className="flex items-center gap-1.5 rounded-full bg-brand px-3 py-1.5 font-semibold text-white"><Repeat className="h-4 w-4" /> Repeat for today</button>
            <button onClick={() => setReminding(true)} className="flex items-center gap-1.5 rounded-full bg-background/15 px-3 py-1.5 font-semibold hover:bg-background/25"><BellRing className="h-4 w-4" /> <span className="hidden sm:inline">Set up</span> reminder</button>
            <button onClick={() => { setSelected([]); setSelecting(false); }} className="rounded-full p-1.5 hover:bg-background/20" aria-label="Clear selection"><X className="h-4 w-4" /></button>
          </div>
        </div>
      )}
      <Modal open={repeating} onClose={() => setRepeating(false)} title={`Repeat ${selected.length > 1 ? `${selected.length} supplies` : 'supply'}: ${brandOf(p) ?? p.drug_name} ${p.strength}`} wide>
        {repeating && <RepeatSupplies registerId={params.id} unit={p.unit} balance={Number(balance)} lines={chosenLines}
          onCancel={() => setRepeating(false)} onDone={async () => { setRepeating(false); setSelected([]); setSelecting(false); await load(); }} />}
      </Modal>
      <Modal open={reminding} onClose={() => setReminding(false)} title="Dispensing reminder" wide>
        {reminding && <ReminderForm initial={{ lines: chosenLines.map((l) => ({ register_id: params.id, quantity: Number(l.quantity), recipient_name: l.recipient_name ?? '', recipient_address: l.recipient_address ?? '', prescriber_name: l.prescriber_name, prescriber_address: l.prescriber_address, authority_to_possess: l.authority_to_possess, patient_id: l.patient_id ?? null })) }}
          onCancel={() => setReminding(false)} onSaved={() => { setReminding(false); setSelected([]); setSelecting(false); refresh(); }} />}
      </Modal>
      <Modal open={adding} onClose={() => setAdding(false)} title={`New entry: ${brandOf(p) ?? p.drug_name} ${p.strength}`}>
        <EntryForm registerId={params.id} unit={p.unit} balance={balance} initial={addType ? { entry_type: addType } : undefined} onCancel={() => setAdding(false)} onSaved={async () => { setAdding(false); await load(); }} />
      </Modal>
      <Modal open={!!correcting} onClose={() => setCorrecting(null)} title="Correct a register entry">
        {correcting && (
          <EntryForm
            registerId={params.id}
            unit={p.unit}
            balance={balance}
            correcting={{ id: correcting.id, seq: correcting.seq, entry_type: correcting.entry_type }}
            initial={{ ...correcting, corrects_entry_id: undefined, correction_reason: undefined, quantity: correcting.quantity, notes: correcting.notes }}
            onCancel={() => setCorrecting(null)}
            onSaved={async () => { setCorrecting(null); await load(); }}
          />
        )}
      </Modal>
    </div>
  );
}

/** The seven written columns of a register line (shared by the book on screen and the printout). */
function LineCells({ l, people }: { l: Line; people: Map<string, Person> }) {
  const r = l.raw;
  const party = partyCell(r);
  const who = people.get(r.recorded_by_staff_id);
  const inQty = ['receipt', 'adjustment_in'].includes(r.entry_type) ? fmtQty(r.quantity) : '';
  const outQty = ['supply', 'destruction', 'patient_return_destruction', 'adjustment_out'].includes(r.entry_type) ? fmtQty(r.quantity) : '';
  const cls = l.struck ? 'struck' : '';
  return (
    <>
      <td className={`${cls} tabular-nums`}>{fmtDate(r.transaction_date)}</td>
      <td className={cls}>
        <span className="font-medium">{party.name}</span>
        {party.address && <span className="block text-xs opacity-75">{party.address}</span>}
        {r.witness_signature && !l.struck && <SignatureImage src={r.witness_signature} className="mt-1 block" />}
        {l.footnote && <sup className="ml-1 font-bold text-red-600">{l.footnote}</sup>}
        {r.source === 'scan' && !l.struck && <span className="badge ml-1 bg-brand/15 text-[10px] text-primary no-print">scanned</span>}
        {r.notes?.startsWith('Late entry') && <span className="badge ml-1 bg-amber-100 text-[10px] text-amber-900" title={splitLate(r.notes).reason ?? undefined}>late entry</span>}
      </td>
      <td className={`${cls} text-xs`}>{authorityCell(r)}</td>
      <td className={`${cls} text-right font-semibold tabular-nums`}>{inQty}</td>
      <td className={`${cls} text-right font-semibold tabular-nums`}>{outQty}</td>
      <td className="text-right font-bold tabular-nums">{l.balance !== null ? fmtQty(l.balance) : ''}</td>
      <td className={`${cls} text-xs`}>{who?.full_name}{who?.psi_number && <span className="block opacity-70">PSI {who.psi_number}</span>}</td>
    </>
  );
}

/** A completed stock check as a line of the book: balance confirmed correct, or what was found. */
function CheckRow({ c, unit, who, withAction }: { c: Check; unit: string; who?: Person; withAction: boolean }) {
  const diff = Number(c.counted) - Number(c.register_balance);
  const ok = diff === 0;
  const started = c.count_started_at ? `Stock count started ${fmtDate(c.count_started_at)}` : 'Stock check';
  return (
    <tr className={ok ? 'bg-emerald-50/80 dark:bg-emerald-950/30' : 'bg-red-50/80 dark:bg-red-950/30'} data-stock-check={ok ? 'correct' : 'difference'}>
      <td className="tabular-nums">{fmtDate(c.checked_at)}</td>
      <td>
        <span className="font-medium">STOCK CHECK</span>
        <span className={`block text-xs font-semibold ${ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-700 dark:text-red-400'}`}>
          {ok ? `✓ Balance confirmed correct: ${fmtQty(c.counted)} ${unit} counted` : `Counted ${fmtQty(c.counted)} ${unit}, register ${fmtQty(c.register_balance)}: difference ${diff > 0 ? '+' : ''}${fmtQty(diff)}`}
        </span>
      </td>
      <td className="text-xs">{started}{c.notes && <span className="block opacity-80">Note: {c.notes}</span>}</td>
      <td /><td />
      <td className="text-right font-bold tabular-nums">{fmtQty(c.register_balance)}{ok && <span className="ml-0.5 text-emerald-600" aria-hidden>✓</span>}</td>
      <td className="text-xs">{who?.full_name ?? c.checked_by_name}{who?.psi_number && <span className="block opacity-70">PSI {who.psi_number}</span>}</td>
      {withAction && <td className="no-print" />}
    </tr>
  );
}
