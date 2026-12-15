'use client';

import { useEffect, useRef, useState } from 'react';
import { Eraser } from 'lucide-react';

/** The capacity says the witness is a member of An Garda Síochána (then ask for their Garda number). */
export const isGarda = (role: string | null | undefined) => /\bgarda|g[aá]rda[ií]/i.test(role ?? '');

/**
 * The witness signs on screen with a finger, stylus or mouse (IPU eCDR FR19: "the signature of the
 * authorised person who witnessed the destruction"; legislation allows an electronic signature).
 * Gives back a small PNG data URL, or null when blank. The ink is drawn dark on a white card so it
 * reads the same in light and dark mode and on paper.
 */
export function SignaturePad({ value, onChange, label = 'Witness signature', required = false, hint }: {
  value: string | null; onChange: (dataUrl: string | null) => void; label?: string; required?: boolean; hint?: string;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const last = useRef<{ x: number; y: number } | null>(null);
  const [blank, setBlank] = useState(!value);
  const W = 600, H = 180; // stored size

  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    c.width = W; c.height = H;
    const g = c.getContext('2d')!;
    g.lineCap = 'round'; g.lineJoin = 'round'; g.strokeStyle = '#111827'; g.lineWidth = 3;
  }, []);

  const point = (e: React.PointerEvent) => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * H };
  };
  const down = (e: React.PointerEvent) => {
    e.preventDefault();
    canvas.current!.setPointerCapture(e.pointerId);
    drawing.current = true; last.current = point(e);
    const g = canvas.current!.getContext('2d')!;
    g.beginPath(); g.arc(last.current.x, last.current.y, 1.4, 0, Math.PI * 2); g.fillStyle = '#111827'; g.fill();
  };
  const move = (e: React.PointerEvent) => {
    if (!drawing.current || !last.current) return;
    const p = point(e), g = canvas.current!.getContext('2d')!;
    g.beginPath(); g.moveTo(last.current.x, last.current.y); g.lineTo(p.x, p.y); g.stroke();
    last.current = p;
  };
  const up = () => {
    if (!drawing.current) return;
    drawing.current = false; last.current = null; setBlank(false);
    onChange(canvas.current!.toDataURL('image/png'));
  };
  const clear = () => {
    canvas.current!.getContext('2d')!.clearRect(0, 0, W, H);
    setBlank(true); onChange(null);
  };

  return (
    <div className="sm:col-span-2">
      <div className="flex items-baseline justify-between gap-2">
        <label className="label">{label}{required && <span className="text-destructive"> *</span>}</label>
        <button type="button" onClick={clear} className="flex items-center gap-1 text-xs font-semibold text-muted-foreground hover:text-foreground"><Eraser className="h-3.5 w-3.5" /> Clear</button>
      </div>
      <div className="relative overflow-hidden rounded-lg border-2 border-dashed border-border bg-white">
        <canvas ref={canvas} aria-label={label} role="img"
          onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onPointerLeave={up}
          className="block aspect-[10/3] w-full cursor-crosshair touch-none" />
        {blank && <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-slate-400">Witness signs here</span>}
        <span className="pointer-events-none absolute inset-x-6 bottom-6 border-b border-slate-300" />
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{hint ?? 'Hand the device to the witness to sign with a finger, stylus or mouse. The signature is sealed into the register line.'}</p>
    </div>
  );
}

/** A stored signature, small, on a white card (register lines, destruction records, printouts). */
export function SignatureImage({ src, className = '' }: { src: string | null | undefined; className?: string }) {
  if (!src) return null;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt="Witness signature" className={`inline-block h-9 w-auto rounded border border-slate-200 bg-white px-1 ${className}`} />;
}
