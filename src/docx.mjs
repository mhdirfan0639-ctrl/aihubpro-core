// Turn a Markdown answer into a Word (.docx) file, as a Buffer. The same code as the chat page's "Save as Word",
// kept here so work done without the page open (Night Shift) can be saved the same way. No dependencies.
export function mdBlocks(src) {
  const blocks = [], lines = String(src).replace(/\r/g, '').split('\n');
  const isRow = t => /^\s*\|.*\|\s*$/.test(t || '');
  const cells = t => t.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/<br\s*\/?>/gi, '\n').replace(/\\\|/g, '|'));
  let para = [];
  const flush = () => { if (para.length) { blocks.push({ t: 'p', text: para.join(' ') }); para = []; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) { flush(); const buf = []; i++; while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) buf.push(lines[i++]); blocks.push({ t: 'code', text: buf.join('\n') }); continue; }
    if (isRow(line) && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] || '') && (lines[i + 1] || '').includes('-')) {
      flush(); const rows = [cells(line)]; i += 2; while (i < lines.length && isRow(lines[i])) rows.push(cells(lines[i++])); i--; blocks.push({ t: 'table', rows }); continue;
    }
    const h = line.match(/^(#{1,3})\s+(.*)$/), li = line.match(/^\s*(?:[-*]|\d+[.)])\s+(.*)$/);
    if (h) { flush(); blocks.push({ t: 'h', level: h[1].length, text: h[2] }); }
    else if (li) { flush(); blocks.push({ t: 'li', text: li[1], ordered: /^\s*\d/.test(line) }); }
    else if (!line.trim()) flush();
    else para.push(line.trim());
  }
  flush();
  return blocks;
}
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8) { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
// A plain (uncompressed) zip, which is all a .docx needs.
function zipStore(files) {
  const enc = new TextEncoder(), parts = [], central = []; let offset = 0;
  for (const [name, text] of files) {
    const n = enc.encode(name), d = enc.encode(text), crc = crc32(d);
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true); head.setUint16(4, 20, true); head.setUint16(6, 0x0800, true); head.setUint16(8, 0, true); head.setUint32(14, crc, true);
    head.setUint32(18, d.length, true); head.setUint32(22, d.length, true); head.setUint16(26, n.length, true);
    parts.push(new Uint8Array(head.buffer), n, d);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true); cd.setUint16(8, 0x0800, true); cd.setUint32(16, crc, true);
    cd.setUint32(20, d.length, true); cd.setUint32(24, d.length, true); cd.setUint16(28, n.length, true); cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), n);
    offset += 30 + n.length + d.length;
  }
  const cdSize = central.reduce((a, b) => a + b.length, 0), end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return Buffer.concat(parts.concat(central, [new Uint8Array(end.buffer)]));
}
export function makeDocx(markdown) {
  const esc = t => String(t).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // **bold** and `code` become runs; everything else is plain text.
  const runs = text => String(text).replace(/\[(\d+)\]/g, '[$1]').split(/(\*\*[^*]+\*\*|`[^`]+`)/).filter(Boolean).map(seg => {
    const bold = /^\*\*[^*]+\*\*$/.test(seg), code = /^`[^`]+`$/.test(seg);
    const t = bold ? seg.slice(2, -2) : code ? seg.slice(1, -1) : seg.replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1 ($2)');
    return t.split('\n').map((line, i) => '<w:r>' + (bold ? '<w:rPr><w:b/></w:rPr>' : code ? '<w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/></w:rPr>' : '') + (i ? '<w:br/>' : '') + '<w:t xml:space="preserve">' + esc(line) + '</w:t></w:r>').join('');
  }).join('');
  const para = (inner, style) => '<w:p>' + (style ? '<w:pPr><w:pStyle w:val="' + style + '"/></w:pPr>' : '') + inner + '</w:p>';
  let body = '', n = 0;
  for (const b of mdBlocks(markdown)) {
    if (b.t === 'h') body += para(runs(b.text), 'Heading' + b.level);
    else if (b.t === 'p') body += para(runs(b.text));
    else if (b.t === 'li') { n = b.ordered ? n + 1 : 0; body += '<w:p><w:pPr><w:ind w:left="460" w:hanging="260"/></w:pPr>' + runs((b.ordered ? n + '. ' : '• ') + b.text) + '</w:p>'; }
    else if (b.t === 'code') body += b.text.split('\n').map(l => para('<w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="19"/></w:rPr><w:t xml:space="preserve">' + esc(l) + '</w:t></w:r>')).join('');
    else if (b.t === 'table') {
      const border = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(k => '<w:' + k + ' w:val="single" w:sz="4" w:space="0" w:color="888888"/>').join('');
      body += '<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>' + border + '</w:tblBorders></w:tblPr>'
        + b.rows.map((r, ri) => '<w:tr>' + r.map(c => '<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/>' + (ri ? '' : '<w:shd w:val="clear" w:color="auto" w:fill="EDEDED"/>') + '</w:tcPr>' + para(ri ? runs(c) : runs('**' + c.replace(/\*\*/g, '') + '**')) + '</w:tc>').join('') + '</w:tr>').join('') + '</w:tbl>' + para('');
    }
    if (b.t !== 'li') n = 0;
  }
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const style = (id, name, size, bold) => '<w:style w:type="paragraph" w:styleId="' + id + '"><w:name w:val="' + name + '"/><w:pPr><w:spacing w:before="240" w:after="100"/></w:pPr><w:rPr>' + (bold ? '<w:b/>' : '') + '<w:sz w:val="' + size + '"/></w:rPr></w:style>';
  return zipStore([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ['word/_rels/document.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'],
    ['word/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ' + W + '><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' + style('Heading1', 'heading 1', 32, true) + style('Heading2', 'heading 2', 27, true) + style('Heading3', 'heading 3', 24, true) + '</w:styles>'],
    ['word/document.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ' + W + '><w:body>' + body + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1300" w:right="1300" w:bottom="1300" w:left="1300" w:header="700" w:footer="700" w:gutter="0"/></w:sectPr></w:body></w:document>'],
  ]);
}
