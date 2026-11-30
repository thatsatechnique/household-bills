// Effective-dated bill amounts: v1 -> v2 migration, round-trip, checklist,
// reports, contributions/alerts/funds, the editor's "Effective from" control,
// and the upcoming-change note on the bill card.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { openPage, run, setInput, openSettings } = require('./_harness');

const CLOCK = '2026-11-30T10:00:00';
const BASE_MO = 2976;                // seed budget per month, Internet at 80
const NO_NET = BASE_MO - 80;         // everything except Internet

// Rewrites the stored document, then reloads so it goes through normalize().
async function loadDoc(page, mutate) {
  await page.evaluate(src => {
    const s = JSON.parse(localStorage.getItem('householdBills.data'));
    (new Function('s', src))(s);
    localStorage.setItem('householdBills.data', JSON.stringify(s));
  }, mutate);
  await page.reload();
  await page.waitForTimeout(350);
}

// Internet: 75 from Jan, 80 from Nov (current month), 90 from Dec.
const HISTORY = `
  const b = s.bills.find(x => x.id === 'internet');
  const sp = (a, c) => [{ personId:'alex', name:'Alex', percent:a, amount:0 }, { personId:'sam', name:'Sam', percent:c, amount:0 }];
  b.amounts = [
    { from:'2026-01', total:75, splits: sp(50, 50) },
    { from:'2026-11', total:80, splits: sp(50, 50) },
    { from:'2026-12', total:90, splits: sp(70, 30) }
  ];
  b.amounts.forEach(e => e.splits.forEach(x => { x.amount = Math.round(e.total * x.percent) / 100; }));
`;

run('amount-history', async (t, browser) => {
  // --- AC-1: v1 migration and v2 validation
  {
    const { ctx, page, errs } = await openPage(browser, { clock: CLOCK });
    await loadDoc(page, `
      s.version = 1;
      s.bills.forEach(b => { delete b.amounts; });
      const w = s.bills.find(x => x.id === 'water');
      w.paidMonths = { '2026-03': true, 'junk': true }; w.actuals = { '2026-05': 61 };
      const tr = s.bills.find(x => x.id === 'trash');
      tr.fund = { opening: 0, asOf: '2025-10' }; tr.actuals = { '2026-01': 120 };
    `);
    const st = await page.evaluate(() => JSON.parse(JSON.stringify(BB.state)));
    t.ok('1 version-1 document loads as version 2', st.version === 2, st.version);
    const valid = st.bills.every(b => Array.isArray(b.amounts) && b.amounts.length === 1 &&
      /^\d{4}-\d{2}$/.test(b.amounts[0].from) && typeof b.amounts[0].total === 'number');
    t.ok('1 every bill has a one-entry amounts array', valid);
    const w = st.bills.find(b => b.id === 'water');
    t.ok('1 migrated entry starts at the earliest history month', w.amounts[0].from === '2026-03', w.amounts[0].from);
    t.ok('1 fund.asOf counts as history', st.bills.find(b => b.id === 'trash').amounts[0].from === '2025-10');
    t.ok('1 no history -> current month', st.bills.find(b => b.id === 'rent').amounts[0].from === '2026-11');
    const mirrors = st.bills.every(b => b.totalAmount === b.amounts[0].total &&
      JSON.stringify(b.splits) === JSON.stringify(b.amounts[0].splits));
    t.ok('1 totalAmount/splits mirror the current-month entry', mirrors);
    t.ok('1 migrated values preserved', w.totalAmount === 60 && w.splits[0].amount === 30);
    t.ok('1 persisted document is version 2', (await page.evaluate(() => { BB.setActual('rent', '2026-11', 2400); return JSON.parse(localStorage.getItem('householdBills.data')).version; })) === 2);

    // v2: bad entries dropped, sorted, dedupe keeps the last, totals rounded, empty falls back.
    await loadDoc(page, `
      s.version = 2;
      const n = s.bills.find(x => x.id === 'internet');
      n.amounts = [
        { from:'2026-12', total:90.004, splits:null },
        { from:'bad', total:1 }, { from:'2026-02', total:'x' }, null,
        { from:'2026-01', total:70, splits:null }, { from:'2026-01', total:75, splits:[{ personId:'ghost', percent:100, amount:75 }] }
      ];
      n.totalAmount = 999;
      const p = s.bills.find(x => x.id === 'pet');
      p.amounts = []; p.totalAmount = 55;
    `);
    const n = await page.evaluate(() => JSON.parse(JSON.stringify(BB.state.bills.find(b => b.id === 'internet'))));
    t.ok('1 v2 amounts cleaned: sorted, deduped, rounded', JSON.stringify(n.amounts) === JSON.stringify([
      { from:'2026-01', total:75, splits:null }, { from:'2026-12', total:90, splits:null }]), JSON.stringify(n.amounts));
    t.ok('1 v2 mirror ignores the stale stored totalAmount', n.totalAmount === 75);
    const p = await page.evaluate(() => JSON.parse(JSON.stringify(BB.state.bills.find(b => b.id === 'pet'))));
    t.ok('1 empty v2 amounts fall back to migration', p.amounts.length === 1 && p.amounts[0].total === 55 && p.totalAmount === 55);
    t.ok('1 helpers on BB', (await page.evaluate(() => [BB.amountFor(BB.state.bills.find(b => b.id === 'internet'), '2025-06'),
      BB.amountFor(BB.state.bills.find(b => b.id === 'internet'), '2027-06')].join())) === '75,90');
    t.ok('1 no console errors', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }

  // --- AC-2: export -> import round trip
  {
    const { ctx, page, errs } = await openPage(browser, { clock: CLOCK });
    await loadDoc(page, HISTORY);
    const before = await page.evaluate(() => JSON.stringify(BB.state.bills.find(b => b.id === 'internet').amounts));
    await openSettings(page, 'data');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#btnExport')]);
    const file = path.join(os.tmpdir(), `amounts-roundtrip-${process.pid}.json`);
    fs.copyFileSync(await dl.path(), file);
    const exported = JSON.parse(fs.readFileSync(file, 'utf8'));
    t.ok('2 export carries amounts exactly', JSON.stringify(exported.bills.find(b => b.id === 'internet').amounts) === before);
    // wipe it locally so the import has to restore it
    await page.evaluate(() => { const b = BB.state.bills.find(x => x.id === 'internet'); b.amounts = b.amounts.slice(0, 1); });
    await page.setInputFiles('#fileInput', file);
    await page.waitForTimeout(250);
    await page.click('#confirmYes');
    await page.waitForTimeout(250);
    const after = await page.evaluate(() => JSON.stringify(BB.state.bills.find(b => b.id === 'internet').amounts));
    t.ok('2 import restores the multi-entry history exactly', after === before, after);
    await page.reload(); await page.waitForTimeout(300);
    t.ok('2 survives reload', (await page.evaluate(() => JSON.stringify(BB.state.bills.find(b => b.id === 'internet').amounts))) === before);
    fs.unlinkSync(file);
    t.ok('2 no console errors', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }

  // --- AC-3: checklist by month
  {
    const { ctx, page, errs } = await openPage(browser, { clock: CLOCK });
    await loadDoc(page, HISTORY);
    const row = async () => page.$eval('#checklist input[data-actual="internet"]', el => {
      const r = el.closest('.cl-row');
      return { due: r.querySelector('.cl-amt').textContent, ph: el.placeholder, v: r.querySelector('.var').textContent };
    });
    let r = await row();
    t.ok('3 current month (Nov) shows 80', r.due === '$80.00' && r.ph === '80.00', JSON.stringify(r));
    await setInput(page, '#checklist input[data-actual="internet"]', '80');
    t.ok('3 Nov actual 80 is on budget', (await row()).v === 'on budget');

    await page.evaluate(() => BB.setMonth(2026, 9));
    r = await row();
    t.ok('3 past month (Oct) shows its own amount 75', r.due === '$75.00' && r.ph === '75.00', JSON.stringify(r));
    await setInput(page, '#checklist input[data-actual="internet"]', '75');
    t.ok('3 Oct actual 75 is on budget', (await row()).v === 'on budget');
    await setInput(page, '#checklist input[data-actual="internet"]', '80');
    t.ok('3 Oct variance against 75', (await row()).v === '+$5.00', (await row()).v);
    await setInput(page, '#checklist input[data-actual="internet"]', '');
    await page.click('#checklist input[data-paid="internet"]'); await page.waitForTimeout(150);
    t.ok('3 marking Oct paid fills that month\'s amount', (await page.evaluate(() => BB.state.bills.find(b => b.id === 'internet').actuals['2026-10'])) === 75);

    await page.evaluate(() => BB.setMonth(2026, 11));
    r = await row();
    t.ok('3 Dec shows 90', r.due === '$90.00' && r.ph === '90.00', JSON.stringify(r));
    await page.click('#checklist input[data-paid="internet"]'); await page.waitForTimeout(150);
    t.ok('3 marking Dec paid fills 90', (await page.evaluate(() => BB.state.bills.find(b => b.id === 'internet').actuals['2026-12'])) === 90);
    await page.click('#checklist input[data-paid="internet"]'); await page.waitForTimeout(150);
    t.ok('3 unmarking Dec removes the default 90', (await page.evaluate(() => BB.state.bills.find(b => b.id === 'internet').actuals['2026-12'])) === undefined);
    t.ok('3 no console errors', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }

  // --- AC-4: reports
  {
    const { ctx, page, errs } = await openPage(browser, { clock: CLOCK });
    await loadDoc(page, HISTORY + `
      const tr = s.bills.find(x => x.id === 'trash');
      tr.amounts = [{ from:'2026-01', total:120, splits:null }, { from:'2026-10', total:150, splits:null }];
      tr.actuals = { '2026-01': 120, '2026-04': 120, '2026-07': 120, '2026-10': 150 };
      s.bills.find(x => x.id === 'internet').actuals = { '2026-03': 75 };
    `);
    const d = await page.evaluate(() => BB.reportData(2026));
    const row = d.rows.find(r => r.bill.id === 'internet');
    t.ok('4 per-bill budget series by month', row.budget.join() === [75,75,75,75,75,75,75,75,75,75,80,90].join(), row.budget.join());
    const trow = d.rows.find(r => r.bill.id === 'trash');
    t.ok('4 quarterly budget follows its entry (40 then 50)', trow.budget.join() === [40,40,40,40,40,40,40,40,40,50,50,50].join(), trow.budget.join());
    const other = NO_NET - 40;   // also without trash
    const exp = m => other + row.budget[m] + trow.budget[m];
    t.ok('4 Jan budget total', Math.abs(d.byMonth[0].budget - exp(0)) < 0.01, `${d.byMonth[0].budget} vs ${exp(0)}`);
    t.ok('4 Nov budget total', Math.abs(d.byMonth[10].budget - exp(10)) < 0.01, d.byMonth[10].budget);
    t.ok('4 Dec budget total', Math.abs(d.byMonth[11].budget - exp(11)) < 0.01, d.byMonth[11].budget);
    t.ok('4 accrual budget series matches', d.accrual.every((a, m) => Math.abs(a.budget - exp(m)) < 0.01));
    const ytd = [...Array(11).keys()].reduce((a, m) => a + exp(m), 0);
    const year = [...Array(12).keys()].reduce((a, m) => a + exp(m), 0);
    t.ok('4 budget YTD sums each month\'s amount', Math.abs(d.budgetYtd - ytd) < 0.02, `${d.budgetYtd} vs ${ytd}`);
    t.ok('4 full-year budget', Math.abs(d.budgetYear - year) < 0.02, `${d.budgetYear} vs ${year}`);
    t.ok('4 row budget YTD', Math.abs(row.budgetYtd - (75 * 10 + 80)) < 0.01 && Math.abs(trow.budgetYtd - (40 * 9 + 100)) < 0.01, `${row.budgetYtd} ${trow.budgetYtd}`);
    t.ok('4 cash basis keeps actuals in their month', d.byMonth[9].actual !== null && d.byMonth[2].actual === 75);
    t.ok('4 accrual spreads the 150 payment at 50/mo', [7, 8, 9].every(i => {
      const others = (i === 2 ? 75 : 0);
      return Math.abs(d.accrual[i].actual - 50 - others) < 0.01;
    }), JSON.stringify(d.accrual.map(a => a.actual)));
    t.ok('4 Budget/mo is the year budget / 12', Math.abs(row.perMonth - 76.67) < 0.001 && Math.abs(trow.perMonth - 42.5) < 0.001, `${row.perMonth} ${trow.perMonth}`);
    await page.click('#tabRep'); await page.waitForTimeout(250);
    const col = await page.$$eval('#billTable tbody tr', rs => rs.map(r => [r.querySelector('.bname').textContent, r.children[1].textContent]));
    const cents = v => Math.round(parseFloat(v.replace(/[$,]/g, '')) * 100);
    const colSum = col.filter(c => c[1].startsWith('$')).reduce((a, c) => a + cents(c[1]), 0);
    const foot = await page.$$eval('#billTable tfoot td', e => e[1].textContent);
    t.ok('4 Budget/mo rows sum to the footer', colSum === cents(foot), `${colSum / 100} vs ${foot}`);
    t.ok('4 Budget/mo cell for the mid-year change', (col.find(c => c[0] === 'Internet') || [])[1] === '$76.67', JSON.stringify(col.find(c => c[0] === 'Internet')));
    t.ok('4 tiles render the per-month YTD', (await page.$$eval('#reportTiles .val', e => e[0].textContent)) === '$' + ytd.toLocaleString('en-US', { minimumFractionDigits: 2 }));
    await page.click('#basisCash'); await page.waitForTimeout(150);
    t.ok('4 cash toggle still renders', /Cash basis/.test(await page.textContent('#chartCap')));
    t.ok('4 no console errors', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }

  // --- AC-4: Budget/mo column adds up to its footer even when rows round
  {
    const { ctx, page, errs } = await openPage(browser, { clock: CLOCK });
    await loadDoc(page, `
      const mk = (a, b, c) => [{ from:'2026-01', total:a, splits:null }, { from:'2026-11', total:b, splits:null }, { from:'2026-12', total:c, splits:null }];
      s.bills.find(x => x.id === 'internet').amounts = mk(75, 80, 90);
      s.bills.find(x => x.id === 'water').amounts = mk(75, 80, 90);
      s.bills.find(x => x.id === 'streaming').amounts = [{ from:'2026-01', total:15.99, splits:null }, { from:'2026-08', total:18.49, splits:null }];
    `);
    await page.click('#tabRep'); await page.waitForTimeout(250);
    const col = await page.$$eval('#billTable tbody tr', rs => rs.map(r => [r.querySelector('.bname').textContent, r.children[1].textContent]));
    const cents = v => Math.round(parseFloat(v.replace(/[$,]/g, '')) * 100);
    const cell = n => (col.find(c => c[0] === n) || [])[1];
    t.ok('4r two rounding rows read $76.67 each', cell('Internet') === '$76.67' && cell('Water') === '$76.67', `${cell('Internet')} ${cell('Water')}`);
    t.ok('4r cents amounts average to $17.03', cell('Streaming') === '$17.03', cell('Streaming'));
    const colSum = col.filter(c => c[1].startsWith('$')).reduce((a, c) => a + cents(c[1]), 0);
    const foot = await page.$$eval('#billTable tfoot td', e => e[1].textContent);
    t.ok('4r rendered Budget/mo cells sum exactly to the footer', colSum === cents(foot), `${colSum / 100} vs ${foot}`);
    const d = await page.evaluate(() => BB.reportData(2026));
    // The verifier's repro: two rows of 76.67 vs round(two-bill year / 12) = 153.33.
    const pair = d.rows.filter(r => ['internet', 'water'].includes(r.bill.id));
    const pairYear = pair.reduce((a, r) => a + r.budget.reduce((x, y) => x + y, 0), 0);
    t.ok('4r fixture drifts under year/12 rounding (153.34 vs 153.33)',
      Math.round(pair.reduce((a, r) => a + r.perMonth, 0) * 100) === 15334 && Math.round(pairYear / 12 * 100) === 15333);
    t.ok('4r no console errors', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }

  // --- AC-5: contributions, dashboard, alerts, funds
  {
    const fundDoc = HISTORY + `
      s.bills.find(x => x.id === 'internet').dueDay = 2;
      const w = s.bills.find(x => x.id === 'water');
      w.amounts = [{ from:'2026-01', total:60, splits:null }, { from:'2026-12', total:70, splits:null }];
      const tr = s.bills.find(x => x.id === 'trash');
      tr.amounts = [{ from:'2026-01', total:120, splits:null }, { from:'2026-12', total:150, splits:null }];
      tr.fund = { opening: 0, asOf: '2026-10' }; tr.actuals = { '2026-10': 120 }; tr.paidMonths = { '2026-10': true };
    `;
    const nov = await openPage(browser, { clock: CLOCK });
    await loadDoc(nov.page, fundDoc);
    const cN = await nov.page.evaluate(() => BB.contributions());
    t.ok('5 dashboard total uses the current-month entries', Math.abs(cN.total - BASE_MO) < 0.01, cN.total);
    t.ok('5 Total tile shows it', /\$2,976\.00/.test(await nov.page.textContent('#tiles')));

    const occ = await nov.page.evaluate(() => BB.dueOccurrences().filter(o => ['internet', 'water'].includes(o.bill.id)).map(o => [o.bill.id, o.ym, o.amount, o.kind].join(':')));
    t.ok('5 overdue November occurrence uses Nov amount', occ.includes('water:2026-11:60:overdue'), occ.join(' '));
    t.ok('5 upcoming December occurrence uses Dec amount', occ.includes('internet:2026-12:90:soon'), occ.join(' '));
    const pillDec = await nov.page.$eval('.apill[data-mark="internet"][data-ym="2026-12"]', e => e.textContent);
    const pillNov = await nov.page.$eval('.apill[data-mark="internet"][data-ym="2026-11"]', e => e.textContent);
    t.ok('5 alert pills show each occurrence month\'s amount', /\$90/.test(pillDec) && /\$80/.test(pillNov), pillDec + ' | ' + pillNov);

    const f = await nov.page.evaluate(() => {
      const b = BB.state.bills.find(x => x.id === 'trash');
      const s = BB.fundStatus(b);
      return { bal: s.balance, monthly: s.monthly, need: s.need, projected: s.projected, dec: BB.fundBalance(b, BB.nowIdx() + 1) };
    });
    t.ok('5 fund accrues 40/mo through November', f.bal === -40 && f.monthly === 40, JSON.stringify(f));
    t.ok('5 December contributes 50', f.dec === 10, f.dec);
    t.ok('5 need is the amount due at the next bill (Jan 150)', f.need === 150 && f.projected === 60, JSON.stringify(f));
    t.ok('5 Nov no console errors', nov.errs.length === 0, nov.errs.join(' | '));

    // Same data a month later: present-tense figures follow the December entries.
    const dec = await openPage(browser, { clock: '2026-12-05T10:00:00' });
    await loadDoc(dec.page, fundDoc);
    const cD = await dec.page.evaluate(() => BB.contributions());
    t.ok('5 December total picks up the new entries', Math.abs(cD.total - (BASE_MO + 10 + 10 + 10)) < 0.01, cD.total);
    const dA = cD.people[0].monthly - cN.people[0].monthly, dS = cD.people[1].monthly - cN.people[1].monthly;
    t.ok('5 per-person split follows the December entry (70/30 of 90)', Math.abs(dA - 23) < 0.01 && Math.abs(dS + 13) < 0.01, `${dA} ${dS}`);
    t.ok('5 mirror rolled to December', (await dec.page.evaluate(() => BB.state.bills.find(b => b.id === 'internet').totalAmount)) === 90);
    t.ok('5 Dec no console errors', dec.errs.length === 0, dec.errs.join(' | '));
    await nov.ctx.close(); await dec.ctx.close();
  }

  // --- AC-6 / AC-7: editor "Effective from" and the upcoming-change note
  {
    const { ctx, page, errs } = await openPage(browser, { clock: CLOCK });
    await loadDoc(page, `
      const b = s.bills.find(x => x.id === 'internet');
      b.amounts = [{ from:'2026-01', total:80, splits: b.splits }];
    `);
    const amounts = () => page.evaluate(() => BB.state.bills.find(b => b.id === 'internet').amounts.map(e => e.from + '=' + e.total).join(' '));
    const at = ym => page.evaluate(m => BB.amountFor(BB.state.bills.find(b => b.id === 'internet'), m), ym);
    const edit = async () => { await page.click('[data-edit="internet"]'); await page.waitForTimeout(150); };

    await edit();
    t.ok('6 control hidden until the amount changes', !(await page.isVisible('#effField')));
    await page.fill('#fName', 'Internet & Phone');
    t.ok('6 name change alone keeps it hidden', !(await page.isVisible('#effField')));
    await page.click('#billSave'); await page.waitForTimeout(200);
    t.ok('6 name change adds no entry', (await amounts()) === '2026-01=80');

    await edit();
    await page.fill('#fAmount', '95');
    t.ok('6 control appears on an amount change', await page.isVisible('#effField'));
    t.ok('6 Next month is the default', await page.isChecked('#effNext'));
    await page.click('#billSave'); await page.waitForTimeout(200);
    t.ok('6 Next month adds an entry at 2026-12', (await amounts()) === '2026-01=80 2026-12=95', await amounts());
    t.ok('6 this month and past months unchanged', (await at('2026-11')) === 80 && (await at('2026-03')) === 80);
    t.ok('6 mirror stays at the current amount', (await page.evaluate(() => BB.state.bills.find(b => b.id === 'internet').totalAmount)) === 80);
    t.ok('6 checklist this month still $80', (await page.$eval('#checklist input[data-actual="internet"]', el => el.closest('.cl-row').querySelector('.cl-amt').textContent)) === '$80.00');

    // AC-7: the card names the scheduled change
    const card = await page.$$eval('.card', els => els.find(e => e.textContent.includes('Internet & Phone')).querySelector('.amt-next').textContent);
    t.ok('7 card shows the upcoming amount and month', card === '$95.00 from Dec 2026', card);
    await edit();
    t.ok('7 editor shows the scheduled change', (await page.textContent('#amtSched')) === 'Scheduled: $95.00 from Dec 2026' && await page.isVisible('#amtSched'));

    await page.fill('#fAmount', '85');
    await page.check('#effAll');
    await page.click('#billSave'); await page.waitForTimeout(200);
    t.ok('6 Correct all months rewrites the in-effect entry only', (await amounts()) === '2026-01=85 2026-12=95', await amounts());
    t.ok('6 typo fix reaches past months', (await at('2026-03')) === 85);

    await edit();
    t.ok('6 Pick a month input disabled until chosen', await page.isDisabled('#fEffMonth'));
    await page.fill('#fAmount', '100');
    await page.check('#effPick');
    await page.fill('#fEffMonth', '2027-03');
    await page.click('#billSave'); await page.waitForTimeout(200);
    t.ok('6 Pick a month inserts at that month', (await amounts()) === '2026-01=85 2026-12=95 2027-03=100', await amounts());

    await edit();
    await page.fill('#fAmount', '97');
    await page.check('#effPick');
    await page.fill('#fEffMonth', '2026-12');
    await page.click('#billSave'); await page.waitForTimeout(200);
    t.ok('6 Pick a month replaces the same month, later entries kept', (await amounts()) === '2026-01=85 2026-12=97 2027-03=100', await amounts());

    await edit();
    await page.fill('#fAmount', '88');
    await page.check('#effThis');
    await page.click('#billSave'); await page.waitForTimeout(200);
    t.ok('6 This month upserts at the current month', (await amounts()) === '2026-01=85 2026-11=88 2026-12=97 2027-03=100', await amounts());
    t.ok('6 October keeps 85', (await at('2026-10')) === 85);

    await edit();
    await page.fill('#splitRows input[data-pid="alex"]', '70');
    await page.fill('#splitRows input[data-pid="sam"]', '30');
    t.ok('6 split-only change shows the control', await page.isVisible('#effField'));
    await page.click('#billSave'); await page.waitForTimeout(200);
    const sp = await page.evaluate(() => { const b = BB.state.bills.find(x => x.id === 'internet');
      return [BB.splitsFor(b, '2026-11')[0].percent, BB.splitsFor(b, '2026-12')[0].percent, BB.amountFor(b, '2026-12'),
        BB.splitsFor(b, '2026-12').map(x => x.amount).join('/')].join(); });
    t.ok('6 split-only change into a scheduled month keeps its total (97), split recomputed on it', sp === '50,70,97,67.9/29.1', sp);

    // Dollar split that doesn't fit the scheduled month's total is blocked.
    await edit();
    await page.click('#modeAmt'); await page.waitForTimeout(80);
    await page.fill('#splitRows input[data-pid="alex"]', '50');
    await page.fill('#splitRows input[data-pid="sam"]', '38');
    await page.check('#effPick');
    await page.fill('#fEffMonth', '2026-12');
    await page.click('#billSave'); await page.waitForTimeout(200);
    const blockMsg = await page.textContent('#billError');
    t.ok('6 dollar split not matching the Dec total is blocked inline', /\$88\.00/.test(blockMsg) && /\$97\.00/.test(blockMsg) && /Dec 2026/.test(blockMsg) && await page.isVisible('#billSave'), blockMsg);
    t.ok('6 blocked save changes nothing', (await amounts()) === '2026-01=85 2026-11=88 2026-12=97 2027-03=100', await amounts());
    await page.fill('#splitRows input[data-pid="alex"]', '60');
    await page.fill('#splitRows input[data-pid="sam"]', '37');
    await page.click('#billSave'); await page.waitForTimeout(200);
    const dsp = await page.evaluate(() => { const b = BB.state.bills.find(x => x.id === 'internet');
      return [BB.amountFor(b, '2026-12'), BB.splitsFor(b, '2026-12').map(x => x.amount).join('/'), BB.amountFor(b, '2026-11')].join(); });
    t.ok('6 matching dollar split saves into Dec, totals untouched', dsp === '97,60/37,88', dsp);

    await page.reload(); await page.waitForTimeout(300);
    t.ok('6 history survives reload', (await amounts()) === '2026-01=85 2026-11=88 2026-12=97 2027-03=100', await amounts());

    // New bills start with one entry from the current month.
    await page.click('#btnAdd'); await page.waitForTimeout(150);
    await page.fill('#fName', 'Gym'); await page.fill('#fAmount', '50');
    t.ok('6 control not shown for a new bill', !(await page.isVisible('#effField')));
    await page.click('#billSave'); await page.waitForTimeout(200);
    const g = await page.evaluate(() => BB.state.bills.find(b => b.name === 'Gym').amounts.map(e => e.from + '=' + e.total).join());
    t.ok('6 new bill gets one entry from this month', g === '2026-11=50', g);
    t.ok('6/7 no console errors', errs.length === 0, errs.join(' | '));
    await ctx.close();
  }
});
