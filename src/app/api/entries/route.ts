import { NextResponse } from 'next/server';
import { isGardaRole } from '@/lib/signature';
import { requireStaff, errorResponse } from '@/lib/access';
import { createServiceClient } from '@/lib/supabase/server';
import { getRegisterForPharmacy, currentBalance } from '@/lib/registers';
import { EntrySchema, STOCK_EFFECT } from '@/lib/entry-schema';
import { can } from '@/lib/roles';
import { resolvePatientForEntry } from '@/lib/patients';
import { findDuplicate } from '@/lib/duplicates';
import { audit } from '@/lib/access';
import { isLate, LATE_PREFIX } from '@/lib/late-entry';
import { isOstRef } from '@/lib/ost';

// Make a register entry. Append-only: corrections are new rows (FR10/FR11). The audit
// row is written by a database trigger, so it can't be skipped from here.
export async function POST(req: Request) {
  try {
    const { account, staff } = await requireStaff(can.record, { write: true });
    const parsed = EntrySchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      return NextResponse.json({ error: 'Some required register details are missing', issues: parsed.error.flatten() }, { status: 400 });
    }
    const e = parsed.data;
    const reg = await getRegisterForPharmacy(e.register_id, account.pharmacyId);
    if (!reg) return NextResponse.json({ error: 'Register not found' }, { status: 404 });
    if (reg.closed_at) return NextResponse.json({ error: 'This register is closed' }, { status: 409 });

    const db = createServiceClient();
    const balance = await currentBalance(reg.id);
    let resulting = balance;

    if (e.entry_type === 'correction') {
      const { data: orig } = await db.from('cd_ledger').select('*').eq('id', e.corrects_entry_id).eq('register_id', reg.id).maybeSingle();
      if (!orig) return NextResponse.json({ error: 'The entry being corrected was not found in this register' }, { status: 404 });
      const effect = STOCK_EFFECT[orig.entry_type] ?? 0;
      resulting = balance + effect * (e.quantity - Number(orig.quantity));
    } else {
      resulting = balance + (STOCK_EFFECT[e.entry_type] ?? 0) * e.quantity;
    }
    if (resulting < 0) {
      return NextResponse.json(
        { error: `This would take the balance below zero (current ${balance} ${reg.product.unit}). Check the quantity or record the missing receipt first.` },
        { status: 409 },
      );
    }

    const { inbox_id, draft_id, allow_duplicate, duplicate_reason, late_reason, ...fields } = e as typeof e & { inbox_id?: string | null; draft_id?: string | null };
    // Late entry (older than yesterday): needs a reason, which is written into the line itself.
    if (e.entry_type !== 'correction' && isLate(e.transaction_date)) {
      if (!late_reason || late_reason.trim().length < 5) {
        return NextResponse.json({ error: 'This transaction is more than a day old, say why it’s being entered late (e.g. system down, entered from the paper fallback sheet).', code: 'LATE_ENTRY' }, { status: 400 });
      }
      (fields as any).notes = `${LATE_PREFIX}${late_reason.trim()}${fields.notes ? ` · ${fields.notes}` : ''}`;
    }
    const requisition = !!(fields as any).requisition;
    delete (fields as any).requisition;
    // A Garda witness: their Garda number is recorded too (PSI guidance on disposal, IPU eCDR 2.2.1)
    if ((e.entry_type === 'destruction' || e.entry_type === 'patient_return_destruction') && isGardaRole((fields as any).witness_role) && !(fields as any).witness_id_number) {
      return NextResponse.json({ error: 'Enter the Garda’s number for a Garda witness' }, { status: 400 });
    }
    // Same invoice / same prescription twice? Checked here so scanned, typed and Halo entries all pass through it.
    const dup = e.entry_type === 'correction' ? null : await findDuplicate(db, reg.id, fields as any);
    if (dup && !allow_duplicate) {
      return NextResponse.json({ error: dup.message, code: dup.level === 'block' ? 'DUPLICATE' : 'POSSIBLE_DUPLICATE', duplicate_of_seq: dup.seq }, { status: 409 });
    }
    if (dup && allow_duplicate && (!duplicate_reason || duplicate_reason.length < 5)) {
      return NextResponse.json({ error: 'Say why this isn’t a duplicate', code: dup.level === 'block' ? 'DUPLICATE' : 'POSSIBLE_DUPLICATE' }, { status: 400 });
    }
    let draft: { drafted_by_name: string | null } | null = null;
    if (draft_id) {
      const { data: dr } = await db.from('entry_drafts').select('status, register_id, drafted_by_name').eq('id', draft_id).eq('pharmacy_id', account.pharmacyId).maybeSingle();
      if (!dr || dr.status !== 'pending') return NextResponse.json({ error: 'This draft was already dealt with' }, { status: 409 });
      if (dr.register_id !== reg.id) return NextResponse.json({ error: 'The draft is for a different register' }, { status: 400 });
      draft = dr;
      (fields as any).notes = [(fields as any).notes, `Drafted by ${dr.drafted_by_name ?? 'a team member'}`].filter(Boolean).join(' · ');
    }
    if (inbox_id) {
      const { data: ib } = await db.from('pmr_inbox').select('status').eq('id', inbox_id).eq('pharmacy_id', account.pharmacyId).maybeSingle();
      if (!ib || ib.status !== 'pending') return NextResponse.json({ error: 'This Halo item was already dealt with' }, { status: 409 });
    }
    // Patient record (docs/PATIENT_MATCHING.md): the one picked, a new one, or matched from the
    // script's details. With a person at the screen, a near-match is sent back to choose from.
    const f = fields as any;
    const dob = f.patient_dob ?? null;
    const choice = { newPatient: !!f.new_patient, interactive: !!f.interactive, update: f.update_patient as string[] | undefined, details: f.patient_details ?? {} };
    for (const k of ['patient_dob', 'new_patient', 'interactive', 'update_patient', 'patient_details']) delete f[k]; // not register columns
    let patientEvents: { action: string; details: Record<string, unknown> }[] = [];
    let patientDiffers: unknown[] = [];
    if ((fields.entry_type === 'supply' && !requisition) || fields.entry_type === 'patient_return') {
      const d = choice.details;
      const r = await resolvePatientForEntry(db, account.pharmacyId, {
        patientId: f.patient_id ?? null, newPatient: choice.newPatient, interactive: choice.interactive, update: choice.update,
        probe: { full_name: f.recipient_name, first_name: d.first_name, surname: d.surname, address: f.recipient_address ?? null, dob, eircode: d.eircode, gms: d.gms, dps: d.dps, lti: d.lti, mrn: d.mrn, card: d.card },
        gp: f.entry_type === 'supply' ? { name: f.prescriber_name ?? null, address: f.prescriber_address ?? null } : undefined,
      }).catch(() => ({ kind: 'none' as const }));
      if (r.kind === 'choose') {
        return NextResponse.json({ error: 'This looks like a patient you already have. Choose the patient, or New patient.', code: 'PATIENT_CHOICE', candidates: r.candidates, pick_id: r.pick_id }, { status: 409 });
      }
      if (r.kind === 'linked') { f.patient_id = r.id; patientEvents = r.events; patientDiffers = r.differs; } else delete f.patient_id;
    } else delete f.patient_id;
    const row: Record<string, unknown> = { ...fields, recorded_by_staff_id: staff.id, recorded_by_auth_user: account.authUserId, source: inbox_id ? 'pmr' : e.scan_id ? 'scan' : 'manual' };
    if (e.entry_type === 'correction') {
      // Carry forward the original's fields the correction didn't change, so the effective row is complete.
      const { data: orig } = await db.from('cd_entries').select('*').eq('id', e.corrects_entry_id).single();
      for (const k of ['supplier_name', 'supplier_address', 'recipient_name', 'recipient_address', 'prescriber_name', 'prescriber_address', 'authority_to_possess', 'prescription_ref', 'witness_name', 'witness_role', 'witness_signature', 'witness_id_number', 'collected_by', 'collector_id_checked', 'destruction_method']) {
        if (row[k] === undefined || row[k] === null || row[k] === '') row[k] = orig[k];
      }
    }
    const { data, error } = await db.from('cd_entries').insert(row).select('id, seq').single();
    if (error) {
      if (error.code === '23514') return NextResponse.json({ error: 'A mandatory register field is missing' }, { status: 400 });
      throw error;
    }
    // Remember the supplier (and its address) for quick-fill next time.
    if (row.entry_type === 'receipt' && typeof row.supplier_name === 'string' && row.supplier_name.trim().length >= 2 && row.supplier_name !== 'Balance brought forward') {
      try {
        const name = (row.supplier_name as string).trim();
        const address = typeof row.supplier_address === 'string' && row.supplier_address.trim() ? row.supplier_address.trim() : null;
        const { data: c } = await db.from('contacts').select('id, address').eq('pharmacy_id', account.pharmacyId).eq('kind', 'supplier').eq('is_active', true).ilike('name', name).limit(1);
        if (!c?.length) await db.from('contacts').insert({ pharmacy_id: account.pharmacyId, kind: 'supplier', name, address });
        else if (address && c[0].address !== address) await db.from('contacts').update({ address, updated_at: new Date().toISOString() }).eq('id', c[0].id);
      } catch { /* quick-fill only; never block a register entry */ }
    }
    // Remember the prescriber (and address) too, so they're offered next time.
    if (row.entry_type === 'supply' && typeof row.prescriber_name === 'string' && row.prescriber_name.trim().length >= 3) {
      try {
        const name = (row.prescriber_name as string).trim();
        const address = typeof row.prescriber_address === 'string' && row.prescriber_address.trim() ? row.prescriber_address.trim() : null;
        const { data: c } = await db.from('contacts').select('id, address').eq('pharmacy_id', account.pharmacyId).eq('kind', 'prescriber').eq('is_active', true).ilike('name', name).limit(1);
        if (!c?.length) await db.from('contacts').insert({ pharmacy_id: account.pharmacyId, kind: 'prescriber', name, address });
        else if (address && !c[0].address) await db.from('contacts').update({ address, updated_at: new Date().toISOString() }).eq('id', c[0].id);
      } catch { /* quick-fill only; never block a register entry */ }
    }
    if (dup && allow_duplicate) {
      await audit(account.pharmacyId, 'entry.duplicate_override', staff, account.authUserId, { seq: data.seq, similar_to_seq: dup.seq, level: dup.level, reason: duplicate_reason }, { table: 'cd_entries', id: data.id });
    }
    if (draft_id && draft) {
      await db.from('entry_drafts').update({ status: 'signed', entry_id: data.id, resolved_by_staff_id: staff.id, resolved_at: new Date().toISOString() }).eq('id', draft_id);
    }
    if (inbox_id) {
      await db.from('pmr_inbox').update({ status: 'posted', entry_id: data.id, register_id: reg.id, resolved_by_staff_id: staff.id, resolved_at: new Date().toISOString() }).eq('id', inbox_id);
    }
    // OST instalment: link the held form's dispensing rows for this date to the register line
    if (isOstRef((row as any).prescription_ref)) {
      try {
        const serial = String((row as any).prescription_ref).slice(4).trim();
        const { data: held } = await db.from('ost_prescriptions').select('id, patient_id').eq('pharmacy_id', account.pharmacyId).eq('serial_no', serial).maybeSingle();
        if (held) {
          await db.from('ost_dispensings').update({ entry_id: data.id }).eq('prescription_id', held.id).eq('dispensed_on', (row as any).transaction_date).is('entry_id', null);
          if (!held.patient_id && (row as any).patient_id) await db.from('ost_prescriptions').update({ patient_id: (row as any).patient_id }).eq('id', held.id);
        }
        // Learn this form's DRUG CODE → register, and keep the patient on the OST list with their card
        const code = String(choice.details.drug_code ?? '').replace(/\D/g, '');
        if (code) await db.from('ost_drug_codes').upsert({ pharmacy_id: account.pharmacyId, drug_code: code, register_id: reg.id, label: null, updated_at: new Date().toISOString() }, { onConflict: 'pharmacy_id,drug_code' });
        if ((row as any).patient_id) {
          const upd: Record<string, unknown> = { is_ost: true, ost_register_id: reg.id, updated_at: new Date().toISOString() };
          if (choice.details.card) upd.treatment_card_no = String(choice.details.card).replace(/\s+/g, '').toUpperCase();
          await db.from('patients').update(upd).eq('id', (row as any).patient_id).eq('pharmacy_id', account.pharmacyId);
        }
      } catch { /* before migration 0022 */ }
    }
    for (const ev of patientEvents) await audit(account.pharmacyId, ev.action, staff, account.authUserId, { ...ev.details, entry_id: data.id }, { table: 'patients', id: String(ev.details.patient_id) }).catch(() => {});
    return NextResponse.json({ id: data.id, seq: data.seq, balance: resulting, patient_id: (row as any).patient_id ?? null, patient_differs: patientDiffers });
  } catch (err) {
    return errorResponse(err);
  }
}
