// RFC 5322 / MIME builder for the Gmail send endpoint: an HTML body plus an
// optional PDF attachment, with non-ASCII subject / names as RFC 2047 encoded
// words and every header value stripped of CR/LF (no header injection).

export const EMAIL_RE = /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+\.[^\s@<>,;:"()[\]\\]+$/;
/** Header values must never carry CR/LF (header injection). */
export const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();
const isAscii = (s: string) => /^[\x20-\x7e]*$/.test(s);
/** RFC 2047 encoded-word(s) for non-ASCII header text; split so each word
 *  stays within the 75-character limit without breaking a UTF-8 sequence. */
function encodeWords(s: string): string {
  if (isAscii(s)) return s;
  const words: string[] = [];
  let chunk = '';
  for (const ch of s) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) { words.push(chunk); chunk = ''; }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map(w => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}
const wrap76 = (b64: string) => (b64.match(/.{1,76}/g) || []).join('\r\n');

export interface MimeInput {
  from: string;               // sender address (the verified sign-in)
  fromName?: string;
  to: string[];
  cc?: string[];
  replyTo?: string;
  subject: string;
  html: string;
  attachmentBase64?: string;  // PDF bytes, base64
  attachmentFilename?: string;
}

/** The complete message as a string (CRLF line endings). */
export function buildMimeMessage(m: MimeInput): string {
  const fromName = oneLine(m.fromName || '').replace(/"/g, "'");
  const subject = oneLine(m.subject);
  const replyTo = oneLine(m.replyTo || '');
  const headers = [
    `From: ${fromName ? `${isAscii(fromName) ? `"${fromName}"` : encodeWords(fromName)} <${m.from}>` : m.from}`,
    `To: ${m.to.map(oneLine).join(', ')}`,
    ...(m.cc?.length ? [`Cc: ${m.cc.map(oneLine).join(', ')}`] : []),
    ...(replyTo && EMAIL_RE.test(replyTo) && replyTo.toLowerCase() !== m.from.toLowerCase() ? [`Reply-To: ${replyTo}`] : []),
    `Subject: ${encodeWords(subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    'MIME-Version: 1.0',
  ];
  const htmlPart = [
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(Buffer.from(m.html, 'utf8').toString('base64')),
  ].join('\r\n');
  const att = (m.attachmentBase64 || '').replace(/\s+/g, '');
  if (!att) return [...headers, htmlPart, ''].join('\r\n');

  const filename = oneLine(m.attachmentFilename || '').replace(/["\\/]/g, '_') || 'attachment.pdf';
  const fname = isAscii(filename) ? `"${filename}"` : `"${encodeWords(filename).replace(/\r\n /g, ' ')}"`;
  const boundary = `sp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
  return [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    htmlPart,
    `--${boundary}`,
    `Content-Type: application/pdf; name=${fname}`,
    `Content-Disposition: attachment; filename=${fname}`,
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(att),
    `--${boundary}--`,
    '',
  ].join('\r\n');
}
