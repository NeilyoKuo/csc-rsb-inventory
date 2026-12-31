/* CSC RSB 現場物料庫存管理 PWA */

const DEFAULT_API_URL = 'https://script.google.com/macros/s/AKfycby2JAJDNXbJ9pGJIjfW7Vy3q0_2QEJ1m4qrraMUtfHZ7CqnFTExNxGPMatdMqRJxS4pHA/exec';

const STORAGE_KEYS = {
  API_URL: 'csc_rsb_api_url',
  API_KEY: 'csc_rsb_api_key',
  OPERATOR: 'csc_rsb_operator',
  ADMIN_MODE: 'csc_rsb_admin_mode',
  CACHE_DATA: 'csc_rsb_cache_v1',
  RECENT: 'csc_rsb_recent_parts'
};

const urlParams = new URLSearchParams(window.location.search);
if (urlParams.get('admin') === '1') {
  localStorage.setItem(STORAGE_KEYS.ADMIN_MODE, '1');
}

const state = {
  apiUrl: localStorage.getItem(STORAGE_KEYS.API_URL) || DEFAULT_API_URL,
  apiKey: localStorage.getItem(STORAGE_KEYS.API_KEY) || '',
  operator: localStorage.getItem(STORAGE_KEYS.OPERATOR) || '',
  adminMode: localStorage.getItem(STORAGE_KEYS.ADMIN_MODE) === '1',
  items: [],
  itemByPart: {},
  poMap: {},
  drawingMap: {},
  recentLogs: [],
  recentParts: JSON.parse(localStorage.getItem(STORAGE_KEYS.RECENT) || '[]'),
  activeFilter: 'all',
  currentItem: null,
  opMode: 'IN',
  scanner: null,
  scanning: false,
  torchOn: false
};

// ===== 條碼擷取規則（支援 QR Code 含儲位尾碼如 575955462676W465D5B 與 Code39） =====
function extractPartNumber(raw) {
  if (!raw) return '';
  let s = String(raw).trim();
  const m = s.match(/[?&]ms=([A-Za-z0-9-]+)/i);
  if (m && m[1]) {
    s = m[1];
  }
  s = s.trim().replace(/-/g, '').replace(/\s+/g, '').toUpperCase();
  // 若中鋼 QR Code 在 12 碼料號後緊接儲位代號（如 575955462676W465D5B），取前 12 碼料號
  const m12 = s.match(/^(\d{11}[0-9A-Z])[A-Z]/);
  if (m12 && s.length > 12) {
    return m12[1];
  }
  return s;
}

function isBinBarcode(code) {
  return /^W\d{3}D[0-9A-Z]{2}$/i.test(String(code || '').trim());
}

function formatPartDisplay(part) {
  const p = String(part || '');
  if (p.length === 12) {
    return `${p.slice(0, 3)}-${p.slice(3, 6)}-${p.slice(6)}`;
  }
  return p;
}

// 判斷儲位是否包含舊品儲位（尾碼 A~J，例如 D5A 代表 D51 舊品）
function hasOldBin(sysLoc) {
  if (!sysLoc) return false;
  return sysLoc.split('/').some((b) => /D\d[A-J]$/i.test(b.trim()));
}

function isLowStock(item) {
  return item.actualQty !== null && Number(item.actualQty) <= 0;
}

function isDiffItem(item) {
  if (item.actualQty === null) return true;
  return Number(item.actualQty) !== Number(item.sysQty || 0);
}

// ===== UI Helpers =====
const $ = (id) => document.getElementById(id);

let toastTimer = null;
function showToast(msg, type = 'info') {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast' + (type === 'error' ? ' toast-error' : type === 'success' ? ' toast-success' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
}

function beepSuccess() {
  try {
    if (navigator.vibrate) navigator.vibrate(60);
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 1100;
    gain.gain.value = 0.08;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    setTimeout(() => { osc.stop(); ctx.close(); }, 90);
  } catch (_) {}
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ===== API Calls =====
async function apiGet(params) {
  if (!state.apiUrl) throw new Error('尚未設定 GAS API 網址，請先到「設定」分頁填入');
  const url = new URL(state.apiUrl);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  if (state.apiKey) url.searchParams.set('key', state.apiKey);
  const res = await fetch(url.toString(), { method: 'GET', redirect: 'follow' });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'API 回傳錯誤');
  return data;
}

async function apiPost(payload) {
  if (!state.apiUrl) throw new Error('尚未設定 GAS API 網址，請先到「設定」分頁填入');
  const body = { ...payload };
  if (state.apiKey) body.key = state.apiKey;
  // 使用 text/plain 避免 GAS CORS preflight 問題
  const res = await fetch(state.apiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(body),
    redirect: 'follow'
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'API 寫入失敗');
  return data;
}

function hydrateData(data) {
  state.items = data.items || [];
  state.itemByPart = {};
  state.items.forEach((it) => { state.itemByPart[it.part] = it; });
  state.poMap = data.poMap || {};
  state.drawingMap = data.drawingMap || {};
  state.recentLogs = data.recentLogs || [];
  renderKPIs();
  renderInventoryList();
  renderRecentScanned();
  renderLogs();
}

async function syncAll(silent = false) {
  if (!state.apiUrl) {
    $('syncStatusText').textContent = '尚未設定 API 網址（請至⚙️設定）';
    return;
  }
  $('syncStatusText').textContent = '同步中...';
  try {
    const data = await apiGet({ action: 'list' });
    hydrateData(data);
    localStorage.setItem(STORAGE_KEYS.CACHE_DATA, JSON.stringify({
      ...data,
      cachedAt: new Date().toISOString()
    }));
    $('syncStatusText').textContent = `已同步 ${state.items.length} 筆（${(data.serverTime || '').slice(11, 16)}）`;
    if (!silent) showToast('資料同步完成', 'success');
  } catch (err) {
    $('syncStatusText').textContent = '同步失敗（顯示離線快取）';
    showToast(err.message, 'error');
  }
}

// ===== Rendering =====
function renderKPIs() {
  const total = state.items.length;
  const low = state.items.filter(isLowStock).length;
  const diff = state.items.filter(isDiffItem).length;
  const uncounted = state.items.filter((x) => x.actualQty === null).length;
  $('kpiTotal').textContent = total;
  $('kpiLow').textContent = low;
  $('kpiDiff').textContent = diff;
  $('kpiUncounted').textContent = uncounted;
}

function isRsmItem(item) {
  return String(item.status || '').includes('RSM') || /^RSM\b/i.test(String(item.equip || '').trim());
}

function itemRowHtml(item) {
  const low = isLowStock(item);
  const old = hasOldBin(item.sysLoc);
  const rsm = isRsmItem(item);
  const poCnt = (state.poMap[item.part] || []).length;
  const dwgCnt = (state.drawingMap[item.part] || []).length;
  const actText = item.actualQty === null ? '待盤' : item.actualQty;
  return `
    <div class="item-row ${low ? 'low-stock' : ''}" data-part="${escapeHtml(item.part)}">
      <div class="item-main">
        <div class="item-top">
          ${rsm ? '<span class="area-rsm">RSM</span>' : ''}
          <span class="item-part">${escapeHtml(formatPartDisplay(item.part))}</span>
          ${item.sysLoc ? `<span class="loc-tag ${old ? 'old-loc' : ''}">${escapeHtml(item.sysLoc)}</span>` : ''}
          ${item.customLoc && item.customLoc !== item.sysLoc ? `<span class="custom-loc-tag">${escapeHtml(item.customLoc)}</span>` : ''}
          ${dwgCnt > 0 ? `<span class="dwg-tag">📐${dwgCnt}</span>` : ''}
          ${state.adminMode && poCnt > 0 ? `<span class="po-tag">📄${poCnt}</span>` : ''}
        </div>
        <div class="item-name">${escapeHtml(item.name)}</div>
      </div>
      <div class="item-qty-col">
        <span class="qty-big">${actText}</span>
        <span class="qty-sub">帳面 ${item.sysQty ?? 0} ${escapeHtml(item.unit)}</span>
      </div>
    </div>
  `;
}

function searchPoFallback(q, limit = 15) {
  if (!q) return [];
  const norm = extractPartNumber(q).toLowerCase();
  const hits = [];
  for (const [part, list] of Object.entries(state.poMap)) {
    if (state.itemByPart[part]) continue; // 已在庫存總表的略過
    const first = list[0];
    if (!first) continue;
    const allPoNos = list.map((x) => x.poNo).filter(Boolean).join(' / ');
    const allFiles = list.map((x) => x.fileName).filter(Boolean).join(' / ');
    const hay = `${part} ${formatPartDisplay(part)} ${first.name} ${first.spec} ${allPoNos} ${allFiles} ${first.vendor}`.toLowerCase();
    if (hay.includes(q) || (norm && part.toLowerCase().includes(norm))) {
      hits.push({ part, first, allPoNos, allFiles, count: list.length });
      if (hits.length >= limit) break;
    }
  }
  return hits;
}

function poFallbackRowHtml(hit) {
  const { part, first, allPoNos, allFiles } = hit;
  const title = [first.name, first.spec].filter(Boolean).join(' · ');
  return `
    <div class="item-row po-fallback-row" data-po-part="${escapeHtml(part)}" style="border-style:dashed;background:#f8fafc;">
      <div class="item-main">
        <div class="item-top">
          <span class="item-part">${escapeHtml(formatPartDisplay(part))}</span>
          <span class="loc-tag" style="background:#e2e8f0;color:#475569;">歷史請購・未建檔</span>
          ${allPoNos ? `<span class="po-tag">${escapeHtml(allPoNos)}</span>` : ''}
        </div>
        <div class="item-name">${escapeHtml(title || '(無品名)')}</div>
        ${allFiles ? `<div class="qty-sub" style="margin-top:3px;color:#475569;">📎 檔名：${escapeHtml(allFiles)}</div>` : ''}
      </div>
      <div class="item-qty-col">
        <span class="qty-sub" style="color:#2563eb;font-weight:700;">＋建檔</span>
      </div>
    </div>
  `;
}

function renderInventoryList() {
  const q = ($('listSearchInput').value || '').trim().toLowerCase();
  const filtered = state.items.filter((it) => {
    if (state.activeFilter === 'rsb' && isRsmItem(it)) return false;
    if (state.activeFilter === 'rsm' && !isRsmItem(it)) return false;
    if (state.activeFilter === 'low' && !isLowStock(it)) return false;
    if (state.activeFilter === 'diff' && !isDiffItem(it)) return false;
    if (state.activeFilter === 'uncounted' && it.actualQty !== null) return false;
    if (state.activeFilter === 'hasdwg' && !(state.drawingMap[it.part] && state.drawingMap[it.part].length)) return false;
    if (state.activeFilter === 'haspo' && !(state.poMap[it.part] && state.poMap[it.part].length)) return false;
    if (!q) return true;
    const hay = `${it.part} ${formatPartDisplay(it.part)} ${it.name} ${it.sysLoc} ${it.customLoc} ${it.equip} ${it.poNo || ''} ${it.note}`.toLowerCase();
    return hay.includes(q);
  });

  const poHits = (q && state.activeFilter === 'all') ? searchPoFallback(q, 30) : [];
  $('inventoryListCount').textContent = poHits.length
    ? `庫存總表 ${filtered.length} 筆 ＋ 歷史請購未建檔 ${poHits.length}${poHits.length >= 30 ? '+' : ''} 筆`
    : `顯示 ${filtered.length} / ${state.items.length} 筆（依儲位順位排列）`;

  const container = $('inventoryList');
  if (!filtered.length && !poHits.length) {
    container.innerHTML = '<p class="empty-hint">沒有符合條件的物料。</p>';
    return;
  }

  let html = filtered.map(itemRowHtml).join('');
  if (poHits.length) {
    html += `<div class="list-count" style="margin-top:10px;font-weight:700;color:#334155;">📜 歷史請購紀錄（尚未在庫存總表，點選即可快速建檔）</div>`;
    html += poHits.map(poFallbackRowHtml).join('');
  }
  container.innerHTML = html;
  container.querySelectorAll('.item-row[data-part]').forEach((el) => {
    el.addEventListener('click', () => openItemDetail(el.dataset.part));
  });
  container.querySelectorAll('.po-fallback-row').forEach((el) => {
    el.addEventListener('click', () => openCreateModal(el.dataset.poPart));
  });
}

function renderRecentScanned() {
  const container = $('recentScannedList');
  const items = state.recentParts.map((p) => state.itemByPart[p]).filter(Boolean);
  if (!items.length) {
    container.innerHTML = '<p class="empty-hint">尚無掃描紀錄，點擊上方按鈕即可開始掃碼。</p>';
    return;
  }
  container.innerHTML = items.map(itemRowHtml).join('');
  container.querySelectorAll('.item-row').forEach((el) => {
    el.addEventListener('click', () => openItemDetail(el.dataset.part));
  });
}

function renderLogs() {
  const container = $('logsList');
  if (!state.recentLogs.length) {
    container.innerHTML = '<p class="empty-hint">尚無異動紀錄。</p>';
    return;
  }
  container.innerHTML = state.recentLogs.map((l) => {
    const cls = l.mode.includes('入庫') ? 'log-in' : l.mode.includes('領料') ? 'log-out' : 'log-count';
    return `
      <div class="log-card">
        <div class="log-head">
          <span>${escapeHtml(l.time)} · ${escapeHtml(l.operator)}</span>
          <span class="log-badge ${cls}">${escapeHtml(l.mode)} ${escapeHtml(l.qty)}</span>
        </div>
        <div><strong>${escapeHtml(formatPartDisplay(l.part))}</strong> · ${escapeHtml(l.loc)}</div>
        <div style="font-size:13px;color:#334155;margin-top:2px;">${escapeHtml(l.name)}</div>
        <div style="font-size:12px;color:#64748b;margin-top:3px;">庫存變化：${escapeHtml(l.before)} → <strong>${escapeHtml(l.after)}</strong>${l.note ? ' ｜ 備註：' + escapeHtml(l.note) : ''}</div>
      </div>
    `;
  }).join('');
}

function recordRecent(part) {
  state.recentParts = [part, ...state.recentParts.filter((p) => p !== part)].slice(0, 8);
  localStorage.setItem(STORAGE_KEYS.RECENT, JSON.stringify(state.recentParts));
  renderRecentScanned();
}

// ===== Scanner (QR Code + Code 39) =====
async function startScanner() {
  if (typeof Html5Qrcode === 'undefined') {
    showToast('掃碼元件尚未載入，請確認網路連線', 'error');
    return;
  }
  $('scannerContainer').classList.remove('hidden');
  $('btnStartScan').classList.add('hidden');

  if (!state.scanner) {
    state.scanner = new Html5Qrcode('qr-reader', {
      formatsToSupport: [
        Html5QrcodeSupportedFormats.QR_CODE,
        Html5QrcodeSupportedFormats.CODE_39,
        Html5QrcodeSupportedFormats.CODE_128,
        Html5QrcodeSupportedFormats.EAN_13
      ],
      experimentalFeatures: {
        useBarCodeDetectorIfSupported: true
      },
      verbose: false
    });
  }

  const onScanSuccess = async (decodedText) => {
    if (!state.scanning) return;
    state.scanning = false;
    beepSuccess();
    await stopScanner();
    const code = extractPartNumber(decodedText);
    // 若掃到標籤下方儲位條碼（例如 W465D5B），直接切換到庫存清單篩選該儲位
    if (isBinBarcode(code)) {
      $('listSearchInput').value = code;
      state.activeFilter = 'all';
      document.querySelectorAll('#filterChips .chip').forEach((c) => {
        c.classList.toggle('active', c.dataset.filter === 'all');
      });
      renderInventoryList();
      switchTab('tab-list');
      showToast(`已掃描儲位條碼：${code}，顯示該儲位物料`, 'success');
      return;
    }
    showToast(`已掃描料號：${formatPartDisplay(code)}`, 'success');
    handleLookupPart(code);
  };

  const baseConfig = {
    fps: 15,
    qrbox: (w, h) => ({
      width: Math.floor(w * 0.9),
      height: Math.floor(Math.min(h * 0.65, 280))
    })
  };

  try {
    try {
      await state.scanner.start(
        { facingMode: 'environment' },
        {
          ...baseConfig,
          videoConstraints: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 }
          }
        },
        onScanSuccess,
        () => {}
      );
    } catch (_) {
      // 若裝置不支援高解析度 videoConstraints，自動退回標準後鏡頭啟動
      await state.scanner.start(
        { facingMode: 'environment' },
        { ...baseConfig, aspectRatio: 1.33 },
        onScanSuccess,
        () => {}
      );
    }
    state.scanning = true;

    // 嘗試啟用連續自動對焦與檢查手電筒
    try {
      const caps = state.scanner.getRunningTrackCameraCapabilities();
      if (caps && caps.torchFeature && caps.torchFeature().isSupported()) {
        $('btnToggleTorch').classList.remove('hidden');
      }
    } catch (_) {}
    try {
      await state.scanner.applyVideoConstraints({ advanced: [{ focusMode: 'continuous' }] });
    } catch (_) {}
  } catch (err) {
    showToast('無法開啟後鏡頭：' + (err.message || err), 'error');
    await stopScanner();
  }
}

async function stopScanner() {
  state.scanning = false;
  state.torchOn = false;
  $('btnToggleTorch').classList.add('hidden');
  try {
    if (state.scanner && state.scanner.isScanning) {
      await state.scanner.stop();
    }
  } catch (_) {}
  $('scannerContainer').classList.add('hidden');
  $('btnStartScan').classList.remove('hidden');
}

async function toggleTorch() {
  try {
    if (!state.scanner) return;
    state.torchOn = !state.torchOn;
    await state.scanner.applyVideoConstraints({ advanced: [{ torch: state.torchOn }] });
    $('btnToggleTorch').textContent = state.torchOn ? '🔦 關閉手電筒' : '🔦 手電筒';
  } catch (_) {
    showToast('此裝置不支援手電筒切換', 'error');
  }
}

// ===== Lookup & Modals =====
function handleLookupPart(rawInput) {
  const part = extractPartNumber(rawInput);
  if (!part) return;
  if (state.itemByPart[part]) {
    openItemDetail(part);
  } else {
    openCreateModal(part);
  }
}

function openItemDetail(part) {
  const item = state.itemByPart[part];
  if (!item) {
    openCreateModal(part);
    return;
  }
  state.currentItem = item;
  recordRecent(part);

  $('dPartBadge').textContent = formatPartDisplay(item.part);
  $('dOldBadge').classList.toggle('hidden', !hasOldBin(item.sysLoc));
  $('dName').textContent = item.name || '(無品名)';
  $('dSysLoc').textContent = item.sysLoc || '-';
  $('dCustomLoc').textContent = item.customLoc || '-';
  $('dUnitEquip').textContent = [item.unit, item.equip].filter(Boolean).join(' / ') || '-';
  $('dPoNo').textContent = item.poNo || '-';

  const low = isLowStock(item);
  $('dLowStockAlert').classList.toggle('hidden', !low);
  $('dActualBox').classList.toggle('danger', low);
  $('dActualQty').textContent = item.actualQty === null ? '待盤' : item.actualQty;
  $('dSysQty').textContent = item.sysQty ?? 0;

  // 相關圖面（員工模式與管理者模式皆顯示）
  const dwgList = state.drawingMap[part] || [];
  $('dDrawingCount').textContent = dwgList.length;
  const dwgEl = $('dDrawingList');
  dwgEl.classList.add('hidden');
  if (!dwgList.length) {
    dwgEl.innerHTML = '<p class="empty-hint">此料號目前尚未連結雲端圖面。</p>';
  } else {
    dwgEl.innerHTML = dwgList.map((d) => `
      <div class="po-card">
        <div class="po-card-title">${escapeHtml(d.fileName)} ${d.fileType ? `<span class="dwg-tag">${escapeHtml(d.fileType)}</span>` : ''}</div>
        <div class="po-card-meta">
          資料夾：${escapeHtml(d.folder || '-')}<br>
          ${d.matchReason ? `依據：${escapeHtml(d.matchReason)}` : ''}
        </div>
        <a class="btn btn-primary btn-sm btn-full" href="${escapeHtml(d.url)}" target="_blank" rel="noopener">
          📐 開啟雲端圖面
        </a>
      </div>
    `).join('');
  }

  // 歷史請購單 PDF（僅管理者模式顯示）
  const poList = state.poMap[part] || [];
  $('dPoSection').classList.toggle('hidden', !state.adminMode);
  $('dPoCount').textContent = poList.length;
  const poEl = $('dPoList');
  poEl.classList.add('hidden');
  if (!poList.length) {
    poEl.innerHTML = '<p class="empty-hint">此料號目前無對應的歷史請購單 PDF。</p>';
  } else {
    poEl.innerHTML = poList.map((po) => `
      <div class="po-card">
        <div class="po-card-title">${escapeHtml(po.poNo)} ${po.orderDate ? `（${escapeHtml(po.orderDate)}）` : ''}</div>
        <div class="po-card-meta">
          廠商：${escapeHtml(po.vendor || '未標註')}<br>
          ${po.spec ? `規格：${escapeHtml(po.spec)}` : escapeHtml(po.name)}
        </div>
        <a class="btn btn-primary btn-sm btn-full" href="${escapeHtml(po.pdfUrl)}" target="_blank" rel="noopener">
          🔗 開啟雲端 PDF（${escapeHtml(po.fileName)}）
        </a>
      </div>
    `).join('');
  }

  // 重置操作表單
  setOpMode('IN');
  $('opQtyInput').value = '1';
  $('opOperator').value = state.operator;
  $('opNote').value = '';
  updateOpPreview();

  // 填入編輯欄位
  $('editNewPart').value = item.part || '';
  $('editPn').value = extractPnFromName(item.name || '');
  $('editName').value = item.name || '';
  $('editCustomLoc').value = item.customLoc || '';
  $('editEquip').value = item.equip || '';
  $('editPoNo').value = item.poNo || '';
  $('editNote').value = item.note || '';

  $('detailModal').classList.remove('hidden');
}

function setOpMode(mode) {
  state.opMode = mode;
  document.querySelectorAll('#opModeTabs .mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });
  if (mode === 'COUNT' && state.currentItem) {
    $('opQtyInput').value = state.currentItem.actualQty === null
      ? (state.currentItem.sysQty ?? 0)
      : state.currentItem.actualQty;
  } else {
    $('opQtyInput').value = '1';
  }
  updateOpPreview();
}

function updateOpPreview() {
  const item = state.currentItem;
  if (!item) return;
  const before = item.actualQty === null ? 0 : Number(item.actualQty);
  const qty = Number($('opQtyInput').value);
  const preview = $('opPreviewText');
  const submitBtn = $('btnSubmitOp');

  if (isNaN(qty) || qty < 0) {
    preview.textContent = '請輸入有效數字';
    preview.className = 'op-preview error';
    submitBtn.disabled = true;
    return;
  }

  if (state.opMode === 'IN') {
    if (qty <= 0) {
      preview.textContent = '入庫數量必須大於 0';
      preview.className = 'op-preview error';
      submitBtn.disabled = true;
      return;
    }
    preview.textContent = `入庫後現場庫存：${before} ＋ ${qty} ＝ ${before + qty}`;
    preview.className = 'op-preview';
    submitBtn.disabled = false;
  } else if (state.opMode === 'OUT') {
    if (qty <= 0) {
      preview.textContent = '領料數量必須大於 0';
      preview.className = 'op-preview error';
      submitBtn.disabled = true;
      return;
    }
    const after = before - qty;
    if (after < 0) {
      preview.textContent = `⚠️ 庫存不足！目前僅有 ${before}，不可扣成負數`;
      preview.className = 'op-preview error';
      submitBtn.disabled = true;
      return;
    }
    preview.textContent = `領料後現場庫存：${before} － ${qty} ＝ ${after}`;
    preview.className = 'op-preview';
    submitBtn.disabled = false;
  } else {
    preview.textContent = `現場盤點將直接覆寫庫存：${item.actualQty === null ? '待盤' : before} → ${qty}`;
    preview.className = 'op-preview';
    submitBtn.disabled = false;
  }
}

async function submitTransaction() {
  const item = state.currentItem;
  if (!item) return;
  const qty = Number($('opQtyInput').value);
  const operator = ($('opOperator').value || state.operator || '現場人員').trim();
  const note = ($('opNote').value || '').trim();

  if (operator) {
    state.operator = operator;
    localStorage.setItem(STORAGE_KEYS.OPERATOR, operator);
    $('inputOperator').value = operator;
  }

  const btn = $('btnSubmitOp');
  btn.disabled = true;
  btn.textContent = '寫入試算表中...';
  try {
    const res = await apiPost({
      action: 'transact',
      part: item.part,
      mode: state.opMode,
      qty: qty,
      operator: operator,
      note: note
    });
    // 更新本地快取與畫面
    state.itemByPart[item.part] = res.item;
    const idx = state.items.findIndex((x) => x.part === item.part);
    if (idx >= 0) state.items[idx] = res.item;
    if (res.log) state.recentLogs.unshift(res.log);
    renderKPIs();
    renderInventoryList();
    renderRecentScanned();
    renderLogs();
    openItemDetail(item.part);
    showToast(`異動成功！目前現場庫存：${res.item.actualQty}`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '確認送出異動';
  }
}

function extractPnFromName(name) {
  const m = String(name || '').match(/P\/N\s*[:：]\s*([A-Za-z0-9._/-]+)/i);
  return m ? m[1].trim() : '';
}

function mergePnIntoName(name, pn) {
  const cleanName = String(name || '').trim();
  const cleanPn = String(pn || '').trim();
  if (!cleanPn) return cleanName;
  if (/P\/N\s*[:：]\s*[A-Za-z0-9._/-]+/i.test(cleanName)) {
    return cleanName.replace(/P\/N\s*[:：]\s*[A-Za-z0-9._/-]+/i, `P/N:${cleanPn}`);
  }
  return cleanName ? `${cleanName} (P/N:${cleanPn})` : `P/N:${cleanPn}`;
}

async function saveItemMeta() {
  const item = state.currentItem;
  if (!item) return;
  const oldPart = item.part;
  const newPart = extractPartNumber($('editNewPart').value) || oldPart;
  const pnVal = $('editPn').value.trim();
  const mergedName = mergePnIntoName($('editName').value.trim() || item.name, pnVal);

  const btn = $('btnSaveMeta');
  btn.disabled = true;
  btn.textContent = '儲存中...';
  try {
    const res = await apiPost({
      action: 'updateMeta',
      part: oldPart,
      newPart: newPart,
      name: mergedName,
      customLoc: $('editCustomLoc').value.trim(),
      equip: $('editEquip').value.trim(),
      poNo: $('editPoNo').value.trim(),
      note: $('editNote').value.trim()
    });
    const updatedPart = res.item.part;
    if (updatedPart !== oldPart) {
      delete state.itemByPart[oldPart];
      if (state.drawingMap[oldPart]) {
        state.drawingMap[updatedPart] = (state.drawingMap[updatedPart] || []).concat(state.drawingMap[oldPart]);
        delete state.drawingMap[oldPart];
      }
      state.recentParts = state.recentParts.map((p) => (p === oldPart ? updatedPart : p));
      localStorage.setItem(STORAGE_KEYS.RECENT, JSON.stringify(state.recentParts));
    }
    state.itemByPart[updatedPart] = res.item;
    const idx = state.items.findIndex((x) => x.part === oldPart);
    if (idx >= 0) state.items[idx] = res.item;
    renderKPIs();
    renderInventoryList();
    renderRecentScanned();
    openItemDetail(updatedPart);
    showToast(updatedPart !== oldPart ? `已更新料號為 ${formatPartDisplay(updatedPart)}` : '已更新物料資訊', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '儲存物料資訊';
  }
}

function openCreateModal(part = '') {
  const cleanPart = extractPartNumber(part);
  $('cArea').value = state.activeFilter === 'rsm' ? 'RSM' : 'RSB';
  $('cPn').value = '';
  $('cPart').value = cleanPart;
  $('cName').value = '';
  $('cUnit').value = 'PC';
  $('cSysLoc').value = '';
  $('cCustomLoc').value = '';
  $('cActualQty').value = '1';
  $('cEquip').value = '';
  $('cPoNo').value = '';
  $('cNote').value = '';

  const hintEl = $('createPoHint');
  const poList = cleanPart ? (state.poMap[cleanPart] || []) : [];
  if (poList.length > 0) {
    const first = poList[0];
    $('cName').value = [first.name, first.spec].filter(Boolean).join(' ').slice(0, 120);
    if (first.unit) $('cUnit').value = first.unit;
    $('cPoNo').value = poList.map((p) => p.poNo).filter(Boolean).join(' / ');
    if (state.adminMode) {
      hintEl.innerHTML = `💡 庫存總表查無此料號，但已從<strong>歷史請購參考</strong>自動帶入品名！
        <br><a href="${escapeHtml(first.pdfUrl)}" target="_blank" rel="noopener">📄 點此開啟歷史請購單（${escapeHtml(first.poNo)}）</a>`;
    } else {
      hintEl.textContent = `💡 庫存總表查無此料號，已自動帶入品名與請購單編號，確認後即可建檔。`;
    }
    hintEl.classList.remove('hidden');
  } else if (cleanPart) {
    hintEl.textContent = `庫存總表查無料號 ${formatPartDisplay(cleanPart)}，可直接於下方快速建檔。`;
    hintEl.classList.remove('hidden');
  } else {
    hintEl.classList.add('hidden');
  }

  $('createModal').classList.remove('hidden');
}

async function submitCreate() {
  const pn = $('cPn').value.trim();
  const part = extractPartNumber($('cPart').value || pn);
  const rawName = $('cName').value.trim();
  const name = mergePnIntoName(rawName, pn);
  const area = $('cArea').value || 'RSB';
  if (!part || !name) {
    showToast('料號（或 P/N）與品名規範為必填欄位', 'error');
    return;
  }
  const btn = $('btnSubmitCreate');
  btn.disabled = true;
  btn.textContent = '建檔寫入中...';
  try {
    const res = await apiPost({
      action: 'create',
      area,
      part,
      name,
      unit: $('cUnit').value.trim() || 'PC',
      sysLoc: $('cSysLoc').value.trim(),
      customLoc: $('cCustomLoc').value.trim(),
      actualQty: Number($('cActualQty').value || 0),
      equip: $('cEquip').value.trim(),
      poNo: $('cPoNo').value.trim(),
      note: $('cNote').value.trim(),
      operator: state.operator || '現場人員'
    });
    state.items.push(res.item);
    state.itemByPart[res.item.part] = res.item;
    renderKPIs();
    renderInventoryList();
    $('createModal').classList.add('hidden');
    openItemDetail(res.item.part);
    showToast('新料號建檔成功！', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '建立料號並寫入試算表';
  }
}

// ===== Quick Search =====
function handleQuickSearchInput() {
  const raw = $('quickSearchInput').value.trim();
  const box = $('quickSearchResults');
  if (!raw) {
    box.classList.add('hidden');
    return;
  }
  const q = raw.toLowerCase();
  const norm = extractPartNumber(raw).toLowerCase();
  const matches = state.items.filter((it) => {
    const hay = `${it.part} ${formatPartDisplay(it.part)} ${it.name} ${it.sysLoc} ${it.customLoc} ${it.equip} ${it.poNo || ''}`.toLowerCase();
    return hay.includes(q) || (norm && it.part.toLowerCase().includes(norm));
  }).slice(0, 6);

  const poHits = searchPoFallback(q, 8);

  if (!matches.length && !poHits.length) {
    box.innerHTML = `<p class="empty-hint">找不到「${escapeHtml(raw)}」，按「查詢」可快速建檔。</p>`;
  } else {
    let html = matches.map(itemRowHtml).join('');
    if (poHits.length) {
      html += `<div class="list-count" style="margin-top:8px;font-weight:700;color:#334155;">📜 歷史請購紀錄（未建檔，點選可快速建檔）</div>`;
      html += poHits.map(poFallbackRowHtml).join('');
    }
    box.innerHTML = html;
    box.querySelectorAll('.item-row[data-part]').forEach((el) => {
      el.addEventListener('click', () => {
        box.classList.add('hidden');
        openItemDetail(el.dataset.part);
      });
    });
    box.querySelectorAll('.po-fallback-row').forEach((el) => {
      el.addEventListener('click', () => {
        box.classList.add('hidden');
        openCreateModal(el.dataset.poPart);
      });
    });
  }
  box.classList.remove('hidden');
}

// ===== Navigation & Events =====
function switchTab(tabId) {
  if (state.scanning && tabId !== 'tab-scan') stopScanner();
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === tabId));
  document.querySelectorAll('.nav-item').forEach((n) => n.classList.toggle('active', n.dataset.tab === tabId));
}

function initApp() {
  // Service Worker 註冊
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // 載入設定與快取
  $('inputApiUrl').value = state.apiUrl;
  $('inputApiKey').value = state.apiKey;
  $('inputOperator').value = state.operator;
  $('toggleAdminMode').checked = state.adminMode;

  function applyAdminVisibility() {
    $('chipHasPo').classList.toggle('hidden', !state.adminMode);
    $('adminSheetCard').classList.toggle('hidden', !state.adminMode);
    $('dPoSection').classList.toggle('hidden', !state.adminMode);
    renderInventoryList();
    renderRecentScanned();
  }
  applyAdminVisibility();

  $('toggleAdminMode').addEventListener('change', () => {
    state.adminMode = $('toggleAdminMode').checked;
    localStorage.setItem(STORAGE_KEYS.ADMIN_MODE, state.adminMode ? '1' : '0');
    applyAdminVisibility();
    showToast(state.adminMode ? '已開啟管理者模式（顯示請購單 PDF）' : '已切換為一般員工模式', 'success');
  });

  try {
    const cached = JSON.parse(localStorage.getItem(STORAGE_KEYS.CACHE_DATA) || 'null');
    if (cached && cached.items) {
      hydrateData(cached);
    }
  } catch (_) {}

  // 底部導覽
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // KPI 卡片快捷跳轉
  document.querySelectorAll('.kpi-card').forEach((card) => {
    card.addEventListener('click', () => {
      state.activeFilter = card.dataset.filter;
      document.querySelectorAll('#filterChips .chip').forEach((c) => {
        c.classList.toggle('active', c.dataset.filter === state.activeFilter);
      });
      renderInventoryList();
      switchTab('tab-list');
    });
  });

  // 篩選 chips
  document.querySelectorAll('#filterChips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      state.activeFilter = chip.dataset.filter;
      document.querySelectorAll('#filterChips .chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      renderInventoryList();
    });
  });

  $('listSearchInput').addEventListener('input', renderInventoryList);
  $('quickSearchInput').addEventListener('input', handleQuickSearchInput);
  $('quickSearchInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handleLookupPart($('quickSearchInput').value);
  });
  $('btnQuickLookup').addEventListener('click', () => handleLookupPart($('quickSearchInput').value));

  // 掃碼控制
  $('btnStartScan').addEventListener('click', startScanner);
  $('btnStopScan').addEventListener('click', stopScanner);
  $('btnToggleTorch').addEventListener('click', toggleTorch);

  // 同步與重新整理
  $('btnRefresh').addEventListener('click', () => syncAll(false));
  $('btnReloadLogs').addEventListener('click', () => syncAll(false));

  // 詳情操作
  document.querySelectorAll('#opModeTabs .mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => setOpMode(btn.dataset.mode));
  });
  $('btnQtyMinus').addEventListener('click', () => {
    const v = Math.max(0, Number($('opQtyInput').value || 0) - 1);
    $('opQtyInput').value = v;
    updateOpPreview();
  });
  $('btnQtyPlus').addEventListener('click', () => {
    const v = Number($('opQtyInput').value || 0) + 1;
    $('opQtyInput').value = v;
    updateOpPreview();
  });
  $('opQtyInput').addEventListener('input', updateOpPreview);
  $('btnSubmitOp').addEventListener('click', submitTransaction);
  $('btnSaveMeta').addEventListener('click', saveItemMeta);
  $('btnToggleDrawing').addEventListener('click', () => $('dDrawingList').classList.toggle('hidden'));
  $('btnTogglePo').addEventListener('click', () => $('dPoList').classList.toggle('hidden'));

  // 快速建檔
  $('btnOpenQuickAdd').addEventListener('click', () => openCreateModal(''));
  $('btnSubmitCreate').addEventListener('click', submitCreate);

  // 關閉彈窗
  document.querySelectorAll('[data-close]').forEach((el) => {
    el.addEventListener('click', () => $(el.dataset.close).classList.add('hidden'));
  });

  // 設定頁
  $('btnSaveSettings').addEventListener('click', async () => {
    state.apiUrl = $('inputApiUrl').value.trim() || DEFAULT_API_URL;
    state.apiKey = $('inputApiKey').value.trim();
    state.operator = $('inputOperator').value.trim();
    state.adminMode = $('toggleAdminMode').checked;
    localStorage.setItem(STORAGE_KEYS.API_URL, state.apiUrl);
    localStorage.setItem(STORAGE_KEYS.API_KEY, state.apiKey);
    localStorage.setItem(STORAGE_KEYS.OPERATOR, state.operator);
    localStorage.setItem(STORAGE_KEYS.ADMIN_MODE, state.adminMode ? '1' : '0');
    applyAdminVisibility();
    await syncAll(false);
  });

  $('btnTestPing').addEventListener('click', async () => {
    state.apiUrl = $('inputApiUrl').value.trim();
    state.apiKey = $('inputApiKey').value.trim();
    try {
      const res = await apiGet({ action: 'ping' });
      showToast(`連線成功！試算表：${res.spreadsheetName}（${res.itemCount} 筆）`, 'success');
    } catch (err) {
      showToast('連線失敗：' + err.message, 'error');
    }
  });

  // 若已設定 API URL，自動背景同步
  if (state.apiUrl) {
    syncAll(true);
  }
}

document.addEventListener('DOMContentLoaded', initApp);
