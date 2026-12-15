-- CD Destruction Record Book: every destruction is witnessed by a second person who signs on screen.
-- (PSI disposal guidance and IPU eCDR spec 2.2.2/2.2.3 recommend it; PharmacyCDReg.ie requires it.)
-- NOT VALID: rows destroyed before this rule keep what was recorded at the time (they cannot be
-- changed anyway); every destruction recorded from now on must carry the witness and signature.
do $$ begin
  alter table destruction_book add constraint destruction_book_witness_required check (
    destroyed_date is null
    or (length(trim(coalesce(witness_name, ''))) >= 2
        and length(trim(coalesce(witness_role, ''))) >= 2
        and witness_signature is not null)) not valid;
exception when duplicate_object then null; end $$;
