/* 모델 S 차계부 — 계산 로직 (브라우저/Node 공용, DOM 없음)
 * - Tessie CSV/API 충전 기록을 하나의 형식으로 정규화
 * - 중복 없는 병합(고유 키) + 사용자가 고친 값은 별도 overrides 에 보관해 동기화가 덮어쓰지 않음
 * - 전비는 "충전 사이 배터리 % 감소 × 용량" 기준 주간/월간/주행거리 이동평균
 * - 비용: Tessie 값 / 직접 입력(잠금) / 무료 / 추정(확인 필요) 구분
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CarCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const KST_OFFSET_MIN = 9 * 60;

  // ---------- 날짜 유틸 (항상 KST 기준) ----------
  function kstParts(ms) {
    const d = new Date(ms + KST_OFFSET_MIN * 60000);
    return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), dow: d.getUTCDay() };
  }
  const pad = (n) => String(n).padStart(2, '0');
  function kstMinuteKey(ms) {
    const p = kstParts(ms);
    return `${p.y}-${pad(p.m)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}`;
  }
  function kstDate(ms) { const p = kstParts(ms); return `${p.y}-${pad(p.m)}-${pad(p.d)}`; }
  function kstMonth(ms) { const p = kstParts(ms); return `${p.y}-${pad(p.m)}`; }
  // 주의 시작(월요일) 날짜
  function kstWeek(ms) {
    const p = kstParts(ms);
    const back = (p.dow + 6) % 7;
    return kstDate(ms - back * 86400000);
  }
  // "2026-12-03 16:23" (KST) -> epoch ms
  function parseKst(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(s || '').trim());
    if (!m) return NaN;
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - KST_OFFSET_MIN * 60000;
  }
  function addMonths(ym, n) {
    const [y, m] = ym.split('-').map(Number);
    const t = y * 12 + (m - 1) + n;
    return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}`;
  }
  function monthDiff(a, b) { // b - a (YYYY-MM)
    const [ay, am] = a.split('-').map(Number), [by, bm] = b.split('-').map(Number);
    return (by - ay) * 12 + (bm - am);
  }

  const num = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const bool = (v) => v === true || String(v).toLowerCase() === 'true';

  // ---------- 고유 키 ----------
  // Tessie id 가 있으면 그것, 없으면 (시작 분 KST + Odometer 정수 km). CSV 와 API 양쪽에서 같은 값이 나와야 함.
  function fallbackKey(startMs, odo) { return `t:${kstMinuteKey(startMs)}|${Math.round(odo || 0)}`; }

  // ---------- CSV 파싱 ----------
  function parseCsv(text) {
    const rows = []; let row = []; let f = ''; let q = false;
    text = String(text).replace(/^\uFEFF/, '');
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
        else f += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(f); f = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(f); f = ''; if (row.some((x) => x !== '')) rows.push(row); row = [];
      } else f += c;
    }
    row.push(f); if (row.some((x) => x !== '')) rows.push(row);
    return rows;
  }

  function parseTessieCsv(text) {
    const rows = parseCsv(text);
    if (!rows.length) return [];
    const h = rows[0].map((s) => s.trim());
    const col = (row, name) => { const i = h.indexOf(name); return i < 0 ? '' : row[i]; };
    const out = [];
    for (const r of rows.slice(1)) {
      const start = parseKst(col(r, 'Started At (KST)'));
      if (!Number.isFinite(start)) continue;
      const odo = num(col(r, 'Odometer (km)'));
      out.push(normalize({
        start, end: parseKst(col(r, 'Ended At (KST)')),
        location: col(r, 'Location'), savedLocation: col(r, 'Saved Location'),
        lat: num(col(r, 'Latitude')), lng: num(col(r, 'Longitude')),
        isSupercharger: bool(col(r, 'Supercharger')), isFast: bool(col(r, 'Fast Charger')),
        odo, added: num(col(r, 'Energy Added (kWh)')), used: num(col(r, 'Energy Used (kWh)')),
        rangeAdded: num(col(r, 'Rated Range Added (km)')),
        startSoc: num(col(r, 'Starting Battery (%)')), endSoc: num(col(r, 'Ending Battery (%)')),
        cost: num(col(r, 'Cost')), maxRange: num(col(r, 'Max Range (km)')),
        capacity: num(col(r, 'Capacity (kWh)')), source: 'csv',
      }));
    }
    return out;
  }

  // Tessie API /{vin}/charges 결과 1건 -> 공통 형식 (distance_format=km 로 호출)
  function fromTessieApi(c) {
    return normalize({
      tessieId: c.id != null ? String(c.id) : null,
      start: c.started_at * 1000, end: c.ended_at ? c.ended_at * 1000 : null,
      location: c.location || '', savedLocation: c.saved_location || c.saved_location_name || '',
      lat: num(c.latitude), lng: num(c.longitude),
      isSupercharger: !!c.is_supercharger, isFast: !!(c.is_fast_charger ?? c.is_supercharger),
      odo: num(c.odometer), added: num(c.energy_added), used: num(c.energy_used),
      rangeAdded: num(c.miles_added ?? c.rated_range_added),
      startSoc: num(c.starting_battery), endSoc: num(c.ending_battery),
      cost: num(c.cost), maxRange: num(c.max_range), capacity: num(c.capacity ?? c.battery_capacity),
      source: 'api',
    });
  }

  function normalize(r) {
    r.key = fallbackKey(r.start, r.odo);
    r.durationMin = r.end && r.start ? Math.round((r.end - r.start) / 60000) : null;
    return r;
  }

  // ---------- 병합 (중복 방지) ----------
  // existing: 저장된 기록 배열, incoming: 새로 받은 기록. overrides 는 건드리지 않음.
  function mergeCharges(existing, incoming) {
    const byKey = new Map(), byId = new Map();
    const list = existing.map((r) => ({ ...r }));
    list.forEach((r, i) => { byKey.set(r.key, i); if (r.tessieId) byId.set(r.tessieId, i); });
    let added = 0, updated = 0;
    for (const n of incoming) {
      let i = n.tessieId && byId.has(n.tessieId) ? byId.get(n.tessieId) : byKey.get(n.key);
      if (i === undefined) {
        list.push({ ...n }); i = list.length - 1; byKey.set(n.key, i); if (n.tessieId) byId.set(n.tessieId, i); added++;
      } else {
        const old = list[i];
        const merged = { ...old };
        // 새 값이 있는 필드만 갱신, key 는 처음 값 유지(overrides 연결 유지)
        for (const [k, v] of Object.entries(n)) {
          if (k === 'key') continue;
          if (v !== null && v !== undefined && v !== '') merged[k] = v;
        }
        // 용량(capacity) 은 API 에 없을 수 있으므로 기존 값 유지
        if (n.capacity == null && old.capacity != null) merged.capacity = old.capacity;
        if (JSON.stringify(merged) !== JSON.stringify(old)) { list[i] = merged; updated++; }
        if (n.tessieId) byId.set(n.tessieId, i);
      }
    }
    list.sort((a, b) => a.start - b.start);
    return { list, added, updated };
  }

  // ---------- 충전 유형 ----------
  function chargeType(r, homeNames) {
    if (r.isSupercharger) return 'super';
    if (r.isFast) return 'fast';
    const saved = (r.savedLocation || '').trim();
    if (saved && (homeNames || []).some((h) => h && saved.includes(h))) return 'home';
    return 'slow';
  }
  const TYPE_LABEL = { home: '집', super: '슈퍼차저', fast: '급속', slow: '완속(외부)' };

  // ---------- 비용 결정 ----------
  // status: 'manual'(직접 입력·잠금) | 'free'(무료) | 'tessie'(Tessie 값) | 'rate'(슈퍼차저 단가 × 사용량) | 'missing'(비용 미입력)
  // 슈퍼차저는 충전기에서 쓴 전기(Energy Used, 충전 손실 포함) × 단가. 그 밖의 충전은 사용자가 직접 입력.
  function resolveCost(r, overrides, settings, homeNames) {
    const o = overrides[r.key] || {};
    if (o.status === 'manual') return { cost: o.cost || 0, status: 'manual' };
    if (o.status === 'free') return { cost: 0, status: 'free' };
    if (r.cost > 0) return { cost: r.cost, status: 'tessie' };
    if (chargeType(r, homeNames) === 'super') {
      const price = (settings && settings.superPrice) || 339;
      return { cost: Math.round((r.used || r.added || 0) * price), status: 'rate' };
    }
    return { cost: 0, status: 'missing' };
  }

  // ---------- 전비 (Efficiency) ----------
  // 구간 i -> i+1 : 주행거리 = odo 차이, 소비 에너지 = (이번 충전 종료 % - 다음 충전 시작 %) × 용량
  // 구간은 "다음 충전 시작 시각" 날짜로 묶음(주행이 끝난 날)
  function segments(charges, fallbackCapacity) {
    const s = [...charges].sort((a, b) => a.start - b.start);
    const lossAvg = lossFactor(s);
    const out = [];
    let cap = fallbackCapacity || null;
    for (let i = 0; i + 1 < s.length; i++) {
      const a = s[i], b = s[i + 1];
      if (a.capacity) cap = a.capacity;
      const dist = (b.odo ?? 0) - (a.odo ?? 0);
      const drop = (a.endSoc ?? NaN) - (b.startSoc ?? NaN);
      if (!(dist > 0) || !(drop > 0) || !cap) continue;
      const kwh = (drop / 100) * cap;
      // 충전 손실: 이 구간에 쓴 전기를 넣어준 충전(a)의 사용량/충전량 비율. 이상값이면 전체 평균
      const l = a.used > 0 && a.added > 0 && a.used / a.added >= 1 && a.used / a.added < 1.5 ? a.used / a.added : (lossAvg || 1);
      out.push({ at: b.start, from: a.start, odoEnd: b.odo, dist, kwh, kwhWall: kwh * l });
    }
    return out;
  }

  function lossFactor(charges) { // 벽에서 쓴 전기 / 배터리에 들어간 전기
    let u = 0, a = 0;
    for (const r of charges) if (r.used > 0 && r.added > 0) { u += r.used; a += r.added; }
    return a > 0 ? u / a : 1;
  }

  function efficiencyBuckets(segs, by /* 'week' | 'month' */) {
    const f = by === 'month' ? kstMonth : kstWeek;
    const m = new Map();
    for (const s of segs) {
      const k = f(s.at);
      const v = m.get(k) || { key: k, dist: 0, kwh: 0, kwhWall: 0 };
      v.dist += s.dist; v.kwh += s.kwh; v.kwhWall += s.kwhWall; m.set(k, v);
    }
    // eff = 충전 손실 포함(벽 기준), effBattery = 배터리 기준
    return [...m.values()].sort((a, b) => a.key.localeCompare(b.key))
      .map((v) => ({ ...v, eff: v.kwhWall > 0 ? v.dist / v.kwhWall : null, effBattery: v.kwh > 0 ? v.dist / v.kwh : null }));
  }

  // 주행거리(Odometer) 기준 이동평균: 각 구간 끝에서 직전 windowKm 동안의 전비
  function rollingEfficiency(segs, windowKm) {
    const out = [];
    for (let i = 0; i < segs.length; i++) {
      let d = 0, k = 0;
      for (let j = i; j >= 0 && d < windowKm; j--) { d += segs[j].dist; k += segs[j].kwhWall; }
      if (d >= windowKm * 0.5) out.push({ odo: segs[i].odoEnd, at: segs[i].at, eff: d / k, dist: d });
    }
    return out;
  }

  // ---------- 지출 (월 배분) ----------
  // expense: {id, date:'YYYY-MM-DD', category, title, amount, months(배분 개월수, 1=일시)}
  function amortize(expenses) {
    const m = new Map();
    for (const e of expenses) {
      const n = Math.max(1, Math.round(e.months || 1));
      const start = e.date.slice(0, 7);
      const per = (e.amount || 0) / n;
      for (let i = 0; i < n; i++) {
        const k = addMonths(start, i);
        const v = m.get(k) || { month: k, total: 0, byCat: {} };
        v.total += per; v.byCat[e.category] = (v.byCat[e.category] || 0) + per;
        m.set(k, v);
      }
    }
    return m;
  }

  // 오늘까지 "이미 지난 개월"만큼 배분된 금액
  function amortizedToDate(expenses, todayYm) {
    let s = 0;
    for (const e of expenses) {
      const n = Math.max(1, Math.round(e.months || 1));
      const passed = Math.min(n, Math.max(0, monthDiff(e.date.slice(0, 7), todayYm) + 1));
      s += (e.amount || 0) * passed / n;
    }
    return s;
  }

  // ---------- 요약 ----------
  function summarize(state, now) {
    const charges = [...state.charges].sort((a, b) => a.start - b.start);
    const ov = state.overrides || {};
    const home = state.settings.homeNames || [];
    const rows = charges.map((r) => ({ r, type: chargeType(r, home), ...resolveCost(r, ov, state.settings, home) }));
    const chargeCost = rows.reduce((s, x) => s + x.cost, 0);
    const rateCost = rows.filter((x) => x.status === 'rate').reduce((s, x) => s + x.cost, 0);
    const first = charges[0], last = charges[charges.length - 1];
    const distance = first && last ? Math.max(0, (last.odo || 0) - (first.odo || 0)) : 0;
    const expenses = state.expenses || [];
    const expenseCash = expenses.reduce((s, e) => s + (e.amount || 0), 0);
    const todayYm = kstMonth(now);
    const expenseAmort = amortizedToDate(expenses, todayYm);
    const segs = segments(charges, state.settings.capacity);
    const segDist = segs.reduce((s, x) => s + x.dist, 0), segKwh = segs.reduce((s, x) => s + x.kwh, 0);
    const segWall = segs.reduce((s, x) => s + x.kwhWall, 0);
    const loss = lossFactor(charges);
    const effBattery = segKwh > 0 ? segDist / segKwh : null;
    const effWall = segWall > 0 ? segDist / segWall : null;

    const byType = {};
    for (const x of rows) {
      const t = byType[x.type] || (byType[x.type] = { type: x.type, label: TYPE_LABEL[x.type], count: 0, kwh: 0, cost: 0, pricedKwh: 0, missing: 0 });
      t.count++; t.kwh += x.r.used || 0; t.cost += x.cost;
      if (x.status === 'missing') t.missing++; else t.pricedKwh += x.r.used || 0;
    }
    // 비용 미입력 기록은 단가 계산에서 뺌
    for (const t of Object.values(byType)) t.perKwh = t.pricedKwh > 0 ? t.cost / t.pricedKwh : null;

    // 월별 비용: 충전비(그 달) + 지출 월 배분
    const am = amortize(expenses);
    const months = new Map();
    for (const x of rows) {
      const k = kstMonth(x.r.start);
      const v = months.get(k) || { month: k, charge: 0, fixed: 0, byCat: {} };
      v.charge += x.cost; months.set(k, v);
    }
    for (const [k, a] of am) {
      if (k > todayYm) continue; // 미래 배분분은 표시하지 않음
      const v = months.get(k) || { month: k, charge: 0, fixed: 0, byCat: {} };
      v.fixed += a.total; v.byCat = a.byCat; months.set(k, v);
    }

    // 배터리 건강도
    const capacity = charges.filter((r) => r.capacity).map((r) => ({ odo: r.odo, at: r.start, cap: r.capacity }));

    return {
      rows, chargeCost, rateCost, distance, expenseCash, expenseAmort,
      totalCash: chargeCost + expenseCash,
      wonPerKmCharge: distance > 0 ? chargeCost / distance : null,
      wonPerKmCash: distance > 0 ? (chargeCost + expenseCash) / distance : null,
      wonPerKmAmort: distance > 0 ? (chargeCost + expenseAmort) / distance : null,
      effBattery, effWall, loss, segWall,
      segs, weekly: efficiencyBuckets(segs, 'week'), monthlyEff: efficiencyBuckets(segs, 'month'),
      rolling: rollingEfficiency(segs, state.settings.rollingKm || 300),
      byType: Object.values(byType), monthly: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)),
      capacity, currentOdo: last ? last.odo : null, lastCharge: last || null,
      needsReview: rows.filter((x) => x.status === 'missing').length,
      missingKwh: rows.filter((x) => x.status === 'missing').reduce((s, x) => s + (x.r.used || 0), 0),
    };
  }

  // ---------- 정비 알림 ----------
  // item: {id, name, intervalKm, intervalMonths, lastOdo, lastDate}
  function maintenanceStatus(items, currentOdo, now, soonKm, soonDays) {
    soonKm = soonKm ?? 1000; soonDays = soonDays ?? 30;
    return items.map((it) => {
      const res = { ...it, kmLeft: null, daysLeft: null, state: 'ok' };
      if (it.intervalKm && it.lastOdo != null && currentOdo != null) {
        res.dueOdo = it.lastOdo + it.intervalKm; res.kmLeft = res.dueOdo - currentOdo;
      }
      if (it.intervalMonths && it.lastDate) {
        const [y, m, d] = it.lastDate.split('-').map(Number);
        const due = Date.UTC(y, m - 1 + it.intervalMonths, d) - KST_OFFSET_MIN * 60000;
        res.dueDate = kstDate(due); res.daysLeft = Math.floor((due - now) / 86400000);
      }
      if (res.kmLeft == null && res.daysLeft == null) res.state = 'unset';
      else if ((res.kmLeft != null && res.kmLeft <= 0) || (res.daysLeft != null && res.daysLeft <= 0)) res.state = 'overdue';
      else if ((res.kmLeft != null && res.kmLeft <= soonKm) || (res.daysLeft != null && res.daysLeft <= soonDays)) res.state = 'soon';
      return res;
    }).sort((a, b) => ({ overdue: 0, soon: 1, ok: 2, unset: 3 }[a.state] - { overdue: 0, soon: 1, ok: 2, unset: 3 }[b.state]));
  }

  // ---------- 일정 알림 (자동차세 연납, 보험 갱신) ----------
  const TAX_PREPAY_MONTHS = [1, 3, 6, 9];
  function scheduleAlerts(expenses, now, settings) {
    const p = kstParts(now);
    const out = [];
    const rate = settings && settings.taxPrepayRate;
    const rateTxt = rate ? ` (할인율 ${rate}% 기준, 매년 바뀔 수 있어 확인이 필요합니다)` : '';
    if (TAX_PREPAY_MONTHS.includes(p.m)) {
      out.push({ level: p.m === 1 ? 'soon' : 'info', title: `자동차세 연납 신청 기간 (${p.m}월)`, text: `이번 달 안에 위택스(Wetax)에서 연납하면 남은 기간 세액이 할인됩니다.${p.m === 1 ? ' 1월이 할인 폭이 가장 큽니다.' : ''}${rateTxt}` });
    } else {
      const next = TAX_PREPAY_MONTHS.find((m) => m > p.m) || 1;
      out.push({ level: 'info', title: `다음 자동차세 연납 기간: ${next}월`, text: `1월에 신청하면 할인 폭이 가장 큽니다.${rateTxt}` });
    }
    const ins = expenses.filter((e) => e.category === '보험').sort((a, b) => b.date.localeCompare(a.date))[0];
    if (ins) {
      const [y, m, d] = ins.date.split('-').map(Number);
      const due = Date.UTC(y + 1, m - 1, d) - KST_OFFSET_MIN * 60000;
      const days = Math.floor((due - now) / 86400000);
      if (days <= 45) out.push({ level: days <= 14 ? 'overdue' : 'soon', title: `보험 갱신 ${days >= 0 ? `D-${days}` : `${-days}일 지남`}`, text: `마지막 보험 납부일 ${ins.date} 기준 1년 뒤(${kstDate(due)}) 갱신 예정입니다. 비교 견적을 미리 받아보세요.` });
    }
    return out;
  }

  const DEFAULT_MAINTENANCE = [
    // Tesla Model S 소유자 매뉴얼의 권장 주기 기준(차량 연식에 따라 다를 수 있어 확인이 필요합니다)
    { id: 'rotation', name: '타이어 위치 교환 (Tire rotation)', intervalKm: 10000, intervalMonths: null },
    { id: 'cabin', name: '에어컨 필터 (Cabin air filter)', intervalKm: null, intervalMonths: 24 },
    { id: 'hepa', name: 'HEPA 필터', intervalKm: null, intervalMonths: 36 },
    { id: 'brakefluid', name: '브레이크액 점검 (Brake fluid test)', intervalKm: null, intervalMonths: 48 },
    { id: 'caliper', name: '브레이크 캘리퍼 청소·윤활 (겨울 염화칼슘 지역)', intervalKm: 20000, intervalMonths: 12 },
    { id: 'wiper', name: '와이퍼 블레이드 (Wiper)', intervalKm: null, intervalMonths: 12 },
    { id: 'desiccant', name: '에어컨 제습제 (A/C desiccant bag)', intervalKm: null, intervalMonths: 72 },
  ];

  return {
    parseCsv, parseTessieCsv, fromTessieApi, fallbackKey, mergeCharges, chargeType, TYPE_LABEL,
    resolveCost, segments, lossFactor, efficiencyBuckets, rollingEfficiency,
    amortize, amortizedToDate, summarize, maintenanceStatus, scheduleAlerts, DEFAULT_MAINTENANCE,
    kstDate, kstMonth, kstWeek, kstMinuteKey, parseKst, addMonths,
  };
});
