-- 0028: Destruction witness signature and Garda number (IPU eCDR Requirements Specification
-- FR19 and the PSI guidance it cites), and the pharmaceutical assistant role (NFR "should":
-- roles aligned to staff responsibilities). Re-runnable.

-- Role
alter type staff_role add value if not exists 'pharmaceutical_assistant';

-- Register lines: the witness's signature (PNG drawn on screen, as a data URL) and, for a
-- Garda witness, their Garda number.
alter table cd_entries add column if not exists witness_signature text;
alter table cd_entries add column if not exists witness_id_number text;
do $$ begin
  alter table cd_entries add constraint witness_signature_format check (
    witness_signature is null or (witness_signature like 'data:image/png;base64,%' and length(witness_signature) <= 200000));
exception when duplicate_object then null; end $$;

-- CD Destruction Record Book (patient returns, Schedule 3/4): same two fields, optional.
alter table destruction_book add column if not exists witness_signature text;
alter table destruction_book add column if not exists witness_id_number text;
do $$ begin
  alter table destruction_book add constraint destruction_book_signature_format check (
    witness_signature is null or (witness_signature like 'data:image/png;base64,%' and length(witness_signature) <= 200000));
exception when duplicate_object then null; end $$;

-- Fingerprint: the signature (by its own SHA-256) and the Garda number are sealed into a line's
-- fingerprint. They are added only when present, so every line written before this migration
-- keeps exactly the same fingerprint (jsonb || '{}' is the same object).
create or replace function cd_entry_fingerprint(e cd_entries, prev text) returns text
language sql stable set timezone = 'UTC' set search_path = public as $$
  select encode(sha256(convert_to(coalesce(prev, 'GENESIS') || '|' || (jsonb_build_object(
    'id', e.id, 'register_id', e.register_id, 'seq', e.seq, 'entry_type', e.entry_type::text,
    'transaction_date', e.transaction_date, 'recorded_at', e.recorded_at, 'quantity', e.quantity,
    'supplier_name', e.supplier_name, 'supplier_address', e.supplier_address,
    'recipient_name', e.recipient_name, 'recipient_address', e.recipient_address,
    'prescriber_name', e.prescriber_name, 'prescriber_address', e.prescriber_address,
    'authority_to_possess', e.authority_to_possess, 'prescription_ref', e.prescription_ref,
    'collected_by', e.collected_by, 'collector_id_checked', e.collector_id_checked,
    'witness_name', e.witness_name, 'witness_role', e.witness_role, 'destruction_method', e.destruction_method,
    'corrects_entry_id', e.corrects_entry_id, 'correction_reason', e.correction_reason, 'notes', e.notes,
    'source', e.source, 'recorded_by_staff_id', e.recorded_by_staff_id, 'recorded_by_auth_user', e.recorded_by_auth_user
  ) || jsonb_strip_nulls(jsonb_build_object(
    'witness_signature_sha256', case when e.witness_signature is null then null else encode(sha256(convert_to(e.witness_signature, 'UTF8')), 'hex') end,
    'witness_id_number', e.witness_id_number
  )))::text, 'UTF8')), 'hex')
$$;
