// SCREENS: what the user sees and does.
const el = id => document.getElementById(id);
let items = [], sales = [], cancelled = [], payments = [], role = "staff", cancelId = null;
let team = [], showSeller = false, additions = [];
let itemCosts = [], saleCosts = [], closings = [], editId = null;
let cart = [], lastReceipt = null; // items waiting to be saved as one sale, and the last one saved
let businessPhone = "", businessAddress = "";
let platform = null, codes = [], requests = [];
const opened = new Set(); // rows whose options are showing
let offline = false, syncing = Promise.resolve({});
let isPlatform = null, lastLoad = 0, loading = Promise.resolve(), nextLoad = null;

// Loads never run on top of each other. Calls made while one is running share the next one.
function load() {
  if (!nextLoad) {
    nextLoad = loading.catch(() => {}).then(() => { nextLoad = null; return loadNow(); });
    loading = nextLoad;
  }
  return nextLoad;
}

async function loadNow() {
  // everything is asked for at the same time, which is much quicker on a slow network
  const [shops, members, admin, i, s, p, a, ic, sc, dc, cr] = await Promise.all([
    api("shops?select=id,name,phone,address,show_seller,paid_until"), api("members?select=user_id,role,name,email,active"),
    isPlatform ?? api("rpc/is_platform_admin", {}),
    readAll("items", "name,id"), readAll("sales", "id"), readAll("repayments", "id"), readAll("stock_additions", "id"),
    readAll("item_costs", "item_id"), readAll("sale_costs", "sale_id"), readAll("day_closings", "id"), readAll("cancel_requests", "id")]);
  if (!shops.length) {
    localStorage.removeItem("offline");
    el("app").hidden = true;
    el("opening").hidden = true;
    el("login").hidden = false;
    throw new Error("This login is switched off or not linked to a shop.");
  }
  const me = JSON.parse(atob(session.access.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).sub;
  role = members.find(m => m.user_id === me)?.role || "staff";
  requests = cr;
  additions = a;
  itemCosts = ic;
  saleCosts = sc;
  closings = dc;
  items = i;
  const all = s.map(x => ({ ...x, amount: Number(x.amount), date: x.created_at.slice(0, 10) }));
  sales = all.filter(x => !x.cancelled_at); // cancelled sales never count in totals
  cancelled = all.filter(x => x.cancelled_at);
  baskets = null;
  payments = p.map(x => ({ ...x, amount: Number(x.amount), date: x.created_at.slice(0, 10) }));
  // the platform owner can read every code; everyone else gets no platform page
  isPlatform = admin;
  [platform, codes] = admin ? await Promise.all([api("rpc/platform_shops", {}), api("invite_codes?select=code&used_at=is.null&order=created_at")]) : [null, []];
  el("shopName").textContent = shops[0].name;
  setOffline(false);
  el("stockForm").hidden = role !== "owner";
  team = members;
  const myName = members.find(m => m.user_id === me)?.name;
  el("who").textContent = (myName ? myName + " | " : "") + (role === "owner" ? "Admin" : "Staff");
  showSeller = shops[0].show_seller;
  el("settingsTab").hidden = role !== "owner";
  el("platformTab").hidden = !platform;
  el("reportTab").hidden = role !== "owner";
  showPlan(shops[0].paid_until);
  el("showSeller").value = showSeller ? "yes" : "no";
  businessPhone = shops[0].phone || "";
  businessAddress = shops[0].address || "";
  if (!el("businessForm").contains(document.activeElement)) { // do not overwrite what is being typed
    el("businessName").value = shops[0].name;
    el("businessPhone").value = businessPhone;
    el("businessAddress").value = businessAddress;
  }
  el("login").hidden = true;
  el("opening").hidden = true;
  el("app").hidden = false;
  // a small copy, so that selling still works without internet
  localStorage.setItem("offline", JSON.stringify({ me, role, shop: shops[0].name, phone: businessPhone, address: businessAddress, who: el("who").textContent, items }));
  lastLoad = Date.now();
  show();
}

// ---------- Selling without internet ----------
const noNetwork = error => error.message.startsWith("No connection");
const myId = () => JSON.parse(atob(session.access.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).sub;
const readQueue = () => JSON.parse(localStorage.getItem("queue") || "[]");
const writeQueue = queue => localStorage.setItem("queue", JSON.stringify(queue));
const myWaiting = () => readQueue().filter(q => !q.error && q.user === myId());
const linesOf = q => q.lines || [q]; // a waiting sale holds one item, or several
const waitingQty = id => readQueue().flatMap(linesOf).filter(l => l.item === id).reduce((t, l) => t + l.qty, 0);
const cartQty = id => cart.filter(l => l.item === id).reduce((t, l) => t + l.qty, 0);

function setOffline(value) {
  offline = value;
  el("offlineNote").hidden = !value;
  document.querySelectorAll("nav button[data-page]").forEach(b => b.hidden = value && b.dataset.page !== "salePage");
}

function goOffline() {
  const copy = JSON.parse(localStorage.getItem("offline") || "null");
  el("opening").hidden = true;
  if (!session || !copy || copy.me !== myId()) {
    el("login").hidden = !el("app").hidden;
    return toast("No internet. Connect once to start using this phone.", true);
  }
  items = copy.items;
  role = copy.role;
  businessPhone = copy.phone || "";
  businessAddress = copy.address || "";
  el("shopName").textContent = copy.shop;
  el("who").textContent = copy.who;
  el("login").hidden = true;
  el("app").hidden = false;
  setOffline(true);
  openPage("salePage");
  showSaleForm();
}

function openPage(id) {
  document.querySelectorAll("nav button[data-page]").forEach(t => {
    el(t.dataset.page).hidden = t.dataset.page !== id;
    if (t.dataset.page === id) t.setAttribute("aria-current", "page");
    else t.removeAttribute("aria-current");
  });
}

// Sends waiting sales one at a time. Each has its own ID, so none is saved twice.
function sendQueue() {
  syncing = syncing.catch(() => ({})).then(async () => {
    const results = {};
    for (const q of readQueue()) {
      if (!session || q.user !== myId() || q.error) continue;
      try {
        const who = { p_method: q.method, p_name: q.name, p_phone: q.phone, p_sold_at: q.at };
        const id = q.lines
          ? await api("rpc/record_basket", { p_basket: q.id, p_lines: q.lines.map(({ itemName, ...line }) => line), ...who })
          : await api("rpc/record_offline_sale", { p_client: q.id, p_item: q.item, p_qty: q.qty, p_price: q.price, ...who });
        // take it off the stock shown here at once, without waiting for the next load
        linesOf(q).forEach(l => { const item = items.find(i => i.id === l.item); if (item) item.qty -= l.qty; });
        const copy = JSON.parse(localStorage.getItem("offline") || "null");
        if (copy) localStorage.setItem("offline", JSON.stringify({ ...copy, items }));
        writeQueue(readQueue().filter(x => x.id !== q.id));
        results[q.id] = { saleId: id };
      } catch (error) {
        // no network or server trouble: keep it and try later
        if (!error.status || [401, 408, 429].includes(error.status) || error.status >= 500) break;
        writeQueue(readQueue().map(x => x.id === q.id ? { ...x, error: error.message } : x));
        results[q.id] = { error: error.message };
      }
    }
    return results;
  });
  return syncing;
}

function showWaiting() {
  const queue = readQueue();
  el("waitingBox").hidden = !queue.length;
  el("waitingList").innerHTML = "";
  queue.forEach(q => {
    const note = q.error ? "\u26A0 Not sent: " + q.error : q.user !== myId() ? "Log in as the person who sold it to send" : "Waiting for internet";
    row(el("waitingList"), [`${linesOf(q).map(l => `${l.qty} x ${l.itemName}`).join(", ")} (${q.method})`,
      money(linesOf(q).reduce((t, l) => t + l.qty * l.price, 0))], note, 0);
    if (role !== "owner" || !q.error) return;
    const button = make("button", "Remove", el("waitingList").lastChild.children[0]);
    button.type = "button";
    button.className = "small";
    button.addEventListener("click", () => {
      if (!confirm("Remove this unsent sale? It will not be in your records.")) return;
      writeQueue(readQueue().filter(x => x.id !== q.id));
      showSaleForm();
    });
  });
}

// Try again, including sales that were refused before
async function syncAndReload(retry) {
  if (retry) writeQueue(readQueue().map(({ error, ...q }) => q));
  const results = await sendQueue();
  if (Object.values(results).some(r => r.saleId)) toast("Waiting sales sent");
  await load();
}

// ---------- Helpers ----------
let toastTimer;
function toast(text, bad) {
  el("toast").textContent = (bad ? "\u26A0 " : "\u2713 ") + text;
  el("toast").className = bad ? "bad" : "";
  el("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el("toast").hidden = true, bad ? 6000 : 2500);
}
const money = n => "GH¢" + n.toFixed(2);
const total = (list, method) => list.filter(x => !method || x.method === method).reduce((t, x) => t + x.amount, 0);
const today = () => new Date().toISOString().slice(0, 10); // Ghana time is UTC
const niceDate = d => new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

function make(tag, text, parent) {
  const node = document.createElement(tag);
  node.textContent = text;
  parent.appendChild(node);
  return node;
}
function row(parent, cells, note, noteAt) {
  const tr = make("tr", "", parent);
  cells.forEach((text, i) => {
    const td = make("td", text, tr);
    if (note && i === noteAt) make("small", note, td);
  });
}
function personName(id) {
  const m = team.find(x => x.user_id === id);
  return m?.name || (m?.role === "owner" ? "Admin" : "Staff");
}
// A WhatsApp link. With no phone number, WhatsApp asks who to send to.
function whatsApp(link, phone, message) {
  link.href = `https://wa.me/${phone ? "233" + phone.slice(1) : ""}?text=${encodeURIComponent(message)}`;
  link.target = "_blank";
  link.rel = "noopener";
}
// How messages to customers name the business
const businessSign = () => el("shopName").textContent + (businessPhone ? `, Tel: ${businessPhone}` : "");
// the number printed on the receipt: items sold together share the first one, even if one is cancelled
let baskets = null; // the lines of each basket, worked out once after every load
function basketOf(id) {
  if (!baskets) {
    baskets = new Map();
    [...sales, ...cancelled].filter(x => x.basket_id).forEach(x => {
      if (!baskets.has(x.basket_id)) baskets.set(x.basket_id, []);
      baskets.get(x.basket_id).push(x);
    });
  }
  return baskets.get(id) || [];
}
const receiptNo = s => s.basket_id ? Math.min(...basketOf(s.basket_id).map(x => x.id)) : s.id;
const countSales = list => new Set(list.map(s => s.basket_id || s.id)).size;
// a sale just saved carries its own lines; an older one is looked up
const receiptLines = s => s.lines || (s.basket_id ? basketOf(s.basket_id).filter(x => !x.cancelled_at) : [s]);
const receiptTotal = s => receiptLines(s).reduce((t, l) => t + l.amount, 0);

function receipt(link, s) {
  const number = s.lines ? s.id : receiptNo(s);
  whatsApp(link, s.customer_phone, [
    el("shopName").textContent,
    ...(businessAddress ? [businessAddress] : []),
    ...(businessPhone ? [`Tel: ${businessPhone}`] : []),
    ...(number ? [`Receipt No. ${number}`] : []), // a sale not yet sent has no number
    `${niceDate(s.created_at)}, ${s.created_at.slice(11, 16)}`,
    ...receiptLines(s).map(l => `${l.qty} x ${l.item_name} at ${money(Number(l.price))}`),
    `Total: ${money(receiptTotal(s))}`,
    s.method === "Credit" ? "Bought on credit" : `Paid by ${s.method}`,
    "Thank you.",
    "Powered by Akontaa"
  ].join("\n"));
}

// Rows of Item, Qty, Price, Amount, for the receipt and for checking a sale
function itemRows(body, lines) {
  el(body).innerHTML = "";
  lines.forEach(l => row(el(body), [l.item_name, l.qty, Number(l.price).toFixed(2), (l.qty * l.price).toFixed(2)]));
}

function openReceipt(s) {
  const number = s.lines ? s.id : receiptNo(s);
  const credit = s.method === "Credit";
  const total_ = receiptTotal(s);
  // what the customer owes now, when the app knows it (it may not without internet)
  let debt = null;
  if (credit && s.id) {
    const account = accounts().find(a => a.phone === s.customer_phone);
    const listed = [...sales, ...cancelled].some(x => x.id === s.id);
    debt = Math.max(0, (account?.left || 0) + (listed ? 0 : total_));
  }
  el("rShop").textContent = el("shopName").textContent;
  el("rAddress").textContent = businessAddress;
  el("rAddress").hidden = !businessAddress;
  el("rPhone").textContent = businessPhone ? `\u260E ${businessPhone}` : "";
  el("rPhone").hidden = !businessPhone;
  el("rNumber").textContent = number ? String(number).padStart(4, "0") : "Not sent yet";
  el("rDate").textContent = `${new Date(s.created_at).toLocaleDateString("en-GB", { timeZone: "UTC" })}, ${s.created_at.slice(11, 16)}`;
  el("rCustomer").textContent = s.customer_name || "";
  el("rCustomerRow").hidden = !s.customer_name;
  el("rCashier").textContent = s.cashier || personName(s.sold_by);
  itemRows("rItems", receiptLines(s));
  el("rTotal").textContent = money(total_);
  el("rPaid").textContent = money(credit ? 0 : total_);
  el("rBalanceLabel").textContent = debt === null ? "Balance / Debt owed" : "Total debt owed now";
  el("rBalance").textContent = money(credit ? debt ?? total_ : 0);
  el("rMethod").textContent = s.method;
  receipt(el("rShare"), s);
  document.body.classList.add("showReceipt");
  window.scrollTo(0, 0);
}
function closeReceipt() {
  document.body.classList.remove("showReceipt");
}

// Shows what is about to be saved and waits for Yes or No
function checkSale(lines, sale) {
  const box = el("checkSale");
  itemRows("checkItems", lines.map(l => ({ ...l, item_name: l.itemName })));
  el("checkTotal").textContent = money(lines.reduce((t, l) => t + l.qty * l.price, 0));
  el("checkMethod").textContent = sale.method === "Credit" ? `On credit: ${sale.name}, ${sale.phone}` : `Paid by ${sale.method}`;
  box.returnValue = "";
  box.showModal();
  return new Promise(done => box.addEventListener("close", () => done(box.returnValue === "yes"), { once: true }));
}

function options(select, list, blank) {
  const chosen = select.value;
  select.innerHTML = "";
  make("option", blank, select).value = "";
  list.forEach(([value, text]) => make("option", text, select).value = value);
  select.value = list.some(([value]) => value === chosen) ? chosen : "";
}

function inPeriod(period, date) {
  if (period === "all") return true;
  if (period === "range") {
    const from = el("recordFrom").value, to = el("recordTo").value;
    return (!from || date >= from) && (!to || date <= to);
  }
  if (period === "pick") return date.startsWith(el("month").value + "-");
  if (period === "month") return date.startsWith(today().slice(0, 7));
  const start = new Date();
  start.setUTCDate(start.getUTCDate() - (Number(period) - 1));
  return date >= start.toISOString().slice(0, 10) && date <= today();
}

// One entry per credit customer, identified by phone number
function accounts() {
  const all = new Map();
  sales.filter(s => s.method === "Credit").forEach(s => {
    const a = all.get(s.customer_phone) || { phone: s.customer_phone, name: s.customer_name, credit: 0, paid: 0 };
    a.credit += s.amount;
    all.set(a.phone, a);
  });
  payments.forEach(p => { if (all.has(p.customer_phone)) all.get(p.customer_phone).paid += p.amount; });
  return [...all.values()].map(a => ({ ...a, left: Math.round((a.credit - a.paid) * 100) / 100 }));
}

// ---------- Screens ----------
// Only the page being looked at is drawn, so the app stays quick as records grow
function show() {
  const screens = { homePage: showHome, salePage: showSaleForm, stockPage: showStock, debtPage: showDebts, repayPage: showRepayments,
    recordPage: showRecords, closingPage: showClosing, settingsPage: showStaff, platformPage: showPlatform, reportPage: showReport };
  showRequests();
  Object.entries(screens).forEach(([page, draw]) => { if (!el(page).hidden) draw(); });
}

// A small button that shows or hides the options for one row
function moreMenu(buttonCell, boxCell, key, label) {
  const toggle = make("button", "\u22EF", buttonCell);
  const box = make("div", "", boxCell);
  toggle.type = "button";
  toggle.className = "more";
  toggle.setAttribute("aria-label", "Options for " + label);
  box.className = "actions";
  const set = open => {
    box.hidden = !open;
    toggle.setAttribute("aria-expanded", open);
  };
  set(opened.has(key));
  toggle.addEventListener("click", () => {
    if (!opened.delete(key)) opened.add(key);
    set(opened.has(key));
  });
  return box;
}
function actionButton(text, parent, run, danger) {
  const button = make("button", text, parent);
  button.type = "button";
  button.className = danger ? "small" : "small plain";
  button.addEventListener("click", () => run(button));
  return button;
}

const when = date => `${niceDate(date)}, ${date.slice(11, 16)}`;
const waitingRequests = () => requests.filter(r => r.status === "waiting");

function showRequests() {
  const admin = role === "owner";
  const waiting = waitingRequests();
  el("approvalNote").hidden = !admin || !waiting.length;
  el("approvalNote").textContent = `${waiting.length} sale(s) waiting for your approval. Tap to view.`;
  el("requestBox").hidden = !admin || !waiting.length;
  el("requestList").innerHTML = "";
  if (admin) waiting.forEach(r => {
    const sale = sales.find(s => s.id === r.sale_id);
    if (!sale) return;
    const card = make("div", "", el("requestList"));
    card.className = "request";
    make("strong", `${sale.qty} x ${sale.item_name}, ${money(sale.amount)} (${sale.method})`, card);
    make("small", `Sold ${when(sale.created_at)}. Asked by ${personName(r.requested_by)}: ${r.reason}`, card);
    const answer = async (button, approve) => {
      if (!confirm(approve ? "Approve? The sale will be cancelled and the stock returned." : "Reject? The sale stays as it is.")) return;
      button.disabled = true;
      try {
        await api("rpc/decide_cancel", { p_request: r.id, p_approve: approve });
        toast(approve ? "Sale cancelled and stock returned" : "Request rejected");
        await load();
      } catch (error) {
        button.disabled = false;
        toast("Not saved. " + error.message, true);
      }
    };
    actionButton("Approve", card, b => answer(b, true), true);
    actionButton("Reject", card, b => answer(b, false));
  });

  const held = waiting.map(r => sales.find(s => s.id === r.sale_id)).filter(s => s && s.date === today());
  el("closeWaiting").hidden = !held.length;
  el("closeWaiting").textContent = `${held.length} cancellation request(s) from today still waiting: ` +
    `Cash ${money(total(held, "Cash"))}, MoMo ${money(total(held, "MoMo"))}. This may explain a difference.`;
}

el("year").textContent = new Date().getUTCFullYear(); // the footer year updates itself

// Month lists: this month back to January two years ago
["month", "reportMonth"].forEach(id => {
  const date = new Date(today().slice(0, 7) + "-01");
  const firstYear = date.getUTCFullYear() - 2;
  while (date.getUTCFullYear() >= firstYear) {
    make("option", date.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }), el(id)).value = date.toISOString().slice(0, 7);
    date.setUTCMonth(date.getUTCMonth() - 1);
  }
});

// ---------- Reports ----------
let reportRows = [];

function reportDates() {
  const period = el("reportPeriod").value;
  if (period === "range") {
    const from = el("reportFrom").value, to = el("reportTo").value;
    return { test: d => (!from || d >= from) && (!to || d <= to),
      label: `${from ? niceDate(from) : "Start"} to ${to ? niceDate(to) : "today"}` };
  }
  const now = today();
  const monthName = m => new Date(m + "-01").toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  if (period === "month" || period === "last" || period === "pick") {
    const before = new Date(now.slice(0, 7) + "-01");
    before.setUTCMonth(before.getUTCMonth() - 1);
    const month = period === "month" ? now.slice(0, 7) : period === "last" ? before.toISOString().slice(0, 7) : el("reportMonth").value;
    return { test: d => d.startsWith(month + "-"), label: monthName(month) };
  }
  if (period === "year") return { test: d => d.startsWith(now.slice(0, 4)), label: now.slice(0, 4) };
  return { test: d => inPeriod(period, d), label: { 1: "Today", 7: "Last 7 days", all: "All time" }[period] };
}

// Adds up sales that share the same item or the same seller, biggest amount first
function groupSales(list, key) {
  const groups = new Map();
  list.forEach(s => {
    const g = groups.get(s[key]) || { id: s[key], baskets: new Set(), count: 0, qty: 0, amount: 0, name: s.item_name };
    g.baskets.add(s.basket_id || s.id);
    g.count = g.baskets.size;
    g.qty += s.qty;
    g.amount += s.amount;
    groups.set(s[key], g);
  });
  return [...groups.values()].sort((a, b) => b.amount - a.amount);
}

const itemName = s => items.find(i => i.id === s.item_id)?.name || s.item_name;

function showReport() {
  if (role !== "owner") return;
  const period = el("reportPeriod").value;
  el("reportRange").hidden = period !== "range";
  el("reportMonth").hidden = period !== "pick";

  const hasStaff = team.length > 1; // one-person shops do not need a staff filter
  options(el("reportStaff"), team.map(m => [m.user_id, personName(m.user_id)]), "All staff");
  options(el("reportItem"), items.map(i => [i.id, i.name]), "All items");
  el("reportStaff").hidden = !hasStaff;
  el("reportStaffBox").hidden = !hasStaff;

  const dates = reportDates();
  const staff = el("reportStaff").value, item = el("reportItem").value, method = el("reportMethod").value;
  reportRows = sales.filter(s => dates.test(s.date) && (!staff || s.sold_by === staff) &&
    (!item || s.item_id === item) && (!method || s.method === method));
  const qty = reportRows.reduce((t, s) => t + s.qty, 0);
  const title = [el("shopName").textContent, dates.label,
    staff ? personName(staff) : hasStaff ? "All staff" : "",
    item ? items.find(i => i.id === item).name : "All items",
    method || "All payments"].filter(Boolean).join(" | ");

  el("reportTitle").textContent = title;
  el("reportTotal").textContent = money(total(reportRows));
  el("reportCount").textContent = countSales(reportRows);
  el("reportQty").textContent = qty;
  el("reportCash").textContent = money(total(reportRows, "Cash"));
  el("reportMomo").textContent = money(total(reportRows, "MoMo"));
  el("reportCredit").textContent = money(total(reportRows, "Credit"));
  // debt payments are not tied to an item or a sale type
  el("reportRepaidCard").hidden = Boolean(item || method);
  el("reportRepaid").textContent = money(total(payments.filter(p => dates.test(p.date) && (!staff || p.received_by === staff))));
  showProfit(reportRows, "reportProfitCard", "reportProfit", "reportProfitNote");

  const fill = (body, list, cells) => {
    el(body).innerHTML = "";
    if (!list.length) row(el(body), ["None found."]);
    list.forEach(x => row(el(body), cells(x)));
  };
  const byItem = groupSales(reportRows, "item_id");
  fill("reportByItem", byItem, g => [items.find(i => i.id === g.id)?.name || g.name, g.qty, g.amount.toFixed(2)]);
  fill("reportByStaff", groupSales(reportRows, "sold_by"), g => [personName(g.id), g.count, g.amount.toFixed(2)]);
  fill("reportList", [...reportRows].reverse(), s => [niceDate(s.date),
    `${itemName(s)} (${s.method}${hasStaff ? ", " + personName(s.sold_by) : ""})`, s.qty, s.amount.toFixed(2)]);

  const gone = cancelled.filter(s => dates.test(s.date) && (!staff || s.sold_by === staff) &&
    (!item || s.item_id === item) && (!method || s.method === method));
  el("reportCancelledTotal").textContent = `${gone.length} cancelled, ${money(total(gone))}. Not counted in the totals above.`;
  fill("reportCancelled", [...gone].reverse(), s => [niceDate(s.date),
    `${s.qty} x ${itemName(s)} (${s.method}). ${s.cancel_reason}. Sold by ${personName(s.sold_by)}, cancelled by ${personName(s.cancelled_by)}`,
    s.amount.toFixed(2)]);

  whatsApp(el("reportShare"), null, [`Sales report: ${title}`, `Total sales: ${money(total(reportRows))}`,
    `Number of sales: ${countSales(reportRows)}`, ...byItem.map(g => `- ${items.find(i => i.id === g.id)?.name || g.name}: ${g.qty}, ${money(g.amount)}`)].join("\n"));
}

// A file that opens in Excel, Numbers or Google Sheets
function downloadReport() {
  if (!reportRows.length) return toast("There are no sales to download.", true);
  const safe = value => {
    let text = String(value ?? "");
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text; // stops a name being run as a formula
    return `"${text.replace(/"/g, '""')}"`;
  };
  const lines = [["Date", "Time", "Item", "Quantity", "Price", "Amount", "Payment", "Sold by", "Customer"],
    ...reportRows.map(s => [s.date, s.created_at.slice(11, 16), itemName(s), s.qty, Number(s.price).toFixed(2),
      s.amount.toFixed(2), s.method, personName(s.sold_by), s.customer_name])];
  const file = new Blob(["\ufeff" + lines.map(l => l.map(safe).join(",")).join("\r\n")], { type: "text/csv" });
  const link = make("a", "", document.body);
  link.href = URL.createObjectURL(file);
  link.download = `sales-report-${today()}.csv`;
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}
["reportPeriod", "reportMonth", "reportFrom", "reportTo", "reportStaff", "reportItem", "reportMethod"]
  .forEach(id => el(id).addEventListener("change", showReport));
el("reportPrint").addEventListener("click", () => window.print());
el("reportCsv").addEventListener("click", downloadReport);

const daysLeft = date => Math.ceil((new Date(date) - Date.now()) / 86400000);

function showPlan(until) {
  const days = until ? daysLeft(until) : null;
  el("planNote").hidden = days === null || days > 7;
  if (el("planNote").hidden) return;
  el("planNote").textContent = days > 0 ? `Your plan ends on ${niceDate(until)} (${days} day(s) left). Please renew.`
    : days > -3 ? `Your plan ended on ${niceDate(until)}. Renew now to avoid view-only mode.`
    : "Your plan has ended. You can view your records, but not add or change them. Please renew.";
  el("planNote").textContent += " Payments are not refunded, except where the law requires it.";
}

function showPlatform() {
  el("codes").innerHTML = "";
  codes.forEach(c => {
    const line = make("p", "Unused code: " + c.code, el("codes"));
    whatsApp(make("a", "Send on WhatsApp", line), null,
      `Your Akontaa invite code is ${c.code}. Open ${location.origin + location.pathname} and tap "Create business account".`);
  });
  // cards are built once per load, so anything being typed is not wiped by other screens
  if (el("businesses").querySelector("details[open]")) return; // do not wipe a card you are filling in
  el("businesses").innerHTML = "";
  (platform || []).forEach(b => {
    const card = make("details", "", el("businesses"));
    const head = make("summary", b.name, card);
    const days = b.paid_until ? daysLeft(b.paid_until) : null;
    make("span", days === null ? "No end date" : days > 0 ? `${days} days left` : "Ended", head).className = days === null || days > 7 ? "status clear" : "status";
    make("p", [b.phone, b.admin_email].filter(Boolean).join(" | "), card);
    if (b.phone) whatsApp(make("a", "Message on WhatsApp", card), b.phone, `Hello ${b.name}, this is Havilah Tech Solutions about your Akontaa account.`);
    if (!b.paid_until) return;
    make("p", "Paid or trial until " + niceDate(b.paid_until), card);
    const field = (tag, label, parent) => {
      make("label", label, parent);
      return make(tag, "", parent);
    };
    const price = field("input", "Monthly price (GH¢100 to 250)", card);
    Object.assign(price, { type: "number", min: 100, max: 250, step: "0.01", value: b.monthly_price || "" });
    const months = field("select", "Months paid for", card);
    for (let n = 1; n <= 12; n++) make("option", String(n), months);
    const amount = field("input", "Amount received (GH¢)", card);
    Object.assign(amount, { type: "number", min: 1, step: "0.01" });
    const method = field("select", "Paid by", card);
    ["MoMo", "Bank", "Cash"].forEach(m => make("option", m, method));
    const button = make("button", "Confirm payment", card);
    button.type = "button";
    button.addEventListener("click", async () => {
      if (!confirm(`${b.name}: GH¢${amount.value} received for ${months.value} month(s)?`)) return;
      button.disabled = true;
      try {
        await api("rpc/record_payment", {
          p_shop: b.id, p_months: Number(months.value), p_price: Number(price.value),
          p_amount: Number(amount.value), p_method: method.value
        });
        toast("Payment saved and date extended");
        el("businesses").innerHTML = "";
        await load();
      } catch (error) {
        button.disabled = false;
        toast("Not saved. " + error.message, true);
      }
    });
  });
}

function showStaff() {
  showLastBackup();
  el("staffList").innerHTML = "";
  const staff = team.filter(m => m.role === "staff");
  if (!staff.length) row(el("staffList"), ["No staff logins yet."]);
  staff.forEach(m => {
    row(el("staffList"), [m.name || "Staff", m.active ? "Active" : "Switched off"], m.email, 0);
    const button = make("button", m.active ? "Switch off" : "Switch on", el("staffList").lastChild.children[1]);
    button.type = "button";
    button.className = "small";
    button.addEventListener("click", async () => {
      if (m.active && !confirm(`Stop ${m.name || "this person"} from using the shop?`)) return;
      button.disabled = true;
      try {
        await api("rpc/set_staff_active", { p_user: m.user_id, p_active: !m.active });
        toast(m.active ? "Login switched off" : "Login switched on");
        await load();
      } catch (error) {
        button.disabled = false;
        toast(error.message, true);
      }
    });
  });
}

// Profit is for the owner only. Sales without a cost price are left out.
function showProfit(list, card, value, note) {
  const owner = role === "owner";
  el(card).hidden = !owner;
  const costs = new Map(saleCosts.map(c => [c.sale_id, Number(c.cost)]));
  const known = list.filter(s => costs.has(s.id));
  el(value).textContent = money(known.reduce((t, s) => t + s.amount - costs.get(s.id) * s.qty, 0));
  const missing = list.length - known.length;
  el(note).textContent = owner && missing ? `Profit leaves out ${missing} sale(s) with no cost price.` : "";
}

function showHome() {
  const sold = sales.filter(s => s.date === today());
  const repaid = payments.filter(p => p.date === today());
  const cash = total(sold, "Cash") + total(repaid, "Cash");
  const momo = total(sold, "MoMo") + total(repaid, "MoMo");
  el("homeSales").textContent = money(total(sold));
  el("homeReceived").textContent = money(cash + momo);
  el("homeCash").textContent = money(cash);
  el("homeMomo").textContent = money(momo);
  el("homeCredit").textContent = money(total(sold, "Credit"));
  el("homeOwed").textContent = money(accounts().reduce((t, a) => t + Math.max(0, a.left), 0));
  showProfit(sold, "homeProfitCard", "homeProfit", "homeProfitNote");
}

function showSaleForm() {
  options(el("item"), items.map(i => [i.id, i.name]), "");
  if (el("item").value) el("itemSearch").value = items.find(i => i.id === el("item").value).name;
  if (document.activeElement === el("itemSearch")) showMatches();
  showCart();
  showWaiting();
  preview();
  const last = lastReceipt && !cancelled.some(s => s.id === lastReceipt.id) ? lastReceipt : null;
  el("receiptLink").hidden = el("viewReceipt").hidden = !last;
  if (last) receipt(el("receiptLink"), last);
}
const stockLeft = item => item.qty - waitingQty(item.id) - cartQty(item.id);

// The items matching what has been typed: every word must appear in the name
function findItems() {
  const words = el("itemSearch").value.trim().toLowerCase().split(/\s+/);
  const starts = i => i.name.toLowerCase().startsWith(words[0]) ? 0 : 1;
  return items.filter(i => words.every(w => i.name.toLowerCase().includes(w))).sort((a, b) => starts(a) - starts(b));
}
function showMatches() {
  const box = el("itemMatches");
  box.innerHTML = "";
  box.hidden = Boolean(el("item").value);
  if (box.hidden) return;
  const found = findItems();
  if (!found.length) make("small", items.length ? "No item with that name." : "No items in stock yet.", box);
  found.slice(0, 8).forEach(i => {
    const button = make("button", `${i.name}: ${money(Number(i.price))} (${stockLeft(i)} left)`, box);
    button.type = "button";
    button.addEventListener("click", () => chooseItem(i));
  });
  if (found.length > 8) make("small", `${found.length - 8} more. Type more letters.`, box);
}
function chooseItem(item) {
  el("item").value = item.id;
  el("itemSearch").value = item.name;
  el("itemMatches").hidden = true;
  preview();
  el("qty").focus();
}
function clearPick() {
  el("item").value = el("itemSearch").value = el("qty").value = "";
  el("itemMatches").hidden = true;
  preview();
}

// The item and quantity now typed in, checked against the stock
function pickedLine() {
  const item = items.find(i => i.id === el("item").value);
  if (!item) throw new Error(el("itemSearch").value.trim() ? "Tap the item in the list under the search box." : "Choose an item.");
  const qty = Number(el("qty").value);
  if (!Number.isInteger(qty) || qty < 1) throw new Error("Enter the quantity.");
  if (qty > stockLeft(item)) throw new Error(`Only ${stockLeft(item)} left of ${item.name}`);
  return { item: item.id, itemName: item.name, qty, price: Number(item.price) };
}
// the same item added twice becomes one line
function addLine(list, line) {
  const same = list.find(l => l.item === line.item && l.price === line.price);
  return same ? list.map(l => l === same ? { ...l, qty: l.qty + line.qty } : l) : [...list, line];
}
function showCart() {
  el("cart").innerHTML = "";
  el("cart").hidden = !cart.length;
  cart.forEach(line => {
    const entry = make("div", "", el("cart"));
    make("span", `${line.qty} x ${line.itemName}: ${money(line.qty * line.price)}`, entry);
    actionButton("Remove", entry, () => {
      cart = cart.filter(l => l !== line);
      showCart();
      preview();
    }, true);
  });
}
function preview() {
  const item = items.find(i => i.id === el("item").value);
  el("price").value = item ? Number(item.price).toFixed(2) : "";
  const inCart = cart.reduce((t, l) => t + l.qty * l.price, 0);
  el("preview").textContent = "Total: " + money(inCart + (item ? Number(item.price) * Number(el("qty").value) : 0));
}

function showStock() {
  el("stockList").innerHTML = "";
  el("itemNames").innerHTML = "";
  items.forEach(i => {
    make("option", "", el("itemNames")).value = i.name;
    row(el("stockList"), [i.name, i.received, i.qty, Number(i.price).toFixed(2), (i.qty * i.price).toFixed(2)],
      i.qty <= i.low ? "\u26A0 Running low" : "", 0);
    if (role !== "owner") return;
    const name = el("stockList").lastChild.children[0];
    actionButton("Edit", moreMenu(name, name, "item" + i.id, i.name), () => askEdit(i));
  });
  el("stockValue").textContent = items.reduce((t, i) => t + i.qty * i.price, 0).toFixed(2);

  const low = items.filter(i => i.qty <= i.low);
  el("restockList").innerHTML = "";
  if (!low.length) row(el("restockList"), ["Nothing is running low."]);
  low.forEach(i => row(el("restockList"), [i.name, `${i.qty} left`]));
  el("restockShare").hidden = !low.length;
  whatsApp(el("restockShare"), null,
    [`Restock list, ${el("shopName").textContent}`, ...low.map(i => `- ${i.name} (${i.qty} left)`)].join("\n"));

  el("addedList").innerHTML = "";
  if (!additions.length) row(el("addedList"), ["No stock added yet."]);
  [...additions].reverse().forEach(a => row(el("addedList"),
    [`${niceDate(a.created_at)}, ${a.created_at.slice(11, 16)}`, items.find(i => i.id === a.item_id)?.name || "", "+" + a.qty, Number(a.price).toFixed(2)]));
}

function showDebts() {
  const owing = accounts().filter(a => a.left > 0);
  options(el("debtor"), owing.map(a => [a.phone, `${a.name} (${a.phone})`]), "Choose customer");
  el("owing").innerHTML = "";
  owing.forEach(a => {
    row(el("owing"), [a.name, money(a.left)], a.phone, 0);
    whatsApp(make("a", "Send reminder", el("owing").lastChild.children[0]), a.phone,
      `Hello ${a.name}, this is a friendly reminder from ${businessSign()}. Your balance is ${money(a.left)}. Thank you.\nPowered by Akontaa`);
  });
}

function showRepayments() {
  const words = el("search").value.trim().toLowerCase();
  const all = accounts();
  const match = a => (a.name + " " + a.phone).toLowerCase().includes(words);
  const shown = payments.filter(p => inPeriod(el("repayPeriod").value, p.date) &&
    all.some(a => a.phone === p.customer_phone && match(a)));
  el("repayCash").textContent = money(total(shown, "Cash"));
  el("repayMomo").textContent = money(total(shown, "MoMo"));

  el("customers").innerHTML = "";
  if (!shown.length) el("customers").textContent = "No repayments found.";
  const newest = [...shown].reverse();
  new Set(newest.map(p => p.customer_phone)).forEach(phone => {
    const a = all.find(x => x.phone === phone);
    const card = make("details", "", el("customers"));
    const head = make("summary", a.name, card);
    make("span", a.left > 0 ? `Owes ${money(a.left)}` : a.left < 0 ? `Paid ${money(-a.left)} too much` : "Fully paid", head).className = a.left > 0 ? "status" : "status clear";
    make("p", `${phone} | Total credit ${money(a.credit)} | Total paid ${money(a.paid)}`, card);
    const table = make("table", "", card);
    newest.filter(p => p.customer_phone === phone)
      .forEach(p => row(table, [niceDate(p.date), p.method, money(p.amount)],
        showSeller ? (team.find(m => m.user_id === p.received_by)?.role === "owner" ? "Received" : "Received by " + personName(p.received_by)) : "", 0));
    const message = `Hello ${a.name}, you have paid ${money(a.paid)} of ${money(a.credit)}. Balance: ${money(a.left)}. Thank you.\n${businessSign()}\nPowered by Akontaa`;
    const link = make("a", "Send statement on WhatsApp", card);
    link.href = `https://wa.me/233${phone.slice(1)}?text=${encodeURIComponent(message)}`;
    link.target = "_blank";
    link.rel = "noopener";
  });
}

function showRecords() {
  const period = el("period").value;
  el("recordRange").hidden = period !== "range";
  el("month").hidden = period !== "pick";
  const records = sales.filter(s => inPeriod(period, s.date));
  const repaid = total(payments.filter(p => inPeriod(period, p.date)));
  el("allSales").textContent = money(total(records));
  el("received").textContent = money(total(records, "Cash") + total(records, "MoMo") + repaid);
  el("cashTotal").textContent = money(total(records, "Cash"));
  el("momoTotal").textContent = money(total(records, "MoMo"));
  el("creditTotal").textContent = money(total(records, "Credit"));
  el("repaid").textContent = money(repaid);
  showProfit(records, "profitCard", "profit", "profitNote");

  const view = el("view").value;
  const chosen = records.filter(s => view === "All" || s.method === view);
  el("list").innerHTML = "";
  [...chosen].reverse().forEach(s => {
    row(el("list"), [niceDate(s.date), s.item_name, s.qty, s.amount.toFixed(2)],
      s.method + (s.customer_name ? ` - ${s.customer_name}` : "") + (s.basket_id ? ` | Receipt ${receiptNo(s)}` : "") +
      (showSeller ? ` | Sold by ${personName(s.sold_by)}` : ""), 1);
    if (s.price_check && !s.checked_at) {
      const cell = el("list").lastChild.children[1];
      make("small", "\u26A0 Check: " + s.price_check, cell);
      if (role === "owner") {
        const done = make("button", "Mark checked", cell);
        done.type = "button";
        done.className = "small";
        done.addEventListener("click", async () => {
          try {
            await api("rpc/mark_sale_checked", { p_sale: s.id });
            await load();
          } catch (error) {
            toast(error.message, true);
          }
        });
      }
    }
    const cells = el("list").lastChild.children;
    const request = requests.filter(r => r.sale_id === s.id).pop();
    if (request?.status === "waiting") make("small", `\u23F3 Waiting for approval: ${request.reason}`, cells[1]);
    if (request?.status === "rejected") make("small", "Cancellation request rejected", cells[1]);
    const box = moreMenu(cells[3], cells[1], "sale" + s.id, s.item_name);
    actionButton("View or print receipt", box, () => openReceipt(s));
    receipt(make("a", "Send on WhatsApp", box), s);
    if (role === "owner") actionButton("Cancel sale", box, () => askCancel(s), true);
    else if (request?.status !== "waiting") actionButton("Request cancellation", box, () => askCancel(s), true);
    else whatsApp(make("a", "Alert admin", box), null,
      `Please approve a cancellation in ${el("shopName").textContent}: ${s.qty} x ${s.item_name}, ${money(s.amount)} (${s.method}). Reason: ${request.reason}`);
  });

  el("cancelledList").innerHTML = "";
  const gone = cancelled.filter(s => inPeriod(period, s.date) && (view === "All" || s.method === view));
  if (!gone.length) row(el("cancelledList"), ["None in this period."]);
  [...gone].reverse().forEach(s => row(el("cancelledList"),
    [niceDate(s.date), `${s.qty} x ${s.item_name} (${s.method})`, s.amount.toFixed(2)],
    `Reason: ${s.cancel_reason} | Cancelled by ${personName(s.cancelled_by)}, ${when(s.cancelled_at)}` +
      (showSeller ? ` | Sold by ${personName(s.sold_by)}` : ""), 1));
  el("footTotal").textContent = total(chosen).toFixed(2);
}

function askCancel(sale) {
  cancelId = sale.id;
  el("cancelForm").reset();
  const admin = role === "owner";
  el("cancelSubmit").textContent = admin ? "Cancel this sale" : "Send request to admin";
  el("cancelWhat").textContent = `${admin ? "Cancel" : "Ask to cancel"} ${sale.qty} x ${sale.item_name}, ${money(sale.amount)} (${sale.method})?`;
  el("cancelForm").hidden = false;
  el("cancelForm").scrollIntoView({ behavior: "smooth", block: "center" });
}

function askEdit(item) {
  editId = item.id;
  el("editName").value = item.name;
  el("editPrice").value = Number(item.price).toFixed(2);
  el("editLow").value = item.low;
  const cost = itemCosts.find(c => c.item_id === item.id);
  el("editCost").value = cost ? Number(cost.cost).toFixed(2) : "";
  el("editForm").hidden = false;
  el("editForm").scrollIntoView({ behavior: "smooth", block: "center" });
}

function closingResult(counted, expected) {
  const difference = Math.round((counted - expected) * 100) / 100;
  if (!difference) return "Correct";
  return difference > 0 ? `Extra ${money(difference)}` : `Short ${money(-difference)}`;
}

function showClosing() {
  const sold = sales.filter(s => s.date === today());
  const repaid = payments.filter(p => p.date === today());
  el("expectedCash").textContent = money(total(sold, "Cash") + total(repaid, "Cash"));
  el("expectedMomo").textContent = money(total(sold, "MoMo") + total(repaid, "MoMo"));

  el("closings").innerHTML = "";
  if (!closings.length) el("closings").textContent = "No closings yet.";
  [...closings].reverse().forEach(c => {
    const lines = ["Cash", "MoMo"].map(method => {
      const key = method.toLowerCase();
      const counted = Number(c["counted_" + key]), expected = Number(c["expected_" + key]);
      return `${method}: expected ${money(expected)}, counted ${money(counted)}. ${closingResult(counted, expected)}`;
    });
    const title = `${niceDate(c.created_at)}, ${c.created_at.slice(11, 16)}`;
    const card = make("details", "", el("closings"));
    make("summary", title, card);
    lines.forEach(line => make("p", line, card));
    if (c.note) make("p", "Note: " + c.note, card);
    if (showSeller) make("p", "Closed by " + personName(c.closed_by), card);
    const message = [`${el("shopName").textContent} closing, ${title}`, ...lines, c.note ? "Note: " + c.note : ""].join("\n").trim();
    const share = make("a", "Share on WhatsApp", card);
    share.href = "https://wa.me/?text=" + encodeURIComponent(message);
    share.target = "_blank";
    share.rel = "noopener";
  });
}

// ---------- Backup ----------
// An Excel file is a zip of small text files. This packs them without any outside library.
function zip(files) {
  const encoder = new TextEncoder();
  const crc = bytes => {
    let c = -1;
    for (const b of bytes) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1));
    }
    return (c ^ -1) >>> 0;
  };
  const header = fields => {
    const view = new DataView(new ArrayBuffer(fields.reduce((t, f) => t + f[0], 0)));
    let at = 0;
    fields.forEach(([size, value]) => {
      if (size === 2) view.setUint16(at, value, true); else view.setUint32(at, value, true);
      at += size;
    });
    return new Uint8Array(view.buffer);
  };
  const parts = [], index = [];
  let offset = 0;
  files.forEach(([path, text]) => {
    const name = encoder.encode(path), data = encoder.encode(text);
    const same = [[2, 20], [2, 0x800], [2, 0], [2, 0], [2, 33], [4, crc(data)], [4, data.length], [4, data.length], [2, name.length], [2, 0]];
    const local = header([[4, 0x04034b50], ...same]);
    index.push(header([[4, 0x02014b50], [2, 20], ...same, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]), name);
    parts.push(local, name, data);
    offset += local.length + name.length + data.length;
  });
  const size = index.reduce((t, b) => t + b.length, 0);
  const end = header([[4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, size], [4, offset], [2, 0]]);
  return [...parts, ...index, end];
}

// sheets: [name, rows]. Text is stored as text, so a phone number keeps its first 0.
function workbook(sheets) {
  const clean = v => String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const cell = v => typeof v === "number" ? `<c><v>${v}</v></c>` : `<c t="inlineStr"><is><t xml:space="preserve">${clean(v ?? "")}</t></is></c>`;
  const top = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const ns = "http://schemas.openxmlformats.org";
  const kind = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  return zip([
    ["[Content_Types].xml", `${top}<Types xmlns="${ns}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${kind}.sheet.main+xml"/>${sheets.map((s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${kind}.worksheet+xml"/>`).join("")}</Types>`],
    ["_rels/.rels", `${top}<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ["xl/workbook.xml", `${top}<workbook xmlns="${ns}/spreadsheetml/2006/main" xmlns:r="${ns}/officeDocument/2006/relationships"><sheets>${sheets.map(([name], i) => `<sheet name="${clean(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`],
    ["xl/_rels/workbook.xml.rels", `${top}<Relationships xmlns="${ns}/package/2006/relationships">${sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="${ns}/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`],
    ...sheets.map(([, rows], i) => [`xl/worksheets/sheet${i + 1}.xml`, `${top}<worksheet xmlns="${ns}/spreadsheetml/2006/main"><sheetData>${rows.map(r => `<row>${r.map(cell).join("")}</row>`).join("")}</sheetData></worksheet>`])
  ]);
}

const backupKey = () => "lastBackup:" + el("shopName").textContent;
function showLastBackup() {
  const last = localStorage.getItem(backupKey());
  el("lastBackup").textContent = last ? `Last downloaded on this device: ${when(last)}` : "Not yet downloaded on this device.";
}

function downloadBackup() {
  if (role !== "owner") return;
  const day = d => d ? d.slice(0, 10) : "", time = d => d ? d.slice(11, 16) : "";
  const by = id => id ? personName(id) : "";
  const num = v => v === null || v === undefined ? "" : Number(v);
  const nameOf = id => items.find(i => i.id === id)?.name || "";
  const customers = new Map([...cancelled, ...sales].filter(s => s.customer_phone).map(s => [s.customer_phone, s.customer_name]));
  const sheets = [
    ["Sales", [["Sale no.", "Date", "Time", "Item", "Quantity", "Price", "Amount", "Payment", "Customer", "Phone", "Sold by", "Status", "Cancel reason", "Cancelled by", "Cancelled on"],
      ...[...sales, ...cancelled].sort((a, b) => a.id - b.id).map(s => [s.id, day(s.created_at), time(s.created_at), s.item_name, s.qty, num(s.price), s.amount,
        s.method, s.customer_name, s.customer_phone, by(s.sold_by), s.cancelled_at ? "Cancelled" : "Counted", s.cancel_reason, by(s.cancelled_by), day(s.cancelled_at)])]],
    ["Stock", [["Item", "Selling price", "Cost price", "Received", "Left", "Warn at"],
      ...items.map(i => [i.name, num(i.price), num(itemCosts.find(c => c.item_id === i.id)?.cost), i.received, i.qty, i.low])]],
    ["Stock added", [["Date", "Time", "Item", "Quantity", "Price", "Added by"],
      ...additions.map(a => [day(a.created_at), time(a.created_at), nameOf(a.item_id), a.qty, num(a.price), by(a.added_by)])]],
    ["Repayments", [["Date", "Time", "Customer", "Phone", "Amount", "Payment", "Received by"],
      ...payments.map(p => [day(p.created_at), time(p.created_at), customers.get(p.customer_phone), p.customer_phone, p.amount, p.method, by(p.received_by)])]],
    ["Debts", [["Customer", "Phone", "Total credit", "Total paid", "Still owes"],
      ...accounts().map(a => [a.name, a.phone, a.credit, a.paid, a.left])]],
    ["Daily closings", [["Day", "Time", "Cash expected", "Cash counted", "MoMo expected", "MoMo counted", "Note", "Closed by"],
      ...closings.map(c => [c.day, time(c.created_at), num(c.expected_cash), num(c.counted_cash), num(c.expected_momo), num(c.counted_momo), c.note, by(c.closed_by)])]],
    ["Cancel requests", [["Date", "Sale no.", "Reason", "Asked by", "Status", "Answered by"],
      ...requests.map(r => [day(r.created_at), r.sale_id, r.reason, by(r.requested_by), r.status, by(r.decided_by)])]],
    ["Staff", [["Name", "Email", "Role", "Status"],
      ...team.map(m => [m.name, m.email, m.role === "owner" ? "Admin" : "Staff", m.active === false ? "Switched off" : "Active"])]]
  ];
  const link = make("a", "", document.body);
  link.href = URL.createObjectURL(new Blob(workbook(sheets), { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  link.download = `Akontaa backup ${el("shopName").textContent.replace(/[^\p{L}\p{N} ]/gu, "").trim()} ${today()}.xlsx`;
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  localStorage.setItem(backupKey(), new Date().toISOString());
  showLastBackup();
}
el("backup").addEventListener("click", downloadBackup);

// ---------- Actions ----------
// One save at a time, so a double tap cannot record a sale twice
function onSave(formId, work, done, background) {
  el(formId).addEventListener("submit", async event => {
    event.preventDefault();
    const button = el(formId).querySelector("button:not([type])"); // the save button, not the eye
    if (button.disabled) return;
    button.disabled = true;
    const label = button.textContent;
    button.textContent = "Saving...";
    try {
      const message = await work();
      el(formId).reset();
      toast(typeof message === "string" ? message : done);
      const reload = load().catch(e => noNetwork(e) ? goOffline() : toast("Saved. Open the menu and pick a page to see it."));
      if (!background) await reload; // the seller does not wait: the next customer is here
    } catch (error) {
      toast("Not saved. " + error.message, true);
    } finally {
      button.disabled = false;
      // some forms change their own button text while saving
      if (button.textContent === "Saving...") button.textContent = label;
    }
  });
  el(formId).addEventListener("invalid", () => toast("Not saved. Check the highlighted box.", true), true);
}

onSave("saleForm", async () => {
  const credit = el("method").value === "Credit";
  const name = el("customer").value.trim();
  const phone = el("phone").value.replace(/\s/g, "");
  if (credit && !name) throw new Error("Enter the customer's name.");
  if (credit && !/^0\d{9}$/.test(phone)) throw new Error("Phone number must be 10 digits, starting with 0.");
  // an item typed in but not yet added is part of the sale too
  const typed = el("itemSearch").value.trim() || el("qty").value;
  const lines = typed || !cart.length ? addLine(cart, pickedLine()) : cart;
  if (lines.length > 50) throw new Error("A sale can have up to 50 items.");
  const sale = {
    id: crypto.randomUUID(), user: myId(), method: el("method").value,
    name: credit ? name : null, phone: credit ? phone : null, at: new Date().toISOString(),
    ...(lines.length === 1 ? lines[0] : { lines: lines.map(l => ({ client: crypto.randomUUID(), ...l })) })
  };
  if (!await checkSale(lines, sale)) throw new Error("Check the details, then save again.");
  writeQueue([...readQueue(), sale]); // kept on the phone first, so it cannot be lost
  const result = (await sendQueue())[sale.id];
  if (result?.error) {
    writeQueue(readQueue().filter(x => x.id !== sale.id)); // refused while you are here: fix it and save again
    throw new Error(result.error);
  }
  const who = el("who").textContent.split(" | ")[0];
  lastReceipt = {
    id: result?.saleId || null, created_at: sale.at, method: sale.method, customer_name: sale.name, customer_phone: sale.phone, cashier: who,
    lines: lines.map(l => ({ item_name: l.itemName, qty: l.qty, price: l.price, amount: l.qty * l.price }))
  };
  cart = [];
  clearPick();
  el("method").value = "Cash";
  el("creditFields").hidden = true;
  el("phoneHint").textContent = "";
  el("customer").value = el("phone").value = "";
  showSaleForm();
  openReceipt(lastReceipt);
  if (!result) return "Kept on this phone. It will be sent when the internet returns.";
}, "Sale saved", true);

onSave("stockForm", () => api("rpc/save_item_with_cost", {
  p_name: el("stockName").value.trim(), p_price: Number(el("stockPrice").value),
  p_added: Number(el("stockQty").value), p_low: Number(el("stockLow").value), p_cost: el("stockCost").value ? Number(el("stockCost").value) : null
}), "Stock saved");

onSave("editForm", async () => {
  await api("rpc/edit_item", {
    p_item: editId, p_name: el("editName").value.trim(), p_price: Number(el("editPrice").value),
    p_low: Number(el("editLow").value), p_cost: el("editCost").value ? Number(el("editCost").value) : null
  });
  el("editForm").hidden = true;
}, "Item updated");
el("closeEdit").addEventListener("click", () => el("editForm").hidden = true);

onSave("closeForm", () => {
  if (readQueue().length) throw new Error("Send the waiting sales first (see New sale).");
  return api("rpc/close_day", {
    p_cash: Number(el("countCash").value), p_momo: Number(el("countMomo").value), p_note: el("closeNote").value.trim()
  });
}, "Day closed");

onSave("payForm", () => api("rpc/record_repayment", {
  p_phone: el("debtor").value, p_amount: Number(el("paid").value), p_method: el("paidBy").value
}), "Repayment saved");

onSave("businessForm", () => {
  const phone = el("businessPhone").value.replace(/\s/g, "");
  if (!/^0\d{9}$/.test(phone)) throw new Error("Phone number must be 10 digits, starting with 0.");
  document.activeElement.blur(); // lets the saved values show
  return api("rpc/set_business_details", { p_name: el("businessName").value.trim(), p_phone: phone, p_address: el("businessAddress").value.trim() });
}, "Business details saved");

onSave("settingsForm", () => api("rpc/set_show_seller", {
  p_show: el("showSeller").value === "yes"
}), "Settings saved");

onSave("staffForm", async () => {
  await api("members?select=user_id&limit=1"); // renews the login first if it is about to expire
  await send("/functions/v1/create-staff", {
    name: el("staffName").value.trim(), email: el("staffEmail").value.trim(), password: el("staffPassword").value
  }, session.access);
  setPasswords(["staffPassword"], "showStaffPw", false);
}, "Staff login created");
el("showStaffPw").addEventListener("click", () => setPasswords(["staffPassword"], "showStaffPw", el("staffPassword").type === "password"));

onSave("codeForm", () => api("rpc/new_invite_code", {}).then(() => "Invite code created"));

// ---------- New business ----------
el("showSignup").addEventListener("click", () => { el("login").hidden = true; el("signup").hidden = false; });
el("backToLogin").addEventListener("click", () => { el("signup").hidden = true; el("login").hidden = false; });
el("showSignupPw").addEventListener("click", () => setPasswords(["signupPassword"], "showSignupPw", el("signupPassword").type === "password"));
el("signup").addEventListener("submit", async event => {
  event.preventDefault();
  const button = el("signup").querySelector("button:not([type])");
  if (button.disabled) return;
  button.disabled = true;
  const email = el("signupEmail").value.trim(), password = el("signupPassword").value;
  try {
    const phone = el("signupPhone").value.replace(/\s/g, "");
    if (!/^0\d{9}$/.test(phone)) throw new Error("Phone number must be 10 digits, starting with 0.");
    await send("/functions/v1/sign-up", {
      code: el("signupCode").value.trim(), business: el("signupBusiness").value.trim(), phone,
      name: el("signupName").value.trim(), email, password, agreed: el("signupAgree").checked
    });
    el("signup").reset();
    setPasswords(["signupPassword"], "showSignupPw", false);
    el("signup").hidden = true;
    el("login").hidden = false;
    el("email").value = email;
    keep(await send("/auth/v1/token?grant_type=password", { email, password }));
    isPlatform = null;
    localStorage.setItem("loginAt", Date.now()); // the 18 hours start now
    await load();
    toast("Welcome! Your 14 free days have started.");
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
});

onSave("cancelForm", async () => {
  const admin = role === "owner";
  await api(admin ? "rpc/cancel_sale" : "rpc/request_cancel", { p_sale: cancelId, p_reason: el("reason").value.trim() });
  el("cancelForm").hidden = true;
  if (!admin) {
    opened.add("sale" + cancelId); // keeps the "Alert admin" button in view
    return "Request sent. Waiting for the admin.";
  }
}, "Sale cancelled and stock returned");
el("approvalNote").addEventListener("click", () => { openPage("recordPage"); show(); });
el("keepSale").addEventListener("click", () => el("cancelForm").hidden = true);

el("login").addEventListener("submit", async event => {
  event.preventDefault();
  const button = el("login").querySelector("button:not([type])");
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = "Logging in...";
  try {
    keep(await send("/auth/v1/token?grant_type=password", { email: el("email").value.trim(), password: el("password").value }));
    isPlatform = null;
    localStorage.setItem("loginAt", Date.now()); // the 18 hours start now
    el("password").value = "";
    setPasswords(["password"], "showPw", false);
    await load();
    syncAndReload().catch(() => {});
    toast("Login successful. You are logged in as " + (role === "owner" ? "Admin." : "Staff."));
  } catch (error) {
    if (session && noNetwork(error)) goOffline();
    else toast(error.message === "Invalid login credentials" ? "Wrong email or password. Check capital letters, or tap the eye to see what you typed." : error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = "Log in";
  }
});

// ---------- Show or hide passwords ----------
function setPasswords(ids, buttonId, visible) {
  ids.forEach(id => el(id).type = visible ? "text" : "password");
  el(buttonId).setAttribute("aria-label", visible ? "Hide password" : "Show password");
  el(buttonId).setAttribute("aria-pressed", visible);
}
el("showPw").addEventListener("click", () => setPasswords(["password"], "showPw", el("password").type === "password"));
el("showNewPw").addEventListener("click", () => setPasswords(["pw1", "pw2"], "showNewPw", el("pw1").type === "password"));

// ---------- Forgotten password ----------
el("forgot").addEventListener("click", async () => {
  const email = el("email").value.trim();
  if (!email || !el("email").checkValidity()) return toast("Type your email first, then tap Forgot password.", true);
  el("forgot").disabled = true;
  try {
    const back = encodeURIComponent(location.origin + location.pathname);
    await send("/auth/v1/recover?redirect_to=" + back, { email });
    toast("If that email has an account, a reset link is on its way.");
  } catch (error) {
    toast(error.message, true);
  } finally {
    el("forgot").disabled = false;
  }
});

// The emailed link opens the app with a one-time token after the #
const link = new URLSearchParams(location.hash.slice(1));
const resetToken = link.get("type") === "recovery" ? link.get("access_token") : null;
if (location.hash) history.replaceState(null, "", location.pathname);
if (resetToken) {
  el("login").hidden = true;
  el("newpw").hidden = false;
} else if (link.get("error_description")) {
  toast(link.get("error_description") + ". Request a new link.", true);
}

el("newpw").addEventListener("submit", async event => {
  event.preventDefault();
  if (el("pw1").value !== el("pw2").value) return toast("The two passwords do not match.", true);
  try {
    await send("/auth/v1/user", { password: el("pw1").value }, resetToken, "PUT");
    keep(null);
    el("newpw").reset();
    setPasswords(["pw1", "pw2"], "showNewPw", false);
    el("newpw").hidden = true;
    el("login").hidden = false;
    toast("Password changed. Log in with the new one.");
  } catch (error) {
    toast(error.message, true);
  }
});

el("logout").addEventListener("click", async () => {
  if ((offline || readQueue().length) && !confirm("Some sales may not be sent yet, and you need internet to log in again. Log out?")) return;
  localStorage.removeItem("offline");
  // "local" logs out this device only, not the person's other phones
  try { await send("/auth/v1/logout?scope=local", {}, session.access); } catch {}
  signOut();
});

// Records update by themselves: when you change page or come back to the app
function refresh() {
  if (!session || el("app").hidden) return;
  // just loaded and nothing waiting to be sent: no need to fetch it all again
  if (!offline && !myWaiting().length && Date.now() - lastLoad < 20000) return;
  syncAndReload().catch(e => noNetwork(e) ? goOffline() : toast(e.message, true));
}
// a sale kept on the phone is tried again every minute
setInterval(() => { if (!document.hidden && session && myWaiting().length) refresh(); }, 60000);
window.addEventListener("online", refresh);
el("sendNow").addEventListener("click", () =>
  syncAndReload(true).catch(e => toast(e.message, true)));
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });

function openMenu(open) {
  el("menu").hidden = !open;
  el("burger").setAttribute("aria-expanded", open);
}
el("burger").addEventListener("click", () => openMenu(el("menu").hidden));

const tabs = document.querySelectorAll("nav button[data-page]");
tabs.forEach(tab => tab.addEventListener("click", () => {
  tabs.forEach(t => { el(t.dataset.page).hidden = t !== tab; t.removeAttribute("aria-current"); });
  tab.setAttribute("aria-current", "page");
  openMenu(false);
  show();
  refresh();
}));

el("itemSearch").addEventListener("input", () => {
  el("item").value = "";
  showMatches();
  preview();
});
el("itemSearch").addEventListener("focus", showMatches);
// the keyboard's Go key picks the first match instead of saving the sale
el("itemSearch").addEventListener("keydown", event => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  const first = findItems()[0];
  if (first && el("itemSearch").value.trim()) chooseItem(first);
});
el("addItem").addEventListener("click", () => {
  if (el("saleForm").querySelector("button:not([type])").disabled) return; // a sale is being saved
  try {
    if (cart.length >= 50) throw new Error("A sale can have up to 50 items.");
    cart = addLine(cart, pickedLine());
    clearPick();
    showCart();
    preview();
    el("itemSearch").focus();
  } catch (error) {
    toast(error.message, true);
  }
});
el("qty").addEventListener("input", preview);
el("method").addEventListener("change", () => el("creditFields").hidden = el("method").value !== "Credit");
el("phone").addEventListener("input", () => {
  const p = el("phone").value.replace(/\s/g, "");
  el("phoneHint").textContent = !p || /^0\d{9}$/.test(p) ? ""
    : p[0] !== "0" ? "The number must start with 0."
    : /\D/.test(p) ? "Use numbers only." : `${p.length} of 10 digits.`;
});
["period", "month", "recordFrom", "recordTo", "view"].forEach(id => el(id).addEventListener("change", showRecords));
el("repayPeriod").addEventListener("change", showRepayments);
el("search").addEventListener("input", showRepayments);

el("viewReceipt").addEventListener("click", () => lastReceipt && openReceipt(lastReceipt));
el("printReceipt").addEventListener("click", () => window.print());
el("closeReceipt").addEventListener("click", closeReceipt);

navigator.serviceWorker?.register("sw.js").catch(() => {});
// ---------- A login lasts 18 hours: longer than the longest shop day ----------
const LOGIN_HOURS = 18;
let endingLogin = false;
async function endOldLogin() {
  if (!session || endingLogin) return;
  const since = Number(localStorage.getItem("loginAt"));
  if (!since) return localStorage.setItem("loginAt", Date.now()); // logged in before this rule
  if (Date.now() - since < LOGIN_HOURS * 3600000) return;
  // never in the middle of selling, and never when it may be impossible to log in again
  const busy = cart.length || el("itemSearch").value || el("checkSale").open || document.body.classList.contains("showReceipt");
  if (!navigator.onLine || busy || myWaiting().length) return;
  endingLogin = true;
  try {
    await api("members?select=user_id&limit=1"); // shows the internet really works
    await send("/auth/v1/logout?scope=local", {}, session.access);
  } catch (error) {
    if (noNetwork(error)) return void (endingLogin = false); // try again later
  }
  localStorage.removeItem("offline");
  localStorage.removeItem("loginAt");
  sessionStorage.setItem("ended", "1");
  signOut();
}
setInterval(endOldLogin, 60000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) endOldLogin(); });
if (sessionStorage.getItem("ended")) {
  sessionStorage.removeItem("ended");
  toast(`You were logged out because ${LOGIN_HOURS} hours have passed. Please log in again.`, true);
}
endOldLogin();

if (session && !resetToken) {
  el("login").hidden = true; // already logged in: do not flash the login form while loading
  el("opening").hidden = false;
  syncAndReload().catch(e => {
    if (noNetwork(e)) return goOffline();
    el("opening").hidden = true;
    el("login").hidden = !el("app").hidden;
    toast(e.message, true);
  });
}
