// Vercel serverless function — sends an email (with an optional PDF attachment)
// FROM THE SIGNED-IN USER'S OWN GMAIL, using the permission that user gave
// Sweet Pro themselves (Google OAuth, gmail.send). Used by "Send to Customer"
// on the Sales Contract preview, so contracts go out from the salesperson's
// mailbox (and land in their Sent folder).
//
// No company-wide (domain-wide delegation) access is used: the app can only
// send as a person who approved it in their own Google window.
//
// Security — two credentials, and they must be the same person:
//   • "Authorization: Bearer <Firebase ID token>" — who is signed in to Sweet Pro.
//   • body.googleAccessToken — that user's Google token. Google's tokeninfo must
//     report the SAME verified email and the gmail.send scope, or nothing is sent.
// GMAIL_SEND_ALLOWED_DOMAINS (else PO_SCAN_ALLOWED_DOMAINS), when set, limits
// which email domains may send.
//
// Request body (JSON):
//   { googleAccessToken, to: string[], cc?: string[], subject: string, html: string,
//     attachmentBase64?: string, attachmentFilename?: string, fromName?: string, replyTo?: string }
//   { googleAccessToken, check: true } — only validates the permission (no email).
// Response: { success: true, messageId, actualTo, from }
//         | { success: false, error, code? }   code: 'google_token' | 'scope' | 'account_mismatch'
//
// Env: FIREBASE_PROJECT_ID / FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY (to
// verify the Firebase ID token).

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { normalizePrivateKey } from './_gmail.js';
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

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(405).json({ success: false, error: 'Method not allowed' });

  // 1. Who is signed in to Sweet Pro (never a value from the body).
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

  // 2. The user's own Google permission: same person, with gmail.send.
  const googleToken = typeof body.googleAccessToken === 'string' ? body.googleAccessToken.trim() : '';
  if (!googleToken) {
    return res.status(401).json({ success: false, code: 'google_token', error: 'Allow Sweet Pro to send email from your Gmail (a Google window opens when you click Send).' });
  }
  try {
    const ti = await fetch('https://oauth2.googleapis.com/tokeninfo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ access_token: googleToken }).toString(),
    });
    const info: any = await ti.json().catch(() => ({}));
    if (!ti.ok || info.error || !(Number(info.expires_in) > 0)) {
      return res.status(401).json({ success: false, code: 'google_token', error: 'Your Gmail permission has expired. Click Send again to renew it.' });
    }
    const googleEmail = String(info.email || '').toLowerCase();
    if (!googleEmail || googleEmail !== sender || String(info.email_verified) === 'false') {
      return res.status(403).json({ success: false, code: 'account_mismatch', error: `The Google account you allowed (${googleEmail || 'unknown'}) isn't the one signed in to Sweet Pro (${sender}).` });
    }
    const scopes = String(info.scope || '').split(/\s+/);
    if (!scopes.includes(GMAIL_SEND_SCOPE) && !scopes.includes('https://mail.google.com/')) {
      return res.status(403).json({ success: false, code: 'scope', error: 'Sweet Pro wasn\'t given permission to send email. Click Send again and tick "Send email on your behalf" in the Google window.' });
    }
  } catch (e) {
    return res.status(502).json({ success: false, error: `Couldn't check your Gmail permission with Google: ${e instanceof Error ? e.message : String(e)}` });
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

  // 4. Send from the user's own mailbox (lands in their Sent folder).
  try {
    const r = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${googleToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw: Buffer.from(mime, 'utf8').toString('base64url') }),
    });
    const out: any = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = out?.error?.message || `Gmail API HTTP ${r.status}`;
      if (r.status === 401) return res.status(401).json({ success: false, code: 'google_token', error: 'Your Gmail permission has expired. Click Send again to renew it.' });
      if (r.status === 403 && /scope|permission/i.test(msg)) return res.status(403).json({ success: false, code: 'scope', error: `Sweet Pro isn't allowed to send from your Gmail: ${msg}` });
      return res.status(502).json({ success: false, error: `Gmail error: ${msg}` });
    }
    return res.status(200).json({ success: true, messageId: out.id || '', actualTo: to, from: sender });
  } catch (e) {
    return res.status(500).json({ success: false, error: e instanceof Error ? e.message : 'Unknown error sending email' });
  }
}
