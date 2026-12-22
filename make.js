// Files the model makes with create_file: xlsx, pdf, md, txt, pptx and csv. The same code runs on the desktop (main process)
// and on the phones (the page). The libraries come through `load()`, never a top-level require, so the phone bundle doesn't
// pull them in: the desktop requires them in main.js, the phones import www/vendor/make-libs.js on first use.
const { toB64 } = require('./seal');

const CREATE = 'create_file';
const MIME = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf', md: 'text/markdown', txt: 'text/plain', csv: 'text/csv',
};
const SOURCE_MAX = 20000; // characters of what the model wrote that later turns get back (see Lib.requestMessages)
const CELL_MAX = 32767; // characters in a cell: Excel's limit
const CELLS_MAX = 200000; // cells in one spreadsheet or CSV; beyond that the model should make a smaller file

const CREATE_DEF = {
  type: 'function',
  function: {
    name: CREATE,
    description: 'Create a file and attach it to your reply, where the user can save it. Use it when the user asks for a file, document, '
      + 'spreadsheet or presentation. Formats: "xlsx" (Excel) and "csv" take "sheets" (csv uses the first sheet; csv may give "content" '
      + 'instead); the first row of a sheet is its header, cells are strings, numbers, booleans or null, and a string starting with "=" '
      + 'is an Excel formula in English syntax, filling its own cell only (no LET, LAMBDA or formulas that spill). "pdf" takes "content" in Markdown (headings, lists, tables, bold, italic, code). "md" and "txt" take '
      + '"content". "pptx" (PowerPoint) takes "slides", and optionally a deck "title" and "subtitle" for a title slide. '
      + "Don't repeat the file's contents in your reply.",
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'File name; the extension is added from the format' },
        format: { type: 'string', enum: Object.keys(MIME) },
        content: { type: 'string', description: 'md, txt and csv: the text. pdf: Markdown' },
        sheets: {
          type: 'array', description: 'xlsx and csv',
          items: { type: 'object', properties: { name: { type: 'string' }, rows: { type: 'array', items: { type: 'array', items: {} } } }, required: ['rows'] },
        },
        title: { type: 'string', description: 'pptx: title slide' },
        subtitle: { type: 'string', description: 'pptx: under the title' },
        slides: {
          type: 'array', description: 'pptx',
          items: { type: 'object', properties: { title: { type: 'string' }, bullets: { type: 'array', items: { type: 'string' } }, notes: { type: 'string' } } },
        },
      },
      required: ['name', 'format'],
    },
  },
};

const isStr = (v) => typeof v === 'string';
const optStr = (v, what) => { if (v !== undefined && v !== null && !isStr(v)) throw new Error(`"${what}" must be a string.`); return v ?? ''; };
const isCell = (v) => v === null || isStr(v) || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));

/** The sheets in `args`, checked: [{name, rows}] with rows of cells. */
function sheetsOf(args) {
  if (!Array.isArray(args.sheets) || !args.sheets.length) throw new Error('Give "sheets": [{"name": "Sheet1", "rows": [["Header", ...], [...]]}].');
  let cells = 0;
  return args.sheets.map((s, i) => {
    if (!s || typeof s !== 'object' || !Array.isArray(s.rows) || !s.rows.length) throw new Error(`Sheet ${i + 1} needs "rows", an array of rows.`);
    for (const r of s.rows) {
      if (!Array.isArray(r) || !r.every(isCell)) throw new Error(`Sheet ${i + 1}: every row must be an array of strings, numbers, booleans or null.`);
      cells += r.length;
    }
    if (cells > CELLS_MAX) throw new Error(`Too many cells (over ${CELLS_MAX}); make a smaller file.`);
    return { name: optStr(s.name, 'name') || `Sheet${i + 1}`, rows: s.rows };
  });
}

/** CSV text for `rows`, quoted where a cell needs it. */
const csvOf = (rows) => rows.map((r) => r.map((v) => {
  const s = v === null ? '' : String(v);
  return /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}).join(',')).join('\r\n') + '\r\n';

/** Text without the control characters XML 1.0 forbids, and which break a file that has them. */
// eslint-disable-next-line no-control-regex
const clean = (s) => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '');
/** Text that is safe inside XML. */
const xml = (s) => clean(s).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]);
const colName = (i) => { let s = ''; for (i++; i; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };

// Functions newer than the xlsx format: the file must hold them as _xlfn.NAME, or Excel shows #NAME? (XlsxWriter's list, without
// the ones that go online, such as WEBSERVICE and IMAGE).
const NEWER = new Set(('ACOT ACOTH AGGREGATE ARABIC ARRAYTOTEXT BASE BETA.DIST BETA.INV BINOM.DIST BINOM.DIST.RANGE BINOM.INV BITAND BITLSHIFT BITOR BITRSHIFT BITXOR BYCOL '
  + 'BYROW CEILING.MATH CEILING.PRECISE CHISQ.DIST CHISQ.DIST.RT CHISQ.INV CHISQ.INV.RT CHISQ.TEST CHOOSECOLS CHOOSEROWS COMBINA CONCAT CONFIDENCE.NORM '
  + 'CONFIDENCE.T COT COTH COVARIANCE.P COVARIANCE.S CSC CSCH DAYS DECIMAL DROP ENCODEURL ERF.PRECISE ERFC.PRECISE EXPAND EXPON.DIST F.DIST F.DIST.RT F.INV '
  + 'F.INV.RT F.TEST FILTERXML FLOOR.MATH FLOOR.PRECISE FORECAST.ETS FORECAST.ETS.CONFINT FORECAST.ETS.SEASONALITY FORECAST.ETS.STAT FORECAST.LINEAR '
  + 'FORMULATEXT GAMMA GAMMA.DIST GAMMA.INV GAMMALN.PRECISE GAUSS GROUPBY HSTACK HYPGEOM.DIST IFNA IFS IMCOSH IMCOT IMCSC IMCSCH IMSEC IMSECH IMSINH IMTAN '
  + 'ISFORMULA ISOMITTED ISOWEEKNUM LAMBDA LET LOGNORM.DIST LOGNORM.INV MAKEARRAY MAP MAXIFS MINIFS MODE.MULT MODE.SNGL MUNIT NEGBINOM.DIST NORM.DIST '
  + 'NORM.INV NORM.S.DIST NORM.S.INV NUMBERVALUE PDURATION PERCENTILE.EXC PERCENTILE.INC PERCENTOF PERCENTRANK.EXC PERCENTRANK.INC PERMUTATIONA PHI PIVOTBY '
  + 'POISSON.DIST QUARTILE.EXC QUARTILE.INC QUERYSTRING RANDARRAY RANK.AVG RANK.EQ REDUCE REGEXEXTRACT REGEXREPLACE REGEXTEST RRI SCAN SEC SECH SEQUENCE '
  + 'SHEET SHEETS SKEW.P SORTBY STDEV.P STDEV.S SWITCH T.DIST T.DIST.2T T.DIST.RT T.INV T.INV.2T T.TEST TAKE TEXTAFTER TEXTBEFORE TEXTJOIN TEXTSPLIT TOCOL '
  + 'TOROW TRIMRANGE UNICHAR UNICODE UNIQUE VALUETOTEXT VAR.P VAR.S VSTACK WEIBULL.DIST WRAPCOLS WRAPROWS XLOOKUP XMATCH XOR Z.TEST'
).split(' '));
const STRINGS = /("(?:[^"]|"")*")/; // splits a formula: text in quotes at odd places

/**
 * What `v` ("=...") goes into the file as, or null when it isn't a formula but text such as "=== Totals ===": Excel calls a file
 * with a formula it can't read damaged. This is a rough check: brackets match and no two values stand side by side.
 * `renamed` is a Map of the model's sheet names (in lower case) to the ones in the file.
 */
function formulaOf(v, renamed) {
  const f = v.slice(1).trim(), quote = (n) => `'${n.replace(/'/g, "''")}'!`;
  const bare = f.replace(new RegExp(STRINGS, 'g'), '0').replace(/'(?:[^']|'')+'!/g, 'S!').replace(/\{[^{}]*\}/g, '0');
  let depth = 0;
  for (const c of bare) if (c === '(') depth++; else if (c === ')' && --depth < 0) return null;
  if (depth || !/^[-+(\p{L}\p{N}_$.#]/u.test(bare) || /[-+*/^&=<>:,(!]$/.test(bare) || /[^\p{L}\p{N}\s_$.,:!()+\-*/^&=<>%#?\\]/u.test(bare)
    || /[\p{L}\p{N}_.)%]\s+[\p{L}\p{N}_($]/u.test(bare)) return null;
  return f.split(STRINGS).map((s, i) => (i % 2 ? s : s
    .replace(/'((?:[^']|'')+)'!/g, (m, n) => { const to = renamed.get(n.replace(/''/g, "'").toLowerCase()); return to ? quote(to) : m; })
    .replace(/(?<![\p{L}\p{N}_.'!])([\p{L}_][\p{L}\p{N}_.]*)!/gu, (m, n) => { const to = renamed.get(n.toLowerCase()); return to ? quote(to) : m; })
    .replace(/(?<![\w.])[A-Z][A-Z0-9.]*(?=\()/gi, (n) => {
      const up = n.toUpperCase();
      return up === 'FILTER' || up === 'SORT' ? '_xlfn._xlws.' + up : NEWER.has(up) ? '_xlfn.' + up : n;
    }))).join('');
}

/** An .xlsx written by hand (SpreadsheetML): inline strings, numbers, booleans and formulas; the first row bold; fitted column widths. */
async function xlsx(sheets, JSZip) {
  const zip = new JSZip(), used = new Set(['history']), renamed = new Map(); // Excel keeps "History" for itself
  const names = sheets.map((s) => { // Excel: at most 31 characters, none of []:*?/\, no apostrophe at either end, and unique
    const base = clean(s.name).replace(/[[\]:*?/\\]/g, ' ').replace(/^[\s']+/, '').slice(0, 31).replace(/[\s'\ud800-\udbff]+$/, '') || 'Sheet';
    let n = base; for (let k = 2; used.has(n.toLowerCase()); k++) n = base.slice(0, 31 - String(k).length - 1) + ' ' + k;
    used.add(n.toLowerCase());
    if (!renamed.has(s.name.toLowerCase())) renamed.set(s.name.toLowerCase(), n);
    return n;
  });
  sheets.forEach((s, i) => {
    const width = [];
    const rows = s.rows.map((r, y) => `<row r="${y + 1}">${r.map((v, x) => {
      if (v === null || v === '') return '';
      const ref = colName(x) + (y + 1), bold = y === 0 ? ' s="1"' : '';
      width[x] = Math.max(width[x] || 0, Math.min(60, String(v).length));
      if (typeof v === 'number') return `<c r="${ref}"${bold}><v>${v}</v></c>`;
      if (typeof v === 'boolean') return `<c r="${ref}" t="b"${bold}><v>${v ? 1 : 0}</v></c>`;
      const f = v.length > 1 && v[0] === '=' ? formulaOf(v, renamed) : null;
      if (f) return `<c r="${ref}"${bold}><f>${xml(f)}</f></c>`;
      if (v.length > CELL_MAX) throw new Error(`Sheet ${i + 1}, cell ${ref}: a cell can hold at most ${CELL_MAX} characters.`);
      return `<c r="${ref}" t="inlineStr"${bold}><is><t xml:space="preserve">${xml(v)}</t></is></c>`;
    }).join('')}</row>`).join('');
    const cols = width.length ? `<cols>${width.map((w, x) => `<col min="${x + 1}" max="${x + 1}" width="${Math.max(8, (w || 0) + 2)}" customWidth="1"/>`).join('')}</cols>` : '';
    zip.file(`xl/worksheets/sheet${i + 1}.xml`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${cols}<sheetData>${rows}</sheetData></worksheet>`);
  });
  const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') + '</Types>');
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${R}"><sheets>`
    + names.map((n, i) => `<sheet name="${xml(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets><calcPr fullCalcOnLoad="1"/></workbook>'); // formulas have no saved result: work them out on opening
  zip.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${R}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
    + `<Relationship Id="rId${sheets.length + 1}" Type="${R}/styles" Target="styles.xml"/></Relationships>`);
  zip.file('xl/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
    + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
    + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>'
    + '</styleSheet>');
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’',
  ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', bull: '•', middot: '·', deg: '°', plusmn: '±', times: '×', divide: '÷', le: '≤', ge: '≥', ne: '≠', euro: '€', pound: '£', cent: '¢', yen: '¥',
  sect: '§', para: '¶', micro: 'µ', larr: '←', rarr: '→', uarr: '↑', darr: '↓', frac12: '½', frac14: '¼', frac34: '¾', sup2: '²', sup3: '³' };
/** HTML entities in Markdown text as their characters; the page has the browser for this, make.js has none. shortcut: the common names only, add more as they turn up */
const decode = (s) => s.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+\d*));/gi, (m, d, h, n) => {
  if (n) return Object.hasOwn(ENTITY, n) ? ENTITY[n] : m;
  const c = d ? +d : parseInt(h, 16); return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : m;
});
/** The text of raw HTML, one line per block. */
const htmlText = (s) => decode(s.replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '').replace(/\s+/g, ' ').replace(/<br\b[^>]*>|<\/(?:p|div|h[1-6]|li|tr|table|section)\s*>/gi, '\n').replace(/<\/?[a-z][^>]*>/gi, ''))
  .replace(/ *\n\s*/g, '\n').trim();

const PAGE_W = 495; // points of text width on A4 with the margins below
/**
 * A pdfmake table that stays on the page: pdfmake never breaks a word, so columns get their words' width, then smaller letters, then
 * words are cut into lines. shortcut: past about 45 columns even one letter a column is wider than the page; turn the page if that comes up
 */
function pdfTable(t, inline) {
  const textOf = (c) => htmlText(c.text ?? ''), n = t.header.length, all = [t.header, ...t.rows];
  const longest = t.header.map((_, x) => Math.max(1, ...all.map((r) => Math.max(0, ...textOf(r[x] ?? {}).split(/[\s-]+/).map((w) => w.length)))));
  const wordW = (chars, size) => chars * size * 0.6 + (size === 11 ? 16 : 6); // Roboto's average, on the wide side, and the padding
  const size = [11, 9.5, 8, 7].find((s) => longest.reduce((sum, w) => sum + wordW(w, s), 0) <= PAGE_W);
  const cut = size ? 0 : Math.max(1, Math.floor((PAGE_W / n - 6) / (7 * 0.6)));
  const split = (v) => (typeof v === 'string' ? v.replace(new RegExp(`[^\\s]{${cut}}(?=[^\\s])`, 'gu'), '$&\n') : Array.isArray(v) ? v.map(split) : { ...v, text: split(v.text) });
  const cell = (c, more) => { const text = inline(c.tokens); return { text: cut ? split(text) : text, ...more }; };
  return {
    table: {
      headerRows: 1, widths: t.header.map(() => (size && longest.every((w) => wordW(w, size) <= PAGE_W / n) ? '*' : 'auto')),
      body: [t.header.map((c) => cell(c, { bold: true })), ...t.rows.map((r) => r.map((c) => cell(c)))],
    },
    // small: lightHorizontalLines with 3 points of padding instead of 8
    layout: size === 11 ? 'lightHorizontalLines' : { hLineWidth: (i, node) => (i === 0 || i === node.table.body.length ? 0 : i === 1 ? 2 : 1), vLineWidth: () => 0, hLineColor: (i) => (i === 1 ? 'black' : '#aaa'), paddingLeft: () => 3, paddingRight: () => 3 },
    margin: [0, 2, 0, 8], fontSize: size || 7,
  };
}

/** pdfmake content for Markdown `text`, from marked's tokens: headings, paragraphs, lists, tables, code, quotes and rules. */
function pdfContent(text, marked) {
  const inline = (tokens = []) => tokens.map((t) => {
    switch (t.type) {
      case 'strong': return { text: inline(t.tokens), bold: true };
      case 'em': return { text: inline(t.tokens), italics: true };
      case 'del': return { text: inline(t.tokens), decoration: 'lineThrough' };
      case 'codespan': return { text: t.text, background: '#eeeeee' };
      case 'link': return { text: inline(t.tokens), link: t.href, color: '#2563eb', decoration: 'underline' }; // a link to click, never fetched
      case 'image': return { text: `[${decode(t.text || 'image')}]`, italics: true };
      case 'br': return '\n';
      case 'html': return /^<br\b/i.test(t.text) ? '\n' : ''; // other tags go, and the text between them stays
      default: return t.tokens ? inline(t.tokens) : decode(t.text ?? t.raw ?? '');
    }
  });
  const SIZE = [22, 18, 15, 13, 12, 11];
  const blocks = (tokens = []) => tokens.flatMap((t) => {
    switch (t.type) {
      case 'heading': return [{ text: inline(t.tokens), fontSize: SIZE[t.depth - 1], bold: true, margin: [0, 10, 0, 4] }];
      case 'paragraph': return [{ text: inline(t.tokens), margin: [0, 0, 0, 6] }];
      case 'text': return [{ text: t.tokens ? inline(t.tokens) : decode(t.text) }];
      case 'list': return [{
        [t.ordered ? 'ol' : 'ul']: t.items.map((it) => { const b = blocks(it.tokens); if (it.task) b.unshift({ text: it.checked ? '[x]' : '[ ]' }); return b.length === 1 ? b[0] : { stack: b }; }),
        margin: [0, 0, 0, 6], ...(t.ordered && typeof t.start === 'number' && { start: t.start }),
      }];
      case 'table': return [pdfTable(t, inline)];
      case 'html': { const s = htmlText(t.text); return s ? [{ text: s, margin: [0, 0, 0, 6] }] : []; }
      case 'code': return [{ table: { widths: ['*'], body: [[{ text: t.text.replace(/\S{88}(?=\S)/gu, '$&\n'), fontSize: 9, preserveLeadingSpaces: true, fillColor: '#f2f2f2', margin: [4, 4, 4, 4] }]] }, layout: 'noBorders', margin: [0, 2, 0, 8] }];
      case 'blockquote': return [{ stack: blocks(t.tokens), margin: [14, 0, 0, 6], color: '#555555', italics: true }];
      case 'hr': return [{ canvas: [{ type: 'line', x1: 0, y1: 0, x2: 495, y2: 0, lineWidth: 0.5, lineColor: '#999999' }], margin: [0, 6, 0, 6] }];
      case 'space': return [];
      default: return t.text ? [{ text: t.text, margin: [0, 0, 0, 6] }] : [];
    }
  });
  return blocks(marked.lexer(text, { gfm: true }));
}

/**
 * How a slide's bullets fit in a box `h` inches high: the letter size, and the bullets for each slide it takes, since text past the
 * bottom is simply off the slide. An estimate (about 0.43 em a letter of Calibri): PowerPoint does the real layout.
 */
function bulletPages(bullets, h) {
  const tall = (b, size) => b.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length * size * 0.43 / (11.2 * 72))), 0) * size * 1.2 + 8;
  const size = [20, 18, 16].find((s) => bullets.reduce((sum, b) => sum + tall(b, s), 0) <= h * 72) ?? 16;
  const pages = [[]];
  let used = 0;
  for (const b of bullets) {
    if (used && used + tall(b, size) > h * 72) { pages.push([]); used = 0; }
    pages.at(-1).push(b); used += tall(b, size);
  }
  return { size, pages };
}

/** A .pptx: an optional title slide, then a slide per entry with a title, bullets and speaker notes. */
async function pptx(args, PptxGenJS) {
  if (!Array.isArray(args.slides) || !args.slides.length) throw new Error('Give "slides": [{"title": "…", "bullets": ["…"], "notes": "…"}].');
  const p = new PptxGenJS();
  p.layout = 'LAYOUT_WIDE'; // 13.33 × 7.5 in
  const title = clean(optStr(args.title, 'title')), sub = clean(optStr(args.subtitle, 'subtitle')); // pptxgenjs writes control characters as they are, and PowerPoint then can't open the file
  if (title) p.title = title;
  if (title || sub) {
    const s = p.addSlide();
    if (title) s.addText(title, { x: 0.7, y: 2.4, w: 11.9, h: 1.4, fontSize: 40, bold: true, align: 'center' });
    if (sub) s.addText(sub, { x: 0.7, y: 3.9, w: 11.9, h: 0.9, fontSize: 22, color: '666666', align: 'center' });
  }
  args.slides.forEach((d, i) => {
    if (!d || typeof d !== 'object') throw new Error(`Slide ${i + 1} must be an object.`);
    const bullets = d.bullets ?? [];
    if (!Array.isArray(bullets) || !bullets.every(isStr)) throw new Error(`Slide ${i + 1}: "bullets" must be an array of strings.`);
    const head = clean(optStr(d.title, 'title')), notes = clean(optStr(d.notes, 'notes')), h = head ? 5.4 : 6.4;
    const { size, pages } = bulletPages(bullets.map(clean), h);
    pages.forEach((page, k) => {
      const s = p.addSlide();
      if (head) s.addText(k ? `${head} (${k + 1})` : head, { x: 0.6, y: 0.4, w: 12.1, h: 1, fontSize: 30, bold: true });
      if (page.length) s.addText(page.map((b) => ({ text: b, options: { bullet: true, breakLine: true } })), { x: 0.8, y: head ? 1.6 : 0.6, w: 11.7, h, fontSize: size, valign: 'top', paraSpaceAfter: 8 });
      if (notes && !k) s.addNotes(notes);
    });
  });
  return Uint8Array.from(atob(await p.write({ outputType: 'base64' })), (c) => c.charCodeAt(0));
}

/** The deck as a text outline, for later turns. */
const outline = (args) => [args.title && `# ${args.title}`, args.subtitle, ...args.slides.map((d, i) => [
  `## Slide ${i + 1}${d.title ? ': ' + d.title : ''}`, ...(d.bullets || []).map((b) => '- ' + b), d.notes && 'Notes: ' + d.notes,
].filter(Boolean).join('\n'))].filter(Boolean).join('\n\n');

/**
 * Makes the file create_file asks for. Resolves to {name, mime, data (base64), size, made: true, source}, where `source` is a
 * text form of what the model wrote (cut to SOURCE_MAX), or rejects with a message for the model. The name isn't cleaned here.
 * @param {any} args The tool call's arguments, from the model: checked field by field.
 * @param {() => Promise<{pdfmake: any, PptxGenJS: any, JSZip: any, marked: any}>} load The libraries.
 */
async function makeFile(args, load) {
  const format = String(args?.format ?? '').toLowerCase().replace(/^\./, '').replace(/^ppt$/, 'pptx');
  if (!MIME[format]) throw new Error(`"format" must be one of ${Object.keys(MIME).join(', ')}.`);
  const base = optStr(args.name, 'name').trim().replace(new RegExp(`\\.${format}$`, 'i'), '') || 'file';
  let bytes, source;
  if (format === 'md' || format === 'txt' || format === 'pdf' || (format === 'csv' && args.sheets === undefined)) {
    if (!isStr(args.content) || !args.content.trim()) throw new Error('Give the file\'s text as "content".');
    source = args.content;
  }
  if (format === 'md' || format === 'txt') bytes = new TextEncoder().encode(source);
  else if (format === 'csv') {
    source ??= csvOf(sheetsOf(args)[0].rows);
    bytes = new TextEncoder().encode('﻿' + source); // the BOM makes Excel read it as UTF-8
  } else if (format === 'xlsx') {
    const sheets = sheetsOf(args);
    bytes = await xlsx(sheets, (await load()).JSZip);
    source = sheets.map((s) => `Sheet "${s.name}":\n${csvOf(s.rows)}`).join('\n');
  } else if (format === 'pptx') {
    bytes = await pptx(args, (await load()).PptxGenJS);
    source = outline(args);
  } else {
    const { pdfmake, marked } = await load();
    const doc = { info: { title: base }, pageSize: 'A4', pageMargins: [50, 50, 50, 50], content: pdfContent(source, marked), defaultStyle: { font: 'Roboto', fontSize: 11, lineHeight: 1.25 } };
    bytes = new Uint8Array(await pdfmake.createPdf(doc).getBuffer());
  }
  if (source.length > SOURCE_MAX) source = source.slice(0, SOURCE_MAX) + '\n[… the rest is cut here; the file has it all]';
  return { name: `${base}.${format}`, mime: MIME[format], data: toB64(bytes), size: bytes.length, made: true, source };
}

module.exports = { CREATE, CREATE_DEF, makeFile, csvOf, SOURCE_MAX };
