/*
 * Corecace payroll correction — fixed 30-minute lunch break.
 *
 * Safe by default: dry-run only. Apply with:
 *   node scripts/recalculate-historical-pay.js --apply
 *
 * The migration is append-only. It never edits/deletes existing wallet rows.
 * It adjusts salary-derived (non-manual-rate) employee task and day-pay rows.
 * Historical salary changes are not recorded in this database's wallet rows;
 * therefore historical task credits use each employee's current salary-derived
 * rate. Manually configured hourly rates are intentionally left untouched.
 */
'use strict';
const { bootstrap } = require('../src/bootstrap');
const { disconnectDB } = require('../src/config/db');
const engine = require('../src/services/engine.service');
const store = require('../src/services/store.service');

const APPLY = process.argv.includes('--apply');
const round = n => Math.round(Number(n) || 0);
const idKey = x => String(x);

(async () => {
  try {
    await bootstrap();
    const ctx = engine.get();
    const D = ctx.DataAPI.raw();
    const employees = new Map((D.employees || []).map(e => [idKey(e.id), e]));
    const wallet = D.walletEntries || (D.walletEntries = []);
    const reversed = new Set(wallet.filter(w => w.meta && w.meta.dayPayReversal).map(w => String(w.meta.dayPayReversal)));
    const report = { salaryRatesUpdated: 0, taskRowsChecked: 0, taskAdjustments: 0, taskDeltaPaise: 0, dayPayRowsChecked: 0, dayPayAdjustments: 0, dayPayDeltaPaise: 0, skippedManualOrNoSalary: 0 };
    const targetRates = new Map(); // salary-derived rates only; manual rates are preserved
    const dayPayRates = new Map();  // day pay still needs the lunch deduction for every employee
    (D.employees || []).forEach(e => {
      if (e.rateManual) {
        report.skippedManualOrNoSalary++;
        if (Number(e.costPerHourPaise) > 0) dayPayRates.set(idKey(e.id), Number(e.costPerHourPaise));
        return;
      }
      if (!(Number(e.monthlySalaryPaise) > 0)) { report.skippedManualOrNoSalary++; return; }
      const rate = ctx.Utils.hourlyCostFromSalary(Number(e.monthlySalaryPaise), Number(e.hoursPerDay) || 8.5);
      if (rate > 0) { targetRates.set(idKey(e.id), rate); dayPayRates.set(idKey(e.id), rate); report.salaryRatesUpdated++; }
    });

    const fixesByOriginal = new Map();
    wallet.forEach(w => {
      const m = w.meta || {};
      if (m.rateFixOf != null) fixesByOriginal.set(String(m.rateFixOf), (fixesByOriginal.get(String(m.rateFixOf)) || 0) + (Number(w.amountPaise) || 0));
      if (m.dayPayRateFixOf != null) fixesByOriginal.set('DAY:' + String(m.dayPayRateFixOf), (fixesByOriginal.get('DAY:' + String(m.dayPayRateFixOf)) || 0) + (Number(w.amountPaise) || 0));
    });

    const planned = [];
    wallet.forEach(w => {
      const m = w.meta || {};
      const e = employees.get(idKey(w.employeeId));
      const newRate = targetRates.get(idKey(w.employeeId));
      if (!e || !newRate) return;

      // Hourly task pay: use immutable approved seconds and current salary-derived rate.
      if (w.type === 'TASK_CREDIT' && m.hourly === true && !m.rateFixOf && Number(m.ratePaise) > 0 && Number(w.amountPaise) > 0) {
        report.taskRowsChecked++;
        const secs = Number(m.paidSecs) > 0 ? Number(m.paidSecs) : (Number(m.secs) || 0);
        if (!(secs > 0)) return;
        const target = round((secs / 3600) * Number(newRate));
        const alreadyAdjusted = fixesByOriginal.get(String(w.id)) || 0;
        const delta = target - Number(w.amountPaise) - alreadyAdjusted;
        if (delta) planned.push({
          id: ctx.Utils.newId('w'), employeeId: w.employeeId, deliverableId: w.deliverableId || null,
          projectId: w.projectId || null, type: 'TASK_CREDIT', amountPaise: delta,
          why: 'Payroll correction — fixed 30-minute lunch break; hourly task rate ' + (Number(m.ratePaise) / 100).toFixed(2) + ' → ' + (Number(newRate) / 100).toFixed(2) + '/hr',
          createdAt: new Date().toISOString(),
          meta: { hourly: true, rateFixOf: w.id, ratePaise: Number(newRate), oldRatePaise: Number(m.ratePaise), paidSecs: 0, secs: 0, date: m.date || (ctx.Utils.payDay ? ctx.Utils.payDay(w, D.deliverables || []) : String(w.createdAt || '').slice(0, 10)), payrollLunchCorrection: true }
        });
      }

    });

    // Group all day-pay rows by employee/date. Holiday + leave on the same
    // date is capped at one paid productive day, preventing duplicate pay.
    const dayGroups = new Map();
    wallet.forEach(w => {
      const m = w.meta || {};
      if (!m.dayPay || m.dayPayReversal || reversed.has(String(w.id)) || m.dayPayRateFixOf || m.payrollDayGroupKey) return;
      const e = employees.get(idKey(w.employeeId));
      const dayRate = dayPayRates.get(idKey(w.employeeId));
      if (!e || !dayRate) return;
      const date = String(m.date || '').slice(0, 10);
      if (!date) return;
      const key = idKey(w.employeeId) + ':' + date;
      if (!dayGroups.has(key)) dayGroups.set(key, { employee: e, date, rows: [], fraction: 0, amount: 0 });
      const g = dayGroups.get(key);
      g.rows.push(w);
      g.fraction += Number(m.fraction) > 0 ? Number(m.fraction) : 1;
      g.amount += Number(w.amountPaise) || 0;
    });
    dayGroups.forEach((g, key) => {
      report.dayPayRowsChecked += g.rows.length;
      const productiveHours = ctx.Utils.productiveHoursPerDay(g.employee.hoursPerDay || 8.5);
      const fraction = Math.min(1, g.fraction);
      const groupRate = dayPayRates.get(idKey(g.employee.id));
      const target = round(productiveHours * fraction * Number(groupRate));
      const correctionKey = 'DAYGROUP:' + key;
      const prior = wallet.filter(w => w.meta && w.meta.payrollDayGroupKey === correctionKey).reduce((n, w) => n + (Number(w.amountPaise) || 0), 0);
      const delta = target - g.amount - prior;
      if (delta) planned.push({
        id: ctx.Utils.newId('w'), employeeId: g.employee.id, deliverableId: null, projectId: null,
        type: 'ADJUSTMENT', amountPaise: delta,
        why: 'Payroll correction — paid holiday/leave for ' + g.date + ' capped at ' + fraction + ' productive day; 30-minute lunch excluded',
        createdAt: new Date().toISOString(),
        meta: { dayPay: 'PAYROLL_CORRECTION', date: g.date, fraction, secs: Math.round(productiveHours * fraction * 3600), ratePaise: Number(groupRate), payrollDayGroupKey: correctionKey, payrollLunchCorrection: true }
      });
    });

    planned.forEach(x => {
      if (x.meta && x.meta.rateFixOf) { report.taskAdjustments++; report.taskDeltaPaise += x.amountPaise; }
      else { report.dayPayAdjustments++; report.dayPayDeltaPaise += x.amountPaise; }
    });

    console.log('\nCorecace payroll correction — fixed 30-minute lunch break');
    console.log('Mode:', APPLY ? 'APPLY' : 'DRY RUN (no wallet rows written)');
    console.log(JSON.stringify(report, null, 2));
    console.log('Planned append-only adjustment rows:', planned.length);
    console.log('Net task adjustment: ₹' + (report.taskDeltaPaise / 100).toFixed(2));
    console.log('Net holiday/leave adjustment: ₹' + (report.dayPayDeltaPaise / 100).toFixed(2));

    if (APPLY) {
      store.begin();
      try {
        targetRates.forEach((rate, employeeId) => { const e = employees.get(employeeId); if (e) e.costPerHourPaise = rate; });
        planned.forEach(x => wallet.unshift(x));
        ctx.DataAPI.touch();
        ctx.DataAPI.flush();
        await store.commit();
        console.log('Applied successfully. Existing wallet rows were preserved.');
      } catch (e) {
        store.rollback();
        throw e;
      }
    } else {
      console.log('Review the totals, then rerun with --apply to write the adjustments.');
    }
  } catch (e) {
    console.error('Payroll correction failed:', e && e.stack || e);
    process.exitCode = 1;
  } finally {
    await disconnectDB().catch(() => {});
  }
})();
