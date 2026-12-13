// Reads facturas (CFDI PDF or XML) and BancaNet transfer receipts,
// then suggests which movement folder each one belongs to.

import { readPdfLines, ocrPdf } from "./pdftext.js";
import { clean } from "./estado.js";

const money = (s) => Number(String(s).replace(/[$,\s]/g, ""));
// OCR may read "13,366.78" as "13,366,78" or "13.366.78": the last 2 digits are always cents.
const looseMoney = (s) => {
  const m = String(s || "").replace(/\s/g, "").match(/^([\d.,]*\d)[.,](\d{2})$/);
  return m ? Number(m[1].replace(/[.,]/g, "") + "." + m[2]) : NaN;
};
const near = (a, b) => Math.abs(a - b) < 0.005;
const FORMAS = { "01": "Efectivo", "02": "Cheque nominativo", "03": "Transferencia", "04": "Tarjeta de crédito", "28": "Tarjeta de débito", "99": "Por definir" };

const UUID_RE = /[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}/i;

export async function readDocument(file) {
  const doc = await readFields(file);
  // A PDF whose text hides the folio fiscal often has it in the file name.
  if (!doc.uuid && doc.tipo !== "comprobante") doc.uuid = (file.name.match(UUID_RE) || [""])[0].toUpperCase();
  return doc;
}

async function readFields(file) {
  const base = { archivo: file.name, file, formato: (file.name.match(/\.(pdf|xml)$/i) || ["", ""])[1].toLowerCase() };
  try {
    if (/\.xml$/i.test(file.name)) return { ...base, ...parseXml(await file.text()) };
    if (/\.pdf$/i.test(file.name)) {
      let text = (await readPdfLines(file)).flat().join("\n");
      let ocr = false;
      if (text.replace(/\s/g, "").length < 40) { text = await ocrPdf(file); ocr = true; }
      return { ...base, ...parsePdfText(text), ocr };
    }
  } catch (err) {
    console.error(err);
  }
  return { ...base, tipo: "otro" };
}

export function parsePdfText(t) {
  if (/BancaNet|transferencia ha sido Aceptada/i.test(t)) {
    return {
      tipo: "comprobante",
      importe: looseMoney((t.match(/Importe\s+MXN\s*\$?\s*([\d.,\s]+\d)/i) || [])[1]),
      aut: (t.match(/autorizaci.n\s*:?\s*(\d{4,})/i) || [])[1] || "",
      fecha: dmyToIso((t.match(/Fecha valor\s+(\d{2}\/\d{2}\/\d{4})/i) || [])[1]),
      emisor: cutLabel((t.match(/Nombre:\s*(.+?)\s*\(Dato/i) || [])[1] || ""),
    };
  }
  if (/Folio fiscal|CFDI/i.test(t)) {
    const totals = [...t.matchAll(/(?:TOTAL DEL COMPROBANTE|(?<![A-Za-z])Total)\s*\$\s*([\d,]+\.\d{2})/g)];
    return {
      tipo: "factura",
      uuid: ((t.match(/Folio fiscal:?\s*([0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12})/i) || t.match(/UUID\s*([0-9A-F-]{36})/i) || [])[1] || "").toUpperCase(),
      emisor: cutLabel((t.match(/Nombre (?:del )?emisor:?\s*(.+)/i) || [])[1] || ""),
      rfcEmisor: (t.match(/RFC (?:del )?emisor:?\s*([A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3})/i) || [])[1] || "",
      importe: totals.length ? money(totals[totals.length - 1][1]) : NaN,
      fecha: (t.match(/(\d{4}-\d{2}-\d{2})[ T]\d{2}:\d{2}:\d{2}/) || [])[1] || "",
      formaPago: (t.match(/Forma de pago:?\s*(?:\d{2}-)?(Efectivo|Tarjeta de d[eé]bito|Tarjeta de cr[eé]dito|Transferencia electr[oó]nica de fondos|Cheque nominativo|Por definir)/i) || [])[1] || "",
    };
  }
  return { tipo: "otro" };
}

export function parseXml(xml) {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  const byName = (n) => [...doc.getElementsByTagName("*")].find((e) => e.localName === n);
  const comp = byName("Comprobante");
  if (!comp) return { tipo: "otro" };
  const emisor = byName("Emisor");
  const tfd = byName("TimbreFiscalDigital");
  return {
    tipo: "factura",
    uuid: (tfd?.getAttribute("UUID") || "").toUpperCase(),
    emisor: emisor?.getAttribute("Nombre") || "",
    rfcEmisor: emisor?.getAttribute("Rfc") || "",
    importe: Number(comp.getAttribute("Total")),
    fecha: (comp.getAttribute("Fecha") || "").slice(0, 10),
    formaPago: FORMAS[comp.getAttribute("FormaPago")] || comp.getAttribute("FormaPago") || "",
  };
}

// The PDF puts two columns on one line; cut a value where the next label starts.
function cutLabel(v) {
  return v.split(/\s+(?:No\. de serie|Folio fiscal|Folio:|Serie:|C[oó]digo postal|Efecto de|R[eé]gimen|Exportaci[oó]n|RFC)/i)[0].trim();
}
function dmyToIso(s) {
  if (!s) return "";
  const [d, m, y] = s.split("/");
  return `${y}-${m}-${d}`;
}

// ---------- PDF + XML pairs ----------
// Every factura comes as two files (PDF and XML) with the same folio fiscal.

/** Same folio fiscal AND same format = the same file twice. PDF + XML is a pair, not a duplicate. */
export function isDuplicate(doc, docs) {
  return !!doc.uuid && docs.some((d) => d !== doc && !d.duplicada && d.uuid === doc.uuid && d.formato === doc.formato);
}

/** Group the files of each document: by folio fiscal, or by file name when one of them has no folio. */
export function groupDocs(docs) {
  const groups = [];
  // Files with a folio go first, so pairing does not depend on the upload order.
  for (const d of [...docs].sort((a, b) => !!b.uuid - !!a.uuid)) {
    const g = d.duplicada ? null
      : groups.find((g) => !g[0].duplicada && d.uuid && g.some((o) => o.uuid === d.uuid))
      || groups.find((g) => !g[0].duplicada && sameName(d, g));
    if (g) g.push(d);
    else groups.push([d]);
  }
  for (const g of groups) g.sort((a, b) => a.formato.localeCompare(b.formato)); // PDF, then XML
  const first = (g) => Math.min(...g.map((d) => docs.indexOf(d)));
  return groups.sort((a, b) => first(a) - first(b));
}

function sameName(d, g) {
  return g.every((o) =>
    o.formato !== d.formato && stem(o.archivo) === stem(d.archivo)
    && !(o.uuid && d.uuid)
    && !(o.tipo !== d.tipo && o.tipo !== "otro" && d.tipo !== "otro"));
}
// "Factura 12 (1).pdf" and "factura 12.xml" are the same document.
const stem = (name) => name.replace(/\.[^.]+$/, "").replace(/\s*\(\d+\)$/, "").trim().toLowerCase();

/** The file with the best data: the XML is exact, the PDF is read from text. */
export function mainDoc(group) {
  return group.find((d) => d.tipo === "factura" && d.formato === "xml") || group.find((d) => d.tipo !== "otro") || group[0];
}

/** "PDF" / "XML" if a factura lacks that file, "" if complete. Bank receipts only exist as PDF. */
export function missingFormat(group) {
  if (group[0].duplicada || mainDoc(group).tipo !== "factura") return "";
  return ["pdf", "xml"].filter((f) => !group.some((d) => d.formato === f)).join().toUpperCase();
}

/**
 * Pick the movement for each document.
 * Receipts: same AUT number. Facturas: same amount, closest date, name hint.
 * @returns index into movs, or -1 for SIN MOVIMIENTO
 */
export function matchDocument(doc, movs) {
  if (doc.tipo === "comprobante" && doc.aut) {
    const i = movs.findIndex((m) => m.aut && Number(m.aut) === Number(doc.aut));
    if (i >= 0) return i;
  }
  if (!(doc.importe > 0)) return -1;
  const cands = movs.map((m, i) => ({ m, i })).filter(({ m }) => near(m.importe, doc.importe));
  if (!cands.length) return -1;
  if (cands.length === 1) return cands[0].i;
  const name = clean(doc.emisor).replace(/[^A-Z0-9]/g, "");
  const score = ({ m }) => {
    let s = 0;
    if (doc.fecha && m.fechaISO) s -= Math.abs(Date.parse(m.fechaISO) - Date.parse(doc.fecha)) / 864e5;
    if (name && m.nombre && name.includes(m.nombre.slice(0, 6))) s += 30;
    if (doc.tipo === "factura" && m.dir === "retiro") s += 1;
    return s;
  };
  return cands.sort((a, b) => score(b) - score(a))[0].i;
}
