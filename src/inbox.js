// AI Capture tab: one prompt for anything — a receipt, restaurant bill, clinic bill, workshop
// invoice, claim form, or just a typed note ("RM12 parking at KLCC yesterday, Maybank").
//
// Flow (no OCR required):
//  1. Optionally attach photos / PDFs here (kept so they are stored with the new records) and
//     type a note. The prompt is rebuilt live from your own lists (cards, categories, claim
//     types, meal types, vehicles) so Claude answers with names the app already knows.
//  2. Copy the prompt into Claude (or Share it with the photos on a phone) and attach the photos.
//  3. Paste Claude's reply. Each record carries the tab Claude suggests (`kind`) and a
//     confidence; you can change the tab, then Create. New records go through each tab's own
//     validated import, so links (receipt → ledger / claim / dining / vehicle) behave as usual.
import { database } from './state.js';
import { saveToLocalStorage } from './storage.js';
import { showToast } from './ui.js';
import { gatewayConfig } from './config.js';
import { compressImage, compressForStorage, runOcr } from './ocr.js';
import { isPdfFile, readPdfPages, MAX_PDF_PAGES } from './pdf.js';
import { parseEnrichedJson } from './enrich.js';
import { createReceiptFromAi, findCardByName, renderReceipts } from './receipts.js';
import { createMedicalFromAi, renderMedical } from './medical.js';
import { createVehicleFromAi, findVehicleByLabel, vehicleCategories, renderVehicle } from './vehicle.js';
import { createDiningFromAi, diningMealTypes, renderDining } from './dining.js';
import { createClaimFromAi, applyClaimFromAi, renderClaims } from './claims.js';
import { refreshLedgerAndCalculations } from './dashboard.js';

const REPLY_TYPE = 'ai-capture';

const TABS = [
  ['receipt', 'Receipts', 'fa-receipt'],
  ['dining', 'Dining', 'fa-utensils'],
  ['medical', 'Medical', 'fa-notes-medical'],
  ['vehicle', 'Vehicle', 'fa-car'],
  ['claim', 'Claims', 'fa-file-invoice-dollar'],
];
const TAB_KEYS = TABS.map(t => t[0]);
const LOW_CONFIDENCE = 0.5;

let photos = [];   // { blob, ocrBlob, dataUrl, ocrText, pdfText }
let results = [];  // parsed records + UI choices + created flag
let creatingAll = false; // a "Create all" run is in progress

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const num = v => Number(v) || 0;
const str = v => (v == null ? '' : String(v).trim());
const el = id => document.getElementById(id);
function localToday() {
  const n = new Date();
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`;
}
function blobToDataUrl(blob) {
  return new Promise((ok, fail) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = () => fail(r.error); r.readAsDataURL(blob); });
}

// ---------- prompt ----------

const INSTRUCTIONS =
  'You read Malaysian receipts, bills, invoices, e-receipts, clinic / pharmacy bills, workshop / petrol / parking / road tax / insurance documents and claim forms, ' +
  'and turn EACH separate document into one record for a personal finance app. ' +
  'Attached photos or files are the source of truth; otherwise use "ocrText". "userNote" may add context, or describe a purchase with no document at all — then build the record from the note. ' +
  'For each record choose "kind", the app tab it belongs in: ' +
  '"dining" (restaurant, café, hawker, bakery, food delivery), "medical" (clinic, hospital, pharmacy, dental, optical, lab), ' +
  '"vehicle" (workshop / service, tyres, parts, petrol, EV charging, parking, toll, road tax, car insurance), ' +
  '"claim" (a document whose main purpose is a reimbursement / insurance / tax-relief claim rather than a purchase), ' +
  'or "receipt" (any other purchase). Use "unknown" if you really cannot tell. ' +
  'Give "confidence" (0 to 1) for the kind and a short "reason" (max 60 characters). ' +
  'Common fields: merchant (clean name, no branch codes), date (YYYY-MM-DD; "today" is given for relative dates), ' +
  'total (grand total actually paid, a number), currency (default MYR), ' +
  'paymentMethod (exactly one of the "cards" names or "otherPaymentMethods", only if the document or note shows it), ' +
  'category (only one of that card\'s "categories"), internalTag (one of "internalTags"), ' +
  'claimType (one of "claimTypes", only when clearly claimable, e.g. clinic -> Medical), receiptNumber, remark (what was bought, max 60 characters). ' +
  'Then add ONLY the detail object named after the kind: ' +
  '"dining": { mealType (one of "diningMealTypes", from the printed time if any), pax, items: [{ name, qty, amount }], serviceCharge, tax, discount }; ' +
  '"medical": { consultation, medicines: [{ name, qty, amount }], amountInsurance, amountPatient } (leave both amounts 0 unless the bill states who paid); ' +
  '"vehicle": { vehicle (the matching plate from "vehicles", else ""), category (one of "vehicleCategories"), labour, items: [{ name, qty, amount }], tax, discount, ' +
  'odometer, nextServiceDate, nextServiceKm, expiryDate, warrantyUntil }; ' +
  '"claim": { title, type (one of "claimTypes"), claimedAmount, periodFrom, periodTo, reference }. ' +
  'Item "amount" is the LINE TOTAL; discount is a POSITIVE number; ignore rounding adjustments. ' +
  'Check that the breakdown (items + charges + tax − discount) equals total; if it still does not after re-reading, keep the printed figures and say what is off in remark. ' +
  'Never invent values: omit any field you cannot read. ' +
  'Return ONLY: { "type": "ai-capture", "schemaVersion": 1, "records": [ <one record per document> ] }.';

const REPLY_RULES =
  'Rules for your reply:\n' +
  '- Reply with ONLY the JSON object, in a single ```json code block, with no other text.\n' +
  '- It must be strictly valid JSON. Never put a double quote (") inside a string value — use single quotes (\') instead.';

function captureContext() {
  const s = database.settings || {};
  const ctx = {
    today: localToday(),
    cards: (database.cards || []).map(c => ({ name: c.name, categories: (c.rules || []).map(r => r.category) })),
    otherPaymentMethods: s.paymentMethods || [],
    internalTags: s.internalCategories || [],
    claimTypes: s.claimTypes || [],
    diningMealTypes: diningMealTypes(),
    vehicleCategories: vehicleCategories(),
    vehicles: (database.vehicles || []).map(v => ({ plate: v.plate || '', name: v.name || '', model: v.model || '' })),
  };
  const note = str((el('aicNote') || {}).value);
  if (note) ctx.userNote = note;
  const texts = photos.map((p, i) => p.ocrText ? `— File ${i + 1} —\n${p.ocrText}` : '').filter(Boolean);
  if (texts.length) ctx.ocrText = texts.join('\n\n');
  if (photos.length) ctx.attachedFiles = photos.length;
  return ctx;
}

export function buildCapturePrompt() {
  return `${INSTRUCTIONS}\n\n${REPLY_RULES}\n\nInput:\n\`\`\`json\n${JSON.stringify(captureContext(), null, 1)}\n\`\`\``;
}

export function refreshCapturePrompt() {
  const p = el('aicPrompt');
  if (p) p.value = buildCapturePrompt();
  const hint = el('aicAttachHint');
  if (hint) {
    hint.textContent = photos.length
      ? `Attach the same ${photos.length} photo/file(s) in Claude — or use Share, which sends them along.`
      : 'Attach your photo / PDF in Claude, or just describe the purchase in the note.';
  }
}

async function copyText(text, fallbackEl) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    if (!fallbackEl) return false;
    fallbackEl.focus(); fallbackEl.select();
    try { return document.execCommand('copy'); } catch { return false; }
  }
}

export async function copyCapturePrompt() {
  const prompt = buildCapturePrompt();
  el('aicPrompt').value = prompt;
  const ok = await copyText(prompt, el('aicPrompt'));
  showToast(ok ? 'Prompt copied — paste it into Claude with your photo.' : 'Copy failed — select the text and copy it manually.', ok ? 'success' : 'error');
}

// Phone: hand the prompt AND the photos to the share sheet, so one tap → Claude app.
// The prompt is also copied, in case the receiving app keeps the files but drops the text.
export async function shareCapturePrompt() {
  const prompt = buildCapturePrompt();
  el('aicPrompt').value = prompt;
  await copyText(prompt, null);
  const cap = window.Capacitor;
  const native = cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform() && cap.Plugins;
  try {
    if (native && native.Share && native.Filesystem) {
      const files = [];
      for (let i = 0; i < photos.length; i++) {
        const data = String(await blobToDataUrl(photos[i].blob)).split(',')[1] || '';
        const { uri } = await native.Filesystem.writeFile({ path: `ai-capture-${i + 1}.jpg`, data, directory: 'CACHE' });
        files.push(uri);
      }
      await native.Share.share({ title: 'AI Capture', text: prompt, files: files.length ? files : undefined, dialogTitle: 'Send to Claude' });
      return;
    }
    const files = photos.map((p, i) => new File([p.blob], `ai-capture-${i + 1}.jpg`, { type: 'image/jpeg' }));
    if (navigator.share && (!files.length || (navigator.canShare && navigator.canShare({ files })))) {
      await navigator.share(files.length ? { text: prompt, files } : { text: prompt });
      return;
    }
    showToast('Sharing isn’t available here — the prompt was copied; attach the photos in Claude yourself.', 'error');
  } catch (err) {
    if (!/cancel|abort/i.test(String(err && (err.name + err.message)))) {
      showToast(`Share failed: ${err.message || err}. The prompt was copied instead.`, 'error');
    }
  }
}

// ---------- photos (optional; stored with the created records) ----------

export async function handleCaptureFiles(input) {
  const files = [...(input.files || [])];
  input.value = '';
  if (!files.length) return;
  const status = el('aicStatus');
  try {
    const add = async (img, pdfText = '') => {
      const store = await compressForStorage(img);
      const ocr = await compressImage(img);
      photos.push({ blob: store.blob, ocrBlob: ocr.blob, dataUrl: await blobToDataUrl(store.blob), ocrText: pdfText, pdfText: !!pdfText });
    };
    for (let i = 0; i < files.length; i++) {
      if (isPdfFile(files[i])) {
        const pages = await readPdfPages(files[i], { onProgress: (n, t) => { status.textContent = `Reading PDF — page ${n}/${Math.min(t, MAX_PDF_PAGES)}…`; } });
        for (const pg of pages) await add(pg.image, pg.text);
      } else {
        status.textContent = `Preparing ${i + 1}/${files.length}…`;
        await add(files[i]);
      }
    }
    status.textContent = '';
  } catch (err) {
    status.textContent = '';
    showToast(err.message || String(err), 'error');
  }
  renderCaptureThumbs();
  refreshCapturePrompt();
}

export function removeCapturePhoto(i) {
  photos.splice(i, 1);
  renderCaptureThumbs();
  refreshCapturePrompt();
  if (results.length) renderCaptureResults();
}

function renderCaptureThumbs() {
  const box = el('aicThumbs');
  if (!box) return;
  box.innerHTML = photos.map((p, i) => `
    <div class="relative">
      <img src="${p.dataUrl}" class="h-16 w-16 object-cover rounded-lg border border-gray-800">
      <span class="absolute bottom-0 left-0 bg-indigo-600 text-white text-[8px] px-1 rounded-tr">${i + 1}${p.pdfText ? ' · text' : p.ocrText ? ' · OCR' : ''}</span>
      <button type="button" onclick="removeCapturePhoto(${i})" class="absolute -top-1.5 -right-1.5 bg-rose-600 hover:bg-rose-500 text-white rounded-full w-4 h-4 flex items-center justify-center text-[9px]" aria-label="Remove"><i class="fa-solid fa-xmark"></i></button>
    </div>`).join('');
  el('aicOcrBtn')?.classList.toggle('hidden', !photos.some(p => !p.pdfText));
}

// Optional: put the photos' text into the prompt, for when you won't attach the photos in Claude.
export async function runCaptureOcr() {
  const todo = photos.filter(p => !p.pdfText);
  if (!todo.length) { showToast('No photos to read.', 'error'); return; }
  const status = el('aicStatus');
  let failed = 0;
  for (let i = 0; i < todo.length; i++) {
    status.textContent = `Reading text ${i + 1}/${todo.length}…`;
    try { todo[i].ocrText = await runOcr(todo[i].ocrBlob); } catch { failed++; }
  }
  status.textContent = failed ? `${failed} photo(s) couldn't be read — attach them in Claude instead.` : 'Text added to the prompt.';
  renderCaptureThumbs();
  refreshCapturePrompt();
}

export function onCaptureNoteInput() { refreshCapturePrompt(); }

export function resetCapture() {
  photos = [];
  results = [];
  ['aicNote', 'aicReply'].forEach(id => { const e = el(id); if (e) e.value = ''; });
  el('aicError')?.classList.add('hidden');
  el('aicStatus').textContent = '';
  renderCaptureThumbs();
  renderCaptureResults();
  refreshCapturePrompt();
}

// ---------- reply → review rows ----------

export async function pasteCaptureReply() {
  try { el('aicReply').value = await navigator.clipboard.readText(); readCaptureReply(); }
  catch { showToast('Clipboard access blocked — long-press / Ctrl+V into the box instead.', 'error'); }
}

function showError(msg) {
  const e = el('aicError');
  e.textContent = msg || '';
  e.classList.toggle('hidden', !msg);
}

function normalizeKind(k) {
  const s = str(k).toLowerCase();
  if (TAB_KEYS.includes(s)) return s;
  if (/receipt|purchase|shop|retail|grocer/.test(s)) return 'receipt';
  if (/din|food|restaurant|meal|cafe/.test(s)) return 'dining';
  if (/med|clinic|pharm|health|hospital/.test(s)) return 'medical';
  if (/veh|car|auto|petrol|fuel|parking|toll|transport/.test(s)) return 'vehicle';
  if (/claim|reimburse/.test(s)) return 'claim';
  return '';
}

// Photos go with a record when the reply has one record (all of them), or when there is one
// photo per record (in order). Otherwise none are pre-picked — choose per row.
function defaultPhotos(i, n) {
  if (!photos.length) return '';
  if (n === 1) return 'all';
  if (photos.length === n) return String(i);
  return '';
}

export function readCaptureReply() {
  let data;
  try { data = parseEnrichedJson(el('aicReply').value); }
  catch (err) { return showError(err.message); }
  const recs = Array.isArray(data) ? data : (data && Array.isArray(data.records) ? data.records : (data && typeof data === 'object' ? [data] : []));
  if (data && !Array.isArray(data) && data.type && data.type !== REPLY_TYPE && !Array.isArray(data.records)) {
    return showError(`Expected an "${REPLY_TYPE}" reply — use the prompt from this tab.`);
  }
  const valid = recs.filter(r => r && typeof r === 'object');
  if (!valid.length) return showError('No records found in the reply.');
  showError('');
  results = valid.map((rec, i) => {
    const kind = normalizeKind(rec.kind);
    const confidence = rec.confidence == null ? null : Math.max(0, Math.min(1, num(rec.confidence)));
    const tab = kind && (confidence == null || confidence >= LOW_CONFIDENCE) ? kind : '';
    const card = findCardByName(rec.paymentMethod);
    const veh = kind === 'vehicle' || rec.vehicle ? findVehicleByLabel((rec.vehicle || {}).vehicle) : null;
    return {
      rec, kind, confidence, tab,
      alsoReceipt: num(rec.total) > 0,
      logLedger: !!card && num(rec.total) > 0,
      vehicleId: veh ? veh.id : ((database.vehicles || [])[0] || {}).id || '',
      photoPick: defaultPhotos(i, valid.length),
      created: null,
    };
  });
  renderCaptureResults();
  el('aicResults')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Same date and (about) the same amount already stored somewhere → likely a duplicate.
// Also: the same receipt number at the same merchant, whatever the date.
function possibleDuplicates(rec) {
  const date = str(rec.date), total = num(rec.total);
  const out = [];
  const rno = str(rec.receiptNumber).toLowerCase();
  const merch = str(rec.merchant).toLowerCase();
  if (rno) {
    (database.receipts || []).forEach(r => {
      if (str(r.receiptNumber).toLowerCase() === rno && (!merch || str(r.merchant).toLowerCase() === merch) && !(r.date === date && Math.abs(num(r.total) - total) < 0.015)) {
        out.push(`Receipts: ${r.merchant || '?'} #${r.receiptNumber}`);
      }
    });
  }
  if (!date || !total) return out;
  const same = a => Math.abs(num(a) - total) < 0.015;
  (database.receipts || []).forEach(r => { if (r.date === date && same(r.total)) out.push(`Receipts: ${r.merchant || '?'}`); });
  (database.diningRecords || []).forEach(r => { if (r.date === date && same(r.amount) && !r.receiptId) out.push(`Dining: ${r.restaurant || '?'}`); });
  (database.medicalRecords || []).forEach(r => { if (r.date === date && same(num(r.amountPatient) + num(r.amountInsurance)) && !r.receiptId) out.push(`Medical: ${r.merchant || '?'}`); });
  (database.vehicleRecords || []).forEach(r => { if (r.date === date && same(r.amount) && !r.receiptId) out.push(`Vehicle: ${r.merchant || '?'}`); });
  return out;
}

function photoOptions(sel) {
  const opts = [['', 'No photo'], ...(photos.length > 1 ? [['all', `All ${photos.length} photos`]] : [['all', 'Photo 1']])];
  if (photos.length > 1) photos.forEach((_, i) => opts.push([String(i), `Photo ${i + 1}`]));
  return opts.map(([v, l]) => `<option value="${v}"${v === sel ? ' selected' : ''}>${l}</option>`).join('');
}

function renderCaptureResults() {
  const box = el('aicResults');
  if (!box) return;
  if (!results.length) { box.innerHTML = ''; box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const pending = results.filter(r => !r.created).length;
  const busy = creatingAll || results.some(r => r.busy);
  box.innerHTML = `
    <div class="flex items-center justify-between gap-2 border-b border-gray-800 pb-3">
      <h3 class="text-sm font-bold text-slate-200 uppercase tracking-wider"><i class="fa-solid fa-list-check text-indigo-400 mr-2"></i>4 · Check &amp; create (${results.length})</h3>
      ${pending > 1 ? `<button onclick="createAllCaptured()" ${busy ? 'disabled' : ''} class="font-bold py-2 px-3 rounded-xl text-[11px] uppercase tracking-wider ${busy ? 'bg-gray-800 text-slate-500 cursor-wait' : 'bg-emerald-600 hover:bg-emerald-500 text-white'}"><i class="fa-solid ${creatingAll ? 'fa-spinner fa-spin' : 'fa-check-double'} mr-1"></i>${creatingAll ? 'Saving…' : 'Create all'}</button>` : ''}
    </div>
    ${results.map((r, i) => rowHtml(r, i)).join('')}`;
}

function rowHtml(r, i) {
  const rec = r.rec;
  const cur = esc(str(rec.currency) || 'MYR');
  const suggested = TABS.find(t => t[0] === r.kind);
  const conf = r.confidence == null ? '' : `${Math.round(r.confidence * 100)}%`;
  const suggestion = suggested
    ? `<span class="text-[9px] px-1.5 rounded font-bold border ${r.tab ? 'bg-indigo-500/10 text-indigo-300 border-indigo-500/20' : 'bg-amber-500/10 text-amber-300 border-amber-500/20'}"><i class="fa-solid fa-wand-magic-sparkles mr-0.5"></i>Suggests ${suggested[1]}${conf ? ' · ' + conf : ''}</span>`
    : '<span class="text-[9px] px-1.5 rounded font-bold border bg-amber-500/10 text-amber-300 border-amber-500/20">Not sure — choose a tab</span>';
  if (r.created) {
    return `
      <div class="p-3 bg-emerald-500/5 border border-emerald-500/20 rounded-xl text-xs flex items-center justify-between gap-2">
        <div class="min-w-0"><div class="font-bold text-slate-200 truncate">${esc(rec.merchant || '(no merchant)')}</div>
          <div class="text-[10px] text-emerald-300">Saved to ${esc(r.created)}</div></div>
        <button onclick="switchTab('${({ receipt: 'receipts', claim: 'claims' })[r.tab] || r.tab}')" class="text-[10px] font-bold uppercase tracking-wider text-indigo-300 hover:text-indigo-200 shrink-0">Open <i class="fa-solid fa-arrow-right"></i></button>
      </div>`;
  }
  const dups = possibleDuplicates(rec);
  const blocked = dups.length && !r.dupOk;
  const busy = r.busy || creatingAll;
  const canCreate = r.tab && !blocked && !busy;
  const card = findCardByName(rec.paymentMethod);
  const sel = 'bg-gray-950 border border-gray-800 rounded-lg px-2 py-1.5 text-xs text-slate-200 focus:outline-none focus:border-indigo-500';
  const check = (key, on, label) => `<label class="flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer select-none"><input type="checkbox" ${on ? 'checked' : ''} onchange="setCaptureChoice(${i}, '${key}', this.checked)" class="accent-indigo-500">${label}</label>`;
  const vehicles = database.vehicles || [];
  return `
    <div class="p-3 bg-gray-950/40 border ${r.tab ? 'border-gray-800/60' : 'border-amber-500/30'} rounded-xl space-y-2.5">
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="text-xs font-bold text-slate-200 truncate">${esc(rec.merchant || '(no merchant)')}</div>
          <div class="text-[10px] text-slate-500 font-mono">${esc(rec.date || 'no date')} · ${cur} ${num(rec.total).toFixed(2)}${rec.paymentMethod ? ' · ' + esc(rec.paymentMethod) : ''}</div>
          ${rec.reason || rec.remark ? `<div class="text-[10px] text-slate-400 italic truncate">${esc(rec.reason || rec.remark)}</div>` : ''}
        </div>
        <div class="shrink-0 text-right">${suggestion}</div>
      </div>
      ${dups.length ? `<div class="text-[10px] text-amber-300 bg-amber-500/5 border border-amber-500/20 rounded-lg px-2 py-1"><i class="fa-solid fa-triangle-exclamation mr-1"></i>Possible duplicate — already have ${esc(dups.slice(0, 2).join(', '))}${dups.length > 2 ? '…' : ''} on this date for this amount.</div>
      <label class="flex items-center gap-1.5 text-[11px] text-amber-200 cursor-pointer select-none"><input type="checkbox" ${r.dupOk ? 'checked' : ''} ${busy ? 'disabled' : ''} onchange="setCaptureChoice(${i}, 'dupOk', this.checked)" class="accent-amber-500">Not a duplicate — create it anyway</label>` : ''}
      <div class="flex flex-wrap items-center gap-2">
        <label class="text-[10px] uppercase tracking-wider text-slate-500 font-bold">Save to</label>
        <select onchange="setCaptureChoice(${i}, 'tab', this.value)" class="${sel}">
          ${r.tab ? '' : '<option value="" selected>Choose a tab…</option>'}
          ${TABS.map(([k, l]) => `<option value="${k}"${k === r.tab ? ' selected' : ''}>${l}${k === r.kind ? ' (suggested)' : ''}</option>`).join('')}
        </select>
        ${r.tab === 'vehicle' ? (vehicles.length
          ? `<select onchange="setCaptureChoice(${i}, 'vehicleId', this.value)" class="${sel}">${vehicles.map(v => `<option value="${esc(v.id)}"${v.id === r.vehicleId ? ' selected' : ''}>${esc(v.name || v.plate)}${v.plate && v.name ? ' · ' + esc(v.plate) : ''}</option>`).join('')}</select>`
          : '<span class="text-[10px] text-amber-300">Add a vehicle in the Vehicle tab first (it saves without one).</span>') : ''}
        ${photos.length ? `<select onchange="setCaptureChoice(${i}, 'photoPick', this.value)" class="${sel}">${photoOptions(r.photoPick)}</select>` : ''}
      </div>
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        ${r.tab && r.tab !== 'receipt' ? check('alsoReceipt', r.alsoReceipt, 'Also keep in Receipts') : ''}
        ${(r.tab === 'receipt' || r.alsoReceipt) && card && num(rec.total) > 0 ? check('logLedger', r.logLedger, `Log to ${esc(card.name)} ledger`) : ''}
      </div>
      <div class="flex justify-end gap-2">
        <button onclick="discardCaptured(${i})" ${busy ? 'disabled' : ''} class="font-bold py-1.5 px-3 rounded-xl text-[11px] uppercase tracking-wider bg-gray-900 border border-gray-800 hover:border-rose-500 text-slate-400">Skip</button>
        <button onclick="createCaptured(${i})" ${canCreate ? '' : 'disabled'} class="font-bold py-1.5 px-3 rounded-xl text-[11px] uppercase tracking-wider ${canCreate ? 'bg-emerald-600 hover:bg-emerald-500 text-white' : 'bg-gray-800 text-slate-500 ' + (busy ? 'cursor-wait' : 'cursor-not-allowed')}"><i class="fa-solid ${r.busy ? 'fa-spinner fa-spin' : 'fa-plus'} mr-1"></i>${r.busy ? 'Saving…' : 'Create'}</button>
      </div>
    </div>`;
}

export function setCaptureChoice(i, key, value) {
  const r = results[i];
  if (!r || r.busy || r.created) return;
  r[key] = value;
  renderCaptureResults();
}

export function discardCaptured(i) {
  if (creatingAll || (results[i] && results[i].busy)) return;
  results.splice(i, 1);
  renderCaptureResults();
}

// ---------- create ----------

async function uploadPhoto(blob, id) {
  const { base, token } = gatewayConfig();
  const res = await fetch(`${base}/receipt/${id}`, {
    method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/jpeg' }, body: blob,
  });
  if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || `Upload failed (${res.status})`); }
  return `receipt/${id}`;
}
const newPhotoId = () => 'rcpt-' + Date.now() + Math.random().toString(36).slice(2, 6);

function pickedPhotos(r) {
  if (r.photoPick === 'all') return photos.slice();
  if (r.photoPick !== '' && photos[Number(r.photoPick)]) return [photos[Number(r.photoPick)]];
  return [];
}

async function createOne(r) {
  const rec = r.rec;
  const tab = r.tab;
  if (!TAB_KEYS.includes(tab)) throw new Error('Choose a tab first.');
  const pics = pickedPhotos(r);
  if (pics.length) {
    const { base, token } = gatewayConfig();
    if (!base || !token) throw new Error('Set the gateway URL and access token in the Koofr Sync tab to store photos — or set Photo to “No photo”.');
  }
  const ocrText = pics.map(p => p.ocrText).filter(Boolean).join('\n\n');
  const fields = {
    merchant: rec.merchant, date: rec.date, total: rec.total, currency: rec.currency, paymentMethod: rec.paymentMethod,
    category: rec.category, internalTag: rec.internalTag, claimType: rec.claimType, receiptNumber: rec.receiptNumber, remark: rec.remark,
  };
  const claimDetails = rec.claim || {};
  if (tab === 'claim' && !fields.claimType && claimDetails.type) fields.claimType = claimDetails.type;

  // Photos: the first goes under the receipt's own id (that is where Receipts looks for it); the
  // rest — or all of them when no receipt is made — are uploaded under fresh ids and shared.
  // All uploads run in parallel and finish before anything is written, so a slow network
  // never leaves a half-created record behind.
  let receipt = null;
  const makeReceipt = tab === 'receipt' || (r.alsoReceipt && num(rec.total) > 0) || (tab === 'claim' && r.alsoReceipt);
  const receiptId = makeReceipt ? newPhotoId() : null;
  const firstPath = makeReceipt && pics[0] ? await uploadPhoto(pics[0].blob, receiptId) : '';
  const rest = await Promise.all(pics.slice(firstPath ? 1 : 0).map(p =>
    uploadPhoto(p.blob, newPhotoId()).catch(() => { showToast('A photo failed to upload — skipped.', 'error'); return ''; })));
  const paths = [firstPath, ...rest].filter(Boolean);
  if (makeReceipt) {
    receipt = createReceiptFromAi(fields, { id: receiptId, imagePath: firstPath, bytes: firstPath ? pics[0].blob.size : 0, ocrText, logLedger: r.logLedger });
  }

  const base = receipt || {
    id: null, merchant: str(rec.merchant), date: /^\d{4}-\d{2}-\d{2}$/.test(str(rec.date)) ? str(rec.date) : localToday(),
    total: num(rec.total), currency: (str(rec.currency) || 'MYR').toUpperCase(), remark: str(rec.remark),
    imagePath: paths[0] || '', ocrText, txId: null, claimId: null,
  };
  const extra = { imagePaths: paths, rawOcr: ocrText };
  const where = [];
  if (receipt) where.push('Receipts');
  if (receipt && receipt.txId) where.push('card ledger');

  if (tab === 'dining') { createDiningFromAi(base, rec.dining || {}, extra); where.push('Dining'); }
  if (tab === 'medical') { createMedicalFromAi(base, rec.medical || {}, extra); where.push('Medical'); }
  if (tab === 'vehicle') { createVehicleFromAi(base, rec.vehicle || {}, { ...extra, vehicleId: r.vehicleId }); where.push('Vehicle'); }
  if (tab === 'claim') {
    const details = { claimedAmount: num(rec.total), ...claimDetails };
    if (!details.title && rec.merchant) details.title = str(rec.merchant);
    if (receipt && receipt.claimId) applyClaimFromAi(receipt.claimId, details);
    else {
      const cid = createClaimFromAi(details, receipt ? [receipt.id] : []);
      if (receipt) receipt.claimId = cid;
    }
  }
  if (receipt && receipt.claimId || tab === 'claim') where.push('Claims');

  saveToLocalStorage();
  return [...new Set(where)].join(' + ');
}

function refreshAll() {
  refreshLedgerAndCalculations();
  renderReceipts(); renderClaims(); renderMedical(); renderVehicle(); renderDining();
}

// Re-check right before writing: another row (or another tap) may have just saved the same thing.
function duplicateGate(r) {
  if (r.dupOk) return '';
  const dups = possibleDuplicates(r.rec);
  return dups.length ? `Possible duplicate of ${dups[0]} — tick “Not a duplicate” to create it anyway.` : '';
}

export async function createCaptured(i) {
  const r = results[i];
  // r.busy is set before the first await, so extra taps while photos upload do nothing.
  if (!r || r.created || r.busy || creatingAll) return;
  const dupMsg = duplicateGate(r);
  if (dupMsg) { showToast(dupMsg, 'error'); renderCaptureResults(); return; }
  r.busy = true;
  renderCaptureResults();
  try {
    r.created = await createOne(r);
    refreshAll();
    showToast(`Saved to ${r.created}.`, 'success');
  } catch (err) {
    showToast(err.message || String(err), 'error');
  } finally {
    r.busy = false;
  }
  renderCaptureResults();
}

export async function createAllCaptured() {
  if (creatingAll || results.some(r => r.busy)) return;
  const todo = results.filter(r => !r.created);
  if (todo.some(r => !r.tab)) { showToast('Choose a tab for every record first (or Skip it).', 'error'); return; }
  creatingAll = true;
  renderCaptureResults();
  let ok = 0, skipped = 0;
  try {
    for (const r of todo) {
      if (duplicateGate(r)) { skipped++; continue; } // checked per row, so two identical rows can't both go in
      r.busy = true;
      try { r.created = await createOne(r); ok++; }
      catch (err) { showToast(err.message || String(err), 'error'); break; }
      finally { r.busy = false; }
    }
  } finally {
    creatingAll = false;
  }
  refreshAll();
  renderCaptureResults();
  if (ok || skipped) showToast(`Created ${ok} record(s).${skipped ? ` Skipped ${skipped} possible duplicate(s) — tick “Not a duplicate” to create them.` : ''}`, ok ? 'success' : 'error');
}

export function initCapture() {
  renderCaptureThumbs();
  refreshCapturePrompt();
}
