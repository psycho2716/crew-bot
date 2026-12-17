// view_image: let a Bot look at a picture or a PDF page on its own computer (vision input), so it can read
// charts, photos, screenshots and diagrams in documents, not just their text. The picture is shrunk to a JPEG
// on the computer (document toolkit's Python + Pillow/PyMuPDF), then copied back in base64 chunks.
import { orgo } from '../orgo.js';
import { ensureDocTools } from '../doctools.js';

/** Longest side of the picture the model sees, in pixels. */
const MAX_SIDE = 1600;
/** Raw bytes read per shell call (base64 makes it about 60k characters). */
const CHUNK_BYTES = 45_000;
/** A shrunk JPEG is far below this; anything bigger means something went wrong. */
const MAX_BYTES = 3_000_000;

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

const SHRINK_SCRIPT = String.raw`
import sys, json, os
src, page, out, max_side = sys.argv[1], int(sys.argv[2]), sys.argv[3], int(sys.argv[4])
if not os.path.isfile(src):
    print(json.dumps({'error': 'No file at ' + src})); sys.exit(0)
from PIL import Image
info = {}
if src.lower().endswith('.pdf'):
    import pymupdf as fitz
    doc = fitz.open(src)
    if page < 1 or page > len(doc):
        print(json.dumps({'error': 'The PDF has %d page(s)' % len(doc)})); sys.exit(0)
    pg = doc[page - 1]
    zoom = min(max_side / max(pg.rect.width, pg.rect.height), 300 / 72)
    pix = pg.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
    img = Image.frombytes('RGB', (pix.width, pix.height), pix.samples)
    info['pages'] = len(doc)
else:
    try:
        img = Image.open(src); img.load()
    except Exception as e:
        print(json.dumps({'error': "Can't open it as a picture (" + str(e)[:120] + "). For Word, PowerPoint or Excel files run teammates-doc render first, then view a page PNG."})); sys.exit(0)
    img = img.convert('RGB')
img.thumbnail((max_side, max_side))
img.save(out, 'JPEG', quality=82)
info.update(width=img.width, height=img.height, bytes=os.path.getsize(out))
print(json.dumps(info))
`;

export type ViewImageResult =
  | { ok: true; dataUrl: string; width: number; height: number; pages?: number }
  | { ok: false; error: string };

/** Shrink a picture (or one PDF page) on the computer and bring it back as a JPEG data URL. */
export async function viewImageOnComputer(computerId: string, filePath: string, page = 1): Promise<ViewImageResult> {
  const tools = await ensureDocTools(computerId);
  if (!tools.ok) return { ok: false, error: tools.message };
  const tmp = `/tmp/teammates-view-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.jpg`;
  try {
    const run = await orgo.bash(computerId, undefined, `docpython - ${shq(filePath)} ${Math.max(1, Math.floor(page))} ${tmp} ${MAX_SIDE} <<'TEAMMATES_PY'\n${SHRINK_SCRIPT}\nTEAMMATES_PY`, 120);
    const last = (run.output ?? '').trim().split('\n').pop() ?? '';
    let info: { error?: string; width?: number; height?: number; bytes?: number; pages?: number };
    try { info = JSON.parse(last); } catch { return { ok: false, error: `Couldn't prepare the picture: ${(run.output ?? '').trim().slice(-300) || `exit ${run.exit_code}`}` }; }
    if (info.error) return { ok: false, error: info.error };
    const size = Number(info.bytes);
    if (!size || size > MAX_BYTES) return { ok: false, error: `Unexpected picture size (${size} bytes)` };
    const parts: Buffer[] = [];
    for (let off = 0; off < size; off += CHUNK_BYTES) {
      const r = await orgo.bash(computerId, undefined, `tail -c +${off + 1} ${tmp} | head -c ${CHUNK_BYTES} | base64 -w0`, 60);
      if (r.exit_code !== 0) return { ok: false, error: `Couldn't read the picture back: ${(r.output ?? '').slice(-200)}` };
      parts.push(Buffer.from((r.output ?? '').trim(), 'base64'));
    }
    const bytes = Buffer.concat(parts);
    if (bytes.length !== size) return { ok: false, error: `Read ${bytes.length} of ${size} bytes of the picture` };
    return { ok: true, dataUrl: `data:image/jpeg;base64,${bytes.toString('base64')}`, width: info.width ?? 0, height: info.height ?? 0, pages: info.pages };
  } finally {
    await orgo.bash(computerId, undefined, `rm -f ${tmp}`, 20).catch(() => {});
  }
}
