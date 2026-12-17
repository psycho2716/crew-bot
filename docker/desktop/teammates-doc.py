#!/usr/bin/env python3
"""teammates-doc: exact, verifiable document edits for Bots.

Office files (.docx .xlsx .pptx) are zips of XML parts. These commands change only the XML elements an edit
needs, copy every other part through untouched in the same order, and let the Bot prove it:

  teammates-doc inspect FILE                       parts, and the text of each paragraph/run, cell or slide
  teammates-doc text FILE                          plain text (docx, xlsx, pptx, pdf; OCR for images/scans)
  teammates-doc replace IN OUT --find A --with B   replace text inside runs, keeping each run's formatting
  teammates-doc set-cell IN OUT --sheet S --cell B4 --value V    change one spreadsheet cell in place
  teammates-doc fill TEMPLATE OUT --data data.json fill a {{ jinja }} .docx template (docxtpl)
  teammates-doc diff A B                           which parts differ, and how (canonical XML diff)
  teammates-doc render FILE OUTDIR                 PDF + one PNG per page (LibreOffice, pdftoppm)
  teammates-doc compare A B OUTDIR                 render both, compare page by page, write diff images
  teammates-doc check FILE                         zip + XML integrity, and that LibreOffice opens it
"""
import argparse, difflib, json, os, posixpath, re, shutil, subprocess, sys, tempfile, zipfile
from lxml import etree

W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
PR = 'http://schemas.openxmlformats.org/package/2006/relationships'
XML_SPACE = '{http://www.w3.org/XML/1998/namespace}space'
OFFICE = ('.docx', '.docm', '.dotx', '.xlsx', '.xlsm', '.xltx', '.pptx', '.pptm', '.potx')


def die(msg):
    print(f'error: {msg}', file=sys.stderr)
    sys.exit(1)


def ext(path):
    return os.path.splitext(path)[1].lower()


# ---------- zip parts, rewritten in place ----------

def read_parts(path):
    with zipfile.ZipFile(path) as z:
        return [(i, z.read(i.filename)) for i in z.infolist()]


def parse(data):
    return etree.fromstring(data, etree.XMLParser(remove_blank_text=False, resolve_entities=False, huge_tree=True))


def serialize(root, original):
    """Root back to bytes, keeping the original XML declaration line exactly."""
    m = re.match(rb'<\?xml[^>]*\?>\s*', original)
    body = etree.tostring(root, encoding='UTF-8', xml_declaration=False)
    return (m.group(0) if m else b'') + body


def write_parts(src_parts, out, changed):
    """Same entries, same order, same compression and dates; only `changed` parts get new bytes."""
    tmp = out + '.tmp'
    try:
        with zipfile.ZipFile(tmp, 'w') as z:
            for info, data in src_parts:
                z.writestr(info, changed.get(info.filename, data), compress_type=info.compress_type)
        os.replace(tmp, out)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def text_parts(path):
    """XML parts that hold the document's visible text, by format."""
    e = ext(path)
    names = [i.filename for i, _ in read_parts(path)]
    if e.startswith('.doc') or e == '.dotx':
        pat = re.compile(r'^word/(document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$')
        return [n for n in names if pat.match(n)], W
    if e.startswith('.ppt') or e == '.potx':
        pat = re.compile(r'^ppt/(slides/slide\d+|notesSlides/notesSlide\d+|slideLayouts/slideLayout\d+|slideMasters/slideMaster\d+)\.xml$')
        return [n for n in names if pat.match(n)], A
    if e.startswith('.xl'):
        return [n for n in names if n == 'xl/sharedStrings.xml' or re.match(r'^xl/worksheets/sheet\d+\.xml$', n)], S
    die(f'not an Office file: {path}')


# ---------- replace text across runs ----------

def paragraphs(root, ns):
    if ns == S:  # shared strings: each <si>; inline strings: each <is>
        return list(root.iter(f'{{{S}}}si')) + list(root.iter(f'{{{S}}}is'))
    return list(root.iter(f'{{{ns}}}p'))


def own_text(p, ns):
    """Text nodes of this paragraph only: not those of a nested paragraph (text box) or a phonetic guide (rPh)."""
    out = []
    for t in p.iter(f'{{{ns}}}t'):
        a = t.getparent()
        while a is not None and a is not p and a.tag not in (f'{{{ns}}}p', f'{{{ns}}}si', f'{{{ns}}}is', f'{{{S}}}rPh'):
            a = a.getparent()
        if a is p:
            out.append(t)
    return out


def replace_in_paragraph(p, ns, find, new, limit):
    nodes = own_text(p, ns)
    if not nodes:
        return []
    texts = [t.text or '' for t in nodes]
    joined = ''.join(texts)
    starts, pos = [], 0
    for s in texts:
        starts.append(pos)
        pos += len(s)
    hits, i = [], joined.find(find)
    while i != -1 and (limit is None or len(hits) < limit):
        hits.append(i)
        i = joined.find(find, i + len(find))
    done = []
    for h in reversed(hits):  # from the end, so earlier offsets stay valid
        end = h + len(find)
        a = max(k for k in range(len(nodes)) if starts[k] <= h and (starts[k] < end or len(texts[k]) == 0))
        b = max(k for k in range(len(nodes)) if starts[k] < end)
        ta, tb = texts[a], texts[b]
        if a == b:
            texts[a] = ta[:h - starts[a]] + new + ta[end - starts[a]:]
        else:
            texts[a] = ta[:h - starts[a]] + new
            for k in range(a + 1, b):
                texts[k] = ''
            texts[b] = tb[end - starts[b]:]
        done.append({'offset': h, 'runs': list(range(a, b + 1))})
    for t, s in zip(nodes, texts):
        if (t.text or '') != s:
            t.text = s
            if ns != A and (s != s.strip() or '  ' in s):
                t.set(XML_SPACE, 'preserve')
    return done


def run_props(t, ns):
    r = t.getparent()
    rpr = r.find(f'{{{W}}}rPr') if ns == W else r.find(f'{{{A}}}rPr')
    return etree.tostring(rpr) if rpr is not None else b''


def clean_value(v):
    if re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f]', v):
        die('the new text contains control characters that XML cannot hold')
    return v


def cmd_replace(a):
    if not a.find:
        die('--find must not be empty')
    clean_value(a.replacement)
    parts = read_parts(a.input)
    names, ns = text_parts(a.input)
    if a.part:
        names = [n for n in names if n == a.part] or die(f'no text part named {a.part}')
    changed, report, left = {}, [], a.count
    for info, data in parts:
        if info.filename not in names or (left is not None and left <= 0):
            continue
        root = parse(data)
        part_hits = 0
        for idx, p in enumerate(paragraphs(root, ns)):
            nodes = own_text(p, ns)
            before = ''.join(t.text or '' for t in nodes)
            hits = replace_in_paragraph(p, ns, a.find, a.replacement, left)
            if not hits:
                continue
            mixed = any(len({run_props(nodes[k], ns) for k in h['runs']}) > 1 for h in hits) if ns != S else False
            report.append({'part': info.filename, 'paragraph': idx, 'matches': len(hits),
                           'old': before, 'new': ''.join(t.text or '' for t in nodes),
                           'runs_touched': sorted({k for h in hits for k in h['runs']}),
                           'warning': 'match spans runs with different formatting; the new text takes the first run\'s formatting' if mixed else None})
            part_hits += len(hits)
            if left is not None:
                left -= len(hits)
                if left <= 0:
                    break
        if part_hits:
            changed[info.filename] = serialize(root, data)
    if not changed:
        die(f'"{a.find}" not found in {", ".join(names)} (text split by fields, tracked changes or line breaks will not match; run inspect)')
    write_parts(parts, a.output, changed)
    print(json.dumps({'output': a.output, 'parts_changed': sorted(changed), 'edits': report}, ensure_ascii=False, indent=1))


# ---------- spreadsheet cell ----------

def sheet_part(parts, sheet):
    files = {i.filename: d for i, d in parts}
    wb = parse(files['xl/workbook.xml'])
    rels = parse(files['xl/_rels/workbook.xml.rels'])
    target = None
    for s in wb.iter(f'{{{S}}}sheet'):
        if s.get('name') == sheet:
            rid = s.get(f'{{{R}}}id')
            target = next((r.get('Target') for r in rels.iter(f'{{{PR}}}Relationship') if r.get('Id') == rid), None)
            if not target:
                die(f'sheet "{sheet}" has no part in the workbook relationships')
    if not target:
        die(f'no sheet named "{sheet}" (sheets: {", ".join(s.get("name") for s in wb.iter(f"{{{S}}}sheet"))})')
    return target.lstrip('/') if target.startswith('/') else posixpath.normpath(posixpath.join('xl', target))


def col_index(ref):
    n = 0
    for ch in re.match(r'[A-Z]+', ref).group(0):
        n = n * 26 + ord(ch) - 64
    return n


def cmd_set_cell(a):
    ref = a.cell.upper()
    if not re.fullmatch(r'[A-Z]{1,3}[1-9][0-9]{0,6}', ref):
        die('cell must look like B4')
    clean_value(a.value)
    parts = read_parts(a.input)
    name = sheet_part(parts, a.sheet)
    data = dict((i.filename, d) for i, d in parts)[name]
    root = parse(data)
    sd = root.find(f'{{{S}}}sheetData')
    if sd is None:
        die(f'"{a.sheet}" is not a worksheet (no cells)')
    if any(r.get('r') is None for r in sd.findall(f'{{{S}}}row')) or any(c.get('r') is None for c in sd.iter(f'{{{S}}}c')):
        die('this sheet has rows or cells without addresses; edit it with docpython + openpyxl on a copy and compare')
    rown = int(re.search(r'\d+', ref).group(0))
    row = next((r for r in sd.findall(f'{{{S}}}row') if r.get('r') == str(rown)), None)
    if row is None:
        row = etree.SubElement(sd, f'{{{S}}}row', r=str(rown))
        rows = sorted(sd.findall(f'{{{S}}}row'), key=lambda r: int(r.get('r')))
        for r in rows:
            sd.append(r)
    cell = next((c for c in row.findall(f'{{{S}}}c') if c.get('r') == ref), None)
    old = None
    if cell is None:
        cell = etree.SubElement(row, f'{{{S}}}c', r=ref)
        cells = sorted(row.findall(f'{{{S}}}c'), key=lambda c: col_index(c.get('r')))
        for c in cells:
            row.append(c)
    else:
        old = etree.tostring(cell, encoding='unicode')
    formula = cell.find(f'{{{S}}}f')
    if formula is not None and not a.drop_formula:
        die(f'{ref} holds a formula; pass --drop-formula to overwrite it with a value')
    if formula is not None and formula.get('t') in ('shared', 'array'):
        die(f'{ref} holds a {formula.get("t")} formula that other cells depend on; change it in Excel/LibreOffice instead')
    for child in list(cell):
        if child.tag in (f'{{{S}}}v', f'{{{S}}}is', f'{{{S}}}f'):
            cell.remove(child)
    v = a.value
    if re.fullmatch(r'-?\d+(\.\d+)?([eE][-+]?\d+)?', v) and not a.text:
        cell.attrib.pop('t', None)
        etree.SubElement(cell, f'{{{S}}}v').text = v
    else:  # inline string: style (s=) stays, so the cell keeps its font, fill, border and number format
        cell.set('t', 'inlineStr')
        t = etree.SubElement(etree.SubElement(cell, f'{{{S}}}is'), f'{{{S}}}t')
        t.text = v
        if v != v.strip():
            t.set(XML_SPACE, 'preserve')
    changed = {name: serialize(root, data)}
    files = dict((i.filename, d) for i, d in parts)
    # Formulas elsewhere still hold cached results: ask Excel/LibreOffice to recalculate on open.
    wb_data = files['xl/workbook.xml']
    wb = parse(wb_data)
    calc = wb.find(f'{{{S}}}calcPr')
    if calc is None or calc.get('fullCalcOnLoad') != '1':
        if calc is None:
            calc = etree.SubElement(wb, f'{{{S}}}calcPr')
            ext_list = wb.find(f'{{{S}}}extLst')  # calcPr must come before extLst
            if ext_list is not None:
                ext_list.addprevious(calc)
        calc.set('fullCalcOnLoad', '1')
        changed['xl/workbook.xml'] = serialize(wb, wb_data)
    # A dropped formula must leave the calculation chain too, or Excel reports a repaired file.
    if formula is not None and 'xl/calcChain.xml' in files:
        chain = parse(files['xl/calcChain.xml'])
        for c in list(chain):
            if c.get('r') == ref:
                chain.remove(c)
        changed['xl/calcChain.xml'] = serialize(chain, files['xl/calcChain.xml'])
    write_parts(parts, a.output, changed)
    print(json.dumps({'output': a.output, 'parts_changed': sorted(changed), 'cell': ref, 'old': old,
                      'new': etree.tostring(cell, encoding='unicode'),
                      'note': 'xl/workbook.xml gets fullCalcOnLoad="1" so formulas recalculate when the file is opened'}, ensure_ascii=False, indent=1))


# ---------- template fill ----------

def cmd_fill(a):
    from docxtpl import DocxTemplate
    with open(a.data, encoding='utf-8') as f:
        ctx = json.load(f)
    doc = DocxTemplate(a.template)
    missing = sorted(doc.get_undeclared_template_variables() - set(ctx))
    doc.render(ctx, autoescape=True)
    doc.save(a.output)
    print(json.dumps({'output': a.output, 'filled': sorted(ctx), 'missing_in_data': missing}, indent=1))


# ---------- read ----------

def cmd_inspect(a):
    e = ext(a.file)
    if e in OFFICE:
        parts = read_parts(a.file)
        print('parts:')
        for i, d in parts:
            print(f'  {i.filename}  {len(d)} bytes')
        names, ns = text_parts(a.file)
        files = {i.filename: d for i, d in parts}
        for n in names:
            root = parse(files[n])
            print(f'\n== {n}')
            if ns == S and 'worksheets' in n:
                for c in root.iter(f'{{{S}}}c'):
                    v = c.find(f'{{{S}}}v'); f = c.find(f'{{{S}}}f'); t = ''.join(x.text or '' for x in c.iter(f'{{{S}}}t'))
                    print(f'  {c.get("r")} t={c.get("t") or "n"} s={c.get("s") or "0"}' + (f' ={f.text}' if f is not None else '') + (f' v={v.text}' if v is not None else '') + (f' "{t}"' if t else ''))
                continue
            for idx, p in enumerate(paragraphs(root, ns)):
                runs = [t.text or '' for t in p.iter(f'{{{ns}}}t')]
                if any(runs):
                    print(f'  [{idx}] ' + ' | '.join(repr(r) for r in runs))
    elif e == '.pdf':
        import pymupdf as fitz
        doc = fitz.open(a.file)
        print(f'pages: {doc.page_count}  metadata: {json.dumps(doc.metadata)}')
        for i, page in enumerate(doc):
            fonts = sorted({f[3] for f in page.get_fonts()})
            print(f'  page {i + 1}: {page.rect.width:.0f}x{page.rect.height:.0f}pt, {len(page.get_text("text"))} chars, images {len(page.get_images())}, fonts {fonts}')
    else:
        die('inspect handles .docx .xlsx .pptx and .pdf')


def ocr(path):
    return subprocess.run(['tesseract', path, '-', '--psm', '3'], capture_output=True, text=True).stdout


def cmd_text(a):
    e = ext(a.file)
    if e in ('.docx', '.docm', '.dotx'):
        import docx
        d = docx.Document(a.file)
        for p in d.paragraphs:
            print(p.text)
        for ti, t in enumerate(d.tables):
            print(f'\n[table {ti + 1}]')
            for r in t.rows:
                print(' | '.join(c.text for c in r.cells))
    elif e in ('.xlsx', '.xlsm', '.xltx'):
        import openpyxl
        wb = openpyxl.load_workbook(a.file, data_only=True, read_only=True)
        for ws in wb.worksheets:
            print(f'[sheet {ws.title}]')
            for row in ws.iter_rows(values_only=True):
                if any(v is not None for v in row):
                    print('\t'.join('' if v is None else str(v) for v in row))
    elif e in ('.pptx', '.pptm', '.potx'):
        import pptx
        for i, s in enumerate(pptx.Presentation(a.file).slides):
            print(f'[slide {i + 1}]')
            for sh in s.shapes:
                if sh.has_text_frame and sh.text_frame.text.strip():
                    print(sh.text_frame.text)
    elif e == '.pdf':
        import pymupdf as fitz
        doc = fitz.open(a.file)
        for i, page in enumerate(doc):
            t = page.get_text('text')
            if len(t.strip()) < 20:  # scanned page: OCR it
                with tempfile.TemporaryDirectory() as d:
                    png = os.path.join(d, 'p.png')
                    page.get_pixmap(dpi=300).save(png)
                    t = ocr(png)
            print(f'[page {i + 1}]\n{t}')
    elif e in ('.png', '.jpg', '.jpeg', '.tif', '.tiff', '.bmp', '.webp'):
        print(ocr(a.file))
    else:
        die('text handles docx, xlsx, pptx, pdf and images')


# ---------- verify ----------

def canon(data):
    try:
        return etree.tostring(parse(data), method='c14n').decode('utf-8', 'replace')
    except Exception:
        return None


def cmd_diff(a):
    pa = {i.filename: d for i, d in read_parts(a.a)}
    pb = {i.filename: d for i, d in read_parts(a.b)}
    order_a = [i.filename for i, _ in read_parts(a.a)]
    order_b = [i.filename for i, _ in read_parts(a.b)]
    added, removed = sorted(set(pb) - set(pa)), sorted(set(pa) - set(pb))
    changed = [n for n in order_a if n in pb and pa[n] != pb[n]]
    print(json.dumps({'added': added, 'removed': removed, 'same_order': order_a == order_b,
                      'changed': changed, 'unchanged': len(pa) - len(removed) - len(changed)}, indent=1))
    for n in changed:
        ca, cb = canon(pa[n]), canon(pb[n])
        if ca is None or cb is None:
            print(f'\n== {n}: binary part differs ({len(pa[n])} -> {len(pb[n])} bytes)')
            continue
        if ca == cb:
            print(f'\n== {n}: same XML content (serialization only)')
            continue
        la = re.sub(r'>\s*<', '>\n<', ca).splitlines()
        lb = re.sub(r'>\s*<', '>\n<', cb).splitlines()
        print(f'\n== {n}')
        out = list(difflib.unified_diff(la, lb, 'before', 'after', n=1, lineterm=''))
        print('\n'.join(out[:200]) + ('\n... (diff truncated)' if len(out) > 200 else ''))


def to_pdf(path, outdir):
    os.makedirs(outdir, exist_ok=True)
    if ext(path) == '.pdf':
        dst = os.path.join(outdir, os.path.basename(path))
        if os.path.abspath(dst) != os.path.abspath(path):
            shutil.copy(path, dst)
        return dst
    profile = tempfile.mkdtemp(prefix='lo-')  # own profile: parallel runs don't collide
    try:
        r = subprocess.run(['soffice', f'-env:UserInstallation=file://{profile}', '--headless', '--norestore',
                            '--convert-to', 'pdf', '--outdir', outdir, path], capture_output=True, text=True, timeout=240)
    except subprocess.TimeoutExpired:
        die(f'LibreOffice took over 4 minutes converting {path}')
    finally:
        shutil.rmtree(profile, ignore_errors=True)
    pdf = os.path.join(outdir, os.path.splitext(os.path.basename(path))[0] + '.pdf')
    if not os.path.exists(pdf):
        die(f'LibreOffice could not convert {path}: {(r.stderr or r.stdout).strip()[-400:]}')
    return pdf


def render(path, outdir, dpi):
    pdf = to_pdf(path, outdir)
    for f in os.listdir(outdir):  # pages from an earlier render into the same folder
        if f.startswith('page') and f.endswith('.png'):
            os.remove(os.path.join(outdir, f))
    prefix = os.path.join(outdir, 'page')
    subprocess.run(['pdftoppm', '-r', str(dpi), '-png', pdf, prefix], check=True)
    pages = sorted((f for f in os.listdir(outdir) if f.startswith('page') and f.endswith('.png')),
                   key=lambda f: int(re.search(r'(\d+)\.png$', f).group(1)))
    return pdf, [os.path.join(outdir, f) for f in pages]


def cmd_render(a):
    pdf, pages = render(a.file, a.outdir, a.dpi)
    print(json.dumps({'pdf': pdf, 'pages': pages}, indent=1))


def cmd_compare(a):
    from PIL import Image, ImageChops
    _, pa = render(a.a, os.path.join(a.outdir, 'a'), a.dpi)
    _, pb = render(a.b, os.path.join(a.outdir, 'b'), a.dpi)
    result = {'pages_a': len(pa), 'pages_b': len(pb), 'pages': []}
    for i in range(max(len(pa), len(pb))):
        if i >= len(pa) or i >= len(pb):
            result['pages'].append({'page': i + 1, 'status': 'only in ' + ('b' if i >= len(pa) else 'a')})
            continue
        ia, ib = Image.open(pa[i]).convert('RGB'), Image.open(pb[i]).convert('RGB')
        if ia.size != ib.size:
            result['pages'].append({'page': i + 1, 'status': 'page size differs', 'a': ia.size, 'b': ib.size})
            continue
        d = ImageChops.difference(ia, ib).convert('L').point(lambda v: 255 if v > 24 else 0)
        box = d.getbbox()
        if not box:
            result['pages'].append({'page': i + 1, 'status': 'identical'})
            continue
        changed = d.histogram()[255]
        marked = ib.copy()
        red = Image.new('RGB', ib.size, (255, 0, 0))
        marked.paste(red, mask=d)
        out = os.path.join(a.outdir, f'diff-page{i + 1}.png')
        marked.save(out)
        w, h = ib.size
        result['pages'].append({'page': i + 1, 'status': 'changed', 'changed_pixels': changed,
                                'area_pct': round(100 * changed / (w * h), 3),
                                'box_px': box, 'box_pct': [round(100 * box[0] / w, 1), round(100 * box[1] / h, 1), round(100 * box[2] / w, 1), round(100 * box[3] / h, 1)],
                                'diff_image': out})
    print(json.dumps(result, indent=1))


def cmd_check(a):
    problems = []
    if ext(a.file) in OFFICE:
        with zipfile.ZipFile(a.file) as z:
            bad = z.testzip()
            if bad:
                problems.append(f'corrupt zip entry {bad}')
            names = z.namelist()
            for n in ('[Content_Types].xml', '_rels/.rels'):
                if n not in names:
                    problems.append(f'missing {n}')
            for n in names:
                if n.endswith('.xml') or n.endswith('.rels'):
                    try:
                        parse(z.read(n))
                    except Exception as e:
                        problems.append(f'{n}: {e}')
    with tempfile.TemporaryDirectory() as d:
        try:
            pdf = to_pdf(a.file, d)
            import pymupdf as fitz
            pages = fitz.open(pdf).page_count
        except SystemExit:
            problems.append('LibreOffice could not open it')
            pages = 0
    print(json.dumps({'file': a.file, 'ok': not problems, 'pages': pages, 'problems': problems}, indent=1))
    sys.exit(0 if not problems else 2)


def main():
    p = argparse.ArgumentParser(prog='teammates-doc', description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest='cmd', required=True)
    s = sub.add_parser('inspect'); s.add_argument('file'); s.set_defaults(fn=cmd_inspect)
    s = sub.add_parser('text'); s.add_argument('file'); s.set_defaults(fn=cmd_text)
    s = sub.add_parser('replace'); s.add_argument('input'); s.add_argument('output')
    s.add_argument('--find', required=True); s.add_argument('--with', dest='replacement', required=True)
    s.add_argument('--part', help='only this part, e.g. word/document.xml'); s.add_argument('--count', type=int, help='at most this many replacements')
    s.set_defaults(fn=cmd_replace)
    s = sub.add_parser('set-cell'); s.add_argument('input'); s.add_argument('output')
    s.add_argument('--sheet', required=True); s.add_argument('--cell', required=True); s.add_argument('--value', required=True)
    s.add_argument('--text', action='store_true', help='store a number-like value as text'); s.add_argument('--drop-formula', action='store_true')
    s.set_defaults(fn=cmd_set_cell)
    s = sub.add_parser('fill'); s.add_argument('template'); s.add_argument('output'); s.add_argument('--data', required=True); s.set_defaults(fn=cmd_fill)
    s = sub.add_parser('diff'); s.add_argument('a'); s.add_argument('b'); s.set_defaults(fn=cmd_diff)
    s = sub.add_parser('render'); s.add_argument('file'); s.add_argument('outdir'); s.add_argument('--dpi', type=int, default=110); s.set_defaults(fn=cmd_render)
    s = sub.add_parser('compare'); s.add_argument('a'); s.add_argument('b'); s.add_argument('outdir'); s.add_argument('--dpi', type=int, default=110); s.set_defaults(fn=cmd_compare)
    s = sub.add_parser('check'); s.add_argument('file'); s.set_defaults(fn=cmd_check)
    a = p.parse_args()
    for f in [x for x in (getattr(a, 'input', None), getattr(a, 'file', None), getattr(a, 'a', None), getattr(a, 'b', None), getattr(a, 'template', None)) if x]:
        if not os.path.exists(f):
            die(f'no such file: {f}')
    if getattr(a, 'output', None) and os.path.abspath(a.output) == os.path.abspath(getattr(a, 'input', '') or getattr(a, 'template', '')):
        die('write to a new file, not over the original (keep the original to diff and compare against)')
    a.fn(a)


if __name__ == '__main__':
    main()
