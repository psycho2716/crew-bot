import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { orgo } from './orgo.js';

/**
 * The document toolkit (LibreOffice, poppler, Tesseract, python-docx/openpyxl/python-pptx/PyMuPDF, the
 * teammates-doc helper). It is baked into the Local Docker image; computers that predate it (Orgo cloud
 * computers, older containers) get it installed on first use. The install can take several minutes, so it runs
 * detached on the computer and we poll a status file instead of holding one long shell call open.
 */

/** Keep in step with the RUN line in docker/desktop/Dockerfile. */
export const DOCTOOLS_VERSION = '1';
const DIR = fileURLToPath(new URL('../../docker/desktop/', import.meta.url));
const STATUS = '/tmp/teammates-doctools.status';
const PID = '/tmp/teammates-doctools.pid';
const LOG = '/tmp/teammates-doctools.log';
const SCRIPT = `/tmp/teammates-doctools-${DOCTOOLS_VERSION}.sh`;
const HELPER = `/tmp/teammates-doc-${DOCTOOLS_VERSION}.py`;
const WAIT_MS = 240_000;
const POLL_MS = 10_000;

/** Commands that run one of the toolkit's programs (at the start of a command, after a pipe, ;, && or ||). */
export const NEEDS_DOCTOOLS = /(^|[|;&(]\s*|\$\(\s*)(sudo\s+)?(teammates-doc|docpython|docnode|soffice|libreoffice|pdftoppm|pdftotext|pdfinfo|tesseract|qpdf)\b/m;

const ready = new Set<string>();

export type DocToolsState = { ok: true } | { ok: false; message: string };

async function installed(computerId: string): Promise<boolean> {
  const r = await orgo.bash(computerId, undefined, `[ "$(cat /opt/doctools/VERSION 2>/dev/null)" = "${DOCTOOLS_VERSION}" ] && command -v teammates-doc >/dev/null && echo yes`, 30);
  return (r.output ?? '').includes('yes');
}

/** An install counts as running only while its process is alive; a dead one (computer restarted, killed) is retried. */
const ALIVE = `[ -s ${PID} ] && kill -0 "$(cat ${PID})" 2>/dev/null`;

async function start(computerId: string) {
  const busy = await orgo.bash(computerId, undefined, `${ALIVE} && echo busy`, 30);
  if ((busy.output ?? '').includes('busy')) return;
  await orgo.writeFile(computerId, SCRIPT, fs.readFileSync(DIR + 'doctools.sh'));
  await orgo.writeFile(computerId, HELPER, fs.readFileSync(DIR + 'teammates-doc.py'));
  await orgo.bash(computerId, undefined,
    `${ALIVE} && exit 0; echo running > ${STATUS}; ` +
    `setsid nohup bash -c "echo \\$\\$ > ${PID}; sed -i 's/\\r$//' ${SCRIPT} && bash ${SCRIPT} ${DOCTOOLS_VERSION} ${HELPER} > ${LOG} 2>&1 && echo done > ${STATUS} || echo failed > ${STATUS}; rm -f ${PID}" >/dev/null 2>&1 < /dev/null &`, 30);
}

/** Makes sure the toolkit is on the computer, installing it if needed. Waits up to four minutes. */
export async function ensureDocTools(computerId: string): Promise<DocToolsState> {
  try {
    return await ensure(computerId);
  } catch (e: any) {
    return { ok: false, message: `Couldn't set up the document tools: ${String(e?.message ?? e).slice(0, 300)}` };
  }
}

async function ensure(computerId: string): Promise<DocToolsState> {
  if (ready.has(computerId)) return { ok: true };
  if (await installed(computerId)) { ready.add(computerId); return { ok: true }; }
  await start(computerId);
  const until = Date.now() + WAIT_MS;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    const s = (await orgo.bash(computerId, undefined, `cat ${STATUS} 2>/dev/null; echo; tail -8 ${LOG} 2>/dev/null`, 30)).output ?? '';
    if (s.startsWith('done')) { ready.add(computerId); return { ok: true }; }
    if (s.startsWith('failed')) return { ok: false, message: `Installing the document tools failed: ${s.slice(6).trim().slice(-400)}` };
  }
  return { ok: false, message: 'The document tools (LibreOffice, PDF and OCR tools, teammates-doc) are still installing on your computer; this happens once. Wait a minute, then run the command again.' };
}
