// node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const C = require('../chagyebu/core.js');

const HEAD = '"Started At (KST)","Ended At (KST)","Duration (Minutes)","Location","Saved Location","Latitude","Longitude","Supercharger","Fast Charger","Odometer (km)","Energy Added (kWh)","Energy Used (kWh)","Rated Range Added (km)","Starting Battery (%)","Ending Battery (%)","Cost","Cost Per kWh","Distance Since Last Charge (km)","Max Range (km)","Max Ideal Range (km)","Capacity (kWh)"';
const row = (start, end, loc, saved, sc, fast, odo, added, used, s0, s1, cost, cap) =>
  `"${start}","${end}","10","${loc}",${saved ? `"${saved}"` : ''},"37.5","127.0","${sc}","${fast}","${odo}","${added}","${used}","0","${s0}","${s1}","${cost}","0","0","460","500","${cap}"`;
const CSV = [HEAD,
  row('2026-12-01 20:00', '2026-12-02 06:00', '테스트로 1, Seoul', '우리집', false, false, '1000.00', '45.00', '50.00', '20', '70', '15000', '90.00'),
  row('2026-12-02 18:00', '2026-12-02 18:20', '고속도로 휴게소', '', true, true, '1225.00', '20.00', '21.00', '20', '42', '0.00', '89.90'),
  row('2026-12-08 09:00', '2026-12-08 09:30', '급속 충전소', '', false, true, '1325.00', '10.00', '11.00', '30', '41', '', '89.80'),
].join('\n');

test('CSV 파싱과 고유 키', () => {
  const r = C.parseTessieCsv(CSV);
  assert.strictEqual(r.length, 3);
  assert.strictEqual(r[0].key, 't:2026-12-01 20:00|1000');
  assert.strictEqual(r[0].savedLocation, '우리집');
  assert.strictEqual(r[2].cost, null);
});

test('같은 CSV 를 두 번 넣어도, API 로 같은 기록이 와도 중복이 생기지 않음', () => {
  const r = C.parseTessieCsv(CSV);
  let m = C.mergeCharges([], r);
  m = C.mergeCharges(m.list, C.parseTessieCsv(CSV));
  assert.strictEqual(m.list.length, 3); assert.strictEqual(m.added, 0);
  const api = C.fromTessieApi({ id: 777, started_at: C.parseKst('2026-12-02 18:00') / 1000 + 25, ended_at: null, location: '고속도로 휴게소', is_supercharger: true, odometer: 1225.04, energy_added: 20, energy_used: 21, starting_battery: 20, ending_battery: 42, cost: 0 });
  m = C.mergeCharges(m.list, [api]);
  assert.strictEqual(m.list.length, 3);
  assert.strictEqual(m.list[1].tessieId, '777');
  assert.strictEqual(m.list[1].capacity, 89.9, 'API 에 없는 용량은 기존 값 유지');
  // 두 번째부터는 id 로 매칭
  m = C.mergeCharges(m.list, [{ ...api, odo: 1226, key: 'different' }]);
  assert.strictEqual(m.list.length, 3);
});

test('슈퍼차저 0원은 339원/kWh × 사용량, 그 밖은 미입력, 직접 입력은 동기화 후에도 유지', () => {
  const charges = C.mergeCharges([], C.parseTessieCsv(CSV)).list;
  const st = { charges, overrides: {}, expenses: [], settings: { homeNames: ['집'], superPrice: 339 } };
  let s = C.summarize(st, Date.parse('2026-12-18T00:00:00Z'));
  assert.deepStrictEqual(s.rows.map((x) => x.type), ['home', 'super', 'fast']);
  assert.deepStrictEqual(s.rows.map((x) => [x.status, x.cost]), [['tessie', 15000], ['rate', Math.round(21 * 339)], ['missing', 0]]);
  assert.strictEqual(s.needsReview, 1);
  st.overrides[charges[1].key] = { status: 'free', cost: 0 };
  st.overrides[charges[2].key] = { status: 'manual', cost: 7000 };
  st.charges = C.mergeCharges(st.charges, C.parseTessieCsv(CSV)).list; // 재동기화
  s = C.summarize(st, Date.parse('2026-12-18T00:00:00Z'));
  assert.deepStrictEqual(s.rows.map((x) => [x.status, x.cost]), [['tessie', 15000], ['free', 0], ['manual', 7000]]);
  assert.strictEqual(s.chargeCost, 22000);
  assert.strictEqual(s.needsReview, 0);
});

test('전비는 배터리 % 감소 × 용량 기준', () => {
  const charges = C.parseTessieCsv(CSV);
  const segs = C.segments(charges, 90);
  // 1구간: 225km, (70-20)% × 90 = 45 kWh -> 5.0
  assert.strictEqual(segs.length, 2);
  assert.ok(Math.abs(segs[0].dist / segs[0].kwh - 5) < 1e-9);
  // 충전 손실 포함: 첫 충전 사용 50 / 충전 45 -> 45 kWh × 50/45 = 50 kWh -> 4.5 km/kWh
  assert.ok(Math.abs(segs[0].dist / segs[0].kwhWall - 4.5) < 1e-9);
  // 2구간: 100km, (42-30)% × 89.9
  assert.ok(Math.abs(segs[1].kwh - 0.12 * 89.9) < 1e-9);
  const w = C.efficiencyBuckets(segs, 'week');
  assert.deepStrictEqual(w.map((x) => x.key), ['2026-11-30', '2026-12-07']);
});

test('보험·세금 월 배분', () => {
  const ex = [{ date: '2026-12-10', category: '보험', amount: 1200000, months: 12 }, { date: '2026-12-01', category: '정비', amount: 50000, months: 1 }];
  const m = C.amortize(ex);
  assert.strictEqual(m.get('2026-12').total, 150000);
  assert.strictEqual(m.get('2027-11').total, 100000);
  assert.strictEqual(m.has('2027-12'), false);
  assert.strictEqual(C.amortizedToDate(ex, '2027-02'), 350000);
});

test('정비 알림 상태', () => {
  const now = Date.parse('2026-12-18T00:00:00Z');
  const st = C.maintenanceStatus([
    { id: 'a', name: 'rot', intervalKm: 10000, lastOdo: 20000 },
    { id: 'b', name: 'wiper', intervalMonths: 12, lastDate: '2026-01-01' },
    { id: 'c', name: 'cabin', intervalMonths: 24, lastDate: '2026-01-01' },
  ], 29500, now);
  assert.deepStrictEqual(st.map((x) => [x.id, x.state]), [['a', 'soon'], ['b', 'soon'], ['c', 'ok']]);
});

test('자동차세 연납 / 보험 갱신 알림', () => {
  const jan = C.parseKst('2027-01-05 10:00');
  const a = C.scheduleAlerts([{ category: '보험', date: '2026-02-01', amount: 1 }], jan, { taxPrepayRate: 5 });
  assert.ok(a[0].title.includes('1월'));
  assert.ok(a.some((x) => x.title.startsWith('보험 갱신 D-')));
});
