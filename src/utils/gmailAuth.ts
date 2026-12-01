// The signed-in user's OWN permission to send email from their Gmail.
//
// Each person approves "Send email on your behalf" (gmail.send) once in a
// Google window; nothing company-wide is involved, so the app can only ever
// send as someone who personally allowed it. The window re-authenticates the
// CURRENT Sweet Pro user (reauthenticateWithPopup), so picking a different
// Google account fails instead of sending as them.
//
// Google's access token lasts an hour. It's kept in memory only (never in
// storage); after it expires the next Send briefly opens the Google window
// again (no new consent — it closes on its own).

import { GoogleAuthProvider, reauthenticateWithPopup } from 'firebase/auth';
import { auth } from '../firebaseConfig';

export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';

let cached: { uid: string; token: string; expiresAt: number } | null = null;

/** Forget the cached token (expired, revoked, or missing the send scope). */
export function clearGmailSendToken(): void {
  cached = null;
}

function friendlyAuthError(e: any): string {
  const code = String(e?.code || '');
  if (code === 'auth/popup-blocked') return 'Your browser blocked the Google window. Allow pop-ups for this site, then click Send again.';
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request' || code === 'auth/user-cancelled') {
    return 'The Google window was closed before you allowed Sweet Pro to send email, so nothing was sent.';
  }
  if (code === 'auth/user-mismatch') {
    return `Choose your own Google account (${auth.currentUser?.email || 'the one you signed in with'}) in the Google window.`;
  }
  if (code === 'auth/network-request-failed') return 'Network error while asking Google for permission. Try again.';
  return e?.message || 'Google permission failed.';
}

/** An access token allowing the signed-in user's Gmail to send. Opens the
 *  Google window when there's no fresh token — call it straight from the Send
 *  click so the browser allows the window. `forceConsent` re-shows the consent
 *  screen (used when the user unticked the send permission last time). */
export async function getGmailSendToken(opts?: { forceConsent?: boolean }): Promise<string> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sign in to send email.');
  if (!opts?.forceConsent && cached && cached.uid === user.uid && cached.expiresAt > Date.now()) return cached.token;
  const provider = new GoogleAuthProvider();
  provider.addScope(GMAIL_SEND_SCOPE);
  provider.setCustomParameters({
    ...(user.email ? { login_hint: user.email } : {}),
    ...(opts?.forceConsent ? { prompt: 'consent' } : {}),
  });
  let token: string | undefined;
  try {
    const result = await reauthenticateWithPopup(user, provider);
    token = GoogleAuthProvider.credentialFromResult(result)?.accessToken;
  } catch (e) {
    throw new Error(friendlyAuthError(e));
  }
  if (!token) throw new Error('Google didn\'t return a permission token. Try again.');
  // Google tokens last 60 minutes; refresh a little early.
  cached = { uid: user.uid, token, expiresAt: Date.now() + 50 * 60 * 1000 };
  return token;
}
