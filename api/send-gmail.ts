// Vercel serverless function — sends an email (with an optional PDF attachment)
// FROM THE SIGNED-IN USER'S OWN GMAIL, via the Workspace service account's
// domain-wide delegation (gmail.send scope). Used by "Send to Customer" on the
// Sales Contract preview, so contracts go out from the salesperson's mailbox
// (and land in their Sent folder) instead of Resend's tester address.
//
// Security: the caller must send "Authorization: Bearer <Firebase ID token>".
// The sender is ALWAYS the verified token's email — the request can't choose
// who it sends as. GMAIL_SEND_ALLOWED_DOMAINS (else PO_SCAN_ALLOWED_DOMAINS),
// when set, limits which email domains may send.
//
// Request body (JSON):
//   { to: string[], cc?: string[], subject: string, html: string,
//     attachmentBase64?: string, attachmentFilename?: string,
//     fromName?: string, replyTo?: string }
//   { check: true }  — only confirms Gmail send access for the caller (no email).
// Response: { success: true, messageId, actualTo, from } | { success: false, error }
//
// Env: GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_PRIVATE_KEY (the same delegated
// service account the PO inbox scan uses) and FIREBASE_PROJECT_ID /
// FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY (to verify the ID token).

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { gmailAccessToken, normalizePrivateKey } from './_gmail.js';
import { buildMimeMessage, EMAIL_RE, oneLine } from './_gmailMime.js';

const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';

function getAdminApp() {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = normalizePrivateKey(process.env.FIREBASE_PRIVATE_KEY || '');
  if (!projectId || !clientEmail || !privateKey) {
    throw new Error('FIREBASE_PROJECT_ID / FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY are not configured.');
  }
  return getApps().length ? getApps()[0] : initializeApp({ credential: cert({ projectId, clientEmail, privateKey }) });
}

function addressList(v: unknown): string[] {
  const list = Array.isArray(v) ? v : [];
  return list.map(x => oneLine(String(x ?? ''))).filter(Boolean);
}

/** Friendly message for the Google token / API errors operators will hit. */
function explainGmailError(e: unknown, sender: string): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/unauthorized_client|not authorized to retrieve access tokens|scope/i.test(msg)) {
    return `Gmail sending isn't authorized for the app yet. A Google Workspace admin must add ${GMAIL_SEND_SCOPE} to the service account's domain-wide delegation (admin.google.com → Security → API controls → Domain-wide delegation). (${msg.slice(0, 200)})`;
  }
  if (/invalid_grant|invalid email|user not found|delegation denied/i.test(msg)) {
    return `Gmail can't send as ${sender}: that account isn't a user in the Google Workspace the app is delegated for. (${msg.slice(0, 200)})`;
  }
  return msg;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method not allowed' });

  // 1. Who is sending: the verified Firebase user, never a value from the body.
  const authHeader = (req.headers['authorization'] as string) || '';
  if (!authHeader.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'Sign in to send email.' });
  let sender = '';
  let tokenName = '';
  try {
    const decoded = await getAuth(getAdminApp()).verifyIdToken(authHeader.slice(7));
    if (!decoded.email || decoded.email_verified === false) {
      return res.status(403).json({ success: false, error: 'Your account has no verified email address.' });
    }
    sender = decoded.email.toLowerCase();
    tokenName = typeof decoded.name === 'string' ? decoded.name : '';
    const allowed = (process.env.GMAIL_SEND_ALLOWED_DOMAINS || process.env.PO_SCAN_ALLOWED_DOMAINS || '')
      .split(',').map(d => d.trim().toLowerCase()).filter(Boolean);
    const domain = sender.split('@')[1] || '';
    if (allowed.length && !allowed.includes(domain)) {
      return res.status(403).json({ success: false, error: `Sending from ${domain} accounts isn't allowed.` });
    }
  } catch (e) {
    console.warn('send-gmail token verify failed:', e instanceof Error ? e.message : e);
    return res.status(401).json({ success: false, error: 'Your sign-in has expired — reload the app and try again.' });
  }

  const body = (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body) || {};

  // 2. Gmail access as that user (gmail.send only).
  let token: string;
  try {
    token = await gmailAccessToken(sender, [GMAIL_SEND_SCOPE]);
  } catch (e) {
    return res.status(502).json({ success: false, error: explainGmailError(e, sender) });
  }
  if (body.check === true) return res.status(200).json({ success: true, check: true, from: sender });

  // 3. Validate and build the MIME message.
  const to = addressList(body.to);
  const cc = addressList(body.cc);
  const bad = [...to, ...cc].filter(a => !EMAIL_RE.test(a));
  if (!to.length) return res.status(400).json({ success: false, error: 'Enter at least one recipient.' });
  if (bad.length) return res.status(400).json({ success: false, error: `Not a valid email address: ${bad.join(', ')}` });
  const subject = oneLine(typeof body.subject === 'string' ? body.subject : '');
  if (!subject) return res.status(400).json({ success: false, error: 'subject is required' });
  const html = typeof body.html === 'string' ? body.html : '';
  const mime = buildMimeMessage({
    from: sender,
    fromName: typeof body.fromName === 'string' && body.fromName.trim() ? body.fromName : tokenName,
    to, cc,
    replyTo: typeof body.replyTo === 'string' ? body.replyTo : '',
    subject, html,
    attachmentBase64: typeof body.attachmentBase64 === 'string' ? body.attachmentBase64 : '',
    attachmentFilename: typeof body.attachmentFilename === 'string' ? body.attachmentFilename : '',
  });

  // 4. Send (lands in the sender's Sent folder).
  try {
    const r = await fetch(`https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(sender)}/messages/send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw: Buffer.from(mime, 'utf8').toString('base64url') }),
    });
    const out: any = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = out?.error?.message || `Gmail API HTTP ${r.status}`;
      return res.status(502).json({ success: false, error: `Gmail error: ${explainGmailError(new Error(msg), sender)}` });
    }
    return res.status(200).json({ success: true, messageId: out.id || '', actualTo: to, from: sender });
  } catch (e) {
    return res.status(500).json({ success: false, error: e instanceof Error ? e.message : 'Unknown error sending email' });
  }
}
