import { NextResponse } from 'next/server';
import { z } from 'zod';
import { signatureSchema, witnessIdSchema, isGardaRole } from '@/lib/signature';
import { requireStaff, errorResponse, audit } from '@/lib/access';
import { createServiceClient } from '@/lib/supabase/server';
import { can } from '@/lib/roles';

const Body = z.object({
  ids: z.array(z.string().uuid()).min(1).max(300),
  destroyed_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  witness_name: z.string().trim().min(2).max(120),
  witness_role: z.string().trim().min(2).max(120),
  destruction_method: z.string().trim().max(120).optional().nullable(),
  witness_signature: signatureSchema.optional().nullable(), // checked below for a clear message
  witness_id_number: witnessIdSchema,
});

// Record the destruction of returned / Sch 3–4 items. Destroyed by the signed-in staff member and
// always witnessed by a second person, who signs on screen (PSI guidance; required by this app).
export async function POST(req: Request) {
  try {
    const { account, staff } = await requireStaff(can.record, { write: true });
    const parsed = Body.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) {
      const k = parsed.error.issues[0]?.path[0];
      const msg = k === 'witness_name' ? 'Enter the witness’s name' : k === 'witness_role' ? 'Enter the witness’s capacity' : k === 'witness_signature' ? 'The witness signature is unreadable: ask them to sign again' : 'Choose the items and the date';
      return NextResponse.json({ error: msg }, { status: 400 });
    }
    const b = parsed.data;
    if (!b.witness_signature) return NextResponse.json({ error: 'The witness needs to sign on screen before this can be recorded' }, { status: 400 });
    if (isGardaRole(b.witness_role) && !b.witness_id_number) return NextResponse.json({ error: 'Enter the Garda’s number' }, { status: 400 });
    if (b.witness_name.toLowerCase() === staff.full_name.trim().toLowerCase()) return NextResponse.json({ error: 'The witness must be a second person, not the person destroying the stock' }, { status: 400 });
    if (b.destroyed_date > new Date().toISOString().slice(0, 10)) return NextResponse.json({ error: 'The date can’t be in the future' }, { status: 400 });
    const db = createServiceClient();
    const { data, error } = await db.from('destruction_book').update({
      destroyed_date: b.destroyed_date, destroyed_by_staff_id: staff.id, destroyed_by_name: staff.full_name,
      witness_name: b.witness_name, witness_role: b.witness_role, destruction_method: b.destruction_method || null,
      witness_signature: b.witness_signature, witness_id_number: b.witness_id_number,
    }).in('id', b.ids).eq('pharmacy_id', account.pharmacyId).is('destroyed_date', null).select('id');
    if (error) throw error;
    await audit(account.pharmacyId, 'destruction_book.destroyed', staff, account.authUserId, { items: data?.length ?? 0, witness: b.witness_name });
    return NextResponse.json({ ok: true, count: data?.length ?? 0 });
  } catch (err) {
    return errorResponse(err);
  }
}
