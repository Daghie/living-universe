"use strict";

const { compactHistory, dailyJobs, dayOf } = require("./observe");
const bytes = value => Buffer.byteLength(JSON.stringify(value));

function repeatedDayJobs(completed, epoch, days = 30) {
  const result = [];
  for (let day = 1; day <= days; day++) {
    const sampleDay = (day - 1) % 8 + 1;
    for (const job of completed) if (dayOf(job.completedAtMs || job.atMs, epoch) === sampleDay) {
      const offset = Math.max(1, Number(job.completedAtMs || job.atMs) - epoch - (sampleDay - 1) * 86_400_000);
      result.push({ ...job, completedAtMs: epoch + (day - 1) * 86_400_000 + offset });
    }
  }
  return result;
}

function historyReport(jobs, epoch, now) {
  const completed = jobs.slice().sort((a, b) => Number(a.completedAtMs || a.atMs) - Number(b.completedAtMs || b.atMs));
  const byDay = dailyJobs(completed, epoch);
  const windows = [];
  for (let day = 1; day <= 8; day++) {
    const time = epoch + day * 86_400_000;
    const all = completed.filter(job => Number(job.completedAtMs || job.atMs) <= time);
    const retained = all.slice(-500);
    windows.push({ day, totalNewCompletions: all.length, retainedNewCompletions: retained.length,
      oldestNewCompletionAgeHours: retained.length ? (time - Number(retained[0].completedAtMs || retained[0].atMs)) / 3_600_000 : null,
      dayCompletions: all.filter(job => Number(job.completedAtMs || job.atMs) > time - 86_400_000).length,
      dayCompletionsVisibleAfterCutoff: retained.filter(job => Number(job.completedAtMs || job.atMs) > time - 86_400_000).length });
  }
  const eightDaySummary = compactHistory(completed, epoch);
  // Measure an actual serialized 30-day fixture repeating the observed eight
  // online days. This does not claim the next 22 days' economy was simulated.
  const thirtyDayJobs = repeatedDayJobs(completed, epoch);
  const thirtyDaySummary = compactHistory(thirtyDayJobs, epoch);
  return { byDay, windows, eightDay: { jobs: completed.length, fullJobBytes: bytes(completed),
    summaryRecords: Object.keys(eightDaySummary).length, summaryBytes: bytes(eightDaySummary) },
  thirtyDayMeasuredRateFixture: { jobs: thirtyDayJobs.length, fullJobBytes: bytes(thirtyDayJobs),
    summaryRecords: Object.keys(thirtyDaySummary).length, summaryBytes: bytes(thirtyDaySummary) },
  finalTime: now, recordExample: Object.values(thirtyDaySummary)[0] || null };
}

module.exports = { bytes, historyReport, repeatedDayJobs };
