import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Add the witness's signature and Garda number to destruction lines read from cd_ledger (the
 * ledger view doesn't carry them). They're on the register line itself, or on its latest
 * correction, which carries them forward.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function withWitnessSignatures<T extends Record<string, any>>(db: SupabaseClient<any, any, any>, rows: T[]): Promise<(T & { witness_signature?: string | null; witness_id_number?: string | null })[]> {
  const destr = rows.filter((r) => r.entry_type === 'destruction' || r.entry_type === 'patient_return_destruction');
  if (!destr.length) return rows;
  const key = (r: T) => (r.correction_id ?? r.id) as string;
  const { data } = await db.from('cd_entries').select('id, witness_signature, witness_id_number').in('id', destr.map(key));
  const sig = new Map((data ?? []).map((x: { id: string; witness_signature: string | null; witness_id_number: string | null }) => [x.id, x]));
  return rows.map((r) => {
    const s = sig.get(key(r));
    return s ? { ...r, witness_signature: s.witness_signature, witness_id_number: s.witness_id_number } : r;
  });
}
