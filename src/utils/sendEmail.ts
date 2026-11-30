// Client-side wrapper around the /api/send-email endpoint.
//
// Flow:
//   1. Caller builds a SendEmailRequest with recipients + subject + HTML body
//      + optional PDF Blob attachment.
//   2. This helper converts the PDF Blob to base64 and POSTs to the endpoint.
//   3. Returns { success, messageId? } so the caller can decide how to
//      write the corresponding emailLog entry to Firestore.
//
// Authentication is via VITE_EMAIL_SHARED_SECRET when set. The server-side
// counterpart (EMAIL_SHARED_SECRET) must match. When neither is set the
// endpoint is open (development mode).

import type { EmailDocumentType } from '../types';
import { auth } from '../firebaseConfig';

export interface SendEmailRequest {
  to: string[];
  cc?: string[];
  subject: string;
  /** Plain HTML email body. Newlines are preserved by the user agent; no
   *  templating done here. */
  html: string;
  /** Optional PDF attachment as a Blob. Will be base64-encoded for transport. */
  attachment?: Blob;
  attachmentFilename?: string;
  /** When true, the server reroutes the email to testAddress with a [TEST]
   *  subject prefix. Caller passes EmailSettings.testMode through. */
  testMode?: boolean;
  testAddress?: string;
  fromName?: string;
  /** When set, overrides the server's EMAIL_FROM_ADDRESS env var. Must still
   *  be a verified sender on the Resend account, or Resend will reject. */
  fromAddress?: string;
  /** When set, customer replies route here instead of the From address. */
  replyTo?: string;
}

export interface SendEmailResponse {
  success: boolean;
  messageId?: string;
  error?: string;
  /** Echoes which recipient(s) actually received the email — differs from
   *  request `to` when testMode rerouted it. */
  actualTo?: string[];
  testMode?: boolean;
}

/** Convert a Blob to a base64 string (no data URL prefix). */
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result;
      if (typeof result !== 'string') {
        reject(new Error('Failed to read attachment as base64'));
        return;
      }
      // result is "data:application/pdf;base64,XXX" — strip the prefix.
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('FileReader error'));
    reader.readAsDataURL(blob);
  });
}

export async function sendEmail(req: SendEmailRequest): Promise<SendEmailResponse> {
  let attachmentBase64: string | undefined;
  let attachmentSizeBytes: number | undefined;
  if (req.attachment) {
    attachmentBase64 = await blobToBase64(req.attachment);
    attachmentSizeBytes = req.attachment.size;
  }

  const sharedSecret = (import.meta as any).env?.VITE_EMAIL_SHARED_SECRET as string | undefined;

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (sharedSecret) headers['Authorization'] = `Bearer ${sharedSecret}`;

  try {
    const res = await fetch('/api/send-email', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        to: req.to,
        cc: req.cc,
        subject: req.subject,
        html: req.html,
        attachmentBase64,
        attachmentFilename: req.attachmentFilename,
        testMode: req.testMode === true,
        testAddress: req.testAddress,
        fromName: req.fromName,
        fromAddress: req.fromAddress,
        replyTo: req.replyTo,
      }),
    });
    const body = await res.json().catch(() => ({} as any));
    if (!res.ok) {
      return { success: false, error: body?.error || `HTTP ${res.status}` };
    }
    return {
      success: !!body.success,
      messageId: body.messageId,
      error: body.error,
      actualTo: body.actualTo,
      testMode: body.testMode,
    };
  } catch (e: any) {
    return { success: false, error: e?.message || 'Network error' };
  }
}

/** Send FROM THE SIGNED-IN USER'S OWN GMAIL (/api/send-gmail, Workspace
 *  domain-wide delegation with gmail.send) — the message lands in their Sent
 *  folder and replies come back to them. The server always sends as the
 *  verified sign-in, so `fromAddress` / test mode don't apply here.
 *  `check: true` only confirms Gmail send access (no email is sent). */
export async function sendGmail(req: Omit<SendEmailRequest, 'testMode' | 'testAddress' | 'fromAddress'> | { check: true }): Promise<SendEmailResponse & { from?: string }> {
  const user = auth.currentUser;
  if (!user) return { success: false, error: 'Sign in to send email.' };
  try {
    const idToken = await user.getIdToken();
    let payload: Record<string, unknown>;
    if ('check' in req) {
      payload = { check: true };
    } else {
      payload = {
        to: req.to, cc: req.cc, subject: req.subject, html: req.html,
        attachmentBase64: req.attachment ? await blobToBase64(req.attachment) : undefined,
        attachmentFilename: req.attachmentFilename,
        fromName: req.fromName, replyTo: req.replyTo,
      };
    }
    const res = await fetch('/api/send-gmail', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({} as any));
    if (!res.ok || !body.success) return { success: false, error: body?.error || `HTTP ${res.status}` };
    return { success: true, messageId: body.messageId, actualTo: body.actualTo, from: body.from };
  } catch (e: any) {
    return { success: false, error: e?.message || 'Network error' };
  }
}

/** Stable idempotency key — same record + same type always produces the
 *  same key so a retry doesn't create duplicate log rows. */
export function idempotencyKey(type: EmailDocumentType, recordId: string): string {
  return `${type}:${recordId}`;
}
