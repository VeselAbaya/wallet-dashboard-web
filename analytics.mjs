const timeZone = "Europe/Moscow";
const calendar = new Intl.DateTimeFormat("en", {timeZone, year: "numeric", month: "2-digit", day: "2-digit"});
const backupPattern = /^(\d{4}-\d{2}-\d{2})[ T](\d{2})-(\d{2})-(\d{2})\.wallet$/i;
const savingsNames = ["Подушка", "Инвестиции", "Инвестиции (Cash)"];
export const maxBackupBytes = 32 * 1024 * 1024;

function localDate(stamp) {
  const values = Object.fromEntries(calendar.formatToParts(stamp).map(({type, value}) => [type, value]));
  return values.year + "-" + values.month + "-" + values.day;
}

export function snapshotTime(name, fallback) {
  const match = backupPattern.exec(name);
  if (match) {
    const [, day, hours, minutes, seconds] = match;
    const value = new Date(day + "T" + hours + ":" + minutes + ":" + seconds + "+03:00");
    if (Number.isFinite(+value) && localDate(value) === day) return value;
  }
  const value = new Date(fallback ?? Date.now());
  return Number.isFinite(+value) ? value : new Date();
}

export function compareSnapshots(a, b) {
  return snapshotTime(b.name, b.modifiedTime) - snapshotTime(a.name, a.modifiedTime)
    || new Date(b.modifiedTime) - new Date(a.modifiedTime) || b.name.localeCompare(a.name);
}

export function savingsGroup(wallet) {
  const name = wallet.trim().toLocaleLowerCase("ru");
  if (name === "подушка" || name.startsWith("подушка ")) return savingsNames[0];
  if (name === "инвестиции") return savingsNames[1];
  if (name === "инвестиции (cash)") return savingsNames[2];
  return null;
}

export function readEntries(SQLite, buffer, cutoff) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length > maxBackupBytes || bytes.length < 100
      || new TextDecoder().decode(bytes.subarray(0, 16)) !== "SQLite format 3\0") {
    throw new Error("Выбери корректный бэкап Wallet размером до 32 МБ.");
  }
  // Wallet exports a complete SQLite image. Normalize the WAL flags in a browser-only copy.
  let image = bytes;
  if (bytes[18] === 2 || bytes[19] === 2) {
    image = bytes.slice();
    image[18] = image[19] = 1;
  }
  const db = new SQLite.Database(image);
  try {
    db.run("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF");
    if (db.exec("PRAGMA quick_check")[0]?.values[0]?.[0] !== "ok") {
      throw new Error("Бэкап не прошёл проверку целостности.");
    }
    const query = db.prepare(`
      SELECT t.date, t.type, t.value, w.name, w.currency, c.name
      FROM transactions t LEFT JOIN wallets w ON w.id=t.wallet
      LEFT JOIN categories c ON c.id=t.category
      WHERE t.type IN (0, 1) ORDER BY t.date
    `);
    try {
      const entries = [];
      while (query.step()) {
        const [stamp, type, value, wallet, currency, category] = query.get();
        if (!Number.isFinite(stamp)) throw new Error("В бэкапе есть операция без даты.");
        const date = localDate(stamp);
        if (date > cutoff) continue;
        if (typeof wallet !== "string" || typeof currency !== "string" || !Number.isFinite(value) || value < 0) {
          throw new Error("В бэкапе есть операция без счёта, валюты или суммы.");
        }
        entries.push({date, type, value, currency: currency.toUpperCase().trim(),
          group: savingsGroup(wallet), category: (category || "").trim() || "Без категории"});
      }
      return entries;
    } finally {
      query.free();
    }
  } finally {
    db.close();
  }
}

function adjacentMonth(key, count) {
  const [year, month] = key.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1 + count, 1)).toISOString().slice(0, 7);
}

function daysInMonth(key) {
  const [year, month] = key.split("-").map(Number);
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function rateOn(date, series) {
  if (!series || date > series.last) return null;
  let left = 0, right = series.days.length;
  while (left < right) {
    const mid = (left + right) >> 1;
    if (series.days[mid] <= date) left = mid + 1;
    else right = mid;
  }
  const quote = series.days[left - 1];
  const rate = series.values[quote];
  return quote && Date.parse(date) - Date.parse(quote) <= 14 * 86400000 && Number(rate) > 0 ? Number(rate) : null;
}

function aggregate(rows, limit = 31) {
  const categories = new Map(), savings = Object.fromEntries(savingsNames.map(name => [name, 0]));
  const result = {income: 0, expense: 0, saved: 0, missingFx: 0, missingIncomeFx: 0, categories, savings};
  for (const entry of rows) {
    if (+entry.date.slice(8) > limit) continue;
    if (entry.cents === null) {
      result.missingFx++;
      if (entry.type === 1) result.missingIncomeFx++;
    } else if (entry.type === 0) {
      result.expense += entry.cents;
      const category = categories.get(entry.category) || {amount: 0, count: 0};
      category.amount += entry.cents;
      category.count++;
      categories.set(entry.category, category);
    } else {
      result.income += entry.cents;
      if (entry.group) {
        result.saved += entry.cents;
        savings[entry.group] += entry.cents;
      }
    }
  }
  return result;
}

function formatted(data) {
  return {income: data.income / 100, expense: data.expense / 100, saved: data.saved / 100,
    rate: data.income && !data.missingIncomeFx ? Math.round(data.saved / data.income * 10000) / 100 : null,
    missingFx: data.missingFx};
}

export function monthlyData(entries, rates, cutoff) {
  const months = new Map();
  const series = Object.fromEntries(Object.entries(rates).map(([key, data]) =>
    [key, {...data, days: Object.keys(data.values).sort()}]));
  for (const entry of entries) {
    const month = entry.date.slice(0, 7);
    if (!months.has(month)) months.set(month, []);
    const fx = entry.currency === "RUB" ? 1 : rateOn(entry.date, series[entry.currency]);
    const absolute = (entry.value * (fx ?? 0)) * 100;
    const cents = fx === null ? null : Math.round(absolute + Number.EPSILON * absolute);
    months.get(month).push({...entry, cents});
  }

  const end = cutoff.slice(0, 7);
  const cutoffDay = +cutoff.slice(8);
  const start = [...months.keys()].sort()[0] || end;
  const result = [];
  for (let key = start; key <= end; key = adjacentMonth(key, 1)) {
    const current = aggregate(months.get(key) || []);
    const previousKey = adjacentMonth(key, -1);
    const previousRows = months.get(previousKey);
    const partial = key === end && cutoffDay < daysInMonth(end);
    const days = partial ? Math.min(cutoffDay, daysInMonth(previousKey)) : null;
    const previous = previousRows && aggregate(previousRows, days ?? 31);
    const categories = [...current.categories].map(([name, value]) => ({
      name, amount: value.amount / 100, count: value.count,
    })).sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name, "ru"));
    result.push({key, partial, asOfDay: partial ? cutoffDay : null, ...formatted(current), categories,
      savings: Object.fromEntries(Object.entries(current.savings).map(([name, cents]) => [name, cents / 100])),
      comparison: previous ? {key: previousKey, days, ...formatted(previous)} : null});
  }
  return result;
}

export async function ratesFor(entries, archive) {
  const need = new Map();
  for (const entry of entries) {
    const {currency, date} = entry;
    if (currency === "RUB" || !/^[A-Z]{3}$/.test(currency)) continue;
    const history = archive[currency];
    if (history && date <= history.last && date >= history.first) continue;
    const previous = need.get(currency);
    if (!previous || date > previous.to) need.set(currency, {to: date});
  }
  const result = {...archive};
  const groups = new Map();
  for (const [currency, {to}] of need) {
    const history = archive[currency];
    const start = history ? Date.parse(history.last) - 14 * 86400000 : Date.UTC(2019, 0, 1);
    const from = new Date(start).toISOString().slice(0, 10);
    if (!groups.has(from)) groups.set(from, {to, currencies: []});
    const batch = groups.get(from);
    if (to > batch.to) batch.to = to;
    batch.currencies.push(currency);
  }
  await Promise.all([...groups].map(async ([from, {to, currencies}]) => {
    try {
      const qs = new URLSearchParams({providers: "CBR", from, to, base: "RUB", quotes: currencies.join(",")});
      const response = await fetch("https://api.frankfurter.dev/v2/rates?" + qs, {signal: AbortSignal.timeout(10000)});
      if (!response.ok) return;
      const updates = new Map();
      for (const row of await response.json()) {
        if (row.base === "RUB" && currencies.includes(row.quote) && row.rate > 0 && row.date <= to) {
          if (!updates.has(row.quote)) updates.set(row.quote, {});
          updates.get(row.quote)[row.date] = 1 / row.rate;
        }
      }
      for (const [currency, values] of updates) {
        const history = archive[currency];
        const latest = Object.keys(values).sort().at(-1);
        if (Date.parse(to) - Date.parse(latest) > 14 * 86400000) continue;
        result[currency] = {first: history?.first || from, last: to, values: {...values, ...history?.values}};
      }
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      // The report remains usable and flags any operations that still lack an exchange rate.
    }
  }));
  return result;
}

export async function analyze(SQLite, bytes, source, archive) {
  const stamp = snapshotTime(source.name, source.modifiedTime);
  const asOf = localDate(stamp);
  const entries = readEntries(SQLite, bytes, asOf);
  const rates = await ratesFor(entries, archive);
  return {source: {...source, asOf: stamp.toISOString(), file: source.name}, months: monthlyData(entries, rates, asOf)};
}
