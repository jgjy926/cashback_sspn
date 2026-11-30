import { database } from './state.js';
import { saveToLocalStorage } from './storage.js';
import { refreshLedgerAndCalculations } from './dashboard.js';
import { renderClaims } from './claims.js';
import { createMedicalRecordFromReceipt, renderMedical } from './medical.js';
import { createVehicleRecordFromReceipt, syncVehicleFromReceipt, renderVehicle, vehicleOptionsHtml, vehicleCategoryOptionsHtml } from './vehicle.js';
import { createDiningRecordFromReceipt, renderDining, diningMealTypeOptionsHtml,
  diningRecordForReceipt, syncDiningFromReceipt, deleteDiningForReceipt } from './dining.js';
import { showToast } from './ui.js';
import { compressImage, compressForStorage, runOcr, parseReceiptText, learnMerchant,
  aiReviewEnabled, runAiReview, mergeAiReview, AI_REVIEW_THRESHOLD, AI_FIELD_CEILING } from './ocr.js';
import { gatewayConfig } from './config.js';
import { isPdfFile, readPdfPages, MAX_PDF_PAGES } from './pdf.js';
import { openImageViewer } from './mobile.js';
import { openEnrichPanel, downloadJson, importJsonFile, scopeRecords } from './enrich.js';

// Multi-photo capture. `pendingPhotos[0]` is the PRIMARY photo used by the existing receipt /
// ledger / claim flows (via `pending`); any extra photos are grouped into a Medicine & Records
// entry when the medical tick is on. This keeps the single-photo BAU path unchanged.
let pendingPhotos = []; // each: { blob (hi-res store), ocrBlob (<=1MB OCR), dataUrl, width, height, ocrText, pdfText? }
// `pdfText` marks a PDF page whose digital text layer was read directly: it skips OCR.
let pending = null;     // live reference to pendingPhotos[0]
function syncPending() { pending = pendingPhotos[0] || null; }

// Raw OCR across ALL captured photos, labelled per photo — shown in the "Raw OCR Text" panel and
// stored on the medical record, so a multi-photo visit's full text is visible and exportable.
function combinedOcrText() {
  if (pendingPhotos.length <= 1) return (pending && pending.ocrText) || '';
  return pendingPhotos.map((p, i) => `— Photo ${i + 1} —\n${p.ocrText || '(not scanned)'}`).join('\n\n');
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

function cardOptions() {
  return database.cards.map(c => `<option value="${c.id}">${c.name}${c.last4 ? ` (•••• ${c.last4})` : ''}</option>`).join('');
}
function tagOptions() {
  return (database.settings.internalCategories || []).map(t => `<option value="${t}">${t}</option>`).join('');
}
function categoryOptions(cardId) {
  const card = database.cards.find(c => c.id === cardId);
  return ((card && card.rules) || []).map(r => `<option value="${r.category}">${r.category}</option>`).join('');
}
function claimTypeOptions(selected) {
  return '<option value="">— None —</option>' +
    (database.settings.claimTypes || []).map(t => `<option value="${t}"${t === selected ? ' selected' : ''}>${t}</option>`).join('');
}
function claimStatusOptions(selected) {
  return (database.settings.claimStatuses || []).map(s => `<option value="${s}"${s === selected ? ' selected' : ''}>${s}</option>`).join('');
}
// Payment method picker: your cards (auto) + the configurable e-wallet/cash list from Settings.
function paymentMethodOptions(selected) {
  const opt = v => `<option value="${v}"${v === selected ? ' selected' : ''}>${v}</option>`;
  const cards = database.cards.map(c => c.name);
  const others = database.settings.paymentMethods || [];
  let html = '';
  if (cards.length) html += `<optgroup label="Cards">${cards.map(opt).join('')}</optgroup>`;
  if (others.length) html += `<optgroup label="E-wallet / Other">${others.map(opt).join('')}</optgroup>`;
  return html;
}
// Return the linked claim only when it is a *solo* (this-receipt-only) claim. Receipt→claim
// sync must never overwrite or delete a multi-receipt claim grouped from the Claims tab.
function linkedSoloClaim(r) {
  if (!r || !r.claimId) return null;
  const c = (database.claims || []).find(x => x.id === r.claimId);
  if (c && Array.isArray(c.receiptIds) && c.receiptIds.length === 1 && c.receiptIds[0] === r.id) return c;
  return null;
}
// Build the Claims-tab entry for a receipt. Mirrors the ledger auto-log: every field is taken
// from the receipt, so nothing has to be re-entered in the Claims tab. Returns the new claim id.
function createClaimFromReceipt(r, opts = {}) {
  const types = database.settings.claimTypes || [];
  const statuses = database.settings.claimStatuses || [];
  const claimId = 'claim-' + Date.now() + Math.random().toString(36).slice(2, 5);
  database.claims.push({
    id: claimId,
    type: r.claimType || types[0] || 'Claim',
    status: r.claimStatus || statuses[0] || '',
    title: r.merchant || 'Receipt claim',
    // Submission date defaults from the receipt date ("take from Date"); reference = receipt number.
    submittedDate: opts.submittedDate != null ? opts.submittedDate : (r.date || ''),
    // Period stays open so the claim's receipt picker isn't pinned to a single day.
    periodFrom: '', periodTo: '', reference: opts.reference || '',
    claimedAmount: r.total, reimbursedAmount: 0, remark: r.remark || '',
    receiptIds: [r.id], createdAt: new Date().toISOString(),
  });
  return claimId;
}

// Free-text receipt search across the fields a user is likely to remember.
function receiptMatchesSearch(r, term) {
  const amt = (typeof r.total === 'number') ? r.total.toFixed(2) : (r.total || '');
  return [r.merchant, r.remark, r.paymentMethod, r.claimType, r.claimStatus, r.currency, r.date, amt]
    .filter(Boolean).join(' ').toLowerCase().includes(term);
}
// Color a claim-status badge generically by keyword (mirrors claims.js statusStyle).
function receiptClaimBadge(status) {
  if (!status) return '';
  const s = status.toLowerCase();
  let cls = 'bg-slate-500/10 text-slate-400 border-slate-500/20';
  if (s.includes('reimburs') || s.includes('approved') || s.includes('paid') || s.includes('done')) cls = 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20';
  else if (s.includes('reject') || s.includes('declin') || s.includes('cancel')) cls = 'bg-rose-500/10 text-rose-400 border-rose-500/20';
  else if (s.includes('submit') || s.includes('pending') || s.includes('process') || s.includes('review')) cls = 'bg-indigo-500/10 text-indigo-400 border-indigo-500/20';
  return `<span class="text-[8px] px-1.5 rounded font-bold border ${cls}">${esc(status)}</span>`;
}

// ---------- capture + OCR ----------
export async function handleReceiptFile(input) {
  const files = [...(input.files || [])];
  input.value = ''; // allow re-selecting the same file, and appending more photos later
  if (!files.length) return;
  const status = document.getElementById('receiptOcrStatus');
  try {
    // Two copies per photo: a hi-res one to store (sharp on zoom) and a <=1 MB one for OCR.
    const addImage = async (img, pdfText = '') => {
      const store = await compressForStorage(img);
      const ocr = await compressImage(img);
      pendingPhotos.push({ blob: store.blob, ocrBlob: ocr.blob, dataUrl: await blobToDataUrl(store.blob),
        width: store.width, height: store.height, ocrText: pdfText, pdfText: !!pdfText });
    };
    for (let i = 0; i < files.length; i++) {
      const tag = files.length > 1 ? ` ${i + 1}/${files.length}` : '';
      if (isPdfFile(files[i])) {
        // Each PDF page becomes one photo; pages with a text layer bring their text along.
        const pages = await readPdfPages(files[i], {
          onProgress: (n, total) => { status.innerText = `Reading PDF${tag} — page ${n}/${Math.min(total, MAX_PDF_PAGES)}…`; },
        });
        for (const pg of pages) await addImage(pg.image, pg.text);
        if (pages.length && pages[0].pageCount > MAX_PDF_PAGES) {
          showToast(`Only the first ${MAX_PDF_PAGES} of ${pages[0].pageCount} PDF pages were added.`, 'error');
        }
      } else {
        if (files.length > 1) status.innerText = `Preparing photo${tag}…`;
        await addImage(files[i]);
      }
    }
    if (!pendingPhotos.length) throw new Error('Nothing to add.');
    syncPending();
    document.getElementById('receiptPreview').src = pending.dataUrl;
    document.getElementById('receiptPreviewWrap').hidden = false;
    document.getElementById('receiptSizeInfo').innerText = `${pending.width}×${pending.height}px · ${(pending.blob.size / 1024).toFixed(0)} KB`;
    renderReceiptThumbs();
    document.getElementById('receiptOcrStatus').innerText = '';
    document.getElementById('receiptForm').hidden = true;
    const allText = pendingPhotos.every(p => p.pdfText);
    showToast(allText
      ? 'PDF text found — tap “Scan with OCR” to fill the form (no OCR needed).'
      : pendingPhotos.length > 1 ? `${pendingPhotos.length} pages ready. Tap “Scan with OCR”.` : 'Photo ready. Tap "Scan with OCR".');
  } catch (err) {
    status.innerText = '';
    showToast(err.message, 'error');
  }
}

// Thumbnail strip (only shown once there is more than one photo).
function renderReceiptThumbs() {
  const box = document.getElementById('receiptThumbs');
  if (!box) return;
  if (pendingPhotos.length <= 1) { box.innerHTML = ''; return; }
  box.innerHTML = pendingPhotos.map((p, i) => `
    <div class="relative">
      <img src="${p.dataUrl}" class="h-14 w-14 object-cover rounded-lg border ${i === 0 ? 'border-indigo-500' : 'border-gray-800'}">
      <button type="button" onclick="removeReceiptPhoto(${i})" class="absolute -top-1.5 -right-1.5 bg-rose-600 hover:bg-rose-500 text-white rounded-full w-4 h-4 flex items-center justify-center text-[9px]"><i class="fa-solid fa-xmark"></i></button>
      ${i === 0 ? '<span class="absolute bottom-0 left-0 bg-indigo-600 text-white text-[7px] px-1 rounded-tr">1st</span>' : ''}
    </div>`).join('');
}

export function removeReceiptPhoto(i) {
  pendingPhotos.splice(i, 1);
  syncPending();
  if (!pendingPhotos.length) {
    document.getElementById('receiptPreviewWrap').hidden = true;
    document.getElementById('receiptForm').hidden = true;
    renderReceiptThumbs();
    return;
  }
  document.getElementById('receiptPreview').src = pending.dataUrl;
  document.getElementById('receiptSizeInfo').innerText = `${pending.width}×${pending.height}px · ${(pending.blob.size / 1024).toFixed(0)} KB`;
  renderReceiptThumbs();
}

export async function runReceiptOcr() {
  if (!pending) { showToast('Choose or capture a photo first.', 'error'); return; }
  const status = document.getElementById('receiptOcrStatus');
  const formWasHidden = document.getElementById('receiptForm').hidden;
  status.innerText = 'Scanning… this can take a few seconds.';

  // OCR each photo INDEPENDENTLY so a failure on one never discards the others' text. A failed
  // attempt keeps whatever text the photo already had, so re-scanning can only add, never lose.
  let failed = 0;
  for (let i = 0; i < pendingPhotos.length; i++) {
    if (pendingPhotos[i].pdfText) continue; // digital PDF page: text already exact, skip OCR
    if (pendingPhotos.length > 1) status.innerText = `Scanning photo ${i + 1}/${pendingPhotos.length}…`;
    try {
      pendingPhotos[i].ocrText = await runOcr(pendingPhotos[i].ocrBlob);
    } catch {
      pendingPhotos[i].ocrText = pendingPhotos[i].ocrText || '';
      failed++;
    }
  }

  // The form uses the primary photo's text, or the first photo that produced any.
  const text = pending.ocrText || pendingPhotos.map(p => p.ocrText).find(Boolean) || '';
  const parsed = parseReceiptText(text);

  // Fill the form only on the first scan; a re-scan (to capture a failed photo) keeps your edits.
  if (formWasHidden) {
    fillReceiptForm(parsed, text);
    if (text && aiReviewEnabled() && parsed.confidence.merchant < AI_FIELD_CEILING) {
      aiRefineInBackground(text, parsed);
    }
  } else {
    document.getElementById('recOcrText').value = combinedOcrText();
  }

  document.getElementById('receiptManualBtn')?.classList.remove('hidden');
  if (failed) {
    const all = failed === pendingPhotos.length;
    status.innerText = all
      ? 'OCR unavailable right now — enter the details manually below, or tap Scan to retry.'
      : `${pendingPhotos.length - failed}/${pendingPhotos.length} photos scanned. Tap Scan again to retry the rest — their images still save.`;
    showToast(all
      ? 'OCR provider is slow/down. Enter details manually or retry.'
      : `${failed} of ${pendingPhotos.length} photos couldn't be scanned — retry with Scan; their images are kept either way.`, 'error');
  }
}

// Backup for when the OCR provider is slow/down: reveal the confirm form with blank fields so a
// receipt (photo + typed details) can still be saved with no OCR call at all.
export function skipOcrManualEntry() {
  if (!pending) { showToast('Capture a photo first.', 'error'); return; }
  fillReceiptForm({ merchant: '', date: '', total: null, merchantSource: 'none', confidence: { overall: 0, merchant: 0, total: 0, date: 0 } }, pending.ocrText || '');
  document.getElementById('receiptOcrStatus').innerText = 'Manual entry — OCR skipped. Fill in the details below and Save.';
}

// Populate the confirm form from a parsed scan (no network — instant).
function fillReceiptForm(parsed, text) {
  const { merchant, date, total, merchantSource, confidence } = parsed;
  document.getElementById('recCard').innerHTML = cardOptions();
  document.getElementById('recTag').innerHTML = tagOptions();
  document.getElementById('recClaimType').innerHTML = claimTypeOptions();
  document.getElementById('recClaimStatus').innerHTML = claimStatusOptions();
  document.getElementById('recPayment').innerHTML = paymentMethodOptions();
  document.getElementById('recVehicle').innerHTML = vehicleOptionsHtml();
  document.getElementById('recVehicleCategory').innerHTML = vehicleCategoryOptionsHtml();
  recLogVehicleChange();  // start collapsed; the tick reveals the vehicle fields
  document.getElementById('recDiningMeal').innerHTML = '<option value="">Auto-detect</option>' + diningMealTypeOptionsHtml();
  recLogDiningChange();
  recCardChange();
  recClaimTypeChange(); // arm claim routing to match the pre-selected claim type
  document.getElementById('recMerchant').value = merchant || '';
  document.getElementById('recDate').value = date || new Date().toISOString().slice(0, 10);
  document.getElementById('recTotal').value = total != null ? total.toFixed(2) : '';
  document.getElementById('recOcrText').value = combinedOcrText();
  document.getElementById('receiptForm').hidden = false;
  const status = document.getElementById('receiptOcrStatus');
  if (!text) {
    status.innerText = 'No text detected — enter details manually.';
  } else {
    const pct = n => Math.round(n * 100) + '%';
    const src = { learned: 'learned from your past edits', known: 'matched a configured retailer', ai: 'AI extracted', guess: 'best guess', none: 'not found' }[merchantSource] || 'best guess';
    status.innerText = `Scanned (${pct(confidence.overall)} overall). Merchant: ${src} (${pct(confidence.merchant)}) · Amount (${pct(confidence.total)}). Please verify below.`;
  }
}

// Background AI refine: apply AI's better fields only where the user hasn't already edited them.
function aiRefineInBackground(text, parsed) {
  const merchantEl = document.getElementById('recMerchant');
  const dateEl = document.getElementById('recDate');
  const totalEl = document.getElementById('recTotal');
  const status = document.getElementById('receiptOcrStatus');
  const filled = { merchant: merchantEl.value, date: dateEl.value, total: totalEl.value };
  const baseNote = status.innerText;
  status.innerText = baseNote + ' · AI double-checking…';
  runAiReview(text).then(ai => {
    const merged = mergeAiReview(parsed, ai);
    if (!merged.changed) { status.innerText = baseNote; return; }
    const p = merged.parsed;
    if (p.merchant && merchantEl.value === filled.merchant) merchantEl.value = p.merchant;
    if (p.date && dateEl.value === filled.date) dateEl.value = p.date;
    if (p.total != null && totalEl.value === filled.total) totalEl.value = p.total.toFixed(2);
    status.innerText = baseNote + ' · AI-assisted ✓';
  }).catch(() => { status.innerText = baseNote; });
}

// The vehicle picker only matters once the tick is on, so it stays out of the way until then.
// Same pattern for Dining: meal type + pax only appear once the tick is on.
export function recLogDiningChange() {
  const el = document.getElementById('recLogDining');
  const box = document.getElementById('recDiningFields');
  if (el && box) box.classList.toggle('hidden', !el.checked);
}

export function recLogVehicleChange() {
  const on = document.getElementById('recLogVehicle').checked;
  document.getElementById('recVehicleFields').classList.toggle('hidden', !on);
}

export function recCardChange() {
  document.getElementById('recCategory').innerHTML = categoryOptions(document.getElementById('recCard').value);
}

// Choosing a claim type is the signal that this receipt is claimable, so it arms the claim
// routing automatically — the same way the ledger checkbox is on by default. Still opt-out-able.
export function recClaimTypeChange() {
  const type = document.getElementById('recClaimType').value;
  const cb = document.getElementById('recLinkClaim');
  if (cb) cb.checked = !!type;
}

export async function saveReceipt(e) {
  e.preventDefault();
  if (!pending) { showToast('Nothing to save.', 'error'); return; }
  const { base, token } = gatewayConfig();
  if (!base || !token) { showToast('Set the gateway URL and access token in the Koofr Sync tab first.', 'error'); return; }

  const id = 'rcpt-' + Date.now() + Math.random().toString(36).slice(2, 6);
  try {
    const res = await fetch(`${base}/receipt/${id}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/jpeg' },
      body: pending.blob,
    });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || `Upload failed (${res.status})`); }
  } catch (err) {
    showToast(`Image upload failed: ${err.message}`, 'error');
    return;
  }

  const merchant = document.getElementById('recMerchant').value.trim();
  const date = document.getElementById('recDate').value;
  const total = parseFloat(document.getElementById('recTotal').value) || 0;
  const currency = document.getElementById('recCurrency').value.trim() || 'MYR';
  const cardId = document.getElementById('recCard').value;
  const category = document.getElementById('recCategory').value;
  const internalTag = document.getElementById('recTag').value;
  const remark = document.getElementById('recRemark').value.trim();
  const claimType = document.getElementById('recClaimType').value;
  const claimStatus = document.getElementById('recClaimStatus').value;
  const paymentMethod = document.getElementById('recPayment').value;
  const alsoLog = document.getElementById('recAlsoLog').checked;
  const linkClaim = document.getElementById('recLinkClaim').checked;
  const logMedical = document.getElementById('recLogMedical').checked;
  const logVehicle = document.getElementById('recLogVehicle').checked;
  const logDining = !!(document.getElementById('recLogDining') || {}).checked;

  let txId = null;
  if (alsoLog && total > 0 && cardId) {
    txId = 'tx-' + Date.now() + Math.random().toString(36).slice(2, 6);
    database.transactions.push({ id: txId, date, cardId, category, internalTag, description: merchant || 'Receipt', amount: total, remark, receiptId: id });
  }

  const receipt = {
    id, createdAt: new Date().toISOString(), merchant, date, total, currency,
    cardId, category, internalTag, paymentMethod, remark, claimType, claimStatus, txId, claimId: null,
    ocrText: pending.ocrText || '', imagePath: `receipt/${id}`, bytes: pending.blob.size,
  };
  database.receipts.push(receipt);

  // Auto-create the Claims-tab entry from this receipt, mirroring the ledger auto-log.
  if (linkClaim) receipt.claimId = createClaimFromReceipt(receipt);
  const claimId = receipt.claimId;

  // Grouped destinations (Medicine & Records, Vehicle) keep ALL photos (primary + extras) and the
  // combined raw OCR. The primary is already stored as receipt/<id>; the extras are uploaded under
  // their own ids ONCE and shared, so ticking both destinations never uploads a photo twice.
  let groupPaths = null;
  async function groupPhotoPaths() {
    if (groupPaths) return groupPaths;
    groupPaths = [`receipt/${id}`];
    for (let i = 1; i < pendingPhotos.length; i++) {
      const pid = 'rcpt-' + Date.now() + Math.random().toString(36).slice(2, 6);
      try {
        const res = await fetch(`${base}/receipt/${pid}`, {
          method: 'PUT',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/jpeg' },
          body: pendingPhotos[i].blob,
        });
        if (res.ok) groupPaths.push(`receipt/${pid}`);
        else showToast(`Photo ${i + 1} upload failed — skipped.`, 'error');
      } catch { showToast(`Photo ${i + 1} upload failed — skipped.`, 'error'); }
    }
    return groupPaths;
  }

  let medId = null;
  if (logMedical) {
    medId = createMedicalRecordFromReceipt(receipt, { imagePaths: await groupPhotoPaths(), rawOcr: combinedOcrText() });
  }

  // Log to Vehicle & Transport. The record saves as "Raw" — enrich it any time later from the
  // Vehicle tab (Export → Claude → Import), or just type the details in.
  let vehId = null;
  if (logVehicle) {
    vehId = createVehicleRecordFromReceipt(receipt, {
      imagePaths: await groupPhotoPaths(),
      rawOcr: combinedOcrText(),
      vehicleId: document.getElementById('recVehicle').value,
      category: document.getElementById('recVehicleCategory').value,
      odometer: document.getElementById('recOdometer').value,
    });
  }

  // Log to Dining. Saves as "Raw" — break it down into dishes later from the Dining tab
  // (Claude copy/paste or Export → Import), or type the dishes in by hand.
  let dinId = null;
  if (logDining) {
    dinId = createDiningRecordFromReceipt(receipt, {
      imagePaths: await groupPhotoPaths(),
      rawOcr: combinedOcrText(),
      mealType: document.getElementById('recDiningMeal').value,
      pax: document.getElementById('recDiningPax').value,
    });
  }

  // Self-learning: remember the merchant the user confirmed for these receipt tokens.
  learnMerchant(pending.ocrText, merchant);

  saveToLocalStorage();
  refreshLedgerAndCalculations();
  renderReceipts();
  renderClaims();
  renderMedical();
  renderVehicle();
  renderDining();

  pendingPhotos = [];
  pending = null;
  const form = document.getElementById('receiptForm');
  form.reset();
  form.hidden = true;
  document.getElementById('receiptPreviewWrap').hidden = true;
  document.getElementById('receiptThumbs').innerHTML = '';
  for (const id of ['receiptFile', 'receiptCamera']) { const el = document.getElementById(id); if (el) el.value = ''; }
  document.getElementById('receiptOcrStatus').innerText = '';
  document.getElementById('recVehicleFields').classList.add('hidden');
  { const d = document.getElementById('recDiningFields'); if (d) d.classList.add('hidden'); }
  const dest = [txId && 'ledger', claimId && 'claims', medId && 'medical records', vehId && 'vehicle', dinId && 'dining'].filter(Boolean).join(' & ');
  showToast(dest ? `Receipt saved (added to ${dest}).` : 'Receipt saved.', 'success');
}

// ---------- list + filter ----------
function populateReceiptFilter() {
  const el = document.getElementById('receiptFilterYear');
  if (!el) return;
  const years = new Set([String(new Date().getFullYear())]);
  (database.receipts || []).forEach(r => { if (r.date && r.date.length >= 4) years.add(r.date.slice(0, 4)); });
  const prev = el.value || 'ALL';
  el.innerHTML = '<option value="ALL">All Years</option>' + [...years].sort().reverse().map(y => `<option value="${y}">${y}</option>`).join('');
  el.value = [...el.options].some(o => o.value === prev) ? prev : 'ALL';
}

export function renderReceipts() {
  const list = document.getElementById('receiptsList');
  if (!list) return;
  const aiToggle = document.getElementById('aiReviewToggle');
  if (aiToggle) aiToggle.checked = aiReviewEnabled();
  populateReceiptFilter();
  const fy = (document.getElementById('receiptFilterYear') || {}).value || 'ALL';
  const fm = (document.getElementById('receiptFilterMonth') || {}).value || 'ALL';
  const term = (((document.getElementById('receiptSearch') || {}).value) || '').trim().toLowerCase();

  // An active search spans every receipt (ignoring the date filters, so e-wallet/standalone
  // receipts in any month are findable); otherwise a calendar day overrides the year/month filter.
  const items = [...(database.receipts || [])]
    .filter(r => {
      if (term) return receiptMatchesSearch(r, term);
      if (selectedDay) return r.date === selectedDay;
      const y = (r.date || '').slice(0, 4), m = (r.date || '').slice(5, 7);
      return (fy === 'ALL' || y === fy) && (fm === 'ALL' || m === fm);
    })
    .sort((a, b) => new Date(b.date) - new Date(a.date));

  renderReceiptCalendar();
  renderDayKpi(term ? [] : items);

  if (items.length === 0) {
    list.innerHTML = `<p class="text-xs text-slate-500 italic text-center py-4">${term ? 'No receipts match your search.' : 'No receipts for this period.'}</p>`;
    return;
  }
  list.innerHTML = items.map(r => {
    const amt = (typeof r.total === 'number') ? r.total.toFixed(2) : (r.total || '');
    const linked = r.txId ? '<span class="text-[8px] bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 px-1.5 rounded font-bold">Ledger</span>' : '';
    const claimBadge = receiptClaimBadge(r.claimStatus);
    const claimedBadge = r.claimId ? '<span class="text-[8px] bg-violet-500/10 text-violet-300 border border-violet-500/20 px-1.5 rounded font-bold">Claimed</span>' : '';
    const payBadge = r.paymentMethod ? `<span class="text-[8px] bg-slate-500/10 text-slate-300 border border-slate-500/20 px-1.5 rounded font-bold">${esc(r.paymentMethod)}</span>` : '';
    const dinBadge = diningRecordForReceipt(r.id) ? '<span title="Recorded in Dining" class="text-[8px] bg-orange-500/10 text-orange-300 border border-orange-500/20 px-1.5 rounded font-bold"><i class="fa-solid fa-utensils"></i></span>' : '';
    const aiBadge = r.enriched ? '<span title="Enriched with Claude" class="text-[8px] bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 px-1.5 rounded font-bold"><i class="fa-solid fa-wand-magic-sparkles"></i></span>' : '';
    const remark = r.remark ? `<div class="text-[10px] text-slate-400 italic truncate">“${esc(r.remark)}”</div>` : '';
    return `
      <div class="flex items-center justify-between gap-3 p-3 bg-gray-950/40 border border-gray-800/60 rounded-xl">
        <input type="checkbox" data-rec-pick value="${esc(r.id)}" title="Select for Claude enrichment" class="accent-indigo-500 shrink-0">
        <div class="min-w-0 flex-1">
          <div class="text-xs font-bold text-slate-200 truncate">${esc(r.merchant || '(no merchant)')}</div>
          <div class="flex flex-wrap items-center gap-1 my-0.5 empty:hidden">${[linked, claimBadge, claimedBadge, payBadge, dinBadge, aiBadge].filter(Boolean).join('')}</div>
          <div class="text-[10px] text-slate-500 font-mono">${esc(r.date || '')} · ${esc(r.currency || '')} ${esc(amt)}${r.imagePath ? ` · ${((r.bytes || 0) / 1024).toFixed(0)} KB` : ' · no photo'}</div>
          ${remark}
        </div>
        <div class="flex gap-1.5 shrink-0">
          ${r.imagePath ? `<button onclick="viewReceipt('${r.id}')" class="text-indigo-400 hover:text-indigo-300 p-1.5 bg-indigo-500/10 rounded transition" title="View image"><i class="fa-solid fa-eye"></i></button>` : ''}
          <button onclick="editReceipt('${r.id}')" class="text-amber-400 hover:text-amber-300 p-1.5 bg-amber-500/10 rounded transition" title="Edit"><i class="fa-solid fa-pen-to-square"></i></button>
          <button onclick="deleteReceipt('${r.id}')" class="text-rose-500 hover:text-rose-400 p-1.5 bg-rose-500/10 rounded transition" title="Delete"><i class="fa-solid fa-trash"></i></button>
        </div>
      </div>`;
  }).join('');
}

export async function viewReceipt(id) {
  const { base, token } = gatewayConfig();
  if (!base || !token) { showToast('Set the gateway URL and access token first.', 'error'); return; }
  try {
    const res = await fetch(`${base}/receipt/${id}`, { headers: { Authorization: 'Bearer ' + token } });
    if (!res.ok) throw new Error(`Not found (${res.status})`);
    const url = URL.createObjectURL(await res.blob());
    openImageViewer(url, () => URL.revokeObjectURL(url));
  } catch (err) {
    showToast(`Could not load receipt: ${err.message}`, 'error');
  }
}

// ---------- edit ----------
export function editReceipt(id) {
  const r = (database.receipts || []).find(x => x.id === id);
  if (!r) return;
  document.getElementById('editRecId').value = r.id;
  document.getElementById('editRecCard').innerHTML = cardOptions();
  document.getElementById('editRecCard').value = r.cardId || '';
  document.getElementById('editRecTag').innerHTML = tagOptions();
  document.getElementById('editRecTag').value = r.internalTag || '';
  editRecCardChange();
  document.getElementById('editRecCategory').value = r.category || '';
  document.getElementById('editRecMerchant').value = r.merchant || '';
  document.getElementById('editRecDate').value = r.date || '';
  document.getElementById('editRecTotal').value = (typeof r.total === 'number') ? r.total : '';
  document.getElementById('editRecCurrency').value = r.currency || 'MYR';
  document.getElementById('editRecRemark').value = r.remark || '';
  document.getElementById('editRecClaimType').innerHTML = claimTypeOptions(r.claimType || '');
  document.getElementById('editRecClaimStatus').innerHTML = claimStatusOptions(r.claimStatus || '');
  document.getElementById('editRecPayment').innerHTML = paymentMethodOptions(r.paymentMethod || '');
  document.getElementById('editRecPayment').value = r.paymentMethod || '';
  const wrap = document.getElementById('editRecLinkWrap');
  const cb = document.getElementById('editRecApplyTx');
  if (r.txId) { wrap.classList.remove('hidden'); cb.checked = true; } else { wrap.classList.add('hidden'); cb.checked = false; }
  // Claim-only fields: submission date defaults from the receipt Date; receipt number = claim reference.
  const solo = linkedSoloClaim(r);
  document.getElementById('editRecClaimSubmitted').value = (solo && solo.submittedDate) || r.date || '';
  document.getElementById('editRecClaimReference').value = (solo && solo.reference) || '';
  updateEditClaimControls();
  updateEditDiningControls(r);
  document.getElementById('editReceiptModal').classList.remove('hidden');
}

export function editRecCardChange() {
  document.getElementById('editRecCategory').innerHTML = categoryOptions(document.getElementById('editRecCard').value);
}

// Drive the edit modal's claim control from the receipt's current state:
//  - already a solo claim  -> offer to push these edits onto it
//  - no claim yet          -> offer to create one (armed as soon as a claim type is picked)
//  - part of a grouped claim -> hide; that claim is managed from the Claims tab
function updateEditClaimControls() {
  const wrap = document.getElementById('editRecClaimLinkWrap');
  const cb = document.getElementById('editRecApplyClaim');
  const lbl = document.getElementById('editRecApplyClaimLabel');
  if (!wrap || !cb) return;
  const r = (database.receipts || []).find(x => x.id === document.getElementById('editRecId').value);
  const type = document.getElementById('editRecClaimType').value;
  if (r && linkedSoloClaim(r)) {
    wrap.classList.remove('hidden');
    if (lbl) lbl.innerText = 'Also apply these changes to the linked claim';
    cb.checked = true;
  } else if (r && !r.claimId) {
    wrap.classList.remove('hidden');
    if (lbl) lbl.innerText = 'Create a claim entry in the Claims tab from this receipt';
    cb.checked = !!type;
  } else {
    wrap.classList.add('hidden');
    cb.checked = false;
  }
  updateEditClaimFieldVisibility();
}

// When the claim link is active, surface the claim-only fields (Submission Date, Receipt Number)
// and hide the CC-only fields (Card / Bank Category / Internal Tag / Payment Method) — unless the
// receipt is also on the ledger, where the card is still needed, so those stay visible.
export function updateEditClaimFieldVisibility() {
  const wrap = document.getElementById('editRecClaimLinkWrap');
  const cb = document.getElementById('editRecApplyClaim');
  if (!wrap || !cb) return;
  const r = (database.receipts || []).find(x => x.id === document.getElementById('editRecId').value);
  const claimActive = !wrap.classList.contains('hidden') && cb.checked;
  const onLedger = !!(r && r.txId);
  const claimFields = document.getElementById('editRecClaimFields');
  if (claimFields) claimFields.classList.toggle('hidden', !claimActive);
  const hideCC = claimActive && !onLedger;
  ['editRecCardField', 'editRecCategoryField', 'editRecTagField', 'editRecPaymentField'].forEach(fid => {
    const el = document.getElementById(fid);
    if (el) el.classList.toggle('hidden', hideCC);
  });
  if (claimActive) {
    const sub = document.getElementById('editRecClaimSubmitted');
    if (sub && !sub.value) sub.value = (r && r.date) || document.getElementById('editRecDate').value || '';
  }
}

// Same shape as the claim control: a receipt already in Dining offers to push these edits onto
// that record; one that isn't offers to create it (meal type + pax revealed by the tick).
function updateEditDiningControls(r) {
  const cb = document.getElementById('editRecApplyDining');
  const lbl = document.getElementById('editRecApplyDiningLabel');
  if (!cb) return;
  const linked = diningRecordForReceipt(r.id);
  cb.checked = !!linked;
  if (lbl) lbl.innerText = linked
    ? 'Also apply these changes to the linked Dining record'
    : 'Record into Dining from this receipt — Claude can break it down into dishes later';
  document.getElementById('editRecDiningMeal').innerHTML =
    `<option value="">${linked ? 'Keep current' : 'Auto-detect'}</option>` + diningMealTypeOptionsHtml();
  document.getElementById('editRecDiningPax').value = linked && linked.pax ? linked.pax : '';
  updateEditDiningFieldVisibility();
}

export function updateEditDiningFieldVisibility() {
  const on = document.getElementById('editRecApplyDining').checked;
  document.getElementById('editRecDiningFields').classList.toggle('hidden', !on);
}

export function editRecClaimTypeChange() {
  updateEditClaimControls();
}

export function closeEditReceipt() {
  document.getElementById('editReceiptModal').classList.add('hidden');
}

export function handleReceiptEditSubmit(e) {
  e.preventDefault();
  const id = document.getElementById('editRecId').value;
  const r = (database.receipts || []).find(x => x.id === id);
  if (!r) return;
  r.merchant = document.getElementById('editRecMerchant').value.trim();
  r.date = document.getElementById('editRecDate').value;
  r.total = parseFloat(document.getElementById('editRecTotal').value) || 0;
  r.currency = document.getElementById('editRecCurrency').value.trim() || 'MYR';
  r.cardId = document.getElementById('editRecCard').value;
  r.category = document.getElementById('editRecCategory').value;
  r.internalTag = document.getElementById('editRecTag').value;
  r.remark = document.getElementById('editRecRemark').value.trim();
  r.claimType = document.getElementById('editRecClaimType').value;
  r.claimStatus = document.getElementById('editRecClaimStatus').value;
  r.paymentMethod = document.getElementById('editRecPayment').value;

  // Self-learning: a correction here is the strongest signal of the right merchant.
  learnMerchant(r.ocrText, r.merchant);

  if (r.txId && document.getElementById('editRecApplyTx').checked) {
    const tx = database.transactions.find(t => t.id === r.txId);
    if (tx) {
      tx.date = r.date; tx.amount = r.total; tx.cardId = r.cardId;
      tx.category = r.category; tx.internalTag = r.internalTag;
      tx.description = r.merchant || 'Receipt'; tx.remark = r.remark;
    }
  }

  // Mirror the ledger sync for a solo claim: keep the auto-created claim entry in step. If the
  // receipt has no claim yet, create one here so a receipt tagged with a claim type always
  // reaches the Claims tab fully populated — nothing to re-enter there.
  const soloClaim = linkedSoloClaim(r);
  const applyClaim = document.getElementById('editRecApplyClaim').checked;
  const claimSubmitted = document.getElementById('editRecClaimSubmitted').value;
  const claimReference = document.getElementById('editRecClaimReference').value.trim();
  if (soloClaim && applyClaim) {
    soloClaim.title = r.merchant || 'Receipt claim';
    soloClaim.type = r.claimType || soloClaim.type;
    soloClaim.status = r.claimStatus || soloClaim.status;
    soloClaim.claimedAmount = r.total;
    soloClaim.remark = r.remark;
    soloClaim.submittedDate = claimSubmitted;
    soloClaim.reference = claimReference;
  } else if (!r.claimId && applyClaim) {
    r.claimId = createClaimFromReceipt(r, { submittedDate: claimSubmitted, reference: claimReference });
  }

  // Dining: sync the linked record, or create one from this stored receipt (photo + raw OCR).
  let dinMsg = '';
  if (document.getElementById('editRecApplyDining').checked) {
    const dinExtra = {
      mealType: document.getElementById('editRecDiningMeal').value,
      pax: document.getElementById('editRecDiningPax').value,
    };
    if (diningRecordForReceipt(r.id)) syncDiningFromReceipt(r, dinExtra);
    else { createDiningRecordFromReceipt(r, dinExtra); dinMsg = ' Added to Dining.'; }
  }
  syncVehicleFromReceipt(r);

  saveToLocalStorage();
  refreshLedgerAndCalculations();
  renderReceipts();
  renderClaims();
  renderDining();
  renderVehicle();
  closeEditReceipt();
  showToast('Receipt updated.' + dinMsg, 'success');
}

// ---------- delete (modal, with image removal + optional tx) ----------
export function deleteReceipt(id) {
  const r = (database.receipts || []).find(x => x.id === id);
  if (!r) return;
  document.getElementById('deleteRecId').value = id;
  const wrap = document.getElementById('deleteRecLinkWrap');
  const cb = document.getElementById('deleteRecAlsoTx');
  cb.checked = false;
  if (r.txId) wrap.classList.remove('hidden'); else wrap.classList.add('hidden');
  // Offer to delete the linked claim only for a solo claim; a multi-receipt claim is left intact.
  const claimWrap = document.getElementById('deleteRecClaimLinkWrap');
  const claimCb = document.getElementById('deleteRecAlsoClaim');
  claimCb.checked = false;
  if (linkedSoloClaim(r)) claimWrap.classList.remove('hidden'); else claimWrap.classList.add('hidden');
  document.getElementById('deleteRecAlsoDining').checked = false;
  document.getElementById('deleteRecDiningLinkWrap').classList.toggle('hidden', !diningRecordForReceipt(id));
  document.getElementById('deleteReceiptModal').classList.remove('hidden');
}

export function closeDeleteReceipt() {
  document.getElementById('deleteReceiptModal').classList.add('hidden');
}

export async function confirmDeleteReceipt() {
  const id = document.getElementById('deleteRecId').value;
  const r = (database.receipts || []).find(x => x.id === id);
  const alsoTx = document.getElementById('deleteRecAlsoTx').checked;
  const alsoClaim = document.getElementById('deleteRecAlsoClaim').checked;
  const alsoDining = document.getElementById('deleteRecAlsoDining').checked;
  const { base, token } = gatewayConfig();

  if (base && token) {
    try {
      const res = await fetch(`${base}/receipt/${id}`, { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } });
      if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || `status ${res.status}`); }
    } catch (err) {
      showToast(`Image delete failed (record still removed): ${err.message}`, 'error');
    }
  } else {
    showToast('Gateway not set — removed record only; image remains in Koofr.', 'error');
  }

  database.receipts = (database.receipts || []).filter(x => x.id !== id);
  if (r && r.txId) {
    if (alsoTx) database.transactions = database.transactions.filter(t => t.id !== r.txId);
    else database.transactions.forEach(t => { if (t.id === r.txId) delete t.receiptId; });
  }
  // Keep the linked claim consistent: delete a solo claim if the user opted in, otherwise just
  // drop this receipt from the claim's list so the Claims tab has no dangling / inflated count.
  if (r && r.claimId) {
    const claim = (database.claims || []).find(c => c.id === r.claimId);
    const solo = claim && Array.isArray(claim.receiptIds) && claim.receiptIds.length === 1 && claim.receiptIds[0] === id;
    if (alsoClaim && solo) database.claims = (database.claims || []).filter(c => c.id !== r.claimId);
    else if (claim && Array.isArray(claim.receiptIds)) claim.receiptIds = claim.receiptIds.filter(rid => rid !== id);
  }
  // Dining keeps its own dishes, so by default the meal survives with the receipt link cleared.
  if (alsoDining) deleteDiningForReceipt(id);
  else {
    const d = diningRecordForReceipt(id);
    if (d) { d.receiptId = null; d.imagePaths = (d.imagePaths || []).filter(p => p !== `receipt/${id}`); }
  }

  saveToLocalStorage();
  refreshLedgerAndCalculations();
  renderReceipts();
  renderClaims();
  renderDining();
  closeDeleteReceipt();
  showToast('Receipt deleted.', 'success');
}

// ---------- calendar view + day drill-down ----------
let selectedDay = null; // 'YYYY-MM-DD' when a calendar day is focused, else null

// The calendar follows the year/month filter dropdowns (single source of truth).
function calYearMonth() {
  const now = new Date();
  let y = (document.getElementById('receiptFilterYear') || {}).value || 'ALL';
  let m = (document.getElementById('receiptFilterMonth') || {}).value || 'ALL';
  if (y === 'ALL') y = String(now.getFullYear());
  if (m === 'ALL') m = String(now.getMonth() + 1).padStart(2, '0');
  return { y: parseInt(y, 10), m: parseInt(m, 10) }; // m is 1-12
}

// Clear the day drill-down whenever the year/month filter changes.
export function onReceiptFilterChange() {
  selectedDay = null;
  renderReceipts();
}

// Live receipt search (spans all months); clears any calendar-day drill-down.
export function onReceiptSearch() {
  selectedDay = null;
  renderReceipts();
}

export function receiptCalShift(delta) {
  selectedDay = null;
  const { y, m } = calYearMonth();
  const d = new Date(y, m - 1 + delta, 1);
  const ny = String(d.getFullYear());
  const nm = String(d.getMonth() + 1).padStart(2, '0');
  const ySel = document.getElementById('receiptFilterYear');
  if (ySel) {
    if (![...ySel.options].some(o => o.value === ny)) ySel.add(new Option(ny, ny));
    ySel.value = ny;
  }
  const mSel = document.getElementById('receiptFilterMonth');
  if (mSel) mSel.value = nm;
  renderReceipts();
}

export function selectReceiptDay(dateStr) {
  selectedDay = (selectedDay === dateStr) ? null : dateStr; // toggle off if re-clicked
  renderReceipts();
}

export function clearReceiptDay() {
  selectedDay = null;
  renderReceipts();
}

// The calendar is collapsed by default; this expands/collapses it on tap.
export function toggleReceiptCalendar() {
  const body = document.getElementById('receiptCalendarBody');
  const chev = document.getElementById('receiptCalendarChevron');
  if (!body) return;
  const collapsed = body.classList.toggle('hidden');
  if (chev) chev.className = `fa-solid fa-chevron-${collapsed ? 'right' : 'down'} text-slate-400 text-xs`;
}

export function renderReceiptCalendar() {
  const grid = document.getElementById('receiptCalendarGrid');
  if (!grid) return;
  const { y, m } = calYearMonth();
  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const label = document.getElementById('receiptCalendarLabel');
  if (label) label.innerText = `${monthNames[m - 1]} ${y}`;

  // Aggregate this month's receipts by day.
  const byDay = {}; // 'YYYY-MM-DD' -> { count, total }
  (database.receipts || []).forEach(r => {
    if (!r.date) return;
    if (parseInt(r.date.slice(0, 4), 10) !== y || parseInt(r.date.slice(5, 7), 10) !== m) return;
    const e = byDay[r.date] || { count: 0, total: 0 };
    e.count += 1;
    e.total += (typeof r.total === 'number') ? r.total : 0;
    byDay[r.date] = e;
  });

  const firstDow = new Date(y, m - 1, 1).getDay(); // 0=Sun
  const daysInMonth = new Date(y, m, 0).getDate();
  const dow = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

  let html = dow.map(d => `<div class="text-center text-[9px] font-bold text-slate-500 py-1">${d}</div>`).join('');
  for (let i = 0; i < firstDow; i++) html += '<div></div>';
  for (let day = 1; day <= daysInMonth; day++) {
    const ds = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const info = byDay[ds];
    const isSel = selectedDay === ds;
    const base = 'rounded-lg p-1.5 text-center transition border min-h-[3rem] flex flex-col justify-between';
    let cls, click = '';
    if (info) {
      click = `onclick="selectReceiptDay('${ds}')"`;
      cls = isSel
        ? `${base} cursor-pointer bg-indigo-600 border-indigo-400 text-white ring-2 ring-indigo-400`
        : `${base} cursor-pointer bg-indigo-500/10 border-indigo-500/30 hover:border-indigo-400 text-slate-200`;
    } else {
      cls = `${base} border-gray-800/40 text-slate-600`;
    }
    const meta = info
      ? `<div class="text-[8px] font-bold leading-tight">${info.count}×</div><div class="text-[8px] font-mono leading-tight">${info.total.toFixed(0)}</div>`
      : '';
    html += `<div ${click} class="${cls}"><div class="text-[10px] font-semibold">${day}</div>${meta}</div>`;
  }
  grid.innerHTML = html;
}

function renderDayKpi(items) {
  const panel = document.getElementById('receiptDayKpi');
  if (!panel) return;
  if (!selectedDay) { panel.classList.add('hidden'); panel.innerHTML = ''; return; }

  let total = 0, claimed = 0, unclaimed = 0;
  const byCat = {};
  items.forEach(r => {
    const amt = (typeof r.total === 'number') ? r.total : 0;
    total += amt;
    if (r.claimId || r.claimStatus) claimed += amt; else unclaimed += amt;
    const k = r.internalTag || r.category || 'Uncategorized';
    byCat[k] = (byCat[k] || 0) + amt;
  });
  const cats = Object.entries(byCat).sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `<span class="text-[9px] bg-gray-950/60 border border-gray-800 rounded px-1.5 py-0.5 text-slate-300">${k}: RM ${v.toFixed(2)}</span>`).join(' ');

  panel.classList.remove('hidden');
  panel.innerHTML = `
    <div class="flex items-center justify-between gap-2 mb-2">
      <h4 class="text-xs font-bold text-indigo-300"><i class="fa-solid fa-calendar-day mr-1"></i>${selectedDay}</h4>
      <button onclick="clearReceiptDay()" class="text-[10px] text-slate-400 hover:text-slate-200"><i class="fa-solid fa-xmark mr-0.5"></i>Clear</button>
    </div>
    <div class="grid grid-cols-3 gap-2 mb-2">
      <div class="bg-gray-950/60 border border-gray-800 rounded-lg p-2 text-center"><div class="text-[8px] uppercase text-slate-500">Receipts</div><div class="text-sm font-bold text-slate-100">${items.length}</div></div>
      <div class="bg-gray-950/60 border border-gray-800 rounded-lg p-2 text-center"><div class="text-[8px] uppercase text-slate-500">Total</div><div class="text-sm font-bold text-emerald-400 font-mono">RM ${total.toFixed(2)}</div></div>
      <div class="bg-gray-950/60 border border-gray-800 rounded-lg p-2 text-center"><div class="text-[8px] uppercase text-slate-500">Claimed/Not</div><div class="text-[11px] font-bold text-slate-200 font-mono">${claimed.toFixed(0)}/${unclaimed.toFixed(0)}</div></div>
    </div>
    <div class="flex flex-wrap gap-1">${cats}</div>`;
}

// ---------- Claude enrichment : clean up OCR'd receipts, then store them everywhere they're linked ----------
const RECEIPT_EXPORT_TYPE = 'receipt-raw-export';
const RECEIPT_IMPORT_TYPE = 'receipt-enriched-import';

const RECEIPT_INSTRUCTIONS =
  'You clean up Malaysian purchase receipts captured with phone OCR. ' +
  'For EACH record in "records", read its "rawOcr" (may be messy, multi-photo or empty) together with its current fields, and return a record that keeps the SAME "id". ' +
  'Fill: merchant (clean store / clinic name, no branch codes), date (YYYY-MM-DD), total (final amount paid, a number), currency (default MYR), ' +
  'category (MUST be one of that record\'s "allowedCategories", otherwise omit it), internalTag (one of "internalTags"), ' +
  'paymentMethod (one of "paymentMethods", only if the receipt shows how it was paid), ' +
  'claimType (one of "claimTypes", ONLY when the purchase is clearly claimable, e.g. clinic/pharmacy -> Medical; otherwise omit), ' +
  'receiptNumber (the invoice/receipt/bill number if printed), remark (a short note of what was bought, max 60 characters). ' +
  'Do NOT invent values: omit any field you cannot determine and the current value is kept. ' +
  'Return ONLY: { "type": "receipt-enriched-import", "schemaVersion": 1, "records": [ <one record per input record> ] }.';

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function cardCategories(cardId) {
  const card = database.cards.find(c => c.id === cardId);
  return ((card && card.rules) || []).map(r => r.category);
}
function paymentMethodList() {
  return [...database.cards.map(c => c.name), ...(database.settings.paymentMethods || [])];
}

function pickedReceiptRows() {
  return [...document.querySelectorAll('#receiptsList input[data-rec-pick]:checked')].map(cb => cb.value);
}
export function toggleAllReceipts(master) {
  document.querySelectorAll('#receiptsList input[data-rec-pick]').forEach(cb => { cb.checked = master.checked; });
}

function receiptEnrichPayload(scope) {
  const res = scopeRecords(database.receipts || [], scope, pickedReceiptRows(), 'receipts');
  if (res.error) return res;
  return { payload: {
    type: RECEIPT_EXPORT_TYPE,
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    instructions: RECEIPT_INSTRUCTIONS,
    internalTags: database.settings.internalCategories || [],
    paymentMethods: paymentMethodList(),
    claimTypes: database.settings.claimTypes || [],
    targetSchema: { id: '', merchant: '', date: 'YYYY-MM-DD', total: 0, currency: 'MYR', category: '', internalTag: '', paymentMethod: '', claimType: '', receiptNumber: '', remark: '' },
    records: res.records.map(r => {
      const card = database.cards.find(c => c.id === r.cardId);
      return {
        id: r.id, merchant: r.merchant || '', date: r.date || '', total: r.total || 0, currency: r.currency || 'MYR',
        card: card ? card.name : '', allowedCategories: cardCategories(r.cardId),
        category: r.category || '', internalTag: r.internalTag || '', paymentMethod: r.paymentMethod || '',
        claimType: r.claimType || '', remark: r.remark || '', rawOcr: r.ocrText || '',
      };
    }),
  } };
}

export function openReceiptEnrichPanel() {
  openEnrichPanel({
    title: 'Enrich receipts with Claude',
    defaultScope: pickedReceiptRows().length ? 'selected' : 'new',
    build: receiptEnrichPayload,
    importData: importReceiptsEnriched,
  });
}

export function exportReceiptsRaw() {
  const { payload, error } = receiptEnrichPayload(pickedReceiptRows().length ? 'selected' : 'new');
  if (error) { showToast(error, 'error'); return; }
  downloadJson(payload, `receipts-raw-${new Date().toISOString().slice(0, 10)}.json`);
  showToast(`Exported ${payload.records.length} receipt(s). Give the file to Claude, then import the JSON it returns.`, 'success');
}

export function handleReceiptImportFile(input) { importJsonFile(input, importReceiptsEnriched); }

// Apply Claude's fields to each receipt (only values that are present and valid), then carry them
// to the linked ledger transaction and solo claim — the same sync the Edit modal does — and create
// the claim when a claim type is newly identified, so nothing needs re-entering by hand.
function importReceiptsEnriched(data) {
  if (!data || (data.type && data.type !== RECEIPT_IMPORT_TYPE) || !Array.isArray(data.records)) {
    return { ok: false, message: `Import failed: expected a "${RECEIPT_IMPORT_TYPE}" object with a "records" array.` };
  }
  const str = v => (v == null ? '' : String(v).trim());
  const tags = database.settings.internalCategories || [];
  const pays = paymentMethodList();
  const claimTypes = database.settings.claimTypes || [];
  let updated = 0, unknown = 0, txSynced = 0, claimsSynced = 0, claimsCreated = 0;

  data.records.forEach(rec => {
    const r = rec && rec.id && (database.receipts || []).find(x => x.id === rec.id);
    if (!r) { unknown++; return; }
    if (str(rec.merchant)) r.merchant = str(rec.merchant);
    if (/^\d{4}-\d{2}-\d{2}$/.test(str(rec.date))) r.date = str(rec.date);
    if (Number(rec.total) > 0) r.total = Number(rec.total);
    if (str(rec.currency)) r.currency = str(rec.currency).toUpperCase();
    if (cardCategories(r.cardId).includes(str(rec.category))) r.category = str(rec.category);
    if (tags.includes(str(rec.internalTag))) r.internalTag = str(rec.internalTag);
    if (pays.includes(str(rec.paymentMethod))) r.paymentMethod = str(rec.paymentMethod);
    if (claimTypes.includes(str(rec.claimType))) r.claimType = str(rec.claimType);
    if (str(rec.remark)) r.remark = str(rec.remark);
    r.enriched = true;
    learnMerchant(r.ocrText, r.merchant);

    const tx = r.txId && database.transactions.find(t => t.id === r.txId);
    if (tx) {
      tx.date = r.date; tx.amount = r.total; tx.category = r.category; tx.internalTag = r.internalTag;
      tx.description = r.merchant || 'Receipt'; tx.remark = r.remark;
      txSynced++;
    }
    // A Raw dining record follows the cleaned-up header; an enriched one keeps its own values.
    const din = diningRecordForReceipt(r.id);
    if (din && !din.enriched) syncDiningFromReceipt(r);
    syncVehicleFromReceipt(r);
    const solo = linkedSoloClaim(r);
    if (solo) {
      solo.title = r.merchant || solo.title;
      solo.type = r.claimType || solo.type;
      solo.claimedAmount = r.total;
      solo.remark = r.remark;
      if (str(rec.receiptNumber) && !solo.reference) solo.reference = str(rec.receiptNumber);
      claimsSynced++;
    } else if (!r.claimId && r.claimType) {
      r.claimId = createClaimFromReceipt(r, { reference: str(rec.receiptNumber) });
      claimsCreated++;
    }
    updated++;
  });

  saveToLocalStorage();
  refreshLedgerAndCalculations();
  renderReceipts();
  renderClaims();
  renderDining();
  renderVehicle();
  let msg = `Imported: ${updated} receipt(s) enriched`;
  if (txSynced) msg += ` · ${txSynced} ledger entr${txSynced > 1 ? 'ies' : 'y'} updated`;
  if (claimsSynced) msg += ` · ${claimsSynced} claim(s) updated`;
  if (claimsCreated) msg += ` · ${claimsCreated} claim(s) created`;
  if (unknown) msg += ` · ${unknown} unknown id(s) skipped`;
  return { ok: updated > 0, message: updated ? msg : `${msg} — none of the ids match your receipts.` };
}

// ---------- create from the AI Capture tab ----------
// A brand-new receipt built from a Claude reply (no OCR scan needed). The fields go through the
// same validated import as enrichment, so the claim cascade (claimType → Claims tab) is shared.
// opts: { imagePath, bytes, ocrText, logLedger }. Returns the stored receipt.
export function findCardByName(name) {
  const n = String(name || '').trim().toLowerCase();
  return n ? database.cards.find(c => String(c.name || '').trim().toLowerCase() === n) || null : null;
}

export function createReceiptFromAi(fields, opts = {}) {
  const str = v => (v == null ? '' : String(v).trim());
  const id = opts.id || ('rcpt-' + Date.now() + Math.random().toString(36).slice(2, 6));
  const card = findCardByName(fields.paymentMethod);
  const receipt = {
    id, createdAt: new Date().toISOString(),
    merchant: str(fields.merchant), date: /^\d{4}-\d{2}-\d{2}$/.test(str(fields.date)) ? str(fields.date) : new Date().toISOString().slice(0, 10),
    total: Number(fields.total) > 0 ? Number(fields.total) : 0, currency: (str(fields.currency) || 'MYR').toUpperCase(),
    cardId: card ? card.id : '', category: '', internalTag: '', paymentMethod: '', remark: '',
    claimType: '', claimStatus: '', txId: null, claimId: null,
    ocrText: opts.ocrText || '', imagePath: opts.imagePath || '', bytes: opts.bytes || 0, source: 'ai-capture',
  };
  database.receipts.push(receipt);
  importReceiptsEnriched({ records: [{ ...fields, id }] });

  if (opts.logLedger && receipt.cardId && receipt.total > 0) {
    const cats = cardCategories(receipt.cardId);
    if (!receipt.category) receipt.category = cats[0] || '';
    if (!receipt.internalTag) receipt.internalTag = (database.settings.internalCategories || [])[0] || '';
    receipt.txId = 'tx-' + Date.now() + Math.random().toString(36).slice(2, 6);
    database.transactions.push({ id: receipt.txId, date: receipt.date, cardId: receipt.cardId, category: receipt.category,
      internalTag: receipt.internalTag, description: receipt.merchant || 'Receipt', amount: receipt.total,
      remark: receipt.remark, receiptId: id });
    saveToLocalStorage();
    refreshLedgerAndCalculations();
  }
  renderReceipts();
  return receipt;
}
