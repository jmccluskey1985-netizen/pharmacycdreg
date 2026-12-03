'use client';
import { productTitle, brandOf, genericLine } from '@/lib/product-name';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ChevronRight, ScanLine, Camera, CheckCircle2, FileText, ImagePlus, Loader2, Plus, RotateCcw, Sun, Maximize, Hand, Sparkles, X, AlertTriangle, Receipt, ClipboardList } from 'lucide-react';
import { api, ApiError } from '@/lib/api';
import { can } from '@/lib/roles';
import { useStaff, useCan } from '@/components/dashboard/staff-context';
import { EntryForm } from '@/components/dashboard/entry-form';
import { PatientChoice, type PatientPick } from '@/components/dashboard/patient-choice';
import { productFor, normBrand } from '@/data/cd-products';
import { shutter, preloadShutter, soundOn } from '@/lib/sounds';
import { RecordedDone, DoneTick, ting, type UpdatedBook } from '@/components/dashboard/recorded-done';
import { ScannerFolder } from '@/components/dashboard/scanner-folder';

type Page = { file: File; url: string };
type Stage = 'capture' | 'reading' | 'review';

const TIPS = [
  { icon: Maximize, text: 'Fill the frame with the whole page' },
  { icon: Sun, text: 'Good light, no glare or shadows' },
  { icon: Hand, text: 'Lay it flat and hold steady' },
];

/** Downscale big phone photos before upload, faster, and plenty for reading text. */
async function compress(blob: Blob, name: string): Promise<File> {
  if (blob.type === 'application/pdf') return new File([blob], name, { type: blob.type });
  const img = await createImageBitmap(blob).catch(() => null);
  if (!img) return new File([blob], name, { type: blob.type });
  const max = 2400;
  const scale = Math.min(1, max / Math.max(img.width, img.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
  const out: Blob = await new Promise((res) => canvas.toBlob((b) => res(b!), 'image/jpeg', 0.88));
  return new File([out], name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' });
}

export default function ScanPage() {
  const { staff } = useStaff();
  const canDo = useCan();
  // One Scan button for everything: by default the reader works out whether it's a prescription or an
  // invoice. ?type=invoice or ?type=prescription (or the switch) says it up front.
  const [docType, setDocType] = useState<'auto' | 'invoice' | 'prescription'>('auto');
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('type');
    // eslint-disable-next-line react-hooks/set-state-in-effect -- browser-only state (storage, URL, fetched data) read after hydration
    if (t === 'prescription' || t === 'invoice') setDocType(t);
  }, []);
  const [stage, setStage] = useState<Stage>('capture');
  const [pages, setPages] = useState<Page[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<any>(null);
  const [patientPick, setPatientPick] = useState<PatientPick>(null);
  // Books started from this scan (by product), so a second line of the same product goes into the
  // same new book instead of trying to start another; and the latest balance of every book used.
  const [started, setStarted] = useState<Record<string, { id: string; label: string; balance: number }>>({});
  const [balances, setBalances] = useState<Record<string, number>>({});
  const [updated, setUpdated] = useState<UpdatedBook[]>([]);

  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [camera, setCamera] = useState<'off' | 'starting' | 'on' | 'unavailable'>('off');
  const [flash, setFlash] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [status, setStatus] = useState<{ configured: boolean; can_set_up?: boolean } | null>(null);
  useEffect(() => { fetch('/api/scan/status').then((r) => r.json()).then((d) => d && typeof d.configured === 'boolean' && setStatus(d)).catch(() => {}); }, []);

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setCamera((c) => (c === 'unavailable' ? c : 'off'));
  }, []);

  const startCamera = useCallback(async () => {
    if (!navigator.mediaDevices?.getUserMedia) return setCamera('unavailable');
    setCamera('starting');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 2560 }, height: { ideal: 1920 } },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
      setCamera('on');
    } catch {
      setCamera('unavailable');
    }
  }, []);

  // Start the live viewfinder on phones/tablets; desktops get the upload panel.
  useEffect(() => {
    const touch = window.matchMedia('(pointer: coarse)').matches;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- browser-only state (storage, URL, fetched data) read after hydration
    if (touch && stage === 'capture') { startCamera(); if (soundOn('shutter')) preloadShutter(); }
    return stopCamera;
  }, [stage, startCamera, stopCamera]);

  async function snap() {
    const v = videoRef.current;
    if (!v || !v.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = v.videoWidth;
    canvas.height = v.videoHeight;
    canvas.getContext('2d')!.drawImage(v, 0, 0);
    setFlash(true);
    shutter();
    setTimeout(() => setFlash(false), 180);
    if ('vibrate' in navigator) navigator.vibrate?.(30);
    const blob: Blob = await new Promise((res) => canvas.toBlob((b) => res(b!), 'image/jpeg', 0.92));
    const file = await compress(blob, `page-${pages.length + 1}.jpg`);
    const next = [...pages, { file, url: URL.createObjectURL(file) }];
    setPages(next);
    // Read straight away (a prescription is one page). Only invoice mode collects pages first;
    // a several-page invoice scanned in auto mode adds its pages from the review screen.
    if (docType !== 'invoice') { read(next); return; }
    setToast(`Page ${next.length} captured: tap Read, or photograph the next page`);
    setTimeout(() => setToast(null), 3500);
  }

  async function addFiles(list: FileList | File[] | null) {
    if (!list) return;
    const added: Page[] = [];
    for (const f of Array.from(list).filter((f) => /^image\/|application\/pdf/.test(f.type)).slice(0, 10 - pages.length)) {
      const file = await compress(f, f.name);
      added.push({ file, url: f.type === 'application/pdf' ? '' : URL.createObjectURL(file) });
    }
    const next = [...pages, ...added];
    setPages(next);
    if (docType !== 'invoice' && added.length) read(next);
    else if (added.length) { setToast(`Page ${next.length} added: tap Read, or scan the next page`); setTimeout(() => setToast(null), 3500); }
  }

  // Desktop: drop a file on the page, or paste a copied image (Ctrl+V)
  const [dragging, setDragging] = useState(false);
  const addRef = useRef(addFiles);
  useEffect(() => { addRef.current = addFiles; });
  useEffect(() => {
    if (stage !== 'capture') return;
    const onPaste = (e: ClipboardEvent) => { const fs = Array.from(e.clipboardData?.files ?? []); if (fs.length) { e.preventDefault(); addRef.current(fs); } };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [stage]);

  async function read(list: Page[] = pages) {
    if (!list.length) return;
    stopCamera();
    setStage('reading');
    setError(null);
    try {
      const fd = new FormData();
      list.forEach((p) => fd.append('file', p.file));
      fd.append('hint', docType);
      const d = await api('/api/scan', { method: 'POST', body: fd });
      setResult({ ...d, done: {} as Record<number, boolean> });
      setPatientPick(d.patient_match?.pick_id ? { patient_id: d.patient_match.pick_id } : null);
      setStage('review');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not read the document');
      setStage('capture');
    }
  }

  // Several-page invoice: keep what's been photographed and add the next page, then read them together
  function addPage() {
    setResult(null);
    setPatientPick(null);
    setError(null);
    setDocType('invoice');
    setStage('capture');
  }

  function reset() {
    pages.forEach((p) => p.url && URL.revokeObjectURL(p.url));
    setPages([]);
    setResult(null);
    setPatientPick(null);
    setError(null);
    setStarted({});
    setBalances({});
    setUpdated([]);
    setStage('capture');
  }

  if (staff && !canDo('scan')) return <p>Your role can&apos;t scan documents here. The supervising pharmacist can change this in Settings → Roles &amp; permissions.</p>;

  /* ───────── Reading ───────── */
  if (stage === 'reading') {
    return (
      <div className="flex min-h-[60vh] flex-col items-center justify-center text-center">
        <div className="relative h-56 w-44 overflow-hidden rounded-lg bg-card shadow-xl ring-1 ring-border">
          {pages[0]?.url ? <img src={pages[0].url} alt="" className="h-full w-full object-cover opacity-80" /> : <FileText className="m-auto mt-20 h-12 w-12 text-muted-foreground" />}
          <div className="absolute inset-x-0 h-16 animate-[scanline_1.6s_ease-in-out_infinite] bg-gradient-to-b from-transparent via-brand/50 to-transparent" />
        </div>
        <p className="mt-6 flex items-center gap-2 text-lg font-semibold"><Sparkles className="h-5 w-5 text-brand" /> Reading {docType === 'invoice' ? 'invoice' : docType === 'prescription' ? 'prescription' : 'document'}…</p>
        <p className="mt-1 text-sm text-muted-foreground">Finding controlled drugs and working out quantities</p>
        <style>{`@keyframes scanline{0%{top:-20%}50%{top:85%}100%{top:-20%}}`}</style>
      </div>
    );
  }

  /* ───────── Review drafts ───────── */
  if (stage === 'review' && result) {
    const x = result.extraction;
    const remaining = result.proposals.filter((_: any, i: number) => !result.done[i]).length;
    return (
      <div className="mx-auto max-w-3xl">
        <div className="mb-4 flex items-center justify-between">
          <h1 className="text-xl font-bold">Check and record</h1>
          <button onClick={reset} className="btn-ghost"><RotateCcw className="h-4 w-4" /> Scan another</button>
        </div>
        {x.document_type === 'invoice' && pages.length < 10 && (
          <button onClick={addPage} className="mb-4 flex w-full items-center justify-center gap-2 rounded-xl border-2 border-dashed border-brand/50 bg-brand/5 px-4 py-3 text-sm font-semibold text-brand-dark hover:bg-brand/10">
            <ImagePlus className="h-4 w-4" /> Invoice has more pages? Add the next page{pages.length > 1 ? ` (${pages.length} so far)` : ''}
          </button>
        )}


        {result.exempt?.length > 0 && (
          <div className="mb-4 rounded-xl border border-border bg-muted p-4 text-sm">
            <p className="mb-1 font-semibold">Not entered: no register needed</p>
            <ul className="list-disc pl-5 text-muted-foreground">{result.exempt.map((e: any, i: number) => <li key={i}><b className="text-foreground">{e.label}</b>: {e.reason}</li>)}</ul>
          </div>
        )}

        {x.warnings?.length > 0 && (
          <div className="mb-4 rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100">
            <p className="mb-1 flex items-center gap-2 font-semibold"><AlertTriangle className="h-4 w-4" /> Check before recording</p>
            <ul className="list-disc pl-5">{x.warnings.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul>
          </div>
        )}

        {result.ost && <OstPanel ost={result.ost} />}

        {result.patient_match?.candidates?.length > 0 && result.proposals.length > 0 && (
          <div className="card mb-4">
            <PatientChoice candidates={result.patient_match.candidates} pickId={result.patient_match.pick_id} script={{ name: x.patient_name, address: x.patient_address, dob: x.patient_dob }} value={patientPick} onChange={setPatientPick} />
          </div>
        )}
        {result.patient_match && !result.patient_match.candidates?.length && x.patient_name && result.proposals.length > 0 && (
          <p className="mb-4 rounded-lg bg-muted p-3 text-sm text-muted-foreground"><b className="text-foreground">New patient:</b> nobody like {x.patient_name} on file yet. A record is made when you sign.</p>
        )}

        {result.proposals.length === 0 && <div className="card text-center text-muted-foreground">No controlled drugs found on this document.</div>}

        <div className="space-y-4">
          {result.proposals.map((p: any, i: number) => (
            <ProposalCard key={i} p={p} patientPick={patientPick} canOpenBook={canDo('openRegister')} autoOpen={result.proposals.length === 1 && !!p.register_id} done={!!result.done[i]}
              sharedBook={started[productKey(p.item)]} balances={balances}
              onStartedBook={(b) => setStarted((cur) => ({ ...cur, [productKey(p.item)]: b }))}
              onDone={(saved, book) => {
                if (saved?.patient_id) setPatientPick({ patient_id: saved.patient_id });
                if (book) {
                  if (book.balance != null) setBalances((cur) => ({ ...cur, [book.id]: book.balance! }));
                  setUpdated((cur) => {
                    const had = cur.find((b) => b.id === book.id);
                    return had ? cur.map((b) => (b.id === book.id ? { ...b, change: b.change + book.change, balance: book.balance } : b)) : [...cur, book];
                  });
                }
                if (remaining > 1) ting(); // the last one gets the big "all done" chime
                setResult((cur: any) => ({ ...cur, done: { ...cur.done, [i]: true } }));
              }} canRecord={!!staff && (can.record(staff.role) || canDo('draftEntries'))} />
          ))}
        </div>

        <div className="card mt-4 grid gap-1 text-sm">
          <p className="font-semibold capitalize">{x.document_type}{x.reference ? ` · ${x.reference}` : ''}{x.document_date ? ` · ${x.document_date}` : ''}</p>
          {x.supplier_name && <p className="text-muted-foreground">From {x.supplier_name}{x.supplier_address ? `, ${x.supplier_address}` : ''}</p>}
          {x.patient_name && <p className="text-muted-foreground">Patient {x.patient_name}{x.prescriber_name ? ` · Prescriber ${x.prescriber_name}` : ''}</p>}
          <p className="text-muted-foreground">{result.proposals.length} controlled drug line{result.proposals.length === 1 ? '' : 's'} found{result.ignored ? ` · ${result.ignored} other line${result.ignored === 1 ? '' : 's'} ignored` : ''}</p>
        </div>

        {result.proposals.length > 0 && remaining === 0 && (updated.length
          ? <RecordedDone books={updated} onScanNext={reset} />
          : (
            <div className="card mt-6 flex items-center gap-3 border-brand/40 bg-brand/10">
              <DoneTick size={32} />
              <p className="font-semibold">Done: sent to To confirm for a pharmacist to sign.</p>
              <button onClick={reset} className="btn-brand ml-auto"><ScanLine className="h-4 w-4" /> Scan next</button>
            </div>
          ))}
      </div>
    );
  }

  /* ───────── Capture ───────── */
  const live = camera === 'on' || camera === 'starting';
  return (
    <div className="mx-auto max-w-3xl">
      <div className="mb-3 grid grid-cols-3 gap-1 rounded-xl bg-muted p-1">
        {([['auto', 'Any', ScanLine], ['prescription', 'Prescription', ClipboardList], ['invoice', 'Invoice', Receipt]] as const).map(([v, l, I]) => (
          <button key={v} onClick={() => setDocType(v)} className={`flex items-center justify-center gap-2 rounded-lg py-2 text-sm font-semibold transition ${docType === v ? 'bg-card shadow-sm' : 'text-muted-foreground'}`}>
            <I className="h-4 w-4" /> {l}
          </button>
        ))}
      </div>

      {status && !status.configured && (
        <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100">
          {status.can_set_up
            ? <><b>Scanning isn’t switched on yet.</b> Add the OpenRouter key in <a href="/dashboard/settings" className="font-semibold underline">Settings → Document reading</a>. It switches scanning on for every pharmacy.</>
            : <><b>Reading documents isn’t available right now.</b> You can still make the entry by hand from <b>New entry</b>.</>}
        </div>
      )}
      {error && <p className="mb-4 rounded-lg bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}

      {/* Live viewfinder (phones) */}
      {live && (
        <div className="relative -mx-4 overflow-hidden bg-black sm:mx-0 sm:rounded-2xl" style={{ height: 'min(74vh, 720px)' }}>
          <video ref={videoRef} playsInline muted className="absolute inset-0 h-full w-full object-cover" />
          {/* Document frame: close to the edges so the page fills the photo; dims only a thin border */}
          <div className="pointer-events-none absolute inset-x-3 bottom-28 top-12 flex items-center justify-center">
            <div className="relative h-full w-full rounded-2xl shadow-[0_0_0_9999px_rgba(0,0,0,.45)]">
              {['left-0 top-0 border-l-4 border-t-4 rounded-tl-2xl', 'right-0 top-0 border-r-4 border-t-4 rounded-tr-2xl', 'left-0 bottom-0 border-l-4 border-b-4 rounded-bl-2xl', 'right-0 bottom-0 border-r-4 border-b-4 rounded-br-2xl'].map((c) => (
                <span key={c} className={`absolute h-10 w-10 border-brand ${c}`} />
              ))}
              <span className="absolute inset-x-3 top-0 h-0.5 animate-[sweep_2.4s_ease-in-out_infinite] bg-brand/80 shadow-[0_0_12px_2px_rgba(84,189,80,.7)]" />
            </div>
          </div>
          <div className="absolute inset-x-0 top-3 flex justify-center px-4">
            <p className="rounded-full bg-black/60 px-3 py-1.5 text-center text-xs font-medium text-white backdrop-blur">
              {docType === 'invoice' ? (pages.length ? `Page ${pages.length + 1}: fill the frame with the next page` : 'Fill the frame with the whole invoice page') : docType === 'prescription' ? 'Fill the frame with the prescription' : 'Fill the frame with the prescription or invoice'}
            </p>
          </div>
          {camera === 'starting' && <div className="absolute inset-0 flex items-center justify-center text-white"><Loader2 className="h-8 w-8 animate-spin" /></div>}
          {flash && <div className="absolute inset-0 bg-white/80" />}
          {toast && <div className="absolute inset-x-0 top-14 flex justify-center px-4"><p className="rounded-full bg-brand px-4 py-2 text-center text-sm font-semibold text-white shadow-lg">{toast}</p></div>}

          {/* Controls */}
          <div className="absolute inset-x-0 bottom-0 flex items-center justify-between bg-gradient-to-t from-black/80 to-transparent px-6 pb-5 pt-10">
            <button onClick={() => fileRef.current?.click()} className="flex h-12 w-12 items-center justify-center rounded-full bg-white/15 text-white backdrop-blur" aria-label="Choose from photos"><ImagePlus className="h-6 w-6" /></button>
            <button onClick={snap} disabled={camera !== 'on' || pages.length >= 10} className="flex h-20 w-20 items-center justify-center rounded-full border-4 border-white bg-white/20 transition active:scale-90 disabled:opacity-50" aria-label="Take photo">
              <span className="h-14 w-14 rounded-full bg-white" />
            </button>
            {pages.length > 0 ? (
              <button onClick={() => read()} className="relative flex h-14 items-center gap-1.5 rounded-full bg-brand px-4 text-sm font-bold text-white shadow-lg" aria-label="Read the document">
                <Sparkles className="h-5 w-5" /> Read
                <span className="absolute -right-1.5 -top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-white text-xs font-bold text-brand">{pages.length}</span>
              </button>
            ) : <span className="block h-12 w-12" />}
          </div>
          <style>{`@keyframes sweep{0%,100%{top:4%}50%{top:94%}}`}</style>
        </div>
      )}

      {/* Upload panel (desktop, or no camera) */}
      {!live && (
        <div
          className={`card flex flex-col items-center px-6 py-10 text-center transition ${dragging ? 'ring-4 ring-brand/40' : ''}`}
          onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}
        >
          <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-brand/15 text-brand"><Camera className="h-8 w-8" /></div>
          <h1 className="text-xl font-bold">{docType === 'invoice' ? 'Scan a wholesaler invoice' : docType === 'prescription' ? 'Scan a prescription' : 'Scan a prescription or invoice'}</h1>
          <p className="mt-1 max-w-md text-sm text-muted-foreground">
            {docType === 'invoice' ? 'Controlled drug lines are picked out and pack quantities converted to units. You check each line before it goes in the register.' : docType === 'prescription' ? 'Patient, prescriber and quantity are read for you to check before recording the supply.' : 'It works out whether it’s a prescription or a wholesaler invoice. You check everything before it goes in the register.'}
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <button onClick={() => fileRef.current?.click()} className="btn-primary"><ImagePlus className="h-4 w-4" /> Choose photo or PDF</button>
            {camera !== 'unavailable' && <button onClick={startCamera} className="btn-secondary"><Camera className="h-4 w-4" /> Use camera</button>}
          </div>
          {camera === 'unavailable' && <p className="mt-3 text-xs text-muted-foreground">Camera not available: choose a photo instead.</p>}
          <p className="mt-3 hidden text-xs text-muted-foreground sm:block">Or drag a scan onto this box, or paste one (Ctrl+V).</p>
          {toast && <p className="mt-3 rounded-full bg-brand/15 px-3 py-1 text-xs font-semibold text-brand-dark" role="status">{toast}</p>}
          <ScannerFolder active={stage === 'capture'} label={docType === 'invoice' ? 'invoice page' : docType === 'prescription' ? 'prescription' : 'prescription or invoice'} onFile={(f) => addFiles([f])} />
        </div>
      )}

      <input ref={fileRef} type="file" accept="image/*,application/pdf" capture="environment" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />

      {/* Tips */}
      <div className="mt-4 grid grid-cols-3 gap-2">
        {TIPS.map((t) => (
          <div key={t.text} className="flex flex-col items-center gap-1.5 rounded-xl bg-card p-3 text-center text-xs text-muted-foreground ring-1 ring-border">
            <t.icon className="h-5 w-5 text-brand" /> {t.text}
          </div>
        ))}
      </div>

      {/* Captured pages */}
      {pages.length > 0 && (
        <div className="card mt-4">
          <div className="mb-3 flex items-center justify-between">
            <p className="font-semibold">{pages.length} page{pages.length === 1 ? '' : 's'}</p>
            <p className="text-xs text-muted-foreground">Multi-page docket? Add each page.</p>
          </div>
          <div className="flex gap-3 overflow-x-auto pb-1">
            {pages.map((p, i) => (
              <div key={i} className="relative flex-shrink-0">
                {p.url ? <img src={p.url} alt={`Page ${i + 1}`} className="h-28 w-20 rounded-lg object-cover ring-1 ring-border" /> : <div className="flex h-28 w-20 items-center justify-center rounded-lg bg-muted"><FileText className="h-8 w-8 text-muted-foreground" /></div>}
                <button onClick={() => setPages((ps) => ps.filter((_, j) => j !== i))} className="absolute -right-2 -top-2 flex h-7 w-7 items-center justify-center rounded-full bg-foreground text-background" aria-label={`Remove page ${i + 1}`}><X className="h-4 w-4" /></button>
                <span className="absolute bottom-1 left-1 rounded bg-black/60 px-1.5 text-[10px] font-semibold text-white">{i + 1}</span>
              </div>
            ))}
            {!live && pages.length < 10 && (
              <button onClick={() => fileRef.current?.click()} className="flex h-28 w-20 flex-shrink-0 items-center justify-center rounded-lg border-2 border-dashed border-border text-muted-foreground"><Plus className="h-6 w-6" /></button>
            )}
          </div>
          <button onClick={() => read()} className="btn-brand mt-4 w-full text-base"><Sparkles className="h-5 w-5" /> Read {pages.length > 1 ? `${pages.length} pages` : 'document'}</button>
        </div>
      )}
    </div>
  );
}

/** Same product on two lines of one scan: brand (standard spelling), drug, strength, form. */
const productKey = (item: any) => [normBrand(item.brand) ?? '', item.drug_name, item.strength, item.form].join('|').toLowerCase().replace(/\s+/g, '');

function ProposalCard({ p, done, onDone, canRecord, autoOpen, canOpenBook, patientPick, sharedBook, balances, onStartedBook }: {
  p: any; patientPick?: PatientPick; done: boolean; canRecord: boolean; autoOpen?: boolean; canOpenBook?: boolean;
  onDone: (saved: { patient_id?: string | null } | undefined, book: UpdatedBook | null) => void;
  sharedBook?: { id: string; label: string; balance: number }; balances: Record<string, number>;
  onStartedBook: (b: { id: string; label: string; balance: number }) => void;
}) {
  const [registerId, setRegisterId] = useState<string | null>(p.register_id);
  const [candidates, setCandidates] = useState<any[]>(p.candidates);
  const [started, setStarted] = useState<{ id: string; balance: number } | null>(null);
  // Another line of this scan already started this product's book: use it, don't start a second one.
  useEffect(() => {
    if (!sharedBook || registerId || started) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- follows a book started from another card
    setCandidates((c) => (c.some((x: any) => x.id === sharedBook.id) ? c : [...c, { id: sharedBook.id, label: sharedBook.label }]));
    setRegisterId(sharedBook.id);
    setStarted({ id: sharedBook.id, balance: sharedBook.balance });
  }, [sharedBook, registerId, started]);
  const [recordedIn, setRecordedIn] = useState<string | null>(null);
  const [startOpen, setStartOpen] = useState(!p.candidates.length);
  // One drug matched to your register (the usual prescription): go straight to the filled-in entry.
  const [open, setOpen] = useState(!!autoOpen && canRecord);
  const chosen = candidates.find((c: any) => c.id === registerId);
  // The book's balance before this line: as updated by earlier lines of this scan, else as read
  const before = registerId && balances[registerId] != null ? balances[registerId]
    : started && registerId === started.id ? started.balance : registerId === p.register_id ? Number(p.current_balance ?? 0) : NaN;
  const conf = p.item.confidence as 'high' | 'medium' | 'low';
  const confCls = conf === 'high' ? 'bg-brand/15 text-primary' : conf === 'medium' ? 'bg-amber-100 text-amber-900 dark:bg-amber-900 dark:text-amber-100' : 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200';

  return (
    <div className={`card ${done ? 'border-brand/30 [&>div:first-child]:opacity-60' : ''}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-lg font-bold leading-tight">{p.item.brand || p.item.drug_name} {p.item.strength} <span className="text-base font-normal text-muted-foreground">{p.item.form}</span></p>
          {p.item.brand && <p className="text-xs text-muted-foreground">{p.item.drug_name}</p>}
          <p className="text-sm text-muted-foreground">{p.qty?.label ?? `${p.item.pack_description} → ${p.item.quantity}`} {p.qty?.quantity != null && <b className="text-foreground">→ {p.qty.quantity} {p.item.quantity_unit}</b>}</p>
          {p.item.notes && <p className="mt-1 text-xs text-muted-foreground">{p.item.notes}</p>}
        </div>
        <div className="flex flex-col items-end gap-1">
          <span className={`badge ${confCls}`}>{conf} confidence</span>
          {p.match_state && <span className={`badge ${p.match_state === 'your_register' ? 'bg-brand/15 text-primary' : p.match_state === 'pick_register' ? 'bg-amber-100 text-amber-900' : 'bg-muted text-muted-foreground'}`}>{p.match_state === 'your_register' ? 'YOUR REGISTER' : p.match_state === 'pick_register' ? 'PICK REGISTER' : 'NO REGISTER YET'}</span>}
        </div>
      </div>
      {p.qty?.flags?.length > 0 && (
        <ul className="mt-2 space-y-1 rounded-lg bg-amber-50 p-2.5 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-100">
          {p.qty.flags.map((f: string, i: number) => <li key={i}>⚠ {f}</li>)}
        </ul>
      )}

      {done ? (
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <DoneTick size={28} />
          <p className="min-w-0 flex-1 break-words text-sm font-semibold text-primary">Recorded{recordedIn ? ` in ${recordedIn}` : ''}</p>
          {registerId && <Link href={`/dashboard/register/${registerId}`} className="btn-secondary ml-auto py-1.5 text-sm">View book <ChevronRight className="h-4 w-4" /></Link>}
        </div>
      ) : (
        <>
          <div className="mt-3">
            <label className="label">Register</label>
            {candidates.length > 0 && (
              <select className="input" value={registerId ?? ''} onChange={(e) => setRegisterId(e.target.value || null)}>
                <option value="">Choose register…</option>
                {candidates.map((c: any) => <option key={c.id} value={c.id}>{c.label}</option>)}
              </select>
            )}
            {!started && p.match_state !== 'your_register' && (canOpenBook ? (
              startOpen
                ? <StartBook item={p.item} receipt={p.draft?.entry_type === 'receipt'} onStarted={(id, label, balance) => { setCandidates((c) => [...c, { id, label }]); setRegisterId(id); setStarted({ id, balance }); onStartedBook({ id, label, balance }); setStartOpen(false); if (canRecord) setOpen(true); }} onCancel={candidates.length ? () => setStartOpen(false) : undefined} />
                : <button type="button" onClick={() => setStartOpen(true)} className="mt-2 text-sm font-semibold text-primary underline">Not listed? Start a new CD book for it</button>
            ) : !candidates.length && <p className="rounded-lg bg-muted p-3 text-sm">No CD book for this product yet: ask the supervising pharmacist to start one.</p>)}
          </div>
          {registerId && !open && canRecord && <button onClick={() => setOpen(true)} className="btn-primary mt-3 w-full">Check details &amp; record</button>}
          {registerId && !canRecord && <p className="mt-3 text-sm text-muted-foreground">A pharmacist needs to confirm this entry.</p>}
          {registerId && open && (
            <div className="mt-4 border-t border-border pt-4">
              <EntryForm
                registerId={registerId}
                unit={chosen?.label ? p.item.quantity_unit : 'units'}
                balance={before}
                initial={p.draft}
                patientPick={patientPick}
                lockType
                submitLabel="Confirm & record"
                onCancel={() => setOpen(false)}
                onSaved={(res: any) => {
                  setOpen(false);
                  const label = chosen?.label ?? p.register_label ?? `${p.item.brand || p.item.drug_name} ${p.item.strength}`;
                  setRecordedIn(label);
                  const after = typeof res?.balance === 'number' ? res.balance : null;
                  const q = Number(p.draft?.quantity) || 0;
                  const change = after != null && Number.isFinite(before) ? after - before : p.draft?.entry_type === 'receipt' ? q : -q;
                  // A technician's draft changes nothing until signed: no book to show as updated
                  onDone(res, after == null ? null : { id: registerId, label, change, unit: p.item.quantity_unit || 'units', balance: after });
                }}
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Start a CD book straight from a scanned line: brand, drug, strength and form come from the scan. */
function StartBook({ item, receipt, onStarted, onCancel }: { item: any; receipt: boolean; onStarted: (id: string, label: string, balance: number) => void; onCancel?: () => void }) {
  const cat = productFor(item.drug_name, item.form, item.brand);
  const [f, setF] = useState({ brand: item.brand ?? cat?.brands[0] ?? '', drug_name: item.drug_name, strength: item.strength, form: cat?.form ?? item.form, unit: cat?.unit ?? (item.quantity_unit || 'tablets'), balance: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  async function start() {
    setBusy(true); setError(null);
    try {
      const bal = f.balance === '' ? 0 : Number(f.balance);
      const d = await api('/api/registers', { method: 'POST', json: {
        drug_name: f.drug_name, brand: f.brand || null, class_name: cat?.class ?? f.drug_name.split(' ')[0], schedule: item.likely_schedule ?? 2, schedule_paragraph: cat?.para ?? null,
        form: f.form, strength: f.strength, unit: f.unit, opening_balance: bal || undefined, opening_date: new Date().toISOString().slice(0, 10),
        opening_balance_note: 'Stock counted when the CD book was started',
      } });
      onStarted(d.id, `${f.brand || f.drug_name} ${f.strength} ${f.form}`, bal);
    } catch (e) { setError(e instanceof ApiError ? e.message : 'Could not start the CD book'); }
    finally { setBusy(false); }
  }
  return (
    <div className="space-y-3 rounded-xl border border-brand/40 bg-brand/5 p-3 text-sm">
      <p className="font-semibold">Start a CD book for <span className="text-base">{f.brand || f.drug_name} {f.strength} {f.form}</span></p>
      <div className="grid gap-2 sm:grid-cols-4">
        <input className="input py-1.5" value={f.brand} onChange={set('brand')} placeholder="Brand" aria-label="Brand" />
        <input className="input py-1.5 sm:col-span-2" value={f.drug_name} onChange={set('drug_name')} placeholder="Generic name" aria-label="Generic name" />
        <input className="input py-1.5" value={f.strength} onChange={set('strength')} placeholder="Strength" aria-label="Strength" />
        <input className="input py-1.5 sm:col-span-2" value={f.form} onChange={set('form')} placeholder="Form" aria-label="Form" />
        <select className="input py-1.5" value={f.unit} onChange={set('unit')} aria-label="Counted in">{['tablets', 'capsules', 'ml', 'patches', 'ampoules', 'vials', 'units'].map((u) => <option key={u}>{u}</option>)}</select>
      </div>
      <div>
        <label className="label">{receipt ? 'Stock on hand before this delivery' : 'Stock on hand now, before this supply'} ({f.unit})</label>
        <input className="input max-w-[10rem] font-semibold" type="number" min="0" step="any" inputMode="decimal" value={f.balance} onChange={set('balance')} placeholder="0" />
        <p className="mt-1 text-xs text-muted-foreground">Count the shelf, or use the last balance in your paper book. It becomes the book’s opening line.</p>
      </div>
      {error && <p className="text-destructive">{error}</p>}
      <div className="flex gap-2">
        <button type="button" onClick={start} disabled={busy || !f.drug_name || !f.strength || !f.form} className="btn-primary py-1.5">{busy && <Loader2 className="h-4 w-4 animate-spin" />} Start book &amp; continue</button>
        {onCancel && <button type="button" onClick={onCancel} className="btn-ghost py-1.5">Cancel</button>}
      </div>
    </div>
  );
}

const dd = (d: string | null) => (d ? d.split('-').reverse().join('/') : '-');
const MODE: Record<string, string> = { supervised: 'Supervised', take_away: 'Take-away' };

/** HSE OST form: the script, its schedule and the pharmacy's dispensing grid as read. */
function OstPanel({ ost }: { ost: any }) {
  const rows = [...(ost.earlier ?? []).map((r: any) => ({ ...r, when: 'earlier' })), ...(ost.today?.rows ?? []).map((r: any) => ({ ...r, when: 'today' }))];
  return (
    <div className="card mb-4 space-y-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="font-bold">Opioid substitution prescription{ost.serial_no ? ` · Serial ${ost.serial_no}` : ''}</p>
          <p className="text-muted-foreground">{[ost.treatment_card_no && `Card ${ost.treatment_card_no}`, ost.drug_written].filter(Boolean).join(' · ')}</p>
        </div>
        {ost.total != null && <span className="badge bg-brand/15 text-primary">{ost.dispensed_so_far} of {ost.total} dispensed · {ost.remaining} left</span>}
      </div>
      <p>{ost.daily_dose != null && <><b>{ost.daily_dose}</b> a day × <b>{ost.days_at_dose ?? '?'}</b> days</>} {ost.from_date && <>· {dd(ost.from_date)} to {dd(ost.to_date)}</>}<br /><span className="text-muted-foreground">{ost.schedule}</span></p>
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[360px] text-left">
            <thead className="text-xs uppercase tracking-wide text-muted-foreground"><tr><th className="py-1 pr-3">Date dispensed</th><th className="py-1 pr-3">Quantity</th><th className="py-1 pr-3">Type</th><th className="py-1">Register</th></tr></thead>
            <tbody>
              {rows.map((r: any, i: number) => (
                <tr key={i} className={`border-t border-border ${r.when === 'today' ? 'font-semibold' : ''}`}>
                  <td className="py-1.5 pr-3 tabular-nums">{dd(r.date)}{r.when === 'today' && <span className="ml-1 badge bg-brand/15 text-primary">today</span>}</td>
                  <td className="py-1.5 pr-3 tabular-nums">{r.quantity}{r.text && r.text.includes('+') && <span className="ml-1 text-xs font-normal text-muted-foreground">({r.text})</span>}</td>
                  <td className="py-1.5 pr-3">{MODE[r.mode] ?? '-'}</td>
                  <td className="py-1.5">{r.when === 'today' ? <span className="text-primary">Record below</span> : r.in_register ? <span className="text-primary">✓ In the register</span> : <span className="text-amber-700 dark:text-amber-300">⚠ Not in the register</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {ost.flags?.length > 0 && <ul className="space-y-1 rounded-lg bg-amber-50 p-2.5 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-100">{ost.flags.map((f: string, i: number) => <li key={i}>⚠ {f}</li>)}</ul>}
      <p className="text-xs text-muted-foreground">Today’s supervised dose and take-away are recorded as one supply for today. The form and every dispensing on it are kept, so later days on the same form are checked against it.</p>
    </div>
  );
}
