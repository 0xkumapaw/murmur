// Dashboard logic. All untrusted strings (token names, labels, errors) go through textContent.
const $ = (id) => document.getElementById(id);
const state = { session: sessionStorage.getItem("session"), wallets: [], selected: new Set(), token: null, chains: [], chain: null, bridge: null, bridgeSources: [], solanaWallets: [], sourceBalances: {} };

function h(tag, props = {}, ...children) {
  const el = Object.assign(document.createElement(tag), props);
  for (const c of children) el.append(c);
  return el;
}

/** Call the server. The active chain is sent with every request. */
async function api(path, body) {
  const chain = state.chain?.key;
  if (body === undefined) path += `${path.includes("?") ? "&" : "?"}chain=${chain}`;
  else body = { chain, ...body };
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", "x-session": state.session ?? "" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    showLock();
    throw new Error("Vault is locked");
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const native = () => state.chain.symbol;
const isSolana = () => state.chain.kind === "solana";
/** Format check only; the server validates properly. */
const isAddress = (a) => (isSolana() ? /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ : /^0x[0-9a-fA-F]{40}$/).test(a);

let toastTimer;
function toast(msg, bad = false) {
  const t = $("toast");
  t.textContent = msg;
  t.className = `show${bad ? " bad" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ""), bad ? 6000 : 2500);
}

/** Format a base-unit integer string with up to `dp` decimals. */
function fmt(value, decimals = 18, dp = 4) {
  const v = BigInt(value);
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  const frac = (v % base).toString().padStart(decimals, "0").slice(0, dp).replace(/0+$/, "");
  return whole.toLocaleString("en-US") + (frac ? `.${frac}` : "");
}
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const priority = () => Number($("priority").value) || 0;
const selected = () => state.wallets.filter((w) => state.selected.has(w.address)).map((w) => w.address);

/** Wallets matching this chain's label filter (comma-separated, case-insensitive). */
function visibleWallets() {
  const terms = $("wallet-filter").value.toLowerCase().split(",").map((t) => t.trim()).filter(Boolean);
  return terms.length ? state.wallets.filter((w) => terms.some((t) => w.label.toLowerCase().includes(t))) : state.wallets;
}
const filterNote = () => (visibleWallets().length < state.wallets.length ? " (the label filter is hiding some wallets)" : "");

/** Disable a button while its async action runs so a double click can't send twice. */
let running = 0;
async function busy(btn, fn) {
  const label = btn.textContent;
  $("chain-select").disabled = ++running > 0; // the chain must not change under a running trade
  btn.disabled = true;
  btn.textContent = "Working…";
  try {
    await fn();
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    $("chain-select").disabled = --running > 0;
    btn.textContent = label;
    renderActions();
  }
}

function confirmDialog(title, text, okLabel = "Confirm") {
  $("confirm-title").textContent = title;
  $("confirm-text").textContent = text;
  $("confirm-ok").textContent = okLabel;
  const dlg = $("dlg-confirm");
  dlg.returnValue = "";
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok"), { once: true }));
}

// ---------- lock screen ----------
let creating = false;
async function showLock() {
  state.session = null;
  sessionStorage.removeItem("session");
  const status = await fetch("/api/status").then((r) => r.json());
  creating = !status.vaultExists;
  $("lock-text").textContent = creating
    ? "Create a password for your wallet vault. Private keys are stored encrypted on this machine and nowhere else. There is no password recovery."
    : "Enter your vault password to unlock.";
  $("lock-password2").hidden = !creating;
  $("lock-password2").required = creating;
  $("lock-submit").textContent = creating ? "Create vault" : "Unlock";
  $("lock-error").textContent = "";
  $("lock-screen").hidden = false;
  $("lock-password").focus();
}

$("lock-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const password = $("lock-password").value;
  if (creating && password !== $("lock-password2").value) return ($("lock-error").textContent = "Passwords don't match");
  try {
    const res = await fetch(`/api/vault/${creating ? "create" : "unlock"}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    state.session = data.token;
    sessionStorage.setItem("session", data.token);
    $("lock-password").value = $("lock-password2").value = "";
    $("lock-screen").hidden = true;
    await refreshWallets();
  } catch (err) {
    $("lock-error").textContent = err.message;
  }
});

$("btn-lock").addEventListener("click", async () => {
  await api("/api/vault/lock", {}).catch(() => {});
  showLock();
});

// ---------- pages ----------
const navItems = [...document.querySelectorAll("nav [data-page]")];
/** Show one page. Anything marked data-on is visible on the pages it names, so the wallet list is shared. */
function showPage(page) {
  if (navItems.find((n) => n.dataset.page === page)?.hidden !== false) page = "wallets"; // unknown, or not on this chain
  for (const n of navItems) n.dataset.page === page ? n.setAttribute("aria-current", "page") : n.removeAttribute("aria-current");
  for (const el of document.querySelectorAll("[data-on]")) el.hidden = !el.dataset.on.split(" ").includes(page);
  if (page === "activity") $("activity-badge").hidden = true;
  document.body.dataset.page = page;
  localStorage.setItem("page", page);
}
for (const n of navItems) n.addEventListener("click", () => {
  showPage(n.dataset.page);
  scrollTo(0, 0);
});

/** Every action button says how many wallets it is about to use. */
function renderActions() {
  const wallets = selected();
  const count = (n) => `${n} wallet${n === 1 ? "" : "s"}`;
  const symbol = state.token?.symbol ?? "token";
  const set = (id, text, n = wallets.length) => {
    if (!$(id).disabled) $(id).textContent = n ? text(count(n)) : "Select wallets first"; // disabled = running, shows "Working…"
  };
  set("btn-buy", (n) => `Buy ${symbol} with ${n}`);
  set("btn-sell", (n) => `Sell ${symbol} from ${n}`);
  set("btn-fund", (n) => `Distribute to ${n}`, wallets.filter((a) => a !== $("fund-from").value).length);
  set("btn-sweep", (n) => `Sweep ${n}`);
  set("btn-move", (n) => `Move ${n}…`);
  set("btn-bridge", (n) => `Bridge ${n}`);
  const each = Number($("buy-amount").value);
  $("buy-total").textContent = each > 0 && wallets.length && $("buy-mode").value === "fixed"
    ? `Total: ${Number((each * wallets.length).toFixed(6))} ${native()}` : "";
}
$("buy-amount").addEventListener("input", renderActions);
$("fund-from").addEventListener("change", renderActions);
$("buy-mode").addEventListener("change", () => {
  $("buy-amount").value = ""; // 50 (%) must never turn into 50 coins
  renderActions();
});
$("buy-presets").addEventListener("click", (e) => {
  if (!e.target.dataset.pct) return;
  $("buy-mode").value = "percent";
  $("buy-amount").value = e.target.dataset.pct;
  renderActions();
});

// ---------- chain status ----------
async function refreshStatus() {
  const chain = state.chain;
  try {
    const s = await fetch(`/api/status?chain=${chain.key}`).then((r) => r.json());
    if (state.chain !== chain) return; // switched while loading
    const c = s.chain;
    $("chain").className = c.error ? "chain bad" : "chain";
    $("chain").textContent = c.error ? `RPC error: ${c.error}` : `Connected · block ${Number(c.block).toLocaleString("en-US")}`;
    $("chain").title = c.error ? "" : `${c.chainId === undefined ? "" : `chain ${c.chainId} · base ${c.baseFeeGwei.toFixed(3)} gwei · `}${c.rpc}`;
  } catch {
    $("chain").className = "chain bad";
    $("chain").textContent = "server offline";
  }
}

function setChain(key) {
  const before = state.chain?.kind;
  state.chain = state.chains.find((c) => c.key === key) ?? state.chains[0];
  if (before !== state.chain.kind) { // Solana has its own wallets and address format
    state.wallets = [];
    state.selected.clear();
    $("sweep-to").value = "";
    $("sweep-to").placeholder = isSolana() ? "Solana wallet address" : "0x… destination";
    $("token-address").placeholder = isSolana() ? "Token mint address" : "Token contract address (0x…)";
    $("import-keys").placeholder = isSolana() ? "One Solana private key per line (base58, or a [1,2,…] byte array)" : "One private key per line (0x…)";
  }
  localStorage.setItem("chain", state.chain.key);
  $("chain-select").value = state.chain.key;
  $("wallet-filter").value = localStorage.getItem(`filter:${state.chain.key}`) ?? "";
  $("chain").className = "chain";
  $("chain").textContent = "connecting…";
  for (const el of document.querySelectorAll(".native")) el.textContent = native();
  $("opt-fixed").textContent = `${native()} per wallet`;
  $("opt-percent").textContent = `% of each wallet's ${native()}`;
  $("fund-amount").placeholder = `${native()} each`;
  // Amounts and priority fees mean something different on each chain, so never carry them over.
  $("fund-amount").value = $("buy-amount").value = $("bridge-amount").value = "";
  $("tab-bridge").hidden = state.chain.key !== "ink";
  $("tab-move").hidden = isSolana();
  showPage(localStorage.getItem("page"));
  const fee = state.chain.priority;
  Object.assign($("priority"), { min: fee.min, step: fee.step, value: fee.default });
  $("priority-unit").textContent = fee.unit;
  // Tokens and pools belong to one chain, and so do the balances on screen.
  state.token = null;
  $("token-address").value = "";
  $("token-info").hidden = true;
  $("route").replaceChildren();
  state.wallets = state.wallets.map((w) => ({ ...w, native: "0", token: "0" }));
  state.sourceBalances = {};
  renderWallets();
  refreshStatus();
}
$("chain-select").addEventListener("change", (e) => {
  setChain(e.target.value);
  if (state.session) refreshWallets().catch((err) => toast(err.message, true));
});

// ---------- wallets ----------
async function refreshWallets() {
  const q = state.token ? `?token=${state.token.address}` : "";
  const { chain, token } = state;
  const wallets = await api(`/api/wallets${q}`);
  if (state.chain !== chain || state.token !== token) return; // stale: chain or token changed while loading
  state.wallets = wallets;
  renderWallets();
  loadRecipients();
  loadSourceBalances(); // not awaited: slower chains must not hold up trading
}

// ---------- bridge: ETH on the other source chains (shown on Ink only) ----------
const bridging = () => state.chain?.key === "ink";
let sourceLoad = 0;
/** Fills state.sourceBalances[source key] with { address: { native, max } }, or { error } if that chain can't be read. */
async function loadSourceBalances() {
  const load = ++sourceLoad;
  if (!bridging() || !state.wallets.length) return;
  const wallets = state.wallets.map((w) => w.address);
  await Promise.all(state.bridgeSources.map(async ({ key }) => {
    const result = await api("/api/bridge/balances", { source: key, wallets })
      .then((rows) => Object.fromEntries(rows.map((r) => [r.address, r])), (e) => ({ error: e.message }));
    if (load !== sourceLoad || !bridging()) return; // a newer load, or another chain, took over
    state.sourceBalances[key] = result;
    renderWallets();
  }));
}
function sourceCell(key, wallets, tag = "td") {
  const rows = state.sourceBalances[key];
  if (!rows || rows.error || wallets.some((w) => !rows[w.address]))
    return h(tag, { className: "num zero src", textContent: rows?.error ? "error" : "…", title: rows?.error ?? "Loading" });
  const sum = (k) => wallets.reduce((a, w) => a + BigInt(rows[w.address][k]), 0n);
  return h(tag, { className: `num src${sum("native") === 0n ? " zero" : ""}`, textContent: fmt(sum("native"), 18, 5), title: `${fmt(sum("max"), 18, 6)} ETH can be bridged` });
}
function renderBridgeInfo(pool, isSelection) {
  const scope = isSelection ? "selected" : "all shown";
  if ($("bridge-source").value === "ink") {
    $("bridge-info").textContent = `ETH on Ink (${scope}): ${fmt(pool.reduce((a, w) => a + BigInt(w.native), 0n), 18, 5)}`;
    return;
  }
  const totals = pickedSources().map(({ key, name }) => {
    const rows = state.sourceBalances[key];
    if (rows?.error) return `${name}: could not read balances`;
    if (!rows || pool.some((w) => !rows[w.address])) return `${name}: loading…`;
    return `${name}: ${fmt(pool.reduce((a, w) => a + BigInt(rows[w.address].max), 0n), 18, 5)} ETH`;
  });
  $("bridge-info").textContent = `Can be bridged (${scope}): ${totals.join(" · ")}`;
}

/** The chosen source chains; "all" is every chain that can bring ETH to Ink. */
const pickedSources = () => state.bridge.sources.filter((s) => ($("bridge-source").value === "all" ? s.key !== "ink" : s.key === $("bridge-source").value));
const bridgeDest = () => state.bridge.dests.find((d) => d.key === $("bridge-dest").value);
/** Offer only the destinations the chosen source can reach. */
function renderBridgeForm() {
  const from = $("bridge-source").value;
  const keep = $("bridge-dest").value;
  const reach = state.bridge.routes.filter((r) => (from === "all" ? r.to === "ink" && r.from === "base" : r.from === from));
  $("bridge-dest").replaceChildren(...reach.map((r) => h("option", { value: r.to, textContent: state.bridge.dests.find((d) => d.key === r.to).name })));
  if (reach.some((r) => r.to === keep)) $("bridge-dest").value = keep;
  const dest = bridgeDest();
  const solana = dest.key === "solana";
  $("bridge-recipient-field").hidden = !solana;
  const via = reach.find((r) => r.to === dest.key).via;
  $("bridge-lead").textContent = solana
    ? `Each selected wallet sends ETH, and the Solana wallet you choose receives SOL.${via ? " This takes two transfers, through the same wallet on Base." : ""}`
    : `Each selected wallet bridges ETH to its own address on ${dest.name}${dest.symbol === "ETH" ? "" : ` and receives ${dest.symbol}`}.`;
}
$("bridge-source").addEventListener("change", () => { renderBridgeForm(); renderWallets(); });
$("bridge-dest").addEventListener("change", renderBridgeForm);

async function loadRecipients() {
  if (!bridging()) return;
  const list = await api("/api/bridge/recipients").catch(() => null);
  if (!list) return;
  state.solanaWallets = list;
  const select = $("bridge-recipient");
  const keep = select.value;
  // Never preselected: where the money goes is a choice to make.
  select.replaceChildren(
    h("option", { value: "", textContent: list.length ? "Choose…" : "No Solana wallets yet" }),
    ...(list.length > 1 ? [h("option", { value: "pair", textContent: "One each, in list order" })] : []),
    ...list.map((w) => h("option", { value: w.address, textContent: `${w.label} · ${short(w.address)}` })));
  select.value = [...select.options].some((o) => o.value === keep) ? keep : "";
}

let lastPicked = null;
/** Select or clear one wallet, or with shift everything between it and the last one clicked. */
function pick(address, range) {
  const on = !state.selected.has(address);
  const list = visibleWallets().map((w) => w.address);
  const from = range ? list.indexOf(lastPicked) : -1;
  const to = list.indexOf(address);
  for (const a of from < 0 ? [address] : list.slice(Math.min(from, to), Math.max(from, to) + 1)) on ? state.selected.add(a) : state.selected.delete(a);
  lastPicked = address;
  renderWallets();
}

let renaming = false;
function renderWallets() {
  if (renaming) return; // a background balance update must not wipe the label being typed; saving it renders again
  const visible = visibleWallets();
  // A wallet that is not on screen must never stay selected: every action uses the selection.
  const shown = new Set(visible.map((w) => w.address));
  for (const a of state.selected) if (!shown.has(a)) state.selected.delete(a);
  const dec = state.token?.decimals ?? 18;
  $("th-token").textContent = state.token?.symbol ?? "Token";
  $("wallet-count").textContent = !state.wallets.length ? "" : visible.length < state.wallets.length ? `(${visible.length} of ${state.wallets.length})` : `(${state.wallets.length})`;
  $("wallets-empty").hidden = visible.length > 0;
  $("wallets-empty").textContent = state.wallets.length ? "No wallet label matches the filter." : "No wallets yet. Generate a batch or import private keys.";
  const groups = new Set(state.wallets.map((w) => w.label.replace(/\d+$/, "")).filter(Boolean));
  $("label-groups").replaceChildren(...[...groups].map((value) => h("option", { value })));
  const sources = bridging() ? state.bridgeSources : [];
  for (const el of document.querySelectorAll("#wallet-head .src, #wallet-foot .src")) el.remove();
  $("wallet-head").append(...sources.map((s) => h("th", { className: "num src", textContent: `ETH on ${s.name.replace(" Chain", "")}` })));
  const rows = visible.map((w) => {
    const cb = h("input", { type: "checkbox", checked: state.selected.has(w.address), ariaLabel: `Select ${w.label}` });
    const rename = h("button", { className: "rename", textContent: "✎", title: "Rename", ariaLabel: `Rename ${w.label}` });
    const label = h("td", { className: "label" }, w.label, rename);
    rename.addEventListener("click", () => {
      const input = h("input", { value: w.label, maxLength: 24 });
      renaming = true;
      label.replaceChildren(input);
      input.focus();
      input.select();
      const save = async () => {
        renaming = false;
        if (input.value.trim() && input.value !== w.label) await api("/api/wallets/rename", { address: w.address, label: input.value.trim() }).catch((e) => toast(e.message, true));
        renderWallets();
        refreshWallets().catch((e) => toast(e.message, true));
      };
      input.addEventListener("blur", save, { once: true });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Escape") input.value = w.label;
        if (e.key === "Enter" || e.key === "Escape") input.blur();
      });
    });
    const address = h("td", { className: "addr", textContent: short(w.address), title: `${w.address} — click to copy` });
    address.addEventListener("click", () => navigator.clipboard.writeText(w.address).then(() => toast("Address copied")));
    const num = (v, d) => h("td", { className: `num${BigInt(v) === 0n ? " zero" : ""}`, textContent: fmt(v, d) });
    const row = h("tr", { className: state.selected.has(w.address) ? "selected" : "" }, h("td", {}, cb), label, address, num(w.native, state.chain.decimals), num(state.token ? w.token : "0", dec), ...sources.map((s) => sourceCell(s.key, [w])));
    row.addEventListener("mousedown", (e) => e.shiftKey && e.preventDefault()); // no text selection while picking a range
    row.addEventListener("click", (e) => {
      if (e.target === cb || !e.target.closest("button, input, .addr")) pick(w.address, e.shiftKey);
    });
    return row;
  });
  $("wallet-rows").replaceChildren(...rows);

  const sel = visible.filter((w) => state.selected.has(w.address));
  const pool = sel.length ? sel : visible;
  const sum = (k) => pool.reduce((a, w) => a + BigInt(w[k]), 0n).toString();
  $("sel-count").textContent = sel.length ? `${sel.length} selected` : "Total";
  $("sum-hype").textContent = fmt(sum("native"), state.chain.decimals);
  $("sum-token").textContent = state.token ? fmt(sum("token"), dec) : "";
  $("wallet-foot").append(...sources.map((s) => sourceCell(s.key, pool)));
  if (sources.length) renderBridgeInfo(pool, sel.length > 0);
  $("check-all").checked = visible.length > 0 && sel.length === visible.length;

  const from = $("fund-from");
  const keep = from.value;
  from.replaceChildren(...state.wallets.map((w) => h("option", { value: w.address, textContent: `${w.label} · ${fmt(w.native, state.chain.decimals, 3)} ${native()}` })));
  if (state.wallets.some((w) => w.address === keep)) from.value = keep;
  renderActions();
}

function pickWhere(test) {
  state.selected = new Set(visibleWallets().filter(test).map((w) => w.address));
  renderWallets();
}
$("pick-all").addEventListener("click", () => pickWhere(() => true));
$("pick-none").addEventListener("click", () => pickWhere(() => false));
// Emptied wallets keep a speck of the native coin, so only amounts the table shows count as a balance.
$("pick-funded").addEventListener("click", () => pickWhere((w) => BigInt(w.token) > 0n || BigInt(w.native) >= 10n ** BigInt(state.chain.decimals - 4)));

$("check-all").addEventListener("change", (e) => {
  state.selected = new Set(e.target.checked ? visibleWallets().map((w) => w.address) : []);
  renderWallets();
});
$("wallet-filter").addEventListener("input", (e) => {
  localStorage.setItem(`filter:${state.chain.key}`, e.target.value);
  renderWallets();
});

let labelTargets = [];
$("btn-label").addEventListener("click", () => {
  labelTargets = selected();
  if (!labelTargets.length) return toast("Select wallets to label", true);
  $("label-hint").textContent = `Renames ${labelTargets.length} wallet${labelTargets.length === 1 ? "" : "s"} to the prefix plus a number, replacing their current labels. Numbers already used by other wallets are skipped.`;
  $("dlg-label").returnValue = "";
  $("dlg-label").showModal();
});
$("label-cancel").addEventListener("click", () => $("dlg-label").close(""));
$("dlg-label").addEventListener("close", async (e) => {
  const prefix = $("label-prefix").value.trim();
  if (e.target.returnValue !== "ok" || !prefix) return;
  const targets = new Set(labelTargets);
  const taken = new Set(state.wallets.filter((w) => !targets.has(w.address)).map((w) => w.label));
  let n = 1;
  try {
    for (const address of labelTargets) {
      while (taken.has(prefix + n)) n++;
      await api("/api/wallets/rename", { address, label: prefix + n++ });
    }
    await refreshWallets();
    toast(`Labelled ${labelTargets.length} wallet${labelTargets.length === 1 ? "" : "s"}${filterNote()}`);
  } catch (err) {
    toast(err.message, true);
    if (state.session) refreshWallets().catch(() => {}); // show the ones that were renamed
  }
});
$("btn-refresh").addEventListener("click", (e) => busy(e.currentTarget, refreshWallets));

$("btn-generate").addEventListener("click", () => $("dlg-generate").showModal());
$("dlg-generate").addEventListener("close", async (e) => {
  if (e.target.returnValue !== "ok") return;
  try {
    await api("/api/wallets/generate", { count: Number($("gen-count").value), prefix: $("gen-prefix").value });
    await refreshWallets();
    toast(`Wallets generated — export a backup of the keys${filterNote()}`);
  } catch (err) {
    toast(err.message, true);
  }
});

$("btn-import").addEventListener("click", () => $("dlg-import").showModal());
$("dlg-import").addEventListener("close", async (e) => {
  const keys = $("import-keys").value;
  $("import-keys").value = "";
  if (e.target.returnValue !== "ok" || !keys.trim()) return;
  try {
    const { added } = await api("/api/wallets/import", { keys });
    await refreshWallets();
    toast(`Imported ${added} wallet${added === 1 ? "" : "s"}${filterNote()}`);
  } catch (err) {
    toast(err.message, true);
  }
});

function download(text, name, ext) {
  const url = URL.createObjectURL(new Blob([text], { type: ext === "csv" ? "text/csv" : "text/plain" }));
  h("a", { href: url, download: `murmur-${name}-${new Date().toISOString().slice(0, 10)}.${ext}` }).click();
  URL.revokeObjectURL(url);
}

const keysCsv = (rows) => ["label,address,privateKey", ...rows.map((r) => `${r.label.replace(/,/g, " ")},${r.address},${r.privateKey}`)].join("\n");

// public addresses of the selected wallets: one per line, or label,address. No keys involved, so no password.
let addressTargets = [];
function renderAddresses() {
  $("addresses-out").value = ($("addresses-labels").checked
    ? ["label,address", ...addressTargets.map((w) => `${w.label.replace(/,/g, " ")},${w.address}`)]
    : addressTargets.map((w) => w.address)).join("\n");
}
$("btn-addresses").addEventListener("click", () => {
  addressTargets = state.wallets.filter((w) => state.selected.has(w.address));
  if (!addressTargets.length) return toast("Select wallets to export", true);
  $("addresses-hint").textContent = `${addressTargets.length} selected wallet${addressTargets.length === 1 ? "" : "s"}. Public addresses only, no private keys.`;
  renderAddresses();
  $("dlg-addresses").showModal();
});
$("addresses-labels").addEventListener("change", renderAddresses);
$("addresses-copy").addEventListener("click", () => navigator.clipboard.writeText($("addresses-out").value).then(() => toast("Addresses copied")));
$("addresses-download").addEventListener("click", () => download($("addresses-out").value, "addresses", $("addresses-labels").checked ? "csv" : "txt"));

// export: selected wallets, or all shown when none selected
let exportTargets = [];
$("btn-export").addEventListener("click", () => {
  if (!visibleWallets().length) return toast("No wallets to export", true);
  exportTargets = selected().length ? selected() : visibleWallets().map((w) => w.address);
  $("export-hint").textContent = `Exporting ${exportTargets.length} wallet${exportTargets.length === 1 ? "" : "s"} (${selected().length ? "selected" : filterNote() ? "all shown by the label filter" : "all"}). Confirm your vault password to reveal the keys.`;
  $("export-ask").hidden = false;
  $("export-result").hidden = true;
  $("export-password").value = $("export-out").value = $("export-error").textContent = "";
  $("dlg-export").showModal();
});
$("export-reveal").addEventListener("click", async () => {
  try {
    const rows = await api("/api/wallets/export", { wallets: exportTargets, password: $("export-password").value });
    $("export-out").value = keysCsv(rows);
    $("export-ask").hidden = true;
    $("export-result").hidden = false;
  } catch (err) {
    $("export-error").textContent = err.message;
  }
});
$("export-password").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    $("export-reveal").click();
  }
});
$("export-copy").addEventListener("click", () => navigator.clipboard.writeText($("export-out").value).then(() => toast("Keys copied to clipboard")));
$("export-download").addEventListener("click", () => {
  download($("export-out").value, "wallets", "csv");
});
$("dlg-export").addEventListener("close", () => ($("export-out").value = $("export-password").value = ""));

$("btn-remove").addEventListener("click", async () => {
  const wallets = selected();
  if (!wallets.length) return toast("Select wallets to remove", true);
  const funded = state.wallets.filter((w) => state.selected.has(w.address) && (BigInt(w.native) > 0n || BigInt(w.token) > 0n)).length;
  const ok = await confirmDialog(
    `Remove ${wallets.length} wallet${wallets.length === 1 ? "" : "s"}?`,
    `Their private keys are deleted from the vault and cannot be recovered unless you exported them.${funded ? ` ${funded} of them still hold funds on ${state.chain.name}.` : ""} ${isSolana() ? "Only SOL and the loaded token are checked here: they may hold other tokens." : `Only ${state.chain.name} balances are checked here: the same wallets may hold funds on ${state.chains.filter((c) => c !== state.chain && c.kind === state.chain.kind).map((c) => c.name).join(", ")}.`}`,
    "Remove",
  );
  if (!ok) return;
  await api("/api/wallets/remove", { wallets }).catch((e) => toast(e.message, true));
  await refreshWallets();
});

// ---------- activity log ----------
function txLink(hash, explorer = state.chain.explorer) {
  return h("a", { href: `${explorer}/tx/${hash}`, target: "_blank", rel: "noopener noreferrer", textContent: `${hash.slice(0, 10)}…` });
}
function logEntry(title, lines) {
  const log = $("log");
  if (log.querySelector(".empty")) log.replaceChildren();
  const okCount = lines.filter((l) => l.ok).length;
  const entry = h("div", { className: "log-entry" },
    h("div", { className: "log-title" },
      h("span", { textContent: `${new Date().toLocaleTimeString()} · ${state.chain.name} · ${title}` }),
      h("span", { className: okCount === lines.length ? "ok" : "fail", textContent: `${okCount}/${lines.length} succeeded` })),
    ...lines.map((l) => h("div", { className: "log-line" },
      h("span", { className: l.ok ? "ok" : "fail", textContent: l.ok ? "✓" : "✗" }),
      h("span", { textContent: l.who }),
      h("span", { className: "msg", textContent: l.msg }),
      l.hash ? txLink(l.hash, l.explorer) : "")));
  log.prepend(entry);
  // The log is a page of its own, so say how it went right away and leave a mark on the menu.
  const failed = okCount < lines.length;
  toast(`${title}: ${okCount}/${lines.length} succeeded${failed ? ". See Activity" : ""}`, failed);
  const badge = $("activity-badge");
  const seen = $("tab-activity").getAttribute("aria-current") === "page";
  badge.className = `badge${failed || (!badge.hidden && badge.classList.contains("bad")) ? " bad" : ""}`;
  badge.textContent = badge.classList.contains("bad") ? "Failed" : "New";
  badge.hidden = seen;
}
const labelOf = (a) => state.wallets.find((w) => w.address === a)?.label ?? short(a);
$("btn-clear-log").addEventListener("click", () => $("log").replaceChildren(h("p", { className: "empty", textContent: "Transactions will appear here." })));

// ---------- funding ----------
$("btn-fund").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const from = $("fund-from").value;
  const wallets = selected().filter((a) => a !== from);
  const amountEach = $("fund-amount").value;
  if (!wallets.length) throw new Error("Select the wallets to fund");
  if (!(Number(amountEach) > 0)) throw new Error(`Enter the ${native()} amount per wallet`);
  if (!(await confirmDialog(`Distribute ${native()}`, `Send ${amountEach} ${native()} to each of ${wallets.length} wallets (${(Number(amountEach) * wallets.length).toFixed(4)} ${native()} total) from ${labelOf(from)}?`, "Send"))) return;
  const r = await api("/api/distribute", { from, wallets, amountEach, priorityFee: priority() });
  logEntry(`Distribute ${native()}`, (r.batches ?? [{ ok: true, ...r }]).map((b) => ({
    ok: b.ok, who: labelOf(from), hash: b.hash, msg: `${fmt(b.total, state.chain.decimals)} ${native()} → ${b.recipients} wallets${b.ok ? "" : `: ${b.error}`}`,
  })));
  await refreshWallets();
}));

$("btn-sweep").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const to = $("sweep-to").value.trim();
  const wallets = selected();
  if (!wallets.length) throw new Error("Select the wallets to sweep");
  if (!isAddress(to)) throw new Error("Enter a valid destination address");
  if (!(await confirmDialog(`Sweep ${native()}`, `Send all ${native()} from ${wallets.length} wallets to ${to}? Check the address carefully — this cannot be undone.`, "Sweep"))) return;
  const res = await api("/api/sweep", { wallets, to, priorityFee: priority() });
  logEntry(`Sweep ${native()}`, res.map((r) => ({ ok: r.ok, who: labelOf(r.address), msg: r.ok ? `${fmt(r.amountIn, state.chain.decimals)} ${native()}` : r.error, hash: r.hash })));
  await refreshWallets();
}));

// Move everything to new wallets, one to one. The server pairs each old wallet with a new one and remembers it.
function askMove(wallets) {
  const dlg = $("dlg-move");
  $("move-hint").textContent = `Each of the ${wallets.length} selected wallets gets its own new wallet. Its tokens move first, then all its ${native()}.`;
  $("move-tokens").value = state.token?.address ?? "";
  $("move-error").textContent = "";
  $("move-ask").hidden = false;
  $("move-review").hidden = true;
  let plan = null;
  $("move-prepare").onclick = (e) => busy(e.currentTarget, async () => {
    try {
      $("move-error").textContent = "";
      const tokens = $("move-tokens").value.split(/[\s,;]+/).filter(Boolean);
      const bad = tokens.find((t) => !isAddress(t));
      if (bad) throw new Error(`Not a token address: ${bad}`);
      plan = await api("/api/move/prepare", { wallets, tokens, prefix: $("move-prefix").value });
      $("move-pairs").value = plan.pairs.map((p) => {
        const funds = [...plan.tokens.map((t, i) => `${fmt(p.tokens[i], t.decimals)} ${t.symbol}`), `${fmt(p.native, state.chain.decimals, 6)} ${native()}`];
        return `${p.label} ${short(p.address)} → ${p.toLabel} ${short(p.to)}   ${funds.join(" + ")}`;
      }).join("\n");
      const noGas = plan.pairs.filter((p) => BigInt(p.native) === 0n && p.tokens.some((t) => BigInt(t) > 0n));
      $("move-warn").textContent = `${plan.tokens.length ? `Only ${plan.tokens.map((t) => t.symbol).join(", ")} and ${native()}` : `No tokens are listed, so only ${native()}`} on ${state.chain.name} will move. Any other token stays behind in a wallet with no gas left.${noGas.length ? ` No ${native()} for gas, so these will fail: ${noGas.map((p) => p.label).join(", ")}.` : ""}`;
      $("move-password").value = $("move-backup-note").textContent = "";
      $("move-saved").checked = false; // asked every time: the funds are only as safe as this backup
      $("move-go").disabled = true;
      $("move-ask").hidden = true;
      $("move-review").hidden = false;
    } catch (err) {
      $("move-error").textContent = err.message;
    }
  });
  $("move-backup").onclick = (e) => busy(e.currentTarget, async () => {
    const note = $("move-backup-note");
    try {
      const targets = plan.pairs.map((p) => p.to);
      const rows = await api("/api/wallets/export", { wallets: targets, password: $("move-password").value });
      if (targets.some((t) => !rows.some((r) => r.address === t && r.privateKey))) throw new Error("Some keys are missing. Do not move yet");
      download(keysCsv(rows), "new-wallets", "csv");
      note.className = "small ok";
      note.textContent = `Downloaded the keys of ${rows.length} new wallet${rows.length === 1 ? "" : "s"}. Check the file opens, then tick the box.`;
    } catch (err) {
      note.className = "small fail";
      note.textContent = err.message;
    } finally {
      $("move-password").value = "";
    }
  });
  $("move-cancel").onclick = () => dlg.close("");
  dlg.returnValue = "";
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener("close", () => resolve({ plan, ok: dlg.returnValue === "ok" && !!plan }), { once: true }));
}
$("move-saved").addEventListener("change", (e) => ($("move-go").disabled = !e.target.checked));
$("move-password").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault(); // would submit the dialog
  $("move-backup").click();
});
$("dlg-move").addEventListener("close", () => ($("move-password").value = ""));
$("move-prefix").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault(); // would submit the dialog
  $("move-prepare").click();
});
$("btn-move").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const wallets = selected();
  if (!wallets.length) throw new Error("Select the old wallets to move");
  const { plan, ok } = await askMove(wallets);
  if (plan) await refreshWallets(); // show the new wallets, also after a cancel
  if (!ok) return;
  const res = await api("/api/move", { wallets, tokens: plan.tokens.map((t) => t.address), priorityFee: priority() });
  const coin = { symbol: native(), decimals: state.chain.decimals };
  logEntry("Move to new wallets", res.flatMap((r) => {
    const who = `${labelOf(r.address)} → ${labelOf(r.to)}`;
    if (!r.steps.length) return [{ ok: true, who, msg: "Nothing left to move" }];
    return r.steps.map((s) => {
      const unit = s.token ? plan.tokens.find((t) => t.address === s.token) : coin;
      return { ok: s.ok, who, hash: s.hash, msg: s.ok ? `${fmt(s.amount, unit.decimals, 6)} ${unit.symbol}` : `${unit.symbol}: ${s.error}` };
    });
  }));
  const failed = res.filter((r) => !r.ok).length;
  toast(failed ? `${failed} of ${res.length} wallets not fully moved. See Activity, then run it again` : `${res.length} wallet${res.length === 1 ? "" : "s"} moved${filterNote()}`, failed > 0);
  await refreshWallets();
}));

const BRIDGE_STATUS = {
  success: "arrived",
  partial: "finished, but not as quoted. Check the wallet on the destination chain",
  pending: "sent, not confirmed yet. Check the link before retrying",
  refund: "could not be filled and was refunded to the wallet",
  failure: "the bridge reported a failure. Check the link before retrying",
  reverted: "transaction reverted, nothing was bridged",
};
/** One transfer, written to Activity. Returns the result, or null if it did not fully arrive. */
async function runLeg(from, to, body) {
  const source = state.bridge.sources.find((s) => s.key === from);
  const dest = state.bridge.dests.find((d) => d.key === to);
  const title = `Bridge ${source.name} → ${dest.name}`;
  const line = { who: labelOf(body.wallet), explorer: source.explorer };
  try {
    const r = await api("/api/bridge", { from, to, ...body });
    const ok = r.status === "success";
    const got = ok ? fmt(r.arrived, dest.decimals, 6) : `~${fmt(r.received, dest.decimals, 6)}`;
    logEntry(title, [{ ...line, ok, hash: r.hash, msg: `${fmt(r.amountIn, 18, 6)} ETH → ${got} ${dest.symbol} (${r.bridge}) · ${BRIDGE_STATUS[r.status]}` }]);
    return ok ? r : null;
  } catch (err) {
    logEntry(title, [{ ...line, ok: false, msg: err.message }]);
    return null;
  }
}
/** Exact decimal string of a wei amount. */
const toEth = (wei) => `${BigInt(wei) / 10n ** 18n}.${(BigInt(wei) % 10n ** 18n).toString().padStart(18, "0")}`;

$("btn-bridge").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const sources = pickedSources();
  const dest = bridgeDest();
  const { via } = state.bridge.routes.find((r) => r.from === sources[0].key && r.to === dest.key);
  const amount = $("bridge-amount").value.trim() || null;
  const wallets = selected();
  if (!wallets.length) throw new Error("Select the wallets to bridge");
  if ($("bridge-amount").validity.badInput || (amount !== null && !(Number(amount) > 0))) throw new Error("Enter a valid ETH amount, or leave it empty for all");
  const recipients = {}; // Solana only; on EVM chains every wallet pays itself
  if (dest.key === "solana") {
    const to = $("bridge-recipient").value;
    if (!to) throw new Error(state.solanaWallets.length ? "Choose the Solana wallet that receives" : "Switch to Solana and generate or import a wallet first");
    if (to === "pair" && state.solanaWallets.length < wallets.length) throw new Error(`${wallets.length} wallets selected, but there are only ${state.solanaWallets.length} Solana wallets`);
    wallets.forEach((w, i) => (recipients[w] = to === "pair" ? state.solanaWallets[i].address : to));
  }
  // Read again rather than trusting the table. A wallet that can't cover its own gas is left out.
  const jobs = (await Promise.all(sources.map(async (source) =>
    (await api("/api/bridge/balances", { source: source.key, wallets })).filter((b) => BigInt(b.max) > 0n).map((b) => ({ ...b, source }))))).flat();
  const names = sources.map((s) => s.name).join(" or ");
  if (!jobs.length) throw new Error(`None of the selected wallets hold enough ETH on ${names} to bridge`);
  const summary = sources.map((s) => {
    const own = jobs.filter((j) => j.source === s);
    return `${s.name}: ${own.length} of ${wallets.length} wallets, up to ${fmt(own.reduce((a, j) => a + BigInt(j.max), 0n), 18, 5)} ETH`;
  }).join("; ");
  const solLabel = (a) => { const w = state.solanaWallets.find((x) => x.address === a); return `${w.label} (${short(a)})`; };
  const where = dest.key !== "solana" ? `to its own address on ${dest.name}`
    : $("bridge-recipient").value === "pair" ? `to Solana: ${jobs.map((j) => `${labelOf(j.address)} → ${solLabel(recipients[j.address])}`).join(", ")}`
    : `to ${solLabel($("bridge-recipient").value)} on Solana`;
  const twoStep = via ? " Each goes to the same wallet on Base first, then on to Solana. If the second transfer fails, the ETH stays on Base and you can finish with From: Base." : "";
  if (!(await confirmDialog(`Bridge to ${dest.name}`, `${summary}. Bridge ${amount ? `${amount} ETH` : "everything except a little gas"} from each wallet${sources.length > 1 ? " on each chain" : ""} ${where}, through LI.FI?${twoStep} They go one at a time; keep this tab open.`, "Bridge"))) return;
  for (const { address, source } of jobs) {
    const recipient = recipients[address] ?? null;
    if (via) {
      const first = await runLeg(source.key, via, { wallet: address, recipient: null, amount });
      if (first) await runLeg(via, dest.key, { wallet: address, recipient, amount: toEth(first.arrived), upTo: true });
    } else {
      await runLeg(source.key, dest.key, { wallet: address, recipient, amount });
    }
    if (!state.session) return; // vault was locked mid-run
  }
  await refreshWallets();
}));

// ---------- token ----------
function currentRoute() {
  return state.token?.routes.find((r) => r.id === $("route").value);
}
function renderRoute() {
  const r = currentRoute();
  $("route-warn").hidden = !r?.warn;
  $("route-warn").textContent = r?.warn ? `⚠ ${r.warn}` : "";
  $("route-price").textContent = r?.probeOut
    ? `0.01 ${native()} ≈ ${fmt(r.probeOut, state.token.decimals)} ${state.token.symbol} (after pool fee)`
    : r ? "No quote available for this pool (no liquidity, or the hook rejects quotes)." : "";
}
$("route").addEventListener("change", renderRoute);

$("btn-load-token").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const address = $("token-address").value.trim();
  if (!isAddress(address)) throw new Error("Enter a valid token address");
  const token = await api(`/api/token/${address}`);
  state.token = token;
  $("token-symbol").textContent = token.symbol;
  $("token-name").textContent = `${token.name} · ${token.decimals} decimals · supply ${fmt(token.totalSupply, token.decimals, 0)}`;
  $("route").replaceChildren(...token.routes.map((r) => h("option", { value: r.id, textContent: r.label + (r.probeOut ? "" : " (no quote)") })));
  $("token-info").hidden = false;
  if (!token.routes.length) {
    $("route-warn").hidden = false;
    $("route-warn").textContent = `No ${native()} pool found for this token on the supported DEXes.`;
    $("route-price").textContent = "";
  } else renderRoute();
  if (token.note) toast(token.note, true);
  await refreshWallets();
}));
$("token-address").addEventListener("keydown", (e) => e.key === "Enter" && $("btn-load-token").click());

// ---------- trading ----------
function tradeBase(slippageId) {
  const route = currentRoute();
  if (!state.token || !route) throw new Error("Load a token and choose a pool first");
  const wallets = selected();
  if (!wallets.length) throw new Error("Select at least one wallet");
  return { token: state.token.address, routeId: route.id, wallets, slippagePct: Number($(slippageId).value), priorityFee: priority() };
}
function logTrade(title, results, inDec, inSym, outDec, outSym) {
  logEntry(title, results.map((r) => ({
    ok: r.ok, hash: r.hash, who: labelOf(r.address),
    msg: r.ok ? `${fmt(r.amountIn, inDec)} ${inSym} → ~${fmt(r.expectedOut, outDec)} ${outSym}` : r.error,
  })));
}

$("btn-buy").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const base = tradeBase("buy-slippage");
  const mode = $("buy-mode").value;
  const amount = $("buy-amount").value;
  if (!(Number(amount) > 0)) throw new Error("Enter a buy amount");
  const { symbol, decimals } = state.token;
  const what = mode === "fixed" ? `${amount} ${native()} each (${(Number(amount) * base.wallets.length).toFixed(4)} ${native()} total)` : `${amount}% of each wallet's ${native()}`;
  const warn = currentRoute().warn ? ` Warning: ${currentRoute().warn}.` : "";
  if (!(await confirmDialog(`Buy ${symbol}`, `Buy with ${base.wallets.length} wallets, ${what}, max slippage ${base.slippagePct}%.${warn}`, "Buy"))) return;
  const res = await api("/api/buy", { ...base, mode, amount });
  logTrade(`Buy ${symbol}`, res, state.chain.decimals, native(), decimals, symbol);
  await refreshWallets();
}));

$("sell-presets").addEventListener("click", (e) => {
  if (e.target.dataset.pct) $("sell-percent").value = e.target.dataset.pct;
});
$("btn-sell").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  const base = tradeBase("sell-slippage");
  const percent = Number($("sell-percent").value);
  if (!(percent > 0 && percent <= 100)) throw new Error("Sell percent must be 1–100");
  const { symbol, decimals } = state.token;
  if (!(await confirmDialog(`Sell ${symbol}`, `Sell ${percent}% of the ${symbol} balance from ${base.wallets.length} wallets, max slippage ${base.slippagePct}%.`, "Sell"))) return;
  const res = await api("/api/sell", { ...base, percent });
  logTrade(`Sell ${symbol}`, res, decimals, symbol, state.chain.decimals, native());
  await refreshWallets();
}));

// ---------- settings ----------
$("btn-settings").addEventListener("click", async () => {
  const s = await api("/api/settings").catch(() => null);
  if (!s) return;
  $("rpc-label").textContent = `${s.name} RPC URL${s.chainId ? ` (chain ${s.chainId})` : ""}`;
  $("rpc-url").value = s.isDefault ? "" : s.rpcUrl;
  $("rpc-error").textContent = "";
  $("dlg-settings").showModal();
});
$("rpc-save").addEventListener("click", (e) => busy(e.currentTarget, async () => {
  try {
    await api("/api/settings/rpc", { rpcUrl: $("rpc-url").value.trim() });
    $("dlg-settings").close();
    toast("RPC updated");
    refreshStatus();
  } catch (err) {
    $("rpc-error").textContent = err.message;
  }
}));

// ---------- boot ----------
async function boot() {
  const { chains, bridge } = await fetch("/api/status").then((r) => r.json());
  state.chains = chains;
  state.bridge = bridge;
  state.bridgeSources = bridge.sources.filter((s) => s.key !== "ink"); // Ink's own balance already has a column
  $("bridge-source").replaceChildren(
    h("option", { value: "ink", textContent: "Ink" }),
    h("option", { value: "all", textContent: state.bridgeSources.map((s) => s.name.replace(" Chain", "")).join(" + ") }),
    ...state.bridgeSources.map((s) => h("option", { value: s.key, textContent: s.name })));
  renderBridgeForm();
  $("chain-select").replaceChildren(...chains.map((c) => h("option", { value: c.key, textContent: c.name })));
  setChain(localStorage.getItem("chain"));
  setInterval(refreshStatus, 10_000);
  if (state.session) refreshWallets().catch((e) => toast(e.message, true));
  else showLock();
}
boot().catch(() => {
  $("chain").className = "chain bad";
  $("chain").textContent = "server offline — reload once it is running";
});
