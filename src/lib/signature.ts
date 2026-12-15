import { z } from 'zod';

/** A witness signature drawn on screen (SignaturePad): a PNG data URL, at most ~200 KB. */
export const signatureSchema = z.string().max(200_000).regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/, 'The witness signature is missing or unreadable: ask them to sign again');

/** Garda number / other ID of the witness (PSI guidance: record the Garda number for a Garda witness). */
export const witnessIdSchema = z.string().trim().max(40).optional().nullable().transform((v) => (v ? v : null));

export const isGardaRole = (role: string | null | undefined) => /\bgarda|g[aá]rda[ií]/i.test(role ?? '');
