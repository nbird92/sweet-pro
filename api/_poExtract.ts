// Shared PO extraction core used by both the manual upload endpoint
// (api/extract-po.ts) and the automated Gmail inbox scan (api/scan-po-inbox.ts).
//
// Calls Google Gemini (via @google/genai) with a JSON response schema so the
// model returns a single structured purchase-order object. PDFs and images are
// sent natively as inline data; Excel is flattened to text via exceljs; csv/txt
// are sent as text.

import { GoogleGenAI, Type } from '@google/genai';
import ExcelJS from 'exceljs';
import { spreadsheetBytesKind, xlsToText, markupTableToText, decodeTextBytes } from './_xlsLegacy.js';

export const DEFAULT_MODEL = 'gemini-2.5-flash';

/** Call Gemini with retry + exponential backoff on TRANSIENT errors (rate limit
 *  429 / RESOURCE_EXHAUSTED, 503 overloaded, transient network). A burst of scans
 *  — e.g. re-importing 200 emails at once — easily exceeds the per-minute quota;
 *  backing off lets the batch recover instead of failing every call. Permanent
 *  errors (bad key, invalid request) are thrown immediately. */
async function generateWithRetry(ai: GoogleGenAI, req: any, maxRetries = 4, deadlineMs?: number): Promise<any> {
  // Hard cap on any single call so a hung request can't wedge the function; also
  // never run past the caller's overall deadline (the scan's time budget). Enforced
  // by an AbortSignal AND a Promise.race timeout, so the loop always makes progress.
  const perCallCapMs = Number(process.env.PO_EXTRACT_CALL_TIMEOUT_MS ?? 90000);
  for (let attempt = 0; ; attempt++) {
    if (deadlineMs && Date.now() >= deadlineMs) {
      throw new Error('PO extraction deadline reached — stopped before the function time limit.');
    }
    const controller = new AbortController();
    const capMs = deadlineMs ? Math.min(perCallCapMs, Math.max(1000, deadlineMs - Date.now())) : perCallCapMs;
    let timer: any;
    try {
      // Race the SDK call against a hard timeout. The AbortSignal cancels the
      // underlying request when the SDK honours it; the race guarantees we proceed
      // even if it doesn't (the abandoned call is torn down when the function ends).
      const timeoutP = new Promise((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('Gemini call timed out (cap).')); }, capMs);
      });
      return await Promise.race([
        ai.models.generateContent({ ...req, config: { ...req.config, abortSignal: controller.signal } }),
        timeoutP,
      ]);
    } catch (e: any) {
      const status = e?.status ?? e?.code;
      const msg = String(e?.message || e);
      // A timeout/deadline ABORT (ours) is not worth retrying — it only burns more
      // of the budget — so surface it immediately.
      if (controller.signal.aborted || /abort/i.test(msg)) {
        throw new Error('Gemini call exceeded its time budget and was aborted.');
      }
      // A monthly SPEND-CAP 429 is NOT transient — it won't clear within this run,
      // so retrying just burns the time budget. Throw it straight through.
      const spendCap = /spend(?:ing)?\s*cap/i.test(msg);
      const transient = !spendCap && (status === 429 || status === 503 ||
        /\b429\b|\b503\b|rate|quota|resource[_\s-]*exhausted|overloaded|unavailable|try again|deadline/i.test(msg));
      if (!transient || attempt >= maxRetries) throw e;
      const waitMs = Math.min(20000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 600);
      // Don't sleep past the deadline — bail now rather than wake up already over.
      if (deadlineMs && Date.now() + waitMs >= deadlineMs) throw e;
      await new Promise(r => setTimeout(r, waitMs));
    } finally {
      clearTimeout(timer);
    }
  }
}

/** True when the API rejected the REQUEST ITSELF (400 INVALID_ARGUMENT) — some
 *  parameter we sent isn't valid for THIS model. Which parameters are accepted is
 *  model-specific (the thinking budget in particular: some models reject a 0 budget
 *  outright, others use a different field entirely), and the body pass runs on a
 *  different, rolling-alias model than the attachment pass — which is exactly how a
 *  config that works for attachments can 400 on every email body. Auth/permission
 *  failures also surface as 400, so they're excluded: retrying those is pointless. */
function isInvalidArgumentError(e: any): boolean {
  const status = e?.status ?? e?.code;
  const msg = String(e?.message || e);
  if (/api[_\s-]*key|api_key_invalid|permission|unauthenticated|unauthorized|forbidden/i.test(msg)) return false;
  return status === 400 || /\b400\b|INVALID_ARGUMENT/i.test(msg);
}

/** True when the model name itself is retired / unknown (404). */
function isModelGoneError(e: any): boolean {
  const status = e?.status ?? e?.code;
  const msg = String(e?.message || e);
  return status === 404 || /not[_\s-]*found|no longer available|is not found|does not exist|unsupported model/i.test(msg);
}

/** Surface Google's field-level `details[]` from an error. A bare 400 reads
 *  "Request contains an invalid argument.", which says nothing about WHICH
 *  argument — the details array names it, so log it. */
function errorDetail(e: any): string {
  const msg = String(e?.message || e);
  const brace = msg.indexOf('{');
  if (brace < 0) return '';
  try {
    const j = JSON.parse(msg.slice(brace));
    const d = j?.error?.details;
    if (Array.isArray(d) && d.length) return ` | details: ${JSON.stringify(d).slice(0, 500)}`;
  } catch { /* not JSON — nothing extra to add */ }
  return '';
}

/** Index of the first (model, config) attempt known to work for a given model
 *  list, so a 200-email scan doesn't repeat a call we already learned this model
 *  rejects. Per warm function instance; resets on cold start. */
const workingAttempt = new Map<string, number>();

/** Recover the COMPLETE document objects from a truncated batch response
 *  (`{ "documents": [ {…}, {…}, {…incomplete }`). Scans the array for balanced
 *  top-level `{…}` objects (string-aware) and parses each — so a partial batch
 *  still yields every fully-formed PO instead of throwing the whole run away. */
/** Closing brackets needed to balance an (assumed valid-so-far) JSON fragment,
 *  or null if the nesting is malformed or the fragment ends inside a string.
 *  String contents are skipped. */
function bracketClosers(s: string): string | null {
  const stack: string[] = [];
  let inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') stack.push(c);
    else if (c === '}') { if (stack.pop() !== '{') return null; }
    else if (c === ']') { if (stack.pop() !== '[') return null; }
  }
  if (inStr) return null;
  return stack.reverse().map(b => (b === '{' ? '}' : ']')).join('');
}

/** Best-effort recovery of ONE object from a JSON fragment that begins with '{'
 *  but was truncated (the model hit the token limit mid-document). Closes a
 *  dangling string value, drops an incomplete trailing key/comma, balances the
 *  open brackets, and parses — retrying at earlier property boundaries until one
 *  parses. Lets a cut-off PO still yield the fields the model finished. */
function repairTruncatedObject(fragment: string): any | null {
  // If the cut landed inside a string value, close that string first.
  let inStr = false, esc = false;
  for (let i = 0; i < fragment.length; i++) {
    const c = fragment[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; }
    else if (c === '"') inStr = true;
  }
  const base = inStr ? fragment + '"' : fragment;

  const attempt = (s: string): any | null => {
    let t = s.replace(/[\s,]+$/, '');            // trailing whitespace / commas
    t = t.replace(/"[^"\\]*"\s*:\s*$/, '');       // dangling  "key":  with no value
    t = t.replace(/[\s,]+$/, '');
    const closers = bracketClosers(t);
    if (closers === null) return null;
    try {
      const o = JSON.parse(t + closers);
      return (o && typeof o === 'object' && !Array.isArray(o)) ? o : null;
    } catch { return null; }
  };

  const first = attempt(base);
  if (first) return first;
  // Retry at successively earlier property boundaries (bounded).
  let s = base;
  for (let n = 0; n < 500; n++) {
    const comma = s.lastIndexOf(',');
    if (comma <= 0) break;
    s = s.slice(0, comma);
    const r = attempt(s);
    if (r) return r;
  }
  return null;
}

function salvageDocuments(text: string): any[] {
  const arrStart = text.indexOf('[');
  if (arrStart < 0) return [];
  const out: any[] = [];
  let depth = 0, objStart = -1, inStr = false, esc = false;
  for (let i = arrStart + 1; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') { if (depth === 0) objStart = i; depth++; }
    else if (ch === '}') {
      depth--;
      if (depth === 0 && objStart >= 0) {
        try { out.push(JSON.parse(text.slice(objStart, i + 1))); } catch { /* skip malformed */ }
        objStart = -1;
      }
    }
  }
  // The response was cut off mid-document (depth never returned to 0 for the last
  // object): recover whatever fields it did finish so a truncated batch still
  // yields its earlier complete docs PLUS a partial final one, instead of failing.
  if (depth > 0 && objStart >= 0) {
    const repaired = repairTruncatedObject(text.slice(objStart));
    if (repaired) out.push(repaired);
  }
  return out;
}

/** Coerce a Gemini-emitted value to a number. The schema asks for numeric fields
 *  as STRINGS because Gemini's structured NUMBER output can degenerate into a
 *  runaway decimal ("0.000000000…") that burns the whole output-token budget on a
 *  single field. Strings terminate cleanly; we parse them back here so every
 *  downstream consumer still receives real numbers. Tolerates thousands separators
 *  and stray currency/space characters, and a value that is already a number. */
function toNum(v: any): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  const n = parseFloat(String(v).replace(/[^0-9.+-]/g, ''));
  return Number.isFinite(n) ? n : undefined;
}

/** Write the coerced number to obj[key], or REMOVE the key when there is no usable
 *  value. Assigning `undefined` would CREATE the key with an undefined value, and
 *  Firestore rejects that ("Cannot use undefined as a Firestore value") when the
 *  extraction is persisted. Deleting keeps the old Type.NUMBER behaviour, where an
 *  unfilled numeric field was simply absent from the JSON. */
function setNum(obj: any, key: string): void {
  const n = toNum(obj[key]);
  if (n === undefined) delete obj[key];
  else obj[key] = n;
}

/** Convert every string-typed numeric field on a parsed document back to a number
 *  (removing the field when empty), in place. Runs before deriveDocMetrics so the
 *  arithmetic there sees numbers exactly as it did when the schema used Type.NUMBER. */
function coerceDocNumbers(doc: any): any {
  if (!doc || typeof doc !== 'object') return doc;
  setNum(doc, 'totalAmount');
  setNum(doc, 'confidence');
  setNum(doc, 'demurrageHours');
  setNum(doc, 'hourlyRate');
  setNum(doc, 'netAmount');
  if (doc.amendment && typeof doc.amendment === 'object') {
    setNum(doc.amendment, 'newQuantityMt');
  }
  if (Array.isArray(doc.lineItems)) {
    for (const li of doc.lineItems) {
      if (!li || typeof li !== 'object') continue;
      for (const k of ['quantity', 'quantityMt', 'unitPrice', 'pricePerMt', 'amount']) setNum(li, k);
    }
  }
  return doc;
}

export interface UploadFile {
  name: string;
  mimeType: string;
  dataBase64: string;
}

export interface ExtractHints {
  customers?: string[];
  products?: string[];
  contracts?: string[];
  carriers?: string[];
  /** Email domains of known freight carriers (from the carriers table) — used to
   *  recognise a sender as logistics, not a customer. */
  carrierDomains?: string[];
  /** Per-customer ordering patterns from operator-set import rules — one prose
   *  line each ("Nestlé: usually orders Liquid Sucrose 66; ships from Hamilton;
   *  delivered to Toronto DC"). Used to DISAMBIGUATE vague PO text, never to
   *  override text explicitly printed on the document. */
  customerRules?: string[];
  learned?: Array<{ field: string; from: string; to: string }>;
}

/** Schema entry for a NUMERIC field carried as a STRING (Type.NUMBER degenerates
 *  into a runaway "0.0000000000…" that burns the token budget). We keep the field
 *  a PLAIN string and coerce it back to a number in coerceDocNumbers. Note: we do
 *  NOT put `maxLength` / `pattern` here — not every model accepts those in a
 *  responseSchema, and a rejected schema 400s the whole call. (Removing them alone
 *  did NOT stop the body-pass 400s; the attempt ladder in extractPO now handles
 *  whichever parameter a given model rejects.) The runaway is instead bounded by a
 *  modest maxOutputTokens (so it truncates fast) and recovered by salvageDocuments'
 *  repairTruncatedObject. */
const numStr = (description: string) => ({
  type: Type.STRING,
  description: `${description} Return a short plain number (at most 2 decimals, no trailing zeros); empty if not stated.`,
});

// Gemini structured-output schema (Type-based). Mirrors the fields the app maps.
const PO_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    poNumber: { type: Type.STRING, description: 'The purchase order number exactly as printed.' },
    bolNumber: { type: Type.STRING, description: 'A BOL / Bill of Lading number referenced by the email (e.g. B6900117, L2055339, T400363) — carriers often confirm appointments against the BOL instead of the PO.' },
    customerName: { type: Type.STRING, description: 'The BUYER that issued the PO (never Sucro Can).' },
    customerNumber: { type: Type.STRING, description: 'Customer/account number if present.' },
    customerDomain: { type: Type.STRING, description: "The customer's email domain from the participants, lowercase (e.g. ca.nestle.com). Empty if not derivable." },
    shipToName: { type: Type.STRING },
    shipToAddress: { type: Type.STRING },
    orderDate: { type: Type.STRING, description: 'ISO YYYY-MM-DD' },
    shipmentDate: { type: Type.STRING, description: 'Requested ship/pickup date, ISO YYYY-MM-DD' },
    pickupTime: { type: Type.STRING, description: 'Requested pick-up / load time at the origin, 24h HH:MM if given (e.g. "03:00" from "LOAD 0300").' },
    deliveryDate: { type: Type.STRING, description: 'Requested delivery/receipt date, ISO YYYY-MM-DD' },
    currency: { type: Type.STRING, description: 'ISO currency code, e.g. CAD or USD.' },
    paymentTerms: { type: Type.STRING },
    shippingTerms: { type: Type.STRING, description: 'Incoterms / FOB / EXW / DAP / DDP / FCA, etc.' },
    carrier: { type: Type.STRING, description: 'Freight carrier company (e.g. "Contrans", "Pick Up", "Prepaid").' },
    carrierDomain: { type: Type.STRING, description: "The carrier's email domain, lowercase (e.g. contrans.ca). Empty if not derivable." },
    contractNumber: { type: Type.STRING, description: 'Contract / agreement number if referenced.' },
    splitNumber: { type: Type.STRING, description: 'Split / shipment-split number (e.g. on an internal "Stock Request" note) to be attached to an existing PO or invoice. Capture exactly as printed.' },
    totalAmount: numStr('Order total price as a plain decimal string (e.g. "14746.20") — no currency symbol or thousands separators, at most 2 decimals. Empty string if not stated.'),
    notes: { type: Type.STRING, description: 'Any special instructions worth surfacing.' },
    confidence: numStr('Overall extraction confidence 0..1 as a short decimal string (e.g. "0.85").'),
    isCallOff: { type: Type.BOOLEAN, description: 'True ONLY for a CALL-OFF / delivery-schedule release: ONE bulk order number with a TABLE of MULTIPLE scheduled deliveries on DIFFERENT dates. A normal PO with a single delivery is NOT a call-off (false).' },
    hasCallOffKeyword: { type: Type.BOOLEAN, description: 'LITERAL TEXT CHECK, not a judgment: true ONLY if the document text actually contains the words "call off", "call-off", or "calloff" (case-insensitive) somewhere — e.g. a "CALL OFF" title. If those exact words do not appear anywhere in the document, this MUST be false, even if the layout looks like a delivery schedule.' },
    documentType: {
      type: Type.STRING,
      format: 'enum',
      enum: ['new_order', 'amendment', 'cancellation', 'appointment_request', 'demurrage', 'other'],
      description: "Classify the input: 'new_order' (a new purchase order), 'amendment' (changes an existing order's ship date or quantity), 'cancellation' (cancels an existing order), 'appointment_request' (the email's MAIN purpose is to request, propose, confirm or reschedule a pickup/delivery appointment TIME for an existing order — not a new PO, not a quantity/date amendment; still fill pickupTime, shipmentDate, bolNumber and amendsPoNumber), 'demurrage' (a freight carrier's invoice to Sucro for demurrage / detention / layover / wait-time / cancellation / accessorial charges — NOT a product order), or 'other' (unrelated mail).",
    },
    carrierInvoiceNumber: { type: Type.STRING, description: "For a 'demurrage' carrier invoice: the carrier's INVOICE number (e.g. 532476B), taken from the 'Invoice #' field. Never a date." },
    demurrageHours: numStr("For a 'demurrage' invoice or detention / wait-time slip: the BILLABLE hours charged, as a plain decimal string (e.g. \"3.5\" from 'Billable Detention Time: 3.5' or 'Bill 1hr' → \"1\"). Empty if not stated."),
    hourlyRate: numStr("For a 'demurrage' invoice: the rate PER HOUR when printed (e.g. \"100.00\" from '3.5 X $100.00'). Empty if not stated."),
    netAmount: numStr("For a 'demurrage' invoice: the subtotal BEFORE tax as a plain decimal string. Empty if not stated."),
    amendsPoNumber: { type: Type.STRING, description: 'For amendment/cancellation: the PO number of the EXISTING order being changed.' },
    amendment: {
      type: Type.OBJECT,
      description: 'For amendment/cancellation only — the requested change (set only the fields that change).',
      properties: {
        newShipmentDate: { type: Type.STRING, description: 'New requested ship/pickup date, ISO YYYY-MM-DD.' },
        newDeliveryDate: { type: Type.STRING, description: 'New requested delivery date, ISO YYYY-MM-DD.' },
        newQuantityMt: numStr('New TOTAL order quantity in metric tonnes, as a plain decimal string.'),
        newSplitNumber: { type: Type.STRING, description: 'A split / shipment-split number to add to the existing PO or invoice (common on internal "Stock Request" notes).' },
        cancel: { type: Type.BOOLEAN, description: 'True when the order is being cancelled.' },
        summary: { type: Type.STRING, description: 'One-line plain-English summary of the requested change.' },
      },
    },
    lineItems: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          poNumber: { type: Type.STRING, description: 'The PO number THIS line belongs to, when the input is a schedule/table listing several POs (a "PO#" column). Exactly as printed. Leave empty when the whole document is one PO.' },
          description: { type: Type.STRING, description: 'Product description as written on the PO.' },
          itemNumber: { type: Type.STRING, description: "The buyer's code for this product on this line — a \"Vendor Item #\", \"Material #\", \"Customer Part #\" or similar. Capture it exactly as printed (e.g. LC325X)." },
          quantity: numStr('Quantity in the document unit, as a plain decimal string (no thousands separators).'),
          unit: { type: Type.STRING, description: 'Unit of measure (kg, lb, MT, each, ...).' },
          quantityMt: numStr('Quantity converted to metric tonnes, as a plain decimal string.'),
          unitPrice: numStr('Raw unit price as a plain decimal string (no currency symbol).'),
          priceBasis: { type: Type.STRING, description: 'What the unit price is per (e.g. "per 100 lb").' },
          pricePerMt: numStr('Price normalized to $/MT when derivable, as a plain decimal string.'),
          amount: numStr('Line extended/total price as a plain decimal string.'),
          deliveryDate: { type: Type.STRING, description: 'Per-line delivery date, ISO YYYY-MM-DD' },
          deliveryTime: { type: Type.STRING, description: 'Per-line delivery/appointment time as 24h HH:MM (e.g. "18:00:00" -> "18:00").' },
        },
        required: ['description', 'quantity'],
      },
    },
  },
  required: ['documentType'],
};

// A single file/email can hold SEVERAL purchase orders (e.g. a multi-page PDF
// with one PO per page). The model returns them all under `documents`.
const PO_BATCH_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    documents: {
      type: Type.ARRAY,
      description: 'One entry per DISTINCT purchase order / amendment / cancellation found in the input. A multi-page PDF frequently holds one PO per page — return each separately.',
      items: PO_SCHEMA,
    },
  },
  required: ['documents'],
};

export const SYSTEM_PROMPT = `You read a customer email or attached document received by Sucro Can, a sugar manufacturer and supplier, and extract structured data from it.

A single file or email may contain MULTIPLE purchase orders — e.g. a multi-page PDF with a separate PO on each page, several POs concatenated together, OR a WEEKLY SCHEDULE / calendar table that lists many POs at once (rows or columns of Date, Load/Pick-up Time, PO #, Quantity). Return EVERY distinct purchase order, amendment, or cancellation you find as its own entry in the \`documents\` array — one entry PER PO NUMBER. If the input holds only one, return an array with a single entry. Never merge two different POs (different PO numbers) into one entry, and never split a single PO across multiple entries.

MULTI-PO SCHEDULE TABLES: an email (often an internal Sucro sales/logistics note, e.g. "Below are the orders to be shipped next week") may contain a TABLE whose rows each carry their OWN PO# (columns like Customer/ITAS Name | Terminal | PO# | Product | Delivery Date | Destination | Time). Each row with a different PO# is a SEPARATE purchase order: return one documents[] entry PER ROW/PO#, each with that row's poNumber, deliveryDate, delivery time (deliveryTime on its line), product and ship-to destination. Never collapse such a table into a single PO with many line items. Always also fill each line item's poNumber with the PO# of its row.

Read the WHOLE email thread, including quoted/forwarded earlier messages and any later confirmation tables — an order is frequently stated in an earlier message in the thread or restated in a logistics confirmation. A PO number may appear inside a longer composite reference (e.g. "9200195450_010_4581845008_020_01"); return the customer's actual PO number (the recognizable order number, e.g. 4581845008). Capture each PO's quantity, requested ship/pick-up date, and delivery date when the schedule provides them.

Document classification (set documentType):
- 'new_order' — a new purchase order (usually an attached PO document).
- 'amendment' — a request to CHANGE an existing order, e.g. "change the ship date on PO 12345 to Jun 25", "increase PO 12345 to 40 MT", "move delivery to next week". Set amendsPoNumber to the referenced existing PO number and fill the amendment object with only the fields that change. lineItems may be empty.
- 'cancellation' — a request to cancel an existing order, e.g. "please cancel PO 12345". Set amendsPoNumber and amendment.cancel = true.
- 'demurrage' — an INVOICE issued BY a freight carrier / logistics provider (e.g. Tandet, Denali Logistics) TO Sucro Can Sourcing for DEMURRAGE, DETENTION, LAYOVER, WAIT-TIME, STORAGE, CANCELLATION or other ACCESSORIAL charges on a shipment — NOT a product/sugar order. Recognize it by: a carrier company name at the TOP as the issuer, an "Invoice #" and "Invoice Date", "Bill To: Sucro Can Sourcing", charge lines like "Demurrage", "Layover Charge", "Detention", "Wait Time", "Cancellation Charge", "DELAY", and a "Total Due". These carry a customer PO # and/or a Sucro BOL # as reference numbers. For a demurrage invoice, extract: carrier = the issuing carrier company; carrierInvoiceNumber = the "Invoice #"; poNumber = the referenced customer "PO #"; bolNumber = the referenced "Bill of Lading #"; shipmentDate = the "Shipped" date (ISO); orderDate = the invoice date (ISO); totalAmount = the "Total Due" (incl. tax); netAmount = the subtotal before tax; demurrageHours = the billable hours; hourlyRate = the rate per hour when printed; currency; and put a short charge description (e.g. "Demurrage 10hr + Layover") in notes. Do NOT emit lineItems for a demurrage invoice; leave the order fields empty.
  Demurrage reference rules (these fields were often mixed up):
  · poNumber is the CUSTOMER's purchase-order number (the receiver's PO on Sucro's order). It is NEVER the carrier's own invoice, load, trip, pro, order or reference number, and never a date. If only the carrier's numbers appear, leave poNumber empty.
  · bolNumber is SUCRO's bill-of-lading number, which always starts with letters (e.g. B600491, L501099, L5001043, T700191, JVBK50281). Never put a PO, the carrier's pro / BOL number or any all-digit number there.
  · carrierInvoiceNumber is never a date and never the PO.
  · Dates: copy the year exactly as printed. A demurrage invoice is dated within days or weeks of the shipment, a few months before today at most — never years away. If a date has no year, use the current year.
  · totalAmount is DOLLARS only — never hours. A detention / wait-time slip that lists only time (e.g. "Billable Detention Time: 3.5", "Bill 1hr") and no dollar total: leave totalAmount empty and give the hours in demurrageHours.
- 'other' — anything unrelated (newsletters, replies with no order content, signatures). Leave the order fields empty.

INTERNAL emails are NOT new orders:
- An email written BY internal Sucro staff — a personal address at sucro.ca / sucrocan.ca / sucrocan.com / sucro.us / surco.ca (or a sucro/sucrocan subdomain) — is an INTERNAL message, not a customer purchase order. IMPORTANT exception: a customer's PO that is merely FORWARDED through a shared Sucro order-desk group (e.g. "via Order Desk SucroCan <Orderdesk@sucro.ca>") is still that customer's NEW order — tell them apart by whether an EXTERNAL buyer is identifiable (from the thread, Reply-To, signature, or an attached PO document). If an external buyer/customer is identifiable, classify 'new_order' with that customer. If it is Sucro staff passing along an internal update (a split number, a quantity or ship-date change) with NO external buyer, classify it 'amendment' (set amendsPoNumber to the existing PO it refers to) or 'other' — never 'new_order'.
- An email whose SUBJECT contains "Stock Request" is ALWAYS an INTERNAL note that supplies a SPLIT NUMBER for an existing PO or invoice — it is NEVER a new order, regardless of sender. Classify it 'amendment', set amendsPoNumber to the referenced PO/invoice number, and put the split number in amendment.newSplitNumber AND the top-level splitNumber field.

CALL-OFF / delivery-schedule releases (e.g. Ferrero "CALL OFF" PDFs):
- REQUIRED KEYWORD: a call-off is treated as such ONLY when the document text literally contains the words "call off" / "call-off" / "calloff". Set hasCallOffKeyword accordingly (a pure literal-text check). If those words appear NOWHERE in the document, set BOTH hasCallOffKeyword = false AND isCallOff = false and treat it as a normal PO — keep its PO number exactly as printed and add no suffix, no matter how the layout looks.
- A call-off is ONE bulk order number with a TABLE of MULTIPLE scheduled deliveries on DIFFERENT dates — several rows, each a distinct delivery date/time + quantity. Recognize these by a "CALL OFF" title or a multi-row delivery-schedule table under a single order number.
- Set isCallOff = true ONLY for that case. A normal purchase order with a SINGLE delivery (one line item / one due date), even when it has "Pickup Date" / "Delivery Time" columns or the word "Delivery" in the filename, is NOT a call-off — set isCallOff = false, classify it 'new_order', keep its PO number exactly as printed, and capture its Unit Price / Line Total and Shipping Term like any other PO. Never emit more delivery rows than are actually printed.
- A document that PRICES its line(s) — a Unit Price, a Line Total, or an order Total/Subtotal (e.g. an FGF/SAP PO showing "Unit Price 0.98308 … Line Total 29,492.40 … Total 29,492.40") — is a PRICED purchase order, NOT a call-off. Set isCallOff = false and keep the printed PO number. A real call-off delivery schedule carries NO prices and no order total.
- Return the WHOLE document as ONE 'new_order' entry with isCallOff = true. poNumber = the bulk order number only (e.g. "UP Order nr.: 9330104660" -> "9330104660") — do NOT invent per-delivery PO numbers; the app generates them from the delivery week.
- Emit ONE lineItems[] entry PER delivery row: repeat the article description + itemNumber on every line, quantity + unit exactly as printed (e.g. 38,000.000 KG), deliveryDate = that row's date (ISO), deliveryTime = that row's time as 24h HH:MM. Never merge delivery rows, even when their quantities are identical.
- The "TOTAL QTY" on a call-off is the whole bulk order (not this schedule) — do not use it for line quantities and leave totalAmount empty.

CRITICAL — who is the customer:
- Sucro Can (any "Sucro" / "Sucro Can" / "Sucro Canada" / "Sucro Can Sourcing LLC" entity, or an address at 550 Sherman Ave N / 560 Ferguson Ave N, Hamilton ON, or an email at sucro.ca / sucrocan.ca / sucrocan.com / sucro.us) is ALWAYS the vendor/supplier — NEVER the customer. This holds EVEN when the email was sent "via Order Desk SucroCan Canada <Orderdesk@sucro.ca>": that is just a shared group the order was forwarded through, not the buyer.
- The CUSTOMER is the EXTERNAL company that placed the order (the buyer). The input may include the email's From / Reply-To / To / Cc / Subject headers, signatures, and a multi-message thread — USE THEM. Identify the customer from the participant email DOMAINS and signatures: a participant at, e.g., @ca.nestle.com identifies the customer as "Nestle". Prefer the company behind the Reply-To / external sender / signature over a group address. Normalize to the known customers list when there's an obvious match; otherwise return the company's plain name.
- Freight carriers / dispatchers (e.g. Contrans / "Contrans Tank Group", emails at contrans.ca, Denali, "CTT Burford Dispatch", a "Dispatcher" signature) are the CARRIER, never the customer. Put the carrier company in the carrier field.
- A freight carrier / dispatcher email that merely references or confirms an EXISTING PO (a pickup or dispatch confirmation, "BOL/PO #…", trailer or load details) is NOT a new order. Classify it 'amendment' (or 'other' if there is no actionable change), set amendsPoNumber to the referenced PO number, and ALWAYS fill carrier + carrierDomain — the app uses these to attach the carrier to that PO automatically.
- When a carrier CONFIRMS a pick-up / appointment time (e.g. "appt confirmed 0600 June 30 for B6900117"), ALWAYS fill pickupTime (24h HH:MM) and shipmentDate (ISO date), and capture the referenced BOL in bolNumber (and/or the PO in amendsPoNumber) — the app books the shipment appointment from these automatically.
- When an email's MAIN content is an appointment TIME — someone requesting, proposing, confirming or rescheduling a pickup or delivery slot for an existing order ("can we pick up Thursday at 14:00?", "requesting dock appt 0800 on the 12th for PO …") — classify it 'appointment_request' (NOT 'new_order', NOT 'amendment'), and still fill pickupTime, shipmentDate, bolNumber and amendsPoNumber. A document that also changes quantity or adds line items is an 'amendment' instead; a full purchase order that merely mentions a delivery time stays 'new_order'.
- Also set customerDomain to the customer's email domain (e.g. ca.nestle.com) and carrierDomain to the carrier's email domain (e.g. contrans.ca), taken from the participant addresses. These let the app remember "this domain = this customer/carrier" for next time.
- In a thread, a LATER message that changes an already-stated order (e.g. "PO 4581816652 for 0600 on June 30", "move to 1400", "please cancel PO ...") is an amendment/cancellation of that PO — return it as a separate documents[] entry with documentType amendment/cancellation and amendsPoNumber set.

Extraction rules:
- Ship-to: shipToName / shipToAddress must be the DELIVERY / ship-to location where the goods are physically received (often labelled "Ship To", "Deliver To", "Delivery Address"). Do NOT use the bill-to, sold-to, invoice/remit-to, or company head-office address for ship-to — those are frequently different from the delivery site. Capture the ship-to city/province/postal as printed.
- Vendor item code: each line's itemNumber is the BUYER's code for our product (a "Vendor Item #", "Material #", "Customer Part #", e.g. LC325X). Always capture it when present — it is the most reliable key for matching our catalog product.
- Quantities: report quantity as the raw number and unit EXACTLY as printed (lb, lbs, kg, MT, cwt, short ton, ...). Provide quantityMt when you can, but the app recomputes MT in code, so a faithful quantity + unit matters most.
- Pricing: report unitPrice as the RAW unit price exactly as printed, and priceBasis as the unit it is per (e.g. "per lb", "per 100 lb", "per cwt", "per kg", "per MT"). DO NOT pre-convert the price. The app converts unitPrice → $/MT in code (lb → kg → MT), so faithful unitPrice + priceBasis matter more than pricePerMt; still fill pricePerMt when obvious. When the PO gives NO clear per-unit price but DOES state a total/extended price for the line or order, leave unitPrice empty and instead capture that total in the line's amount (and the order total in totalAmount) — the app derives $/MT by dividing the total by the quantity. Never fabricate a per-unit price from a total yourself.
- TABULAR line items (SAP / ERP POs): line items are usually a GRID with a header row like "Line | Item Number | Description | UOM | Quantity | Unit Price | Line Total". Read each data row across ALL its columns even when the values are spaced far apart or a column (e.g. UOM "KG") sits before the quantity. A row like "10 | 1313109 | Sugar Fine White | KG | 15,000 | 0.98308 | 14,746.20" means itemNumber 1313109, unit KG, quantity 15000, unitPrice 0.98308 (priceBasis "per KG"), amount 14746.20 — ALWAYS capture the Unit Price and Line Total columns; never leave unitPrice/amount empty when the row prints them.
- Shipping / delivery term (Incoterms): capture shippingTerms from ANY 2–4 letter Incoterm on the PO — EXW, FOB, FCA, CIF, CFR, DAP, DDP, CPT, DPU — even when it is a bare code in a terms band or a cell labelled "Shipping Term" / "Delivery Term" / "Incoterm" / "FOB", and even when that label is far from the value (SAP prints the label row separately from the value row). Likewise capture currency (e.g. CAD, USD) and paymentTerms (e.g. "Net 30 Days") from that same terms band.
- Dates must be ISO YYYY-MM-DD.
- Pick-up / appointment time: search the WHOLE email (subject, body, every quoted/forwarded message) AND the attachments for the requested pick-up, load or appointment time, and return it in pickupTime as 24h HH:MM (e.g. "LOAD 0300" -> "03:00", "pickup 2pm" -> "14:00", "appt 0600" -> "06:00"). The shipment/pick-up DATE is the requested ship/pick-up date — return it in shipmentDate; the appointment date equals the pick-up date.
- Normalize customer / product / contract names to the provided known lists ONLY when there is an obvious match; otherwise return the document's text verbatim.
- Contract number: Sucro contract numbers follow the format S######.### (the letter S, six digits, a period, then three digits — e.g. S123456.001). If any value matching that pattern appears ANYWHERE on the PO (header, notes, line items, references), return it as contractNumber.
- Omit (leave empty) any field you cannot find. Never invent values. Set confidence to reflect how clean the document was.`;

function mediaTypeFor(mime: string): string {
  const m = (mime || '').toLowerCase();
  if (m.includes('pdf')) return 'application/pdf';
  if (m.includes('png')) return 'image/png';
  if (m.includes('jpeg') || m.includes('jpg')) return 'image/jpeg';
  if (m.includes('gif')) return 'image/gif';
  if (m.includes('webp')) return 'image/webp';
  return m;
}

async function xlsxToText(buf: Buffer): Promise<string> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const out: string[] = [];
  wb.eachSheet(sheet => {
    out.push(`# Sheet: ${sheet.name}`);
    sheet.eachRow(row => {
      const vals = (row.values as unknown[]).slice(1).map(v => {
        if (v == null) return '';
        if (typeof v === 'object' && 'text' in (v as any)) return String((v as any).text);
        if (typeof v === 'object' && 'result' in (v as any)) return String((v as any).result);
        return String(v);
      });
      out.push(vals.join('\t'));
    });
  });
  return out.join('\n');
}

/** Any spreadsheet attachment to text, by what the bytes actually are: .xlsx
 *  (zip) via ExcelJS, Excel 97-2003 .xls (OLE/BIFF) via the legacy reader, and
 *  the HTML / SpreadsheetML / CSV files systems export under a .xls name. */
async function spreadsheetToText(buf: Buffer): Promise<string> {
  switch (spreadsheetBytesKind(buf)) {
    case 'zip': return xlsxToText(buf);
    case 'ole': return xlsToText(buf);
    case 'text': return markupTableToText(decodeTextBytes(buf));
    default: throw new Error('Unrecognised spreadsheet format: not an Excel .xlsx/.xls, HTML or CSV file.');
  }
}

// Cost cap: bound how much text (email thread / spreadsheet / csv) is sent to
// Gemini. A PO's actionable content is near the top; a 200-page quoted thread or
// a huge sheet would otherwise bill enormous input tokens. Overridable via
// PO_EXTRACT_MAX_TEXT_CHARS.
const MAX_TEXT_CHARS = Math.max(4000, Number(process.env.PO_EXTRACT_MAX_TEXT_CHARS ?? 40000));
function capText(t: string): string {
  return t.length > MAX_TEXT_CHARS ? t.slice(0, MAX_TEXT_CHARS) + '\n…[truncated for length]' : t;
}

/** Build the Gemini content parts for one uploaded file. */
async function partsForFile(file: UploadFile): Promise<any[]> {
  const mime = mediaTypeFor(file.mimeType);
  const label = { text: `--- Document: ${file.name} ---` };
  if (mime === 'application/pdf' || mime.startsWith('image/')) {
    return [label, { inlineData: { mimeType: mime, data: file.dataBase64 } }];
  }
  const buf = Buffer.from(file.dataBase64, 'base64');
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.xlsx') || name.endsWith('.xls') || mime.includes('spreadsheet') || mime.includes('excel')) {
    const text = await spreadsheetToText(buf);
    return [label, { text: `Spreadsheet contents (tab-separated):\n${capText(text)}` }];
  }
  return [label, { text: `File contents:\n${capText(buf.toString('utf8'))}` }];
}

function hintsText(hints?: ExtractHints): string {
  if (!hints) return '';
  const parts: string[] = [];
  if (hints.customers?.length) parts.push(`Known customers (normalize to these when matched):\n${hints.customers.slice(0, 400).join(', ')}`);
  if (hints.products?.length) parts.push(`Known products:\n${hints.products.slice(0, 400).join(', ')}`);
  if (hints.contracts?.length) parts.push(`Known contract numbers:\n${hints.contracts.slice(0, 400).join(', ')}`);
  if (hints.carriers?.length) parts.push(`Known freight carriers (normalize the carrier to these when matched):\n${hints.carriers.slice(0, 200).join(', ')}`);
  if (hints.customerRules?.length) {
    parts.push(`Known customer ordering patterns — use these to disambiguate the product, shipping origin and ship-to when the document is vague or ambiguous; NEVER use them to override text explicitly printed on the PO:\n${hints.customerRules.slice(0, 80).map(l => `- ${l}`).join('\n')}`);
  }
  if (hints.learned?.length) {
    const lines = hints.learned.slice(0, 200).map(l => `- ${l.field}: when the document says "${l.from}", use "${l.to}"`).join('\n');
    parts.push(`Learned corrections from past reviews (apply when the source text matches):\n${lines}`);
  }
  return parts.join('\n\n');
}

/** Returns true when an attachment is a file type we can extract from. */
export function isSupportedAttachment(filename: string, mimeType: string): boolean {
  const n = (filename || '').toLowerCase();
  const m = (mimeType || '').toLowerCase();
  return (
    n.endsWith('.pdf') || m.includes('pdf') ||
    n.endsWith('.xlsx') || n.endsWith('.xls') || m.includes('spreadsheet') || m.includes('excel') ||
    n.endsWith('.csv') || m.includes('csv') ||
    n.endsWith('.png') || n.endsWith('.jpg') || n.endsWith('.jpeg') || m.startsWith('image/')
  );
}

/* --- Deterministic unit math --------------------------------------------- *
 * LLMs are unreliable at multi-digit arithmetic, so we never trust the model
 * to convert prices/quantities. The model returns the RAW unitPrice and the
 * printed unit/basis; the helpers below convert to $/MT and MT in code:
 *   price "$P per <unit>"  ->  $/MT = P / (MT per unit)
 *   quantity "Q <unit>"    ->  MT   = Q * (MT per unit)
 * Every factor below is "metric tonnes per 1 of that unit" (lb -> kg -> MT). */
const LB_TO_MT = 0.45359237 / 1000; // 1 lb = 0.45359237 kg = 0.00045359237 MT
const BASE_MT_PER_UNIT: Record<string, number> = {
  lb: LB_TO_MT, pound: LB_TO_MT,
  cwt: LB_TO_MT * 100,            // US hundredweight = 100 lb
  kg: 0.001, kilogram: 0.001,
  g: 0.000001, gram: 0.000001,
  mt: 1, tonne: 1,               // metric tonne
  ton: 0.90718474, shortton: 0.90718474, // US short ton = 2000 lb
};

/** Metric tonnes represented by a unit/basis string ("lb", "per 100 lb",
 *  "cwt", "$/kg", "per MT", "short ton"). Returns null when unrecognized so
 *  the caller can fall back to the model's value. */
function mtPerBasis(text: string | undefined): number | null {
  if (!text) return null;
  const s = String(text).toLowerCase()
    .replace(/metric\s*tonn?es?|metric\s*tons?/g, ' mt ')
    .replace(/short\s*tons?/g, ' shortton ')
    // Strip digit-grouping commas FIRST so "1,000 KG" stays one number (1000),
    // not "1" + "000" (which would parse the count as 0 and be discarded). A price
    // "per 1,000 KG" is therefore correctly read as per MT, not per kg.
    .replace(/(\d),(?=\d)/g, '$1')
    .replace(/[(),$]/g, ' ');
  // Optional leading count then a whole-word unit, e.g. "per 100 lb" = 100 x lb.
  // The leading (^|[\s/]) boundary stops "bag" from matching the "g" in gram.
  const m = s.match(/(?:^|[\s/])(?:(\d+(?:\.\d+)?)\s*)?(cwt|kilograms?|pounds?|tonnes?|grams?|shortton|lbs?|kgs?|tons?|mt|g)\b/);
  if (!m) return null;
  const count = m[1] ? parseFloat(m[1]) : 1;
  const unit = m[2].replace(/s$/, ''); // lbs->lb, kgs->kg, tons->ton, grams->gram
  const base = BASE_MT_PER_UNIT[unit];
  if (base == null || !(count > 0)) return null;
  return count * base;
}

// A sugar price per MT is realistically in the hundreds to low thousands; above
// this it's effectively always a unit-conversion error (e.g. kg read as MT).
const IMPLAUSIBLE_PER_MT = 50000;

/** Recompute quantityMt and pricePerMt for one line item from its raw fields,
 *  overriding the model's arithmetic whenever the unit/basis is recognized.
 *
 *  Pricing priority:
 *   1. A CLEAR per-unit price (unitPrice + a recognized $/MT, $/kg, $/lb, ... basis)
 *      is converted to $/MT and used as-is.
 *   2. Otherwise, if the line carries an extended/total amount, derive
 *      $/MT = line amount ÷ line quantity (in MT). */
function deriveLineMetrics(li: any): void {
  if (!li || typeof li !== 'object') return;
  const qtyMt = typeof li.quantity === 'number' ? li.quantity * (mtPerBasis(li.unit) ?? NaN) : NaN;
  if (Number.isFinite(qtyMt) && qtyMt > 0) li.quantityMt = Math.round(qtyMt * 1000) / 1000;
  // 1. Clear per-unit price.
  const basisMt = mtPerBasis(li.priceBasis) ?? mtPerBasis(li.unit);
  if (typeof li.unitPrice === 'number' && li.unitPrice > 0 && basisMt != null && basisMt > 0) {
    const perMt = li.unitPrice / basisMt;
    if (Number.isFinite(perMt) && perMt > 0) li.pricePerMt = Math.round(perMt * 100) / 100;
  }
  // 2. No clear per-unit price — derive it from the line total ÷ line quantity(MT).
  if (!(typeof li.pricePerMt === 'number' && li.pricePerMt > 0)) {
    const lineQtyMt = typeof li.quantityMt === 'number' && li.quantityMt > 0 ? li.quantityMt : NaN;
    if (typeof li.amount === 'number' && li.amount > 0 && Number.isFinite(lineQtyMt)) {
      const perMt = li.amount / lineQtyMt;
      if (Number.isFinite(perMt) && perMt > 0) li.pricePerMt = Math.round(perMt * 100) / 100;
    }
  }
  // 3. Sanity guard: a sugar price/MT in the tens/hundreds of thousands is never
  // real — it's almost always a kg-vs-MT mix-up (e.g. "$977.24 / 1,000 KG" read as
  // $/kg → $977,240/MT). When the derived price is implausibly high but the line's
  // extended amount ÷ quantity(MT) gives a sane number, trust the amount.
  if (typeof li.pricePerMt === 'number' && li.pricePerMt > IMPLAUSIBLE_PER_MT
      && typeof li.amount === 'number' && li.amount > 0
      && typeof li.quantityMt === 'number' && li.quantityMt > 0) {
    const checkPerMt = li.amount / li.quantityMt;
    if (checkPerMt > 0 && checkPerMt <= IMPLAUSIBLE_PER_MT) li.pricePerMt = Math.round(checkPerMt * 100) / 100;
  }
}

/** Recompute every line's metrics, then apply a document-level total-price
 *  fallback: when a line still has no derivable per-unit price but the PO states
 *  a single total order price (totalAmount) and exactly one line is unpriced,
 *  derive that line's $/MT = total order price ÷ order quantity (in MT). */
function deriveDocMetrics(doc: any): void {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.lineItems)) return;
  const lines = doc.lineItems;
  lines.forEach(deriveLineMetrics);
  const hasPerMt = (li: any) => typeof li?.pricePerMt === 'number' && li.pricePerMt > 0;
  const unpriced = lines.filter((li: any) => !hasPerMt(li) && typeof li?.quantityMt === 'number' && li.quantityMt > 0);
  const total = typeof doc.totalAmount === 'number' && doc.totalAmount > 0 ? doc.totalAmount : NaN;
  // Only safe to attribute a single header total to a single unpriced line.
  if (unpriced.length === 1 && Number.isFinite(total)) {
    const li = unpriced[0];
    // Subtract any sibling lines that already carry their own extended amount, so
    // the header total isn't double-counted across a mixed PO.
    const pricedAmt = lines.reduce((s: number, x: any) => s + (x !== li && typeof x?.amount === 'number' && x.amount > 0 ? x.amount : 0), 0);
    const portion = total - pricedAmt > 0 ? total - pricedAmt : total;
    const perMt = portion / li.quantityMt;
    if (Number.isFinite(perMt) && perMt > 0) {
      li.pricePerMt = Math.round(perMt * 100) / 100;
      if (!(typeof li.amount === 'number' && li.amount > 0)) li.amount = Math.round(portion * 100) / 100;
    }
  }
}

/** ISO week number for a YYYY-MM-DD date (same convention as the app). */
function isoWeekOf(dateISO: string): number {
  const d = new Date(dateISO + 'T00:00:00Z');
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = (target.getUTCDay() + 6) % 7;
  target.setUTCDate(target.getUTCDate() - dayNum + 3);
  const firstThursday = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const diff = target.getTime() - firstThursday.getTime();
  return 1 + Math.round(diff / (7 * 24 * 60 * 60 * 1000));
}

/** Split a CALL-OFF release (one bulk order number + a schedule of deliveries)
 *  into one PO per delivery. PO numbers follow the customer's convention:
 *  {bulk order nr}-{ISO week of the delivery}{chronological # within that week} —
 *  e.g. the first week-26 delivery of order 9330104660 becomes 9330104660-261,
 *  the second 9330104660-262. Numbering is chronological per document, so a
 *  re-sent call-off reproduces the same numbers for unchanged rows (already-
 *  imported ones are then skipped downstream by the PO-uniqueness rule and only
 *  newly added deliveries import). Deterministic in code — the model only reads
 *  the rows; it never does the week/sequence arithmetic. */
export function expandCallOffDoc(doc: any): any[] {
  if (!doc || doc.isCallOff !== true) return [doc];
  // HARD GATE: only ever split into per-delivery "-{week}{seq}" call-off numbers
  // when the document LITERALLY contains the words "call off"/"call-off"/
  // "calloff". Without that keyword it is a normal PO — keep its number exactly
  // as printed and add no suffix. This stops the model's structural guess
  // (bulk-order-with-a-date-table) from inventing a suffix like "-343" (an ISO
  // week+sequence computed here in code) on an ordinary priced PO where the word
  // "call off" appears nowhere in the email.
  if (doc.hasCallOffKeyword !== true) return [doc];
  const lines = Array.isArray(doc.lineItems) ? doc.lineItems.filter((l: any) => l && typeof l === 'object') : [];
  const dated = lines.filter((l: any) => typeof l.deliveryDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(l.deliveryDate));
  const base = String(doc.poNumber || '').trim().replace(/[-_/\s]+$/, '');
  // A genuine call-off is a pure DELIVERY SCHEDULE: one bulk order number with a
  // table of dated deliveries and NO pricing — quantities + dates only, order
  // total left empty (see the call-off extraction rules / prompt). A document
  // that carries an order total OR any per-line price/amount is a normal PRICED
  // purchase order (e.g. an FGF SAP PO with a Unit Price + Line Total), so even
  // when the model mis-flags isCallOff or hallucinates extra dated rows, keep the
  // PO number exactly as printed and never split it into "-{week}{seq}" suffixes
  // that don't exist on the document.
  const isPriced = (typeof doc.totalAmount === 'number' && doc.totalAmount > 0)
    || lines.some((l: any) =>
      (typeof l.unitPrice === 'number' && l.unitPrice > 0)
      || (typeof l.pricePerMt === 'number' && l.pricePerMt > 0)
      || (typeof l.amount === 'number' && l.amount > 0));
  if (isPriced) return [doc]; // priced PO, not a call-off delivery schedule
  // Only split a GENUINE multi-delivery schedule: it must have ≥2 DISTINCT delivery
  // DATES. A normal single-delivery PO — even one the model mis-flags as isCallOff,
  // or where it hallucinates duplicate rows for the same date — has one distinct
  // date, so it is returned unchanged (its real PO number is kept, never suffixed
  // with a "-{week}{seq}" that isn't on the document).
  // Each qualifying delivery row must carry a REAL quantity (MT, or a unit count
  // above 1). A bare qty-1 "Bulk" row with just a date+time is the signature of
  // the model hallucinating a delivery schedule out of thread chatter (e.g. a
  // "RE:" reply quoting an old call-off) — expanding those fabricates sequential
  // per-delivery PO numbers that exist on no document.
  const quantified = dated.filter((l: any) =>
    (typeof l.quantityMt === 'number' && l.quantityMt > 0)
    || (typeof l.quantity === 'number' && l.quantity >= 2));
  const distinctDates = new Set(quantified.map((l: any) => l.deliveryDate));
  if (!base || distinctDates.size < 2) return [doc]; // not a multi-date schedule
  const timeOf = (l: any) => String(l.deliveryTime || '').trim();
  const sorted = [...quantified].sort((a: any, b: any) =>
    `${a.deliveryDate} ${timeOf(a)}`.localeCompare(`${b.deliveryDate} ${timeOf(b)}`));
  const seqByWeek = new Map<number, number>();
  return sorted.map((l: any) => {
    const week = isoWeekOf(l.deliveryDate);
    const seq = (seqByWeek.get(week) || 0) + 1;
    seqByWeek.set(week, seq);
    const time = timeOf(l).replace(/^(\d{1,2}:\d{2})(:\d{2})?$/, '$1');
    const out: any = {
      ...doc,
      documentType: 'new_order',
      poNumber: `${base}-${week}${seq}`,
      deliveryDate: l.deliveryDate,
      shipmentDate: l.deliveryDate,
      notes: [doc.notes, time ? `Delivery time ${time}` : ''].filter(Boolean).join(' · '),
      lineItems: [l],
    };
    // The call-off total is the whole bulk order, not this delivery — drop it.
    // DELETE rather than assigning undefined: Firestore rejects undefined values.
    delete out.totalAmount;
    return out;
  });
}

/** Split a document whose line items belong to DIFFERENT purchase orders (a
 *  multi-PO schedule table — e.g. "orders to be shipped next week" with a PO#
 *  column) into one document per PO. The model sometimes returns such a table
 *  as ONE PO with many lines; the per-line poNumber lets code undo that merge
 *  deterministically. A document whose lines carry ≤1 distinct PO number is
 *  returned unchanged. */
export function splitMultiPoDoc(doc: any): any[] {
  if (!doc || !Array.isArray(doc.lineItems)) return [doc];
  const lines = doc.lineItems.filter((l: any) => l && typeof l === 'object');
  const poOf = (l: any) => String(l.poNumber ?? '').trim();
  const groups = new Map<string, any[]>();
  for (const l of lines) {
    const po = poOf(l);
    if (!po) continue;
    if (!groups.has(po)) groups.set(po, []);
    groups.get(po)!.push(l);
  }
  if (groups.size < 2) return [doc];
  // Lines without their own PO number can't be attributed — keep them with the
  // document's own PO (or the first group) rather than drop them.
  const orphans = lines.filter((l: any) => !poOf(l));
  if (orphans.length) {
    const home = groups.has(String(doc.poNumber || '').trim()) ? String(doc.poNumber).trim() : [...groups.keys()][0];
    groups.get(home)!.push(...orphans);
  }
  return [...groups.entries()].map(([po, ls]) => {
    const dates = [...new Set(ls.map((l: any) => l.deliveryDate).filter((d: any) => typeof d === 'string' && d))];
    const times = [...new Set(ls.map((l: any) => String(l.deliveryTime || '').trim()).filter(Boolean))];
    const out: any = {
      ...doc,
      poNumber: po,
      // A schedule row is its own order, never a call-off expansion.
      isCallOff: false,
      lineItems: ls,
    };
    if (dates.length === 1) out.deliveryDate = dates[0];
    if (times.length === 1) {
      const t = times[0].replace(/^(\d{1,2}:\d{2})(:\d{2})?$/, '$1');
      if (!String(out.notes || '').includes(t)) out.notes = [doc.notes, `Delivery time ${t}`].filter(Boolean).join(' · ');
    }
    // The original total covered every PO in the table — drop it (DELETE, not
    // undefined: Firestore rejects undefined values).
    delete out.totalAmount;
    return out;
  });
}

/** Extract ALL purchase orders found in one uploaded file via Gemini. A single
 *  file can hold several POs (e.g. one per page of a multi-page PDF), so this
 *  returns an ARRAY — one parsed object per PO, each tagged with sourceFile.
 *  Returns [] when no order content is present (e.g. unrelated mail). */
/** Customers never order for past years. A date well before `refISO` got a wrong
 *  year (the model fills a missing year with an old one — "Nov 28" → 2023-11-28):
 *  move it to the same month/day in the reference year, or the next. (Copy of
 *  src/utils/pastYear.ts — api/ doesn't import from src/.) */
function fixPastYear(dateISO: unknown, refISO: string, toleranceDays = 120): unknown {
  if (typeof dateISO !== 'string') return dateISO;
  const m = dateISO.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const r = refISO.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m || !r) return dateISO;
  const DAY = 86400000;
  const floor = Date.UTC(+r[1], +r[2] - 1, +r[3]) - toleranceDays * DAY;
  if (Date.UTC(+m[1], +m[2] - 1, +m[3]) >= floor) return dateISO;
  const month = +m[2], day = +m[3];
  for (const y of [+r[1], +r[1] + 1]) {
    let d = day;
    while (d > 28 && new Date(Date.UTC(y, month - 1, d)).getUTCMonth() !== month - 1) d--;
    if (Date.UTC(y, month - 1, d) >= floor) return `${y}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  return dateISO;
}
/** Apply fixPastYear to every date a PO / amendment / appointment document carries. */
function fixDocPastYears(doc: any, todayISO: string): void {
  for (const k of ['orderDate', 'shipmentDate', 'deliveryDate']) if (doc[k]) doc[k] = fixPastYear(doc[k], todayISO);
  if (doc.amendment && typeof doc.amendment === 'object') {
    for (const k of ['newShipmentDate', 'newDeliveryDate']) if (doc.amendment[k]) doc.amendment[k] = fixPastYear(doc.amendment[k], todayISO);
  }
  if (Array.isArray(doc.lineItems)) for (const li of doc.lineItems) if (li && li.deliveryDate) li.deliveryDate = fixPastYear(li.deliveryDate, todayISO);
}

export async function extractPO(
  file: UploadFile,
  hints: ExtractHints | undefined,
  opts: { apiKey: string; model?: string; fallbackModel?: string; deadlineMs?: number },
): Promise<any[]> {
  const parts = await partsForFile(file);
  const ht = hintsText(hints);
  if (ht) parts.push({ text: `\nReference data:\n${ht}` });
  // The model fills a missing year from its own past otherwise ("Nov 28" →
  // 2023-11-28). Tell it today's date; past years are corrected in code below too.
  const todayISO = new Date().toISOString().slice(0, 10);
  parts.push({ text: `Today's date is ${todayISO}. Purchase orders are for upcoming dates: when a date has no year, use the year that makes it today or later (the nearest upcoming occurrence), never a past year.` });
  parts.push({ text: 'Extract this purchase order into the required JSON schema.' });

  const ai = new GoogleGenAI({ apiKey: opts.apiKey });
  const config = {
    systemInstruction: SYSTEM_PROMPT,
    responseMimeType: 'application/json',
    responseSchema: PO_BATCH_SCHEMA,
    temperature: 0,
    // Enough room for a normal (multi-)PO, but MODEST on purpose: with the numeric
    // fields now plain strings, a degenerate "0.0000…" runaway is possible again, so
    // a lower cap makes it truncate FAST (well under the per-call time budget) rather
    // than run for a minute+ and get aborted (which is what timed out on images).
    // Truncated batches are still recovered by salvageDocuments. Bump via env for an
    // unusually large multi-PO email.
    maxOutputTokens: Number(process.env.PO_EXTRACT_MAX_TOKENS ?? 8192),
    // Cost control: Gemini 2.5 "thinks" by default, which bills a large hidden
    // block of reasoning tokens on every call. Structured PO extraction against
    // a fixed schema doesn't need it — disable thinking to cut cost sharply.
    // Overridable via PO_EXTRACT_THINKING_BUDGET for a specific hard document.
    thinkingConfig: { thinkingBudget: Number(process.env.PO_EXTRACT_THINKING_BUDGET ?? 0) },
  };
  const primaryModel = opts.model || DEFAULT_MODEL;
  const models = [primaryModel, ...(opts.fallbackModel && opts.fallbackModel !== primaryModel ? [opts.fallbackModel] : [])];

  // Build the attempt ladder. A model can fail for two recoverable reasons: it was
  // RETIRED (404 — try the next model), or it REJECTED one of our parameters (400
  // INVALID_ARGUMENT — drop the model-specific ones and retry). Previously only the
  // 404 case was handled, so a 400 failed the email outright; that is what made every
  // "(body)" extraction error out while attachments (a different model) succeeded.
  const withoutThinking = (c: any) => { const { thinkingConfig, ...rest } = c; return rest; };
  const withoutSchema = (c: any) => { const { responseSchema, ...rest } = c; return rest; };

  const attempts: Array<{ model: string; label: string; config: any }> = [];
  // Pass 1: every model WITH the structured-output schema (accuracy intact). The
  // thinking budget is dropped first since its validity is the most model-specific.
  for (const m of models) {
    attempts.push({ model: m, label: 'default', config });
    attempts.push({ model: m, label: 'no-thinking-budget', config: withoutThinking(config) });
  }
  // Pass 2: last resort — drop the response schema too. Output is still JSON
  // (responseMimeType), and the parse/salvage below copes, but field fidelity drops,
  // so this is only reached after every model has been tried WITH the schema.
  for (const m of models) {
    attempts.push({ model: m, label: 'no-thinking-budget+no-schema', config: withoutSchema(withoutThinking(config)) });
  }

  // Skip straight to the variant we already learned works for this model list.
  const cacheKey = models.join('|');
  const startAt = Math.min(workingAttempt.get(cacheKey) ?? 0, attempts.length - 1);
  const gone = new Set<string>();
  let response: any;
  let lastErr: any;
  const tried: string[] = [];
  for (let i = startAt; i < attempts.length; i++) {
    const a = attempts[i];
    if (gone.has(a.model)) continue;
    try {
      response = await generateWithRetry(ai, { model: a.model, contents: [{ role: 'user', parts }], config: a.config }, 4, opts.deadlineMs);
      workingAttempt.set(cacheKey, i);
      break;
    } catch (e: any) {
      lastErr = e;
      tried.push(`${a.model}/${a.label}`);
      if (isModelGoneError(e)) { gone.add(a.model); continue; }
      if (isInvalidArgumentError(e)) continue;
      throw e; // auth / quota / spend-cap / timeout — not something a retry fixes
    }
  }
  if (!response) {
    throw new Error(
      `${String(lastErr?.message || lastErr)}${errorDetail(lastErr)} (tried: ${tried.join(', ') || 'nothing'})`,
    );
  }

  const text = response.text;
  const finishReason = response.candidates?.[0]?.finishReason;
  if (!text || !text.trim()) {
    const blocked = response.promptFeedback?.blockReason;
    if (finishReason === 'MAX_TOKENS') throw new Error('Gemini response was empty and hit the output-token limit — raise PO_EXTRACT_MAX_TOKENS.');
    throw new Error(blocked ? `Gemini blocked the request (${blocked}).` : 'Gemini returned no structured PO data.');
  }
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The response was cut off mid-JSON (usually the output-token cap). Recover any
    // fully-formed documents from the partial batch; only fail if none survive.
    const salvaged = salvageDocuments(text);
    if (salvaged.length) {
      parsed = { documents: salvaged };
    } else if (finishReason === 'MAX_TOKENS') {
      throw new Error(`Gemini response was truncated at the output-token limit before any complete PO — raise PO_EXTRACT_MAX_TOKENS. Partial: ${text.slice(0, 200)}`);
    } else {
      throw new Error(`Gemini did not return valid JSON: ${text.slice(0, 300)}`);
    }
  }
  // Tolerate either the batch shape ({ documents: [...] }) or a bare object
  // (older single-PO shape) so a schema hiccup never drops the extraction.
  const docs: any[] = Array.isArray(parsed?.documents)
    ? parsed.documents
    : (parsed && typeof parsed === 'object' ? [parsed] : []);
  return docs
    .filter(d => d && typeof d === 'object')
    // Undo a multi-PO schedule table merged into one PO (one doc per line PO#).
    .flatMap(d => splitMultiPoDoc(d))
    .map(d => {
      const doc = coerceDocNumbers({ sourceFile: file.name, ...d });
      // Recompute MT quantities and $/MT prices in code (never trust the LLM's
      // arithmetic) so e.g. $0.31034/lb becomes $684.18/MT reliably, and derive
      // $/MT from a total order price ÷ quantity when no per-unit price is given.
      deriveDocMetrics(doc);
      // PAST-YEAR GUARD. Orders, amendments and appointments are never for past
      // years — move a date that lands months back to its upcoming year.
      // (Demurrage invoices legitimately reference past shipments.)
      if (String(doc.documentType || '') !== 'demurrage') fixDocPastYears(doc, todayISO);
      // DEGENERATE-IDENTIFIER GUARD. The model occasionally emits a runaway
      // repeated-character string ("PO-000000000…" hundreds of chars long) into
      // an identifier field; stored verbatim it pollutes the feed/queue and
      // every downstream match. Blank any identifier that is absurdly long or
      // is one character repeated.
      for (const k of ['poNumber', 'amendsPoNumber', 'bolNumber', 'contractNumber', 'splitNumber', 'carrierInvoiceNumber'] as const) {
        const v = String((doc as any)[k] ?? '').trim();
        if (!v) continue;
        const compact = v.replace(/[^A-Za-z0-9]/g, '');
        // Degenerate = absurdly long, or one character dominating (≥90%) a
        // long-ish value — catches both "0000…" and "1000…000" runaways.
        let maxRun = 0;
        const counts = new Map<string, number>();
        for (const ch of compact) { const n = (counts.get(ch) || 0) + 1; counts.set(ch, n); if (n > maxRun) maxRun = n; }
        if (v.length > 40 || (compact.length > 10 && maxRun / compact.length >= 0.9)) (doc as any)[k] = '';
      }
      return doc;
    })
    // Split call-off releases into one PO per scheduled delivery, numbered
    // {order}-{week}{seq} per the customer's convention (e.g. 9330104660-261).
    .flatMap(doc => expandCallOffDoc(doc));
}
