import type { VercelRequest, VercelResponse } from '@vercel/node';
import { JWT } from 'google-auth-library';
import { checkAuth, checkGoogleConfig } from './_sheets.js';

// Read a single tab from ANY Google Sheet via the SERVICE ACCOUNT and return it
// as CSV. This lets the app import from a PRIVATE sheet shared only with the
// service account — no "Anyone with the link" needed.
//
// Uses the Sheets `values` API to return the RAW grid exactly as-is (every row,
// including row 1) — it does NOT assume row 1 is the header, so sheets whose real
// headers sit in row 2 (under a title/blank row) come through intact and the
// client can auto-detect headers from either row.
//
// Auth: optional shared secret (APP_ACCESS_KEY). When set, the caller must send
// the same value in x-access-key; when unset the endpoint is open (the service
// account can still only read sheets explicitly shared with it). Read-only.
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!checkAuth(req.headers['x-access-key'])) return res.status(401).json({ error: 'Unauthorized' });

  const cfg = checkGoogleConfig();
  if (!cfg.hasEmail || !cfg.hasKey) {
    return res.status(500).json({ error: 'Service account not configured (GOOGLE_SERVICE_ACCOUNT_EMAIL / GOOGLE_PRIVATE_KEY).' });
  }

  const sheetId = String(req.query.sheetId || '').trim();
  const tab = String(req.query.tab || '').trim();
  // list=1: return the workbook's tab names instead of a tab's values.
  const list = String(req.query.list || '') === '1';
  // all=1: every visible tab's values in ONE batchGet, as {tabs:[{title,csv}]}
  // (Accounts Receivable reads ~22 daily tabs per workbook; one request each
  // would hit the Sheets per-minute read quota).
  const all = String(req.query.all || '') === '1';
  // folder=<id>: return the Google Sheets in a Drive folder (Accounts Receivable
  // imports every monthly Receipt of Funds workbook in it).
  const folder = String(req.query.folder || '').trim();
  if (!folder && (!sheetId || (!tab && !list && !all))) return res.status(400).json({ error: 'sheetId and tab are required.' });

  const esc = (v: unknown) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const toCsv = (values: unknown[][]) => {
    const maxCols = values.reduce((m, r) => Math.max(m, r.length), 0);
    return values.map(r => {
      const row = r.slice();
      while (row.length < maxCols) row.push('');
      return row.map(esc).join(',');
    }).join('\n');
  };

  try {
    const jwt = new JWT({
      email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      key: process.env.GOOGLE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
      scopes: folder
        ? ['https://www.googleapis.com/auth/drive.readonly']
        : ['https://www.googleapis.com/auth/spreadsheets.readonly'],
    });
    if (folder) {
      // Open the folder first: a clear "share it" error when the service account
      // can't see it, and its shared drive (if any), which the list must name —
      // Drive doesn't list shared-drive files from the default corpus.
      const meta: any = await jwt.request({
        url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folder)}?supportsAllDrives=true&fields=id,name,driveId,mimeType`,
      });
      const driveId = String((meta.data && meta.data.driveId) || '');
      // Sheets in the folder AND its subfolders (year › month › workbook), with
      // their path. Bounded so a huge tree can't run the function out of time.
      const SHEET = 'application/vnd.google-apps.spreadsheet';
      const FOLDER = 'application/vnd.google-apps.folder';
      const files: Array<{ id: string; name: string; path: string; modifiedTime?: string }> = [];
      const queue: Array<{ id: string; path: string; depth: number }> = [{ id: folder, path: '', depth: 0 }];
      let visited = 0;
      while (queue.length && visited < 150) {
        const cur = queue.shift()!;
        visited++;
        let pageToken = '';
        do {
          const params = new URLSearchParams({
            q: `'${cur.id.replace(/'/g, "\\'")}' in parents and trashed=false and (mimeType='${SHEET}' or mimeType='${FOLDER}')`,
            fields: 'nextPageToken,files(id,name,mimeType,modifiedTime)',
            pageSize: '200',
            orderBy: 'name',
            supportsAllDrives: 'true',
            includeItemsFromAllDrives: 'true',
          });
          if (driveId) { params.set('corpora', 'drive'); params.set('driveId', driveId); }
          if (pageToken) params.set('pageToken', pageToken);
          const r: any = await jwt.request({ url: `https://www.googleapis.com/drive/v3/files?${params.toString()}` });
          for (const f of (r.data && r.data.files) || []) {
            const name = String(f.name || '');
            const path = cur.path ? `${cur.path} › ${name}` : name;
            if (f.mimeType === FOLDER) { if (cur.depth < 5) queue.push({ id: f.id, path, depth: cur.depth + 1 }); }
            else files.push({ id: f.id, name, path, modifiedTime: f.modifiedTime });
          }
          pageToken = (r.data && r.data.nextPageToken) || '';
        } while (pageToken);
      }
      return res.status(200).json({ files, folderName: String((meta.data && meta.data.name) || ''), serviceAccount: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '' });
    }
    if (list) {
      const meta: any = await jwt.request({
        url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}?fields=sheets.properties(title,hidden)`,
      });
      const tabs = ((meta.data && meta.data.sheets) || [])
        .filter((s: any) => !s?.properties?.hidden)
        .map((s: any) => String(s?.properties?.title || ''))
        .filter(Boolean);
      if (!all) return res.status(200).json({ tabs });
      const out: Array<{ title: string; csv: string }> = [];
      for (let i = 0; i < tabs.length; i += 40) {
        const chunk: string[] = tabs.slice(i, i + 40);
        const qs = chunk.map(t => `ranges=${encodeURIComponent(`'${t.replace(/'/g, "''")}'`)}`).join('&');
        const r: any = await jwt.request({
          url: `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}/values:batchGet?${qs}`
            + '&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING',
        });
        const ranges: any[] = (r.data && r.data.valueRanges) || [];
        chunk.forEach((t, k) => out.push({ title: t, csv: toCsv((ranges[k] && ranges[k].values) || []) }));
      }
      return res.status(200).json({ tabs: out });
    }
    // Range = the whole tab. UNFORMATTED so dates/numbers come through as values.
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}`
      + `/values/${encodeURIComponent(tab)}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`;
    const resp: any = await jwt.request({ url });
    const values: unknown[][] = (resp.data && resp.data.values) || [];

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    return res.status(200).send(toCsv(values));
  } catch (e: any) {
    const msg = String(e?.response?.data?.error?.message || e?.message || e);
    // Google's per-minute read quota — the client waits and retries.
    if (e?.response?.status === 429 || /quota|rate limit/i.test(msg)) {
      return res.status(429).json({ error: `Google's read quota was hit; retry in a minute. (${msg})` });
    }
    if (folder && /has not been used|is disabled|service[_\s-]*disabled|accessnotconfigured|drive\.googleapis\.com/i.test(msg)) {
      return res.status(403).json({ error: `The Google Drive API is not enabled for the service account's Google Cloud project. Enable it (APIs & Services → Library → "Google Drive API"), wait a couple of minutes, then retry. (${msg})` });
    }
    if (folder && /not found|permission|forbidden|not have access/i.test(msg)) {
      return res.status(403).json({ error: `The service account can't open this Drive folder. Share the folder with ${process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || 'the service account (GOOGLE_SERVICE_ACCOUNT_EMAIL)'} as a Viewer. (${msg})` });
    }
    // The Google Sheets API isn't enabled in the service account's GCP project.
    if (/has not been used|is disabled|service[_\s-]*disabled|accessnotconfigured|sheets\.googleapis\.com/i.test(msg)) {
      return res.status(403).json({ error: `The Google Sheets API is not enabled for the service account's Google Cloud project. Enable it (APIs & Services → Library → "Google Sheets API"), wait a couple of minutes, then retry. (${msg})` });
    }
    // The sheet isn't shared with the service account.
    if (/permission|not have access|forbidden|the caller does not have/i.test(msg)) {
      return res.status(403).json({ error: `The service account can't open this sheet. Share it with the service account ${process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '(GOOGLE_SERVICE_ACCOUNT_EMAIL)'} as a Viewer or Editor. (${msg})` });
    }
    // Bad range usually means the tab name doesn't match.
    if (/unable to parse range|range/i.test(msg)) {
      return res.status(404).json({ error: `Tab "${tab}" not found in the sheet (check the exact tab name). (${msg})` });
    }
    return res.status(500).json({ error: msg });
  }
}
