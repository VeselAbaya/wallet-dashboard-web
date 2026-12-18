import {adjacentMonth, analyze, maxBackupBytes} from "./analytics.mjs?v=income-details";
import {downloadBackup, folderId, googleToken, listBackups} from "./drive.mjs?v=backup-picker";

const byId = id => document.getElementById(id);
const money = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB", maximumFractionDigits: 0 });
const netMoney = new Intl.NumberFormat("ru-RU", {
  style: "currency", currency: "RUB", minimumFractionDigits: 0, maximumFractionDigits: 2, signDisplay: "exceptZero",
});
const percent = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });
const shortNumber = new Intl.NumberFormat("ru-RU", { notation: "compact", maximumFractionDigits: 1 });
const monthLong = new Intl.DateTimeFormat("ru-RU", { month: "long", year: "numeric", timeZone: "UTC" });
const monthShort = new Intl.DateTimeFormat("ru-RU", { month: "short", timeZone: "UTC" });
const snapshotDate = new Intl.DateTimeFormat("ru-RU", { dateStyle: "long", timeZone: "Europe/Moscow" });
const reportDate = new Intl.DateTimeFormat("ru-RU", {dateStyle: "long", timeZone: "UTC"});
const colors = { ink: "#1b2b26", muted: "#587067", grid: "#e5ebe5", selected: "#edf5ee",
  income: "#328368", expense: "#be6249", savings: "#536cb1" };
const state = {data: null, period: null, current: "", range: "12", allCategories: false, busy: false, access: null, followLatest: true};
const sharedConnection = new URLSearchParams(location.search).get("connection") === "shared";
const storagePrefix = sharedConnection ? "wallet-dashboard:shared" : "wallet-dashboard";
const settingsKey = storagePrefix + ":drive-v1";
const savingsKey = storagePrefix + ":savings-accounts-v1";
const defaults = {
  client: sharedConnection
    ? "504234851225-0vrun1r3g78itbah0pvsi1blkhil8i18.apps.googleusercontent.com"
    : "678081678412-igp9u2ql1ndm2fq3iec274j461tfbh0d.apps.googleusercontent.com",
  folder: "",
};
let settings = defaults;
let preferredSavings = null;
let useDefaultSavings = true;
let previouslyConnected = false;
let googleReady;
let engine;
let archivedRates;
let lastCheck = 0;
let driveChoices = [];
let choiceRequest;
try {
  const saved = JSON.parse(localStorage.getItem(settingsKey));
  settings = {...defaults, ...saved};
  previouslyConnected = Boolean(saved?.client);
}
catch (error) { if (!(error instanceof Error)) throw error; }
try {
  const saved = JSON.parse(localStorage.getItem(savingsKey));
  if (Array.isArray(saved)) preferredSavings = new Set(saved.filter(id => typeof id === "string"));
} catch (error) { if (!(error instanceof Error)) throw error; }
const charts = Object.entries({amount: byId("amount-chart"), net: byId("net-chart"), rate: byId("rate-chart")});
const monthDate = key => new Date(key + "-01T00:00:00Z");
const monthName = key => monthLong.format(monthDate(key)).replace(" г.", "");
const rateText = rate => rate === null ? "—" : percent.format(rate) + "%";

function setText(id, value) { byId(id).textContent = value; }

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function sourceStatus() {
  const {source} = state.data;
  setText("source", source.kind === "drive" ? "Google Drive" : "Файл Wallet");
  byId("source").dataset.source = source.kind;
  setText("as-of", "Операции по " + snapshotDate.format(new Date(source.asOf)));
  setText("backup-name", source.file);
  byId("backup-name").hidden = false;
  byId("backup-open").hidden = false;
  byId("refresh").hidden = source.kind !== "drive" && !state.access;
  setText("refresh", state.followLatest ? "Обновить" : "Свежий бэкап");
  showIssue("");
}

function setupGoogle() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  googleReady ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    const timer = setTimeout(() => finish(new Error("Google пока не загрузился.")), 8000);
    function finish(error) {
      clearTimeout(timer);
      if (error) {
        script.remove();
        reject(error);
      } else {
        resolve();
      }
    }
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.addEventListener("load", () => finish(), {once: true});
    script.addEventListener("error", () => finish(new Error("Не удалось загрузить вход Google.")), {once: true});
    document.head.append(script);
  }).catch(error => {
    googleReady = null;
    throw error;
  });
  return googleReady;
}

async function browserAnalysis(bytes, source) {
  engine ??= window.initSqlJs({locateFile: filename => new URL("./vendor/" + filename, import.meta.url).href});
  archivedRates ??= fetch(new URL("./rates.json", import.meta.url)).then(response => response.ok ? response.json() : {});
  const [sqlite, archive] = await Promise.all([engine, archivedRates]);
  return analyze(sqlite, bytes, source, archive);
}

async function busy(task, reportError = showIssue) {
  if (state.busy) return;
  state.busy = true;
  const controls = ["refresh", "source-open", "empty-file", "empty-setup", "backup-open", "backup-actions", "backup-close"].map(byId);
  const enabled = controls.filter(control => !control.disabled);
  for (const control of enabled) control.disabled = true;
  const pickerOpen = byId("backup-dialog").open;
  byId("backup-progress").hidden = !pickerOpen;
  try { await task(); }
  catch (error) { reportError(error.message || "Не удалось открыть бэкап."); }
  finally {
    state.busy = false;
    byId("backup-progress").hidden = true;
    for (const control of enabled) control.disabled = false;
  }
}

function validDriveAccess() {
  return state.access?.expiresAt > Date.now();
}

async function readDriveBackup(file, signal, followLatest) {
  if (+file.size > maxBackupBytes) throw new Error("Выбери бэкап Wallet размером до 32 МБ.");
  try {
    const bytes = await downloadBackup(state.access.value, file.id, signal);
    await displayBackup(bytes, {...file, kind: "drive"}, followLatest);
  } catch (error) {
    if (error.status === 401) state.access = null;
    throw error;
  }
}

async function refresh() {
  if (!validDriveAccess()) {
    openSource();
    setSourceError("Подключи Google Drive, чтобы обновить бэкап.");
    return;
  }
  await busy(async () => {
    lastCheck = Date.now();
    const signal = AbortSignal.timeout(25000);
    try {
      const [file] = await listBackups(state.access.value, settings.folder, signal);
      const source = state.data?.source;
      if (source?.kind === "drive" && source.id === file.id && source.modifiedTime === file.modifiedTime) {
        state.followLatest = true;
        sourceStatus();
        return;
      }
      await readDriveBackup(file, signal, true);
    } catch (error) {
      if (error.status === 401) state.access = null;
      throw error;
    }
  });
}

async function openFile(file) {
  if (!file) return;
  setBackupError("");
  await busy(async () => {
    if (file.size > maxBackupBytes) throw new Error("Выбери бэкап Wallet размером до 32 МБ.");
    const input = {name: file.name, modifiedTime: file.lastModified, kind: "local"};
    await displayBackup(await file.arrayBuffer(), input, false);
    byId("backup-dialog").close();
  }, setBackupError);
}

async function displayBackup(bytes, source, followLatest) {
  const result = await browserAnalysis(bytes, source);
  const previous = state.current === state.period?.months.at(-1)?.key ? "" : state.current;
  state.followLatest = followLatest;
  applyData(result, previous);
}

function showIssue(message) {
  setText("issue", message || "");
  byId("issue").hidden = !message;
}

function applyData(data, preferred = "") {
  state.data = data;
  sourceStatus();
  for (const input of byId("period-form").querySelectorAll('input[type="date"]')) {
    input.min = data.bounds.from;
    input.max = data.bounds.to;
  }
  byId("empty").hidden = true;
  byId("dashboard").hidden = false;
  renderPeriod(preferred);
}

function selectedDates() {
  const {from: first, to: latest} = state.data.bounds;
  if (typeof state.range === "object") {
    const from = state.range.from < first ? first : state.range.from;
    const to = state.range.to > latest ? latest : state.range.to;
    if (from <= to) return {from, to};
    state.range = "12";
  }
  let from = first;
  if (state.range === "year") from = latest.slice(0, 4) + "-01-01";
  if (state.range === "6" || state.range === "12") {
    from = adjacentMonth(latest.slice(0, 7), 1 - Number(state.range)) + "-01";
  }
  return {from: from < first ? first : from, to: latest};
}

function renderPeriod(preferred) {
  const {from, to} = selectedDates();
  const {months, totals} = state.data.summarize(from, to, preferredSavings);
  state.period = {from, to, months, totals};
  byId("period-from").value = from;
  byId("period-to").value = to;
  byId("period-error").hidden = true;
  for (const choice of document.querySelectorAll("[data-range]")) {
    choice.setAttribute("aria-pressed", String(choice.dataset.range === state.range));
  }
  setText("period-income", money.format(totals.income));
  setText("period-expense", money.format(totals.expense));
  setText("period-rate", rateText(totals.rate));
  setText("period-rate-note", totals.missingIncomeFx ? "Часть доходов без курса"
    : totals.rate === null ? "За период нет доходов"
    : !months[0].savings.length ? "Сберегательные счета не выбраны"
    : money.format(totals.saved) + " на сберегательные счета");

  const select = byId("active-month");
  select.replaceChildren(...months.slice().reverse().map(month => {
    const option = element("option", monthLabel(month));
    option.value = month.key;
    return option;
  }));
  state.current = months.some(month => month.key === preferred) ? preferred : months.at(-1).key;
  select.value = state.current;
  state.allCategories = false;
  renderMonth();
}

function monthLabel(month) {
  const name = monthName(month.key);
  if (!month.partial) return name;
  if (month.fromDay === 1) return name + " · по " + month.toDay + "-е";
  return name + (month.fromDay === month.toDay ? " · " + month.fromDay + "-е" : " · " + month.fromDay + "–" + month.toDay);
}

function currentMonth() {
  return state.period?.months.find(month => month.key === state.current);
}

function deltaNote(month, field) {
  const previous = month.comparison;
  if (!previous || previous[field] === 0 || previous.missingFx || month.missingFx) {
    return month.partial ? "За выбранные даты месяца" : "За выбранный месяц";
  }
  const delta = 100 * (month[field] / previous[field] - 1);
  const number = (delta > 0 ? "+" : delta < 0 ? "−" : "") + percent.format(Math.abs(delta)) + "%";
  let period = " к прошлому месяцу";
  if (previous.partial) {
    if (previous.fromDay === previous.toDay) period = " к " + previous.fromDay + "-му числу прошлого месяца";
    else if (previous.fromDay === 1) period = " к первым " + previous.toDay + " дн. прошлого месяца";
    else period = " к " + previous.fromDay + "–" + previous.toDay + " числам прошлого месяца";
  }
  return number + period;
}

function renderMonth() {
  const m = currentMonth();
  if (!m) return;
  setText("income", money.format(m.income));
  setText("expense", money.format(m.expense));
  setText("rate", rateText(m.rate));
  setText("income-note", deltaNote(m, "income"));
  setText("expense-note", deltaNote(m, "expense"));
  setText("rate-note", money.format(m.saved) + " на сберегательные счета");
  setText("income-period", monthLabel(m));
  setText("spending-period", monthLabel(m));
  renderLists(m);
  renderTrend();
}

function selectMonth(key) {
  if (key === state.current || !state.period?.months.some(month => month.key === key)) return;
  state.current = key;
  state.allCategories = false;
  byId("active-month").value = key;
  renderMonth();
}

function breakdownRow(name, amount, max, share) {
  const line = element("div", undefined, "row-line");
  const amountLabel = element("strong", money.format(amount));
  let value = amountLabel;
  if (share !== undefined) {
    value = element("div", undefined, "row-values");
    value.append(amountLabel, element("small", rateText(share), "row-share"));
  }
  line.append(element("span", name), value);
  const progress = element("progress");
  progress.max = max > 0 ? max : 1;
  progress.value = amount;
  progress.setAttribute("aria-label", name);
  const row = element("div", undefined, "breakdown-row");
  row.append(line, progress);
  return row;
}

function renderLists(month) {
  const incomes = month.incomeCategories.filter(item => item.amount > 0);
  const incomeList = byId("income-categories");
  incomeList.replaceChildren(...incomes.map(({name, amount}) =>
    breakdownRow(name, amount, month.income, 100 * amount / month.income)));
  if (!incomes.length) {
    incomeList.append(element("p", month.missingIncomeFx ? "Нет доходов с доступным курсом." : "За выбранные даты доходов нет."));
  }
  byId("income-categories-note").hidden = !month.missingIncomeFx || !incomes.length;

  const categories = month.categories.filter(item => item.amount > 0);
  const show = state.allCategories ? categories : categories.slice(0, 5);
  const list = byId("categories");
  list.replaceChildren(...show.map(item => breakdownRow(item.name, item.amount, categories[0].amount)));
  if (!show.length) list.append(element("p", "Расходов за этот месяц нет.", "quiet"));
  byId("more-categories").hidden = categories.length <= 5;
  setText("more-categories", state.allCategories ? "Показать меньше" : "Все категории");
  byId("more-categories").setAttribute("aria-expanded", String(state.allCategories));
  const savings = byId("savings");
  savings.replaceChildren(...month.savings.map(account =>
    breakdownRow(account.name + " · " + account.currency, account.amount, month.saved)));
  if (!month.savings.length) savings.append(element("p", "Выбери счета в карточке нормы сбережений.", "quiet"));
}

function updateSavingsCount() {
  const count = byId("account-choices").querySelectorAll("input:checked").length;
  setText("savings-selection-count", "Выбрано " + count + " из " + state.data.accounts.length);
}

function openSavings() {
  useDefaultSavings = preferredSavings === null;
  const choices = state.data.accounts.map(account => {
    const row = element("label", undefined, "account-choice");
    const checkbox = element("input");
    checkbox.type = "checkbox";
    checkbox.value = account.id;
    checkbox.checked = useDefaultSavings ? account.defaultSavings : preferredSavings.has(account.id);
    row.append(checkbox, element("span", account.name), element("small", account.currency));
    return row;
  });
  byId("account-choices").replaceChildren(...choices);
  updateSavingsCount();
  byId("savings-dialog").showModal();
}

function renderTrend() {
  const {months: rows, from, to, totals} = state.period;
  const fromLabel = reportDate.format(new Date(from + "T00:00:00Z"));
  const toLabel = reportDate.format(new Date(to + "T00:00:00Z"));
  setText("trend-range", from === to ? fromLabel : fromLabel + " — " + toLabel);
  const details = [];
  if (rows.some(month => month.partial)) details.push("Неполные месяцы рассчитаны по выбранным датам.");
  if (totals.missingFx) details.push("Операции без доступного курса: " + totals.missingFx + ". Для таких месяцев суммы могут быть неполными.");
  setText("chart-note", details.join(" "));
  byId("table").replaceChildren(...rows.slice().reverse().map(month => {
    const tr = element("tr", undefined, month.key === state.current ? "selected" : "");
    const monthCell = element("th");
    monthCell.scope = "row";
    const button = element("button", monthLabel(month), "table-month");
    button.type = "button";
    button.addEventListener("click", () => selectMonth(month.key));
    monthCell.append(button);
    const netCell = element("td", netMoney.format(month.net), "net-value");
    netCell.dataset.sign = Math.sign(month.net);
    tr.append(monthCell, element("td", money.format(month.income)), element("td", money.format(month.expense)),
      netCell, element("td", money.format(month.saved)), element("td", rateText(month.rate)));
    return tr;
  }));
  drawCharts();
}

function canvasFrame(canvas) {
  const { width, height } = canvas.getBoundingClientRect();
  if (!width || !height) return null;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext("2d");
  ctx.scale(ratio, ratio);
  ctx.font = "12px -apple-system, system-ui, sans-serif";
  return { ctx, width, height };
}

function roundedScale(maximum, minimum = 0) {
  const raw = (maximum - minimum) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(raw || 1));
  const coefficient = [1, 2, 2.5, 5, 10].find(candidate => candidate * magnitude >= raw);
  const step = Math.max(1, coefficient * magnitude);
  const bottom = step * Math.floor(minimum / step);
  return {step, bottom, top: Math.max(bottom + step * 2, step * Math.ceil(maximum / step))};
}

function chartScale(rows, mode) {
  if (mode === "rate") {
    const upperHalf = rows.some(row => row.rate > 50);
    return {step: upperHalf ? 25 : 10, bottom: 0, top: upperHalf ? 100 : 50};
  }
  if (mode === "net") {
    const values = rows.map(row => row.net);
    return roundedScale(Math.max(0, ...values), Math.min(0, ...values));
  }
  return roundedScale(Math.max(...rows.map(row => Math.max(row.income, row.expense))));
}

function drawChart(canvas, rows, mode) {
  const frame = canvasFrame(canvas);
  if (!frame) return;
  const { ctx, width, height } = frame;
  const isRate = mode === "rate";
  const left = 65;
  const right = 10;
  const top = 14;
  const bottom = height - (mode === "amount" ? 8 : 25);
  const stride = (width - left - right) / rows.length;
  const scale = chartScale(rows, mode);
  const x = index => left + stride * (index + 0.5);
  const y = number => bottom - (bottom - top) * (number - scale.bottom) / (scale.top - scale.bottom);
  const active = rows.findIndex(row => row.key === state.current);
  if (active >= 0) {
    ctx.fillStyle = colors.selected;
    ctx.fillRect(x(active) - stride / 2, top, stride, bottom - top);
  }

  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  for (let tick = scale.bottom; tick <= scale.top + scale.step * 0.001; tick += scale.step) {
    const line = y(tick);
    ctx.strokeStyle = mode === "net" && tick === 0 ? colors.muted : colors.grid;
    ctx.beginPath(); ctx.moveTo(left, line); ctx.lineTo(width - right, line); ctx.stroke();
    ctx.fillStyle = colors.muted;
    ctx.fillText(isRate ? tick + "%" : shortNumber.format(tick), left - 6, line);
  }

  if (isRate) {
    ctx.strokeStyle = colors.savings;
    ctx.lineWidth = 2;
    ctx.beginPath();
    let connected = false;
    rows.forEach((row, i) => {
      if (row.rate === null) { connected = false; return; }
      if (connected) ctx.lineTo(x(i), y(row.rate)); else ctx.moveTo(x(i), y(row.rate));
      connected = true;
    });
    ctx.stroke();
    rows.forEach((row, i) => {
      if (row.rate === null || (rows.length > 30 && active !== i && !row.partial)) return;
      ctx.fillStyle = row.partial ? "#fff" : colors.savings;
      ctx.beginPath(); ctx.arc(x(i), y(row.rate), i === active ? 4.7 : 3.2, 0, Math.PI * 2); ctx.fill();
      if (row.partial) ctx.stroke();
    });
  } else if (mode === "net") {
    const bar = Math.max(1, Math.min(28, stride * 0.62));
    const baseline = y(0);
    rows.forEach((row, i) => {
      ctx.globalAlpha = row.partial ? 0.57 : 1;
      ctx.fillStyle = row.net < 0 ? colors.expense : colors.income;
      const end = y(row.net);
      ctx.fillRect(x(i) - bar / 2, Math.min(baseline, end), bar, Math.abs(baseline - end));
    });
    ctx.globalAlpha = 1;
  } else {
    const bar = Math.max(1, Math.min(20, stride * 0.32));
    rows.forEach((row, i) => {
      ctx.globalAlpha = row.partial ? 0.57 : 1;
      ctx.fillStyle = colors.income;
      ctx.fillRect(x(i) - bar - 1, y(row.income), bar, bottom - y(row.income));
      ctx.fillStyle = colors.expense;
      ctx.fillRect(x(i) + 1, y(row.expense), bar, bottom - y(row.expense));
    });
    ctx.globalAlpha = 1;
  }
  if (mode !== "amount") {
    ctx.textAlign = "center";
    ctx.fillStyle = colors.muted;
    const labelEvery = Math.max(1, Math.ceil(37 / stride));
    rows.forEach((row, i) => {
      if ((rows.length - 1 - i) % labelEvery !== 0) return;
      const label = rows.length > 24 ? row.key.slice(2).replace("-", "/") : monthShort.format(monthDate(row.key)).replace(".", "");
      ctx.fillText(label, x(i), bottom + 15);
    });
  }
  canvas.chartArea = { left, stride, rows };
}

function drawCharts() {
  const rows = state.period?.months;
  if (!rows?.length) return;
  for (const [mode, canvas] of charts) drawChart(canvas, rows, mode);
}

function setSourceError(value) {
  setText("source-error", value);
  byId("source-error").hidden = !value;
}

function openSource() {
  setupGoogle().catch(() => {});
  const source = state.data?.source;
  setText("source-summary", source?.file ? "Открыт файл " + source.file : "Бэкап пока не выбран.");
  byId("google-client").value = settings.client || "";
  byId("google-folder").value = settings.folder || "";
  setSourceError("");
  if (!byId("source-dialog").open) byId("source-dialog").showModal();
}

function setBackupError(message) {
  setText("backup-error", message);
  byId("backup-error").hidden = !message;
}

function setBackupStatus(message) {
  setText("backup-drive-status", message);
  byId("backup-drive-status").hidden = !message;
}

async function loadBackupChoices() {
  choiceRequest?.abort();
  driveChoices = [];
  byId("backup-drive-form").hidden = true;
  byId("backup-retry").hidden = true;
  byId("backup-connect").hidden = validDriveAccess();
  if (!validDriveAccess()) {
    setBackupStatus("Подключи Google Drive, чтобы выбрать файл из папки с бэкапами.");
    return;
  }
  const request = new AbortController();
  choiceRequest = request;
  setBackupStatus("Загружаю список бэкапов…");
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(25000)]);
    const files = await listBackups(state.access.value, settings.folder, signal);
    if (request.signal.aborted) return;
    driveChoices = files;
    const select = byId("backup-drive-file");
    const placeholder = element("option", "Выбери файл");
    placeholder.value = "";
    select.replaceChildren(placeholder);
    for (const file of files) {
      const option = element("option", file.name);
      option.value = file.id;
      select.add(option);
    }
    const active = state.data?.source.id;
    select.value = files.some(file => file.id === active) ? active : "";
    setBackupStatus("");
    byId("backup-drive-form").hidden = false;
  } catch (error) {
    if (request.signal.aborted) return;
    if (error.status === 401) state.access = null;
    byId("backup-connect").hidden = validDriveAccess();
    byId("backup-retry").hidden = !validDriveAccess();
    setBackupStatus(error.name === "TimeoutError" ? "Google Drive не ответил вовремя." : error.message);
  }
}

function openBackupPicker() {
  setBackupError("");
  byId("backup-dialog").showModal();
  loadBackupChoices();
  setupGoogle().catch(() => {});
}

byId("refresh").addEventListener("click", refresh);
byId("source-open").addEventListener("click", openSource);
byId("empty-setup").addEventListener("click", async () => {
  if (validDriveAccess()) {
    await refresh();
    return;
  }
  if (!settings.client || !window.google?.accounts?.oauth2) {
    openSource();
    return;
  }
  const button = byId("empty-setup");
  button.disabled = true;
  try {
    await connectDrive(settings.client, settings.folder);
  } catch (error) {
    showIssue(error.message);
  } finally {
    button.disabled = false;
  }
});
byId("empty-file").addEventListener("click", openBackupPicker);
byId("backup-open").addEventListener("click", openBackupPicker);
byId("backup-close").addEventListener("click", () => byId("backup-dialog").close());
byId("backup-dialog").addEventListener("cancel", event => {
  if (state.busy) event.preventDefault();
});
byId("backup-dialog").addEventListener("close", () => {
  if (!byId("backup-dialog").open) choiceRequest?.abort();
});
byId("backup-local").addEventListener("click", () => byId("backup-file").click());
byId("backup-file").addEventListener("change", event => {
  openFile(event.target.files[0]);
  event.target.value = "";
});
byId("backup-retry").addEventListener("click", loadBackupChoices);
byId("backup-connect").addEventListener("click", async () => {
  const button = byId("backup-connect");
  setBackupError("");
  button.disabled = true;
  try {
    await connectDrive(settings.client, settings.folder, {picker: true});
  } catch (error) {
    setBackupError(error.message);
    setupGoogle().catch(() => {});
  } finally {
    button.disabled = false;
  }
});
byId("backup-drive-form").addEventListener("submit", async event => {
  event.preventDefault();
  setBackupError("");
  if (!validDriveAccess()) {
    await loadBackupChoices();
    return;
  }
  const file = driveChoices.find(file => file.id === byId("backup-drive-file").value);
  if (!file) return;
  await busy(async () => {
    await readDriveBackup(file, AbortSignal.timeout(25000), false);
    byId("backup-dialog").close();
  }, message => {
    setBackupError(message);
    if (!validDriveAccess()) loadBackupChoices();
  });
});
byId("source-close").addEventListener("click", () => byId("source-dialog").close());
byId("active-month").addEventListener("change", event => selectMonth(event.target.value));
byId("more-categories").addEventListener("click", () => {
  state.allCategories = !state.allCategories;
  renderLists(currentMonth());
});
async function connectDrive(client, folder, options) {
  const access = await googleToken(client, options);
  settings = {client, folder};
  try { localStorage.setItem(settingsKey, JSON.stringify(settings)); }
  catch (error) { if (!(error instanceof Error)) throw error; }
  state.access = access;
  if (options?.picker) {
    if (byId("backup-dialog").open) await loadBackupChoices();
    return;
  }
  byId("source-dialog").close();
  await refresh();
}

async function resumeDrive() {
  const controls = ["empty-setup", "empty-file", "source-open"].map(byId);
  setText("as-of", "Проверяю свежий бэкап в Google Drive…");
  for (const control of controls) control.disabled = true;
  try {
    await setupGoogle();
    await connectDrive(settings.client, settings.folder, {silent: true});
    if (!state.data) setText("as-of", "Выбери источник данных");
  } catch (error) {
    if (error.code === "popup_failed_to_open") {
      setText("as-of", "Браузер заблокировал автоматический вход");
      showIssue("Разреши всплывающие окна для этого сайта или нажми «Подключить Google Drive».");
    } else {
      setText("as-of", "Подтверди вход в Google Drive, чтобы загрузить свежий бэкап");
    }
  } finally {
    for (const control of controls) control.disabled = false;
  }
}

byId("source-form").addEventListener("submit", async event => {
  event.preventDefault();
  const submit = event.submitter;
  submit.disabled = true;
  setSourceError("");
  try {
    const client = byId("google-client").value.trim();
    if (!/^[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(client)) {
      throw new Error("Вставь идентификатор веб-клиента Google, который заканчивается на apps.googleusercontent.com.");
    }
    await connectDrive(client, folderId(byId("google-folder").value));
  } catch (error) {
    setSourceError(error.message);
  } finally {
    submit.disabled = false;
  }
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.followLatest && state.data?.source.kind === "drive" && validDriveAccess()
      && !byId("backup-dialog").open && Date.now() - lastCheck > 60000) refresh();
});
for (const button of document.querySelectorAll("[data-range]")) {
  button.addEventListener("click", () => {
    state.range = button.dataset.range;
    renderPeriod(state.current);
  });
}
byId("period-form").addEventListener("submit", event => {
  event.preventDefault();
  const from = byId("period-from").value, to = byId("period-to").value;
  if (from > to) {
    setText("period-error", "Дата начала должна быть раньше даты окончания или совпадать с ней.");
    byId("period-error").hidden = false;
    return;
  }
  state.range = {from, to};
  renderPeriod(state.current);
});
byId("period-form").addEventListener("input", () => { byId("period-error").hidden = true; });
byId("savings-open").addEventListener("click", openSavings);
byId("savings-close").addEventListener("click", () => byId("savings-dialog").close());
byId("account-choices").addEventListener("change", () => {
  useDefaultSavings = false;
  updateSavingsCount();
});
byId("savings-default").addEventListener("click", () => {
  const defaults = new Set(state.data.accounts.filter(account => account.defaultSavings).map(account => account.id));
  for (const checkbox of byId("account-choices").querySelectorAll("input")) {
    checkbox.checked = defaults.has(checkbox.value);
  }
  useDefaultSavings = true;
  updateSavingsCount();
});
byId("savings-form").addEventListener("submit", event => {
  event.preventDefault();
  const checked = [...byId("account-choices").querySelectorAll("input:checked")];
  preferredSavings = useDefaultSavings ? null : new Set(checked.map(checkbox => checkbox.value));
  try {
    if (preferredSavings === null) localStorage.removeItem(savingsKey);
    else localStorage.setItem(savingsKey, JSON.stringify([...preferredSavings]));
  } catch (error) { if (!(error instanceof Error)) throw error; }
  byId("savings-dialog").close();
  renderPeriod(state.current);
});
for (const [, canvas] of charts) {
  canvas.addEventListener("click", event => {
    if (!canvas.chartArea) return;
    const { left, stride, rows } = canvas.chartArea;
    const x = event.clientX - canvas.getBoundingClientRect().left;
    const row = rows[Math.floor((x - left) / stride)];
    if (row) selectMonth(row.key);
  });
}
new ResizeObserver(drawCharts).observe(byId("amount-chart"));
if (previouslyConnected) resumeDrive();
else if (settings.client) setupGoogle().catch(() => {});
