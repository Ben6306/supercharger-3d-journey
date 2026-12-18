/* 모델 S 차계부 — 화면 / 저장 / Tessie 동기화 */
(function () {
  'use strict';
  const C = window.CarCore;
  const LS_KEY = 'chagyebu.v1';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const won = (n) => (n == null || !isFinite(n) ? '-' : Math.round(n).toLocaleString('ko-KR'));
  const f1 = (n) => (n == null || !isFinite(n) ? '-' : n.toFixed(1));
  const f2 = (n) => (n == null || !isFinite(n) ? '-' : n.toFixed(2));
  const today = () => C.kstDate(Date.now());
  const EXP_CATS = ['보험', '세금', '정비', '타이어', '세차', '기타'];
  const DEFAULT_MONTHS = { 보험: 12, 세금: 12 };
  const TYPE_COLOR = { home: 'var(--s1)', super: 'var(--s2)', fast: 'var(--s3)', slow: 'var(--s4)' };

  // ---------- 상태 ----------
  function defaultState() {
    return {
      version: 1, charges: [], overrides: {}, expenses: [],
      maintenance: C.DEFAULT_MAINTENANCE.map((m) => ({ ...m, lastOdo: null, lastDate: null })),
      settings: {
        token: '', vin: '', proxy: '', autoSync: true, homeNames: ['집'],
        fallbackPrice: { home: 300, super: 400, fast: 350, slow: 350 },
        rollingKm: 300, capacity: 90, taxPrepayRate: 5,
        ice: { kmPerL: 15, wonPerL: 1650 },
      },
      lastSync: null, lastSyncResult: '',
    };
  }
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(LS_KEY));
      if (!s) return defaultState();
      const d = defaultState();
      return { ...d, ...s, settings: { ...d.settings, ...s.settings, ice: { ...d.settings.ice, ...(s.settings || {}).ice }, fallbackPrice: { ...d.settings.fallbackPrice, ...(s.settings || {}).fallbackPrice } } };
    } catch (e) { return defaultState(); }
  }
  let state = load();
  function save() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(state)); }
    catch (e) { toast('저장 공간이 부족합니다. 영수증 사진을 줄이거나 백업 후 정리해 주세요.'); }
  }
  function toast(msg) { const t = $('toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(toast._t); toast._t = setTimeout(() => (t.style.display = 'none'), 2600); }

  // ---------- 영수증 사진 (IndexedDB) ----------
  const idb = new Promise((res) => {
    if (!('indexedDB' in window)) return res(null);
    const r = indexedDB.open('chagyebu', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('receipts');
    r.onsuccess = () => res(r.result); r.onerror = () => res(null);
  });
  async function receiptPut(id, dataUrl) { const db = await idb; if (!db) return; return new Promise((r) => { const tx = db.transaction('receipts', 'readwrite'); tx.objectStore('receipts').put(dataUrl, id); tx.oncomplete = r; tx.onerror = r; }); }
  async function receiptGet(id) { const db = await idb; if (!db) return null; return new Promise((r) => { const q = db.transaction('receipts').objectStore('receipts').get(id); q.onsuccess = () => r(q.result || null); q.onerror = () => r(null); }); }
  async function receiptDel(id) { const db = await idb; if (!db) return; db.transaction('receipts', 'readwrite').objectStore('receipts').delete(id); }
  function shrinkImage(file, max = 1200) {
    return new Promise((res, rej) => {
      const img = new Image(); const url = URL.createObjectURL(file);
      img.onload = () => {
        const k = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
        res(c.toDataURL('image/jpeg', 0.75));
      };
      img.onerror = rej; img.src = url;
    });
  }

  // ---------- Tessie 동기화 ----------
  let syncing = false;
  async function sync(reason) {
    const s = state.settings;
    if (!s.token || !s.vin) { if (reason === 'manual') { toast('설정에서 Tessie 토큰과 VIN 을 먼저 입력해 주세요.'); showTab('set'); } return; }
    if (syncing) return; syncing = true; renderSync('동기화 중…');
    try {
      const base = (s.proxy || 'https://api.tessie.com').replace(/\/+$/, '');
      const last = state.charges.length ? state.charges[state.charges.length - 1].start : 0;
      // 마지막 기록 3일 전부터 다시 받아 늦게 확정된 기록(비용 등)도 갱신. 중복은 고유 키로 걸러짐
      const from = last ? Math.floor((last - 3 * 86400000) / 1000) : 0;
      const q = new URLSearchParams({ distance_format: 'km', format: 'json', timezone: 'Asia/Seoul' });
      if (from) q.set('from', String(from));
      const resp = await fetch(`${base}/${encodeURIComponent(s.vin)}/charges?${q}`, { headers: { Authorization: `Bearer ${s.token}` } });
      if (resp.status === 401 || resp.status === 403) throw new Error('토큰이 올바르지 않습니다 (인증 실패)');
      if (!resp.ok) throw new Error(`Tessie 응답 오류 ${resp.status}`);
      const body = await resp.json();
      const list = (body.results || body || []).map(C.fromTessieApi).filter((r) => Number.isFinite(r.start));
      const m = C.mergeCharges(state.charges, list);
      state.charges = m.list; state.lastSync = Date.now();
      state.lastSyncResult = m.added ? `새 기록 ${m.added}건` : '새 기록 없음';
      save(); render();
      if (reason === 'manual' || m.added) toast(`동기화 완료 · ${state.lastSyncResult}${m.updated ? ` · 갱신 ${m.updated}건` : ''}`);
    } catch (e) {
      const msg = e instanceof TypeError ? '네트워크 또는 CORS 차단으로 Tessie 에 연결하지 못했습니다. 설정의 프록시 주소를 확인해 주세요.' : e.message;
      state.lastSyncResult = '실패'; save();
      if (reason === 'manual' || reason === 'test') toast(msg);
      console.warn('sync failed', e);
    } finally { syncing = false; renderSync(); }
  }
  function renderSync(text) {
    const el = $('syncStatus');
    if (text) { el.textContent = text; return; }
    if (!state.lastSync) { el.textContent = state.settings.token ? '' : 'Tessie 미연결'; return; }
    const min = Math.round((Date.now() - state.lastSync) / 60000);
    el.textContent = `${min < 1 ? '방금' : min < 60 ? `${min}분 전` : `${Math.round(min / 60)}시간 전`} · ${state.lastSyncResult}`;
  }
  function maybeAutoSync(reason) {
    if (!state.settings.autoSync) return;
    if (state.lastSync && Date.now() - state.lastSync < 2 * 60000) return;
    sync(reason);
  }

  // ---------- SVG 차트 ----------
  function svgEl(w, h, inner) { return `<svg viewBox="0 0 ${w} ${h}" role="img">${inner}</svg>`; }
  function niceMax(v) { if (!(v > 0)) return 1; const p = Math.pow(10, Math.floor(Math.log10(v))); for (const m of [1, 2, 5, 10]) if (m * p >= v) return m * p; return 10 * p; }
  function attachTips(box, tips) {
    const tip = document.createElement('div'); tip.className = 'tip'; box.appendChild(tip);
    box.querySelectorAll('[data-i]').forEach((el) => {
      const show = (ev) => {
        const r = box.getBoundingClientRect(); const p = ev.touches ? ev.touches[0] : ev;
        tip.innerHTML = tips[+el.dataset.i]; tip.style.display = 'block';
        tip.style.left = `${Math.min(Math.max(p.clientX - r.left, 60), r.width - 60)}px`; tip.style.top = `${p.clientY - r.top}px`;
      };
      el.addEventListener('pointerenter', show); el.addEventListener('pointermove', show);
      el.addEventListener('pointerleave', () => (tip.style.display = 'none'));
    });
  }
  // 막대 (stack 지원). series: [{key, color}], data: [{label, values:{key:n}, tip}]
  function barChart(box, data, series, opts = {}) {
    const W = 520, H = 200, L = 44, B = 24, T = 14, R = 6;
    if (!data.length) { box.innerHTML = '<div class="sub">데이터가 아직 없습니다.</div>'; return; }
    const tot = data.map((d) => series.reduce((s, x) => s + (d.values[x.key] || 0), 0));
    const max = niceMax(Math.max(...tot)); const iw = W - L - R, ih = H - T - B;
    const slot = iw / data.length, bw = Math.min(36, slot * 0.6);
    let g = '';
    for (let i = 0; i <= 5; i++) { const y = T + ih - (ih * i) / 5; g += `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" stroke="#2a2e38" stroke-width="1"/><text x="${L - 6}" y="${y + 4}" fill="#8b91a0" font-size="10" text-anchor="end">${opts.fmt ? opts.fmt((max * i) / 5) : won((max * i) / 5)}</text>`; }
    data.forEach((d, i) => {
      const x = L + slot * i + (slot - bw) / 2; let y0 = T + ih;
      series.forEach((s, si) => {
        const v = d.values[s.key] || 0; if (!v) return;
        const h = (v / max) * ih; const top = si === series.length - 1 || !series.slice(si + 1).some((n) => d.values[n.key]);
        g += `<rect x="${x}" y="${y0 - h + (si ? 0 : 0)}" width="${bw}" height="${Math.max(0, h - (si ? 2 : 0))}" rx="${top ? 4 : 0}" fill="${s.color}"/>`;
        y0 -= h;
      });
      g += `<text x="${x + bw / 2}" y="${H - 6}" fill="#8b91a0" font-size="10" text-anchor="middle">${esc(d.label)}</text>`;
      g += `<rect data-i="${i}" x="${L + slot * i}" y="${T}" width="${slot}" height="${ih}" fill="transparent"/>`;
    });
    box.innerHTML = svgEl(W, H, g); attachTips(box, data.map((d) => d.tip));
  }
  // 선 그래프. pts: [{x, y, label, tip}]
  function lineChart(box, pts, opts = {}) {
    const W = 520, H = 200, L = 40, B = 24, T = 14, R = 10;
    if (pts.length < 2) { box.innerHTML = `<div class="sub">${opts.empty || '점이 2개 이상 모이면 그래프가 그려집니다.'}</div>`; return; }
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
    let lo = Math.min(...ys), hi = Math.max(...ys); const pad = Math.max((hi - lo) * 0.2, opts.minSpan || 0.2); lo -= pad; hi += pad;
    const x0 = Math.min(...xs), x1 = Math.max(...xs); const iw = W - L - R, ih = H - T - B;
    const X = (v) => L + (x1 === x0 ? iw / 2 : ((v - x0) / (x1 - x0)) * iw), Y = (v) => T + ih - ((v - lo) / (hi - lo)) * ih;
    let g = '';
    for (let i = 0; i <= 3; i++) { const v = lo + ((hi - lo) * i) / 3, y = Y(v); g += `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" stroke="#2a2e38"/><text x="${L - 6}" y="${y + 4}" fill="#8b91a0" font-size="10" text-anchor="end">${(opts.yfmt || f1)(v)}</text>`; }
    g += `<polyline fill="none" stroke="${opts.color || 'var(--s1)'}" stroke-width="2" stroke-linejoin="round" points="${pts.map((p) => `${X(p.x)},${Y(p.y)}`).join(' ')}"/>`;
    const every = Math.max(1, Math.ceil(pts.length / 6));
    pts.forEach((p, i) => {
      if (pts.length <= 16) g += `<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="4" fill="${opts.color || 'var(--s1)'}" stroke="#181b22" stroke-width="2"/>`;
      if (i % every === 0 || i === pts.length - 1) g += `<text x="${X(p.x)}" y="${H - 6}" fill="#8b91a0" font-size="10" text-anchor="middle">${esc(p.label)}</text>`;
      const hw = iw / pts.length / 2 + 2;
      g += `<rect data-i="${i}" x="${X(p.x) - hw}" y="${T}" width="${hw * 2}" height="${ih}" fill="transparent"/>`;
    });
    const lastP = pts[pts.length - 1];
    g += `<text x="${X(lastP.x) - 4}" y="${Y(lastP.y) - 8}" fill="#e8eaef" font-size="11" text-anchor="end">${(opts.yfmt || f1)(lastP.y)}</text>`;
    box.innerHTML = svgEl(W, H, g); attachTips(box, pts.map((p) => p.tip));
  }

  // ---------- 렌더 ----------
  let S = null; // summary
  let costMode = 'cash', effMode = 'week', chargeFilter = 'all', expFilter = 'all';

  function render() {
    S = C.summarize(state, Date.now());
    renderDash(); renderCharges(); renderExpenses(); renderMaint(); renderSync();
  }

  function alerts() {
    const m = C.maintenanceStatus(state.maintenance, S.currentOdo, Date.now()).filter((x) => x.state === 'overdue' || x.state === 'soon')
      .map((x) => ({ level: x.state, title: `${x.name} ${x.state === 'overdue' ? '— 시기 지남' : '— 곧 필요'}`, text: maintText(x) }));
    return [...m, ...C.scheduleAlerts(state.expenses, Date.now(), state.settings)];
  }
  const alertHtml = (a) => `<div class="alert ${a.level}"><b>${esc(a.title)}</b>${esc(a.text)}</div>`;

  function renderDash() {
    const top = alerts().filter((a) => a.level !== 'info');
    if (S.needsReview) top.unshift({ level: 'soon', title: `비용 확인이 필요한 충전 ${S.needsReview}건`, text: `Tessie 에 비용이 0 이거나 비어 있어 단가로 추정한 값(${won(S.estimateCost)}원)이 포함돼 있습니다. 충전 탭의 "확인 필요"에서 실제 금액을 넣거나 "무료"로 표시해 주세요.` });
    $('alertsTop').innerHTML = top.slice(0, 3).map(alertHtml).join('');

    const fixed = costMode === 'cash' ? S.expenseCash : S.expenseAmort;
    const total = S.chargeCost + fixed;
    $('heroTotal').innerHTML = `${won(total)}<small> 원</small>`;
    $('heroSub').textContent = costMode === 'cash'
      ? `충전비 ${won(S.chargeCost)}원 · 지출 ${won(S.expenseCash)}원 (실제로 낸 돈)`
      : `충전비 ${won(S.chargeCost)}원 · 지출 ${won(S.expenseAmort)}원 (보험·세금을 개월 수로 나눠 이번 달까지 몫만)`;
    const pc = total > 0 ? (S.chargeCost / total) * 100 : 0;
    $('heroBar').innerHTML = total > 0 ? `<span style="width:${pc}%;background:var(--s1)"></span><span style="flex:1;background:var(--s7)"></span>` : '';
    $('heroLegend').innerHTML = `<span><i class="dot" style="background:var(--s1)"></i>충전비 ${f1(pc)}%</span><span><i class="dot" style="background:var(--s7)"></i>지출 ${f1(100 - pc)}%</span>`;
    const wpk = costMode === 'cash' ? S.wonPerKmCash : S.wonPerKmAmort;
    $('kpis').innerHTML = [
      ['누적 주행', `${won(S.distance)}<small> km</small>`, '첫 기록 대비'],
      ['전비 (배터리)', `${f2(S.effBattery)}<small> km/kWh</small>`, `벽 기준 ${f2(S.effWall)} (충전 손실 ${f1((S.loss - 1) * 100)}%)`],
      ['충전비 원/km', `${won(S.wonPerKmCharge)}<small> 원</small>`, '충전비 ÷ 주행거리'],
      ['전체 원/km', `${won(wpk)}<small> 원</small>`, costMode === 'cash' ? '낸 돈 기준' : '월 배분 기준'],
    ].map(([l, v, n]) => `<div class="kpi"><div class="l">${l}</div><div class="v">${v}</div><div class="n">${n}</div></div>`).join('');
    $('kpiNote').textContent = S.estimateCost ? `충전비에 추정 금액 ${won(S.estimateCost)}원이 포함돼 있습니다 (확인 필요).` : '모든 충전 비용이 확인됐습니다.';

    // 전비
    const box = $('effChart');
    if (effMode === 'roll') {
      lineChart(box, S.rolling.map((p) => ({ x: p.odo, y: p.eff, label: `${Math.round(p.odo / 100) / 10}k`, tip: `Odometer ${won(p.odo)} km<br>직전 ${won(p.dist)} km 전비 <b>${f2(p.eff)}</b> km/kWh` })), { empty: `주행이 ${state.settings.rollingKm} km 의 절반 이상 쌓이면 그려집니다.` });
    } else {
      const b = effMode === 'week' ? S.weekly : S.monthlyEff;
      lineChart(box, b.map((v, i) => ({ x: i, y: v.eff, label: effMode === 'week' ? v.key.slice(5).replace('-', '.') + '~' : v.key, tip: `${esc(v.key)}${effMode === 'week' ? ' 주' : ''}<br>주행 ${won(v.dist)} km · 소비 ${f1(v.kwh)} kWh<br>전비 <b>${f2(v.eff)}</b> km/kWh` })),
        { empty: effMode === 'week' ? '주가 2개 이상 쌓이면 추이가 보입니다.' : '달이 2개 이상 쌓이면 추이가 보입니다. (지금: ' + (b[0] ? `${b[0].key} ${f2(b[0].eff)} km/kWh` : '없음') + ')' });
    }

    // 월별 비용
    const months = S.monthly.slice(-12);
    barChart($('monthChart'), months.map((m) => ({ label: m.month.slice(2).replace('-', '.'), values: { c: m.charge, f: m.fixed }, tip: `${m.month}<br>충전비 ${won(m.charge)}원<br>지출 배분 ${won(m.fixed)}원<br><b>합계 ${won(m.charge + m.fixed)}원</b>` })),
      [{ key: 'c', color: 'var(--s1)' }, { key: 'f', color: 'var(--s7)' }], { fmt: (v) => (v >= 10000 ? `${Math.round(v / 10000)}만` : won(v)) });
    $('monthTable').innerHTML = months.length ? `<table><tr><th>월</th><th>충전비</th><th>지출(배분)</th><th>합계</th></tr>${months.slice().reverse().map((m) => `<tr><td>${m.month}</td><td>${won(m.charge)}</td><td>${won(m.fixed)}</td><td>${won(m.charge + m.fixed)}</td></tr>`).join('')}</table>` : '';

    // 유형별
    const order = ['home', 'super', 'fast', 'slow']; const types = order.map((k) => S.byType.find((t) => t.type === k)).filter(Boolean);
    const kwhAll = types.reduce((s, t) => s + t.kwh, 0);
    $('typeBar').innerHTML = types.map((t) => `<span style="width:${(t.kwh / kwhAll) * 100}%;background:${TYPE_COLOR[t.type]}"></span>`).join('');
    $('typeTable').innerHTML = `<table><tr><th>유형</th><th>횟수</th><th>kWh (비율)</th><th>비용</th><th>원/kWh</th></tr>${types.map((t) => `<tr><td><i class="dot" style="background:${TYPE_COLOR[t.type]}"></i>${t.label}</td><td>${t.count}</td><td>${f1(t.kwh)} (${f1((t.kwh / kwhAll) * 100)}%)</td><td>${won(t.cost)}</td><td>${won(t.perKwh)}</td></tr>`).join('')}</table>`;
    const h = S.byType.find((t) => t.type === 'home'), sc = S.byType.find((t) => t.type === 'super');
    $('typeNote').textContent = h && sc && h.perKwh && sc.perKwh ? `슈퍼차저가 집보다 kWh 당 ${won(sc.perKwh - h.perKwh)}원 (${f1((sc.perKwh / h.perKwh - 1) * 100)}%) 비쌉니다. 사용량은 충전기에서 쓴 전기(손실 포함) 기준이고, 추정 금액도 포함됩니다.` : '사용량은 충전기에서 쓴 전기(손실 포함) 기준입니다.';

    // 배터리 건강도
    const caps = S.capacity;
    lineChart($('capChart'), caps.map((c) => ({ x: c.odo, y: c.cap, label: `${Math.round(c.odo / 100) / 10}k`, tip: `${C.kstDate(c.at)} · ${won(c.odo)} km<br>용량 <b>${f2(c.cap)}</b> kWh` })), { yfmt: f1, minSpan: 0.5, color: 'var(--s3)', empty: '용량(Capacity) 값이 있는 기록이 2개 이상 필요합니다.' });
    if (caps.length >= 2) {
      const a = caps[0], z = caps[caps.length - 1]; const d = z.cap - a.cap;
      $('capNote').textContent = `${won(a.odo)} km 에서 ${f2(a.cap)} kWh → ${won(z.odo)} km 에서 ${f2(z.cap)} kWh (${d >= 0 ? '+' : ''}${f2(d)} kWh, ${f2((d / a.cap) * 100)}%). 이 값은 BMS 추정치라 온도·충전 습관에 따라 출렁입니다. 수천 km 단위 추세로 보세요. Tessie API 충전 기록에 용량이 없으면 CSV 로 가끔 보충해 주세요.`;
    } else $('capNote').textContent = '';

    // 내연차 비교
    const ice = state.settings.ice; const iceCost = (S.distance / ice.kmPerL) * ice.wonPerL; const saved = iceCost - S.chargeCost;
    $('iceBox').innerHTML = `<div class="sub">연비 ${ice.kmPerL} km/L · 휘발유 ${won(ice.wonPerL)}원/L 기준</div>
      <table style="margin-top:8px"><tr><td>내연차 예상 주유비</td><td>${won(iceCost)}원</td></tr><tr><td>실제 충전비</td><td>${won(S.chargeCost)}원</td></tr><tr><td><b>절감</b></td><td><b>${won(saved)}원 (${f1(iceCost ? (saved / iceCost) * 100 : 0)}%)</b></td></tr></table>`;
  }

  // ---------- 충전 탭 ----------
  const STATUS_TXT = { manual: '직접 입력', free: '무료', tessie: '', estimate: '추정·확인 필요' };
  function renderCharges() {
    const rows = S.rows.slice().reverse();
    const cnt = (f) => rows.filter(f).length;
    const filters = [
      ['all', '전체', () => true], ['home', '집', (x) => x.type === 'home'], ['super', '슈퍼차저', (x) => x.type === 'super'],
      ['fast', '급속', (x) => x.type === 'fast'], ['slow', '완속(외부)', (x) => x.type === 'slow'],
      ['estimate', '확인 필요', (x) => x.status === 'estimate'], ['free', '무료', (x) => x.status === 'free'],
    ].filter(([k, , f]) => k === 'all' || k === 'estimate' || cnt(f));
    $('chargeFilter').innerHTML = filters.map(([k, l, f]) => `<button class="chip ${chargeFilter === k ? 'on' : ''}" data-k="${k}">${l} ${cnt(f)}</button>`).join('');
    const f = (filters.find(([k]) => k === chargeFilter) || filters[0])[2];
    $('chargeTitle').textContent = `충전 기록 ${rows.length}`;
    const list = rows.filter(f);
    $('chargeList').innerHTML = list.length ? list.map((x) => {
      const r = x.r; const st = STATUS_TXT[x.status];
      const p = C.kstMinuteKey(r.start).slice(5).replace('-', '.');
      return `<div class="item" data-key="${esc(r.key)}"><div class="main"><div class="t">${esc(r.savedLocation || r.location || '위치 없음')}<span class="tag">${C.TYPE_LABEL[x.type]}</span></div>
        <div class="m">${p} · ${r.startSoc ?? '-'}→${r.endSoc ?? '-'}% · ${won(r.odo)} km${r.savedLocation && r.location ? ` · ${esc(r.location)}` : ''}</div></div>
        <div class="r"><div class="c">${won(x.cost)}원</div><div class="m">${f1(r.used)} kWh${st ? ` <span class="tag ${x.status}">${st}</span>` : ''}</div></div></div>`;
    }).join('') : `<div class="sub" style="padding:16px 0">${state.charges.length ? '해당하는 기록이 없습니다.' : '아직 충전 기록이 없습니다. Tessie 에서 내보낸 CSV 를 가져오거나 설정에서 Tessie 를 연결하세요.'}</div>`;
  }
  function editCharge(key) {
    const x = S.rows.find((v) => v.r.key === key); if (!x) return;
    const r = x.r; const o = state.overrides[key] || {};
    openDialog(`<h2>${esc(r.savedLocation || r.location)}</h2>
      <div class="sub">${C.kstMinuteKey(r.start)} · ${C.TYPE_LABEL[x.type]} · 사용 ${f1(r.used)} kWh (배터리 ${f1(r.added)} kWh)</div>
      <div class="sub" style="margin-top:6px">Tessie 비용: ${r.cost > 0 ? `${won(r.cost)}원` : '없음(0)'} · 지금 적용: ${won(x.cost)}원 ${STATUS_TXT[x.status] ? `(${STATUS_TXT[x.status]})` : ''}</div>
      <label class="f">실제 결제 금액 (원) — 저장하면 잠겨서 동기화가 덮어쓰지 않습니다</label>
      <input name="cost" inputmode="numeric" value="${o.status === 'manual' ? o.cost : ''}" placeholder="${won(x.cost)}">
      <label class="f">메모</label><input name="note" value="${esc(o.note || '')}">
      <div class="row" style="margin-top:14px">
        <button class="primary" value="manual">금액 저장</button><button value="free">무료로 표시</button><button value="auto">자동(Tessie/추정)으로</button><button value="cancel">닫기</button>
      </div>`, (v, fd) => {
      if (v === 'cancel' || !v) return;
      const note = fd.get('note') || '';
      if (v === 'manual') { const c = Number(String(fd.get('cost')).replace(/[^\d.]/g, '')); if (!(c >= 0) || fd.get('cost') === '') { toast('금액을 입력해 주세요.'); return false; } state.overrides[key] = { status: 'manual', cost: c, note }; }
      else if (v === 'free') state.overrides[key] = { status: 'free', cost: 0, note };
      else if (v === 'auto') { if (note) state.overrides[key] = { note }; else delete state.overrides[key]; }
      save(); render();
    });
  }

  // ---------- 지출 탭 ----------
  function renderExpenses() {
    const all = state.expenses.slice().sort((a, b) => b.date.localeCompare(a.date));
    const cats = EXP_CATS.filter((c) => all.some((e) => e.category === c));
    $('expFilter').innerHTML = ['all', ...cats].map((c) => `<button class="chip ${expFilter === c ? 'on' : ''}" data-k="${c}">${c === 'all' ? '전체' : c} ${c === 'all' ? all.length : all.filter((e) => e.category === c).length}</button>`).join('');
    const list = all.filter((e) => expFilter === 'all' || e.category === expFilter);
    $('expList').innerHTML = list.length ? list.map((e) => `<div class="item" data-id="${esc(e.id)}">
      ${e.receipt ? `<img class="thumb" data-receipt="${esc(e.id)}" alt="영수증">` : ''}
      <div class="main"><div class="t">${esc(e.title || e.category)}<span class="tag">${esc(e.category)}</span></div>
      <div class="m">${esc(e.date)}${e.odo ? ` · ${won(e.odo)} km` : ''}${e.months > 1 ? ` · ${e.months}개월 배분 (월 ${won(e.amount / e.months)}원)` : ''}${e.memo ? ` · ${esc(e.memo)}` : ''}</div></div>
      <div class="r"><div class="c">${won(e.amount)}원</div></div></div>`).join('') : '<div class="sub" style="padding:16px 0">아직 지출이 없습니다. 보험·세금·정비·타이어 비용을 추가해 보세요.</div>';
    $('expList').querySelectorAll('img[data-receipt]').forEach(async (img) => { const d = await receiptGet(img.dataset.receipt); if (d) img.src = d; });
  }
  function editExpense(id) {
    const e = state.expenses.find((x) => x.id === id) || { id: null, date: today(), category: '정비', title: '', amount: '', months: 1, odo: S.currentOdo ? Math.round(S.currentOdo) : '', memo: '', maint: '' };
    openDialog(`<h2>${e.id ? '지출 수정' : '지출 추가'}</h2>
      <label class="f">날짜</label><input name="date" type="date" value="${esc(e.date)}">
      <label class="f">분류</label><select name="category">${EXP_CATS.map((c) => `<option ${c === e.category ? 'selected' : ''}>${c}</option>`).join('')}</select>
      <label class="f">내용</label><input name="title" value="${esc(e.title)}" placeholder="예: 자동차보험 갱신, 타이어 위치 교환">
      <label class="f">금액 (원)</label><input name="amount" inputmode="numeric" value="${esc(e.amount)}">
      <label class="f">몇 개월에 나눠 볼까요? (보험·세금은 12, 일회성은 1)</label><input name="months" inputmode="numeric" value="${esc(e.months || 1)}">
      <label class="f">Odometer (km, 선택)</label><input name="odo" inputmode="numeric" value="${esc(e.odo ?? '')}">
      <label class="f">정비 항목과 연결 (완료로 기록)</label><select name="maint"><option value="">없음</option>${state.maintenance.map((m) => `<option value="${esc(m.id)}" ${m.id === e.maint ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select>
      <label class="f">메모</label><input name="memo" value="${esc(e.memo || '')}">
      <label class="f">영수증 사진</label><input name="receipt" type="file" accept="image/*">
      ${e.receipt ? '<div class="sub" style="margin-top:4px">저장된 영수증이 있습니다. 새로 고르면 바뀝니다. <a href="#" id="viewReceipt">보기</a></div>' : ''}
      <div class="row" style="margin-top:14px"><button class="primary" value="save">저장</button>${e.id ? '<button class="danger" value="del">삭제</button>' : ''}<button value="cancel">닫기</button></div>`,
    async (v, fd) => {
      if (v === 'del') { state.expenses = state.expenses.filter((x) => x.id !== e.id); receiptDel(e.id); save(); render(); return; }
      if (v !== 'save') return;
      const amount = Number(String(fd.get('amount')).replace(/[^\d.]/g, ''));
      if (!(amount > 0)) { toast('금액을 입력해 주세요.'); return false; }
      const n = { ...e, id: e.id || `e${Date.now()}`, date: fd.get('date') || today(), category: fd.get('category'), title: fd.get('title').trim(), amount,
        months: Math.max(1, Math.round(Number(fd.get('months')) || 1)), odo: fd.get('odo') ? Number(fd.get('odo')) : null, memo: fd.get('memo').trim(), maint: fd.get('maint') };
      const file = fd.get('receipt');
      if (file && file.size) { try { await receiptPut(n.id, await shrinkImage(file)); n.receipt = true; } catch (err) { toast('사진을 읽지 못했습니다.'); } }
      if (n.maint) { const m = state.maintenance.find((x) => x.id === n.maint); if (m) { m.lastDate = n.date; if (n.odo) m.lastOdo = n.odo; } }
      state.expenses = state.expenses.filter((x) => x.id !== n.id).concat(n); save(); render();
    }, { onOpen: (form) => {
      const cat = form.querySelector('[name=category]'), mon = form.querySelector('[name=months]');
      cat.addEventListener('change', () => { if (!e.id) mon.value = DEFAULT_MONTHS[cat.value] || 1; });
      const vr = form.querySelector('#viewReceipt'); if (vr) vr.addEventListener('click', async (ev) => { ev.preventDefault(); const d = await receiptGet(e.id); if (d) { const w = window.open(); if (w) w.document.write(`<img src="${d}" style="max-width:100%">`); } });
    } });
  }
  // 대화상자 안에서 한 번 더 누르면 삭제 (alert/confirm 대신)
  let delArmed = 0;
  function confirmInline() { if (Date.now() - delArmed < 4000) { delArmed = 0; return true; } delArmed = Date.now(); toast('한 번 더 누르면 삭제됩니다.'); return false; }

  // ---------- 정비 탭 ----------
  function maintText(x) {
    const parts = [];
    if (x.intervalKm) parts.push(x.kmLeft != null ? (x.kmLeft > 0 ? `${won(x.kmLeft)} km 남음` : `${won(-x.kmLeft)} km 지남`) : `${won(x.intervalKm)} km 마다 · 마지막 km 미입력`);
    if (x.intervalMonths) parts.push(x.daysLeft != null ? (x.daysLeft > 0 ? `${x.dueDate} 까지 (D-${x.daysLeft})` : `${x.dueDate} 지남`) : `${x.intervalMonths}개월 마다 · 마지막 날짜 미입력`);
    return parts.join(' / ');
  }
  function renderMaint() {
    $('maintOdo').textContent = S.currentOdo ? `현재 ${won(S.currentOdo)} km` : '';
    const st = C.maintenanceStatus(state.maintenance, S.currentOdo, Date.now());
    const lbl = { overdue: '시기 지남', soon: '곧 필요', ok: '여유', unset: '마지막 작업 입력 필요' };
    $('maintList').innerHTML = st.map((x) => `<div class="item" data-mid="${esc(x.id)}"><div class="main"><div class="t">${esc(x.name)}<span class="tag ${x.state}">${lbl[x.state]}</span></div>
      <div class="m">${esc(maintText(x))}${x.lastDate || x.lastOdo ? ` · 마지막 ${esc(x.lastDate || '')}${x.lastOdo ? ` ${won(x.lastOdo)} km` : ''}` : ''}</div></div></div>`).join('');
    const sch = C.scheduleAlerts(state.expenses, Date.now(), state.settings);
    if (!state.expenses.some((e) => e.category === '보험')) sch.push({ level: 'info', title: '보험 갱신 알림', text: '지출 탭에서 보험료를 "보험" 분류로 넣으면 1년 뒤 갱신일 45일 전부터 알려드려요.' });
    $('schedList').innerHTML = sch.map(alertHtml).join('');
  }
  function editMaint(id) {
    const m = state.maintenance.find((x) => x.id === id); if (!m) return;
    openDialog(`<h2>${esc(m.name)}</h2>
      <label class="f">주기 (km, 비우면 사용 안 함)</label><input name="ikm" inputmode="numeric" value="${m.intervalKm ?? ''}">
      <label class="f">주기 (개월, 비우면 사용 안 함)</label><input name="imo" inputmode="numeric" value="${m.intervalMonths ?? ''}">
      <label class="f">마지막 작업 날짜</label><input name="ld" type="date" value="${esc(m.lastDate || '')}">
      <label class="f">마지막 작업 Odometer (km)</label><input name="lo" inputmode="numeric" value="${m.lastOdo ?? ''}">
      <div class="row" style="margin-top:14px"><button class="primary" value="done">오늘 완료로 기록</button><button value="save">저장</button><button value="cancel">닫기</button></div>`, (v, fd) => {
      if (v === 'cancel' || !v) return;
      const n = (k) => (fd.get(k) === '' ? null : Number(fd.get(k)));
      m.intervalKm = n('ikm'); m.intervalMonths = n('imo');
      if (v === 'done') { m.lastDate = today(); m.lastOdo = S.currentOdo ? Math.round(S.currentOdo) : n('lo'); }
      else { m.lastDate = fd.get('ld') || null; m.lastOdo = n('lo'); }
      save(); render();
    });
  }

  // ---------- 대화상자 ----------
  function openDialog(html, onClose, opts = {}) {
    const dlg = $('dlg'), form = $('dlgForm');
    form.innerHTML = html;
    if (opts.onOpen) opts.onOpen(form);
    form.onsubmit = async (ev) => {
      ev.preventDefault();
      const v = ev.submitter ? ev.submitter.value : '';
      const fd = new FormData(form);
      if (v === 'del' && !confirmInline()) return;
      const keepOpen = (await onClose(v, fd)) === false;
      if (!keepOpen) dlg.close();
    };
    dlg.showModal();
  }

  // ---------- 설정 ----------
  function fillSettings() {
    const s = state.settings;
    $('setToken').value = s.token; $('setVin').value = s.vin; $('setProxy').value = s.proxy; $('setAuto').checked = !!s.autoSync;
    $('setHome').value = (s.homeNames || []).join(', ');
    $('fbHome').value = s.fallbackPrice.home; $('fbSuper').value = s.fallbackPrice.super; $('fbFast').value = s.fallbackPrice.fast;
    $('setRoll').value = s.rollingKm; $('setTax').value = s.taxPrepayRate;
  }
  function readSettings() {
    const s = state.settings;
    s.token = $('setToken').value.trim(); s.vin = $('setVin').value.trim().toUpperCase(); s.proxy = $('setProxy').value.trim(); s.autoSync = $('setAuto').checked;
    s.homeNames = $('setHome').value.split(',').map((x) => x.trim()).filter(Boolean);
    const n = (id, d) => { const v = Number($(id).value); return v > 0 ? v : d; };
    s.fallbackPrice = { ...s.fallbackPrice, home: n('fbHome', 300), super: n('fbSuper', 400), fast: n('fbFast', 350) };
    s.rollingKm = n('setRoll', 300); s.taxPrepayRate = Number($('setTax').value) || 0;
    save(); render(); toast('저장했습니다.');
  }

  // ---------- 파일 ----------
  async function importCsv(file) {
    const text = await file.text();
    const rows = C.parseTessieCsv(text);
    if (!rows.length) { toast('Tessie 충전 CSV 형식이 아닙니다.'); return; }
    const m = C.mergeCharges(state.charges, rows); state.charges = m.list; save(); render();
    toast(`CSV ${rows.length}건 읽음 · 새 기록 ${m.added}건 · 갱신 ${m.updated}건`);
  }
  async function exportBackup() {
    const receipts = {};
    for (const e of state.expenses) if (e.receipt) receipts[e.id] = await receiptGet(e.id);
    const data = { ...state, settings: { ...state.settings, token: '' }, receipts, exportedAt: new Date().toISOString() };
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `chagyebu-backup-${today()}.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast('백업 파일을 만들었습니다 (토큰은 빼고 저장).');
  }
  async function importBackup(file) {
    try {
      const d = JSON.parse(await file.text());
      if (!Array.isArray(d.charges)) throw new Error();
      const token = state.settings.token;
      for (const [id, url] of Object.entries(d.receipts || {})) if (url) await receiptPut(id, url);
      delete d.receipts; state = { ...defaultState(), ...d, settings: { ...defaultState().settings, ...d.settings, token: d.settings.token || token } };
      save(); fillSettings(); render(); toast('백업을 불러왔습니다.');
    } catch (e) { toast('백업 파일을 읽지 못했습니다.'); }
  }

  // ---------- 탭 / 이벤트 ----------
  function showTab(t) {
    for (const id of ['dash', 'charges', 'exp', 'maint', 'set']) $(`tab-${id}`).classList.toggle('hidden', id !== t);
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
    if (t === 'set') fillSettings();
    window.scrollTo(0, 0);
  }
  function segBind(id, set) { $(id).addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; $(id).querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b)); set(b.dataset.v); renderDash(); }); }

  $('tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) showTab(b.dataset.t); });
  segBind('costMode', (v) => (costMode = v)); segBind('effMode', (v) => (effMode = v));
  $('chargeFilter').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { chargeFilter = b.dataset.k; renderCharges(); } });
  $('expFilter').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { expFilter = b.dataset.k; renderExpenses(); } });
  $('chargeList').addEventListener('click', (e) => { const it = e.target.closest('.item'); if (it) editCharge(it.dataset.key); });
  $('expList').addEventListener('click', (e) => { const it = e.target.closest('.item'); if (it) editExpense(it.dataset.id); });
  $('maintList').addEventListener('click', (e) => { const it = e.target.closest('.item'); if (it) editMaint(it.dataset.mid); });
  $('expAdd').addEventListener('click', () => editExpense(null));
  $('syncBtn').addEventListener('click', () => sync('manual'));
  $('setSave').addEventListener('click', readSettings); $('setSave2').addEventListener('click', readSettings);
  $('setTest').addEventListener('click', () => { readSettings(); sync('manual'); });
  $('iceEdit').addEventListener('click', () => {
    const ice = state.settings.ice;
    openDialog(`<h2>내연차 비교 기준</h2><label class="f">연비 (km/L)</label><input name="k" inputmode="decimal" value="${ice.kmPerL}"><label class="f">휘발유 가격 (원/L)</label><input name="w" inputmode="numeric" value="${ice.wonPerL}">
      <div class="row" style="margin-top:14px"><button class="primary" value="save">저장</button><button value="cancel">닫기</button></div>`, (v, fd) => {
      if (v !== 'save') return; ice.kmPerL = Number(fd.get('k')) || ice.kmPerL; ice.wonPerL = Number(fd.get('w')) || ice.wonPerL; save(); render();
    });
  });
  for (const id of ['csvBtn', 'csvBtn2']) $(id).addEventListener('click', () => $('fileCsv').click());
  $('fileCsv').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) importCsv(f); e.target.value = ''; });
  $('bkExport').addEventListener('click', exportBackup);
  $('bkImport').addEventListener('click', () => $('fileJson').click());
  $('fileJson').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) importBackup(f); e.target.value = ''; });
  $('resetAll').addEventListener('click', () => { if (!confirmInline()) return; localStorage.removeItem(LS_KEY); state = defaultState(); fillSettings(); render(); toast('초기화했습니다.'); });

  // 자동 동기화 시점: 앱 열 때 / 다시 볼 때 / 열려 있는 동안 15분마다 / ?sync=1 (단축어)
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') maybeAutoSync('visible'); });
  setInterval(() => { if (document.visibilityState === 'visible') maybeAutoSync('interval'); }, 15 * 60000);
  setInterval(() => renderSync(), 60000);

  render();
  if (new URLSearchParams(location.search).has('sync')) sync('manual');
  else maybeAutoSync('open');
  if (!state.charges.length) showTab('charges');
})();
