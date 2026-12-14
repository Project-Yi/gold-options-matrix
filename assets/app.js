/* Gold Options Matrix - Interactive ECharts Dashboard
 * Focused on: 黄金ETF 华安, 沪金 (AU + Options), 伦敦金 (XAU/USD), 纽约金 (GC + CME OG Options)
 */
(function () {
  "use strict";

  const CME_STORAGE_KEY = "gold_options_cme_imported_v1";
  const DEFAULT_STRIKE_SPAN = 28;
  const MIN_STRIKE_GAP = 4;
  // Fixed rolling display windows (in trading days) for right-column trend charts
  const TREND_WINDOW = {
    priceMp: 60, // 图 1：价格 K 线 + Max Pain + 成交量（近 60 交易日）
    vol: 90,     // 图 2：波动率 IV vs HV / 20日 HV（近 90 交易日）
    opt: 60,     // 图 3 & 4：全量期权持仓与交易趋势 + 空多比 PCR（近 60 交易日）
  };

  const state = {
    data: null,
    source: "shfe",          // 'shfe' | 'cme'
    contractCode: null,
    unitMode: "raw",         // depends on source
    strikeRange: null,       // { key: "src:code", anchorSpot, minIdx, maxIdx }
    wingVisible: [],         // currently displayed strikes on left dual-wing chart
    wingActiveStrike: null,  // currently pinned strike on click/tap (toggle off on same strike)
    wingTapBound: false,
    t1Series: "shfe",        // 'shfe' | 'etf518880' | 'gc'
    t2Source: "shfe",        // 'shfe' | 'gc'
    t34Source: "shfe",       // 'shfe' | 'cme'
    cmeLocal: null,          // optional browser-pasted/uploaded CME data
    liveStatus: null,        // live real-time quote timestamp string
    liveTimer: null,
    liveRetryTimer: null,
    liveRetryCount: 0,
    liveInFlight: false,
    liveFx: false,           // true once 133.USDCNH live FX rate synced
    userPickedContract: false,
    liveMainCme: null,       // live detected COMEX GC main contract YYMM (e.g. "2702")
    liveMainShfe: null,      // live detected SHFE AU main contract (e.g. "au2702")
    convCustom: false,       // true when user typed a custom price in the 3-way converter
    convDriver: null,        // 'etf' | 'autd' | 'xau' | null
    convUsePremium: true,    // include live domestic premium (default ON)
  };

  const charts = {
    wing: null,
    priceMp: null,
    vol: null,
    oiVol: null,
    pcr: null,
  };

  // Conversions are kept ONLY inside the left dual-wing option distribution table/chart
  const UNIT_CONFIG = {
    shfe: [
      { id: "raw", label: "沪金原价(元/g)", dec: 0 },
      { id: "spot", label: "折现(元/g)", dec: 0 },
      { id: "xau", label: "折国际($/oz)", dec: 0 },
      { id: "etf518880", label: "折黄金ETF 华安", dec: 2 },
    ],
    cme: [
      { id: "raw", label: "COMEX期价($)", dec: 0 },
      { id: "spot", label: "折现($/oz)", dec: 0 },
      { id: "cny_g", label: "折国内(元/g)", dec: 0 },
      { id: "etf518880", label: "折黄金ETF 华安", dec: 2 },
    ],
  };

  // ---------- Helpers ----------
  function fmtNum(n, dec = 2) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return "--";
    return Number(n).toFixed(dec);
  }

  function fmtInt(n) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return "--";
    return Math.round(Number(n)).toLocaleString("en-US");
  }

  function fmtSigned(n, dec = 2, suffix = "") {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return "--";
    const v = Number(n);
    const sign = v > 0 ? "+" : "";
    return `${sign}${v.toFixed(dec)}${suffix}`;
  }

  function chgClass(n) {
    const v = Number(n);
    if (!v || Number.isNaN(v)) return "neutral";
    return v > 0 ? "up" : "down";
  }

  function getActiveOptionDataset() {
    if (state.source === "cme") {
      return state.cmeLocal || (state.data && state.data.cme_options) || null;
    }
    return (state.data && state.data.shfe_options) || null;
  }

  function getUnitMeta() {
    const list = UNIT_CONFIG[state.source] || UNIT_CONFIG.shfe;
    return list.find((u) => u.id === state.unitMode) || list[0];
  }

  /** Convert a raw strike or underlying price for the dual-wing chart unit switcher */
  function convertPrice(val, source, unitMode, contract) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return null;
    const v = Number(val);
    const conv = state.data.conversions;
    const q = state.data.quotes;
    if (source === "shfe") {
      if (unitMode === "etf518880") return v * conv.shfe_to_518880;
      if (unitMode === "spot") {
        const fut = (contract && contract.futures_price) || q.au0.price;
        const basis = fut - (q.autd.price || fut);
        return v - basis;
      }
      if (unitMode === "xau") return (v / conv.usdcny) * conv.troy_oz_to_gram;
      return v;
    }
    if (source === "cme") {
      if (unitMode === "spot") return v - (q.intl_basis || 0);
      if (unitMode === "cny_g") return (v * conv.usdcny) / conv.troy_oz_to_gram;
      if (unitMode === "etf518880") return ((v * conv.usdcny) / conv.troy_oz_to_gram) * conv.shfe_to_518880;
      return v;
    }
    return v;
  }

  function pickPeakIndices(values, maxCount = 7) {
    const maxV = Math.max(...values, 0);
    if (maxV <= 0) return new Set();
    const threshold = maxV * 0.12;
    const minDist = Math.max(2, Math.ceil(values.length / 22));
    const candidates = [];
    for (let i = 0; i < values.length; i++) {
      const cur = values[i];
      if (cur < threshold) continue;
      const prev = i > 0 ? values[i - 1] : -1;
      const next = i < values.length - 1 ? values[i + 1] : -1;
      if (cur >= prev && cur >= next) candidates.push({ i, v: cur });
    }
    candidates.sort((a, b) => b.v - a.v);
    const chosen = [];
    for (const c of candidates) {
      if (chosen.length >= maxCount) break;
      if (chosen.every((idx) => Math.abs(idx - c.i) >= minDist)) chosen.push(c.i);
    }
    return new Set(chosen);
  }

  // ---------- Render Top Global Price Strip (Pure Native Prices) ----------
  function renderQuotes() {
    const q = state.data.quotes;
    const stampEl = document.getElementById("updated-at");
    if (state.liveStatus) {
      stampEl.innerHTML = `<i class="live-dot online" id="live-dot"></i>实时行情 ${state.liveStatus}`;
    } else {
      stampEl.innerHTML = `<i class="live-dot" id="live-dot"></i>日更 ${state.data.updated_at}`;
    }

    // 1. 黄金ETF 华安
    const e5 = q.etf518880 || {};
    document.getElementById("q-518880-price").textContent = fmtNum(e5.price, 3);
    const e5ChgEl = document.getElementById("q-518880-chg");
    e5ChgEl.textContent = `${fmtSigned(e5.change, 3)} (${fmtSigned(e5.change_pct, 2, "%")})`;
    e5ChgEl.className = `pc-chg ${chgClass(e5.change)}`;
    document.getElementById("q-518880-open").textContent = fmtNum(e5.open, 3);
    document.getElementById("q-518880-hl").textContent = `${fmtNum(e5.low, 3)}–${fmtNum(e5.high, 3)}`;
    document.getElementById("q-518880-date").textContent = e5.date ? `收盘 ${e5.date.slice(5)}` : "";

    // 2. SHFE AU0
    const au0 = q.au0 || {};
    const au0CodeEl = document.getElementById("q-au0-code");
    if (au0CodeEl) {
      const shfeMainTag =
        au0.main_contract ||
        (state.liveMainShfe ? state.liveMainShfe.replace(/^au/i, "") : "") ||
        (state.data.shfe_options && state.data.shfe_options.default_contract
          ? String(state.data.shfe_options.default_contract).replace(/^au/i, "")
          : "");
      au0CodeEl.textContent = shfeMainTag ? `SHFE AU · ${shfeMainTag}` : "SHFE AU";
    }
    document.getElementById("q-au0-price").textContent = fmtNum(au0.price, 2);
    const au0ChgEl = document.getElementById("q-au0-chg");
    au0ChgEl.textContent = `${fmtSigned(au0.change, 2)} (${fmtSigned(au0.change_pct, 2, "%")})`;
    au0ChgEl.className = `pc-chg ${chgClass(au0.change)}`;
    document.getElementById("q-cn-basis").textContent = `${fmtSigned(q.cn_basis, 2)} 元/g`;
    document.getElementById("q-au0-hl").textContent = `${fmtNum(au0.low, 1)}–${fmtNum(au0.high, 1)}`;

    // 3. SGE Au(T+D)
    const autd = q.autd || {};
    document.getElementById("q-autd-price").textContent = fmtNum(autd.price, 2);
    const autdChgEl = document.getElementById("q-autd-chg");
    autdChgEl.textContent = `${fmtSigned(autd.change, 2)} (${fmtSigned(autd.change_pct, 2, "%")})`;
    autdChgEl.className = `pc-chg ${chgClass(autd.change)}`;
    document.getElementById("q-autd-prev").textContent = `${fmtNum(autd.prev_close, 2)} 元/g`;
    document.getElementById("q-autd-hl").textContent = `${fmtNum(autd.low, 1)}–${fmtNum(autd.high, 1)}`;

    // 4. XAU/USD 伦敦金
    const xau = q.xau || {};
    document.getElementById("q-xau-price").textContent = fmtNum(xau.price, 2);
    const xauChgEl = document.getElementById("q-xau-chg");
    xauChgEl.textContent = `${fmtSigned(xau.change, 2)} (${fmtSigned(xau.change_pct, 2, "%")})`;
    xauChgEl.className = `pc-chg ${chgClass(xau.change)}`;
    document.getElementById("q-xau-prev").textContent = `${fmtNum(xau.prev_close, 2)} $`;
    document.getElementById("q-xau-hl").textContent = `${fmtNum(xau.low, 1)}–${fmtNum(xau.high, 1)}`;

    // 5. COMEX GC 纽约金
    const gc = q.gc || {};
    const gcCodeEl = document.getElementById("q-gc-code");
    if (gcCodeEl) {
      const cmeMainTag =
        gc.main_contract ||
        state.liveMainCme ||
        (state.data.cme_options && state.data.cme_options.default_contract
          ? String(state.data.cme_options.default_contract)
          : "");
      gcCodeEl.textContent = cmeMainTag ? `GC · ${cmeMainTag}` : "GC";
    }
    document.getElementById("q-gc-price").textContent = fmtNum(gc.price, 2);
    const gcChgEl = document.getElementById("q-gc-chg");
    gcChgEl.textContent = `${fmtSigned(gc.change, 2)} (${fmtSigned(gc.change_pct, 2, "%")})`;
    gcChgEl.className = `pc-chg ${chgClass(gc.change)}`;
    document.getElementById("q-intl-basis").textContent = `${fmtSigned(q.intl_basis, 2)} $`;
    document.getElementById("q-gc-hl").textContent = `${fmtNum(gc.low, 1)}–${fmtNum(gc.high, 1)}`;
  }

  // ---------- Render Contract Selector & Unit Switcher ----------
  function renderContractControls() {
    const ds = getActiveOptionDataset();
    const select = document.getElementById("contract-select");
    const pillsWrap = document.getElementById("contract-pills");
    const unitWrap = document.getElementById("unit-switcher");

    // Unit switcher buttons (kept ONLY for the dual-wing option distribution table/chart)
    const units = UNIT_CONFIG[state.source] || UNIT_CONFIG.shfe;
    if (!units.some((u) => u.id === state.unitMode)) state.unitMode = units[0].id;
    unitWrap.innerHTML = "";
    units.forEach((u) => {
      const b = document.createElement("button");
      b.className = `unit-btn${u.id === state.unitMode ? " active" : ""}`;
      b.textContent = u.label;
      b.addEventListener("click", () => {
        state.unitMode = u.id;
        renderContractControls();
        renderWingPanel();
      });
      unitWrap.appendChild(b);
    });

    const contractsMap = (ds && ds.contracts) || {};
    const codes = Object.keys(contractsMap).sort();

    select.innerHTML = "";
    pillsWrap.innerHTML = "";
    if (!codes.length) {
      const opt = document.createElement("option");
      opt.textContent = "等待导入 CME 期权数据";
      select.appendChild(opt);
      state.contractCode = null;
      return;
    }

    if (!state.contractCode || !contractsMap[state.contractCode]) {
      state.contractCode = contractsMap[ds.default_contract] ? ds.default_contract : codes[0];
    }

    codes.forEach((code) => {
      const c = contractsMap[code];
      const opt = document.createElement("option");
      opt.value = code;
      const isMain = code === ds.default_contract;
      opt.textContent =
        state.source === "shfe"
          ? `${code.toUpperCase()} 合约${isMain ? " (主连)" : ""} · OI ${fmtInt(c.total_oi)}`
          : `${c.label || code}${isMain ? " (主连)" : ""} · OI ${fmtInt(c.total_oi)}`;
      if (code === state.contractCode) opt.selected = true;
      select.appendChild(opt);
    });

    const pillCodes = codes.slice(0, 6);
    if (ds.default_contract && contractsMap[ds.default_contract] && !pillCodes.includes(ds.default_contract)) {
      pillCodes[pillCodes.length - 1] = ds.default_contract;
    }
    pillCodes.forEach((code) => {
      const c = contractsMap[code];
      const btn = document.createElement("button");
      btn.className = `pill-tab${code === state.contractCode ? " active" : ""}`;
      btn.innerHTML = `${c.label || code}${code === ds.default_contract ? '<span class="main-dot" title="期货主连合约"></span>' : ""}`;
      btn.title = `${code}${code === ds.default_contract ? " (期货主连)" : ""} | 到期: ${c.expiry || "--"} | 总存量: ${fmtInt(c.total_oi)}`;
      btn.addEventListener("click", () => {
        state.userPickedContract = true;
        state.contractCode = code;
        state.wingActiveStrike = null;
        renderContractControls();
        renderWingPanel();
      });
      pillsWrap.appendChild(btn);
    });
  }

  // ---------- Render Left Main Panel: Dual-Wing Call/Put Chart ----------
  /**
   * Build the slider's effective strike pool:
   * - SHFE has only ~60-80 strikes total (step ¥8 ≈ 1%), so keep full range.
   * - CME has 400-550 strikes ($2100~$9000, step $5 ≈ 0.13%), making the slider too twitchy;
   *   bound CME's slider pool to -15% ~ +20% around current price (expanded slightly if Max Pain sits nearby)
   *   so dragging stays smooth and focused on the active trading zone.
   */
  function getSliderStrikes(allStrikes, rawSpot, contract, source) {
    const sorted = [...(allStrikes || [])].sort((a, b) => a.strike - b.strike);
    if (source !== "cme" || sorted.length <= 100 || !(rawSpot > 0)) return sorted;

    let lo = rawSpot * 0.85;
    let hi = rawSpot * 1.20;
    const mp = contract && contract.max_pain;
    if (mp > 0 && mp >= rawSpot * 0.78 && mp <= rawSpot * 1.28) {
      lo = Math.min(lo, mp * 0.98);
      hi = Math.max(hi, mp * 1.02);
    }
    const filtered = sorted.filter((s) => s.strike >= lo && s.strike <= hi);
    return filtered.length >= 20 ? filtered : sorted;
  }

  function getDefaultStrikeRange(pool, rawSpot, source) {
    if (!pool.length) return { minIdx: 0, maxIdx: 0 };
    let centerIdx = 0;
    let bestDist = Infinity;
    pool.forEach((s, i) => {
      const dist = Math.abs(s.strike - rawSpot);
      if (dist < bestDist) {
        bestDist = dist;
        centerIdx = i;
      }
    });

    if (source === "cme" && rawSpot > 0) {
      // CME near-month strikes are spaced every $5 (0.13%), so default to ±8% around current price
      // (~120 strikes, covering Max Pain & nearest Call/Put Walls), clamped to [28, 140] strikes.
      const loTarget = rawSpot * 0.92;
      const hiTarget = rawSpot * 1.08;
      let minIdx = pool.findIndex((s) => s.strike >= loTarget);
      if (minIdx < 0) minIdx = 0;
      let maxIdx = pool.length - 1;
      for (let i = pool.length - 1; i >= 0; i--) {
        if (pool[i].strike <= hiTarget) {
          maxIdx = i;
          break;
        }
      }
      const span = maxIdx - minIdx + 1;
      if (span < DEFAULT_STRIKE_SPAN) {
        const half = Math.floor(DEFAULT_STRIKE_SPAN / 2);
        minIdx = Math.max(0, centerIdx - half);
        maxIdx = Math.min(pool.length - 1, minIdx + DEFAULT_STRIKE_SPAN - 1);
        minIdx = Math.max(0, maxIdx - DEFAULT_STRIKE_SPAN + 1);
      } else if (span > 140) {
        const half = 70;
        minIdx = Math.max(0, centerIdx - half);
        maxIdx = Math.min(pool.length - 1, minIdx + 139);
        minIdx = Math.max(0, maxIdx - 139);
      }
      return { minIdx, maxIdx };
    }

    const half = Math.floor(DEFAULT_STRIKE_SPAN / 2);
    let minIdx = Math.max(0, centerIdx - half);
    let maxIdx = Math.min(pool.length - 1, minIdx + DEFAULT_STRIKE_SPAN - 1);
    minIdx = Math.max(0, maxIdx - DEFAULT_STRIKE_SPAN + 1);
    return { minIdx, maxIdx };
  }

  function renderWingPanel(silent = false) {
    const ds = getActiveOptionDataset();
    const contract = ds && ds.contracts && ds.contracts[state.contractCode];
    const emptyEl = document.getElementById("cme-empty-state");
    const chartEl = document.getElementById("chart-wing");
    const noticeEl = document.getElementById("wing-notice");

    if (!contract) {
      emptyEl.style.display = "block";
      chartEl.style.display = "none";
      noticeEl.classList.remove("show");
      document.getElementById("wing-title").textContent = "芝商所 CME 纽约金期权（OG / 192）";
      document.getElementById("wing-asof").textContent = "等待数据";
      document.getElementById("m-basis").textContent = `${fmtSigned(state.data.quotes.intl_basis, 1)} (期$${fmtNum(state.data.quotes.gc.price, 1)} / 现$${fmtNum(state.data.quotes.xau.price, 1)})`;
      document.getElementById("m-maxpain").textContent = "--";
      document.getElementById("m-pcr").textContent = "--";
      document.getElementById("m-expiry").textContent = "--";
      document.getElementById("wall-call-main").textContent = "--";
      document.getElementById("wall-call-sub").textContent = "导入 CME 文件后自动计算";
      document.getElementById("wall-put-main").textContent = "--";
      document.getElementById("wall-put-sub").textContent = "导入 CME 文件后自动计算";
      return;
    }

    emptyEl.style.display = "none";
    chartEl.style.display = "block";
    noticeEl.classList.remove("show");

    const unitMeta = getUnitMeta();
    const q = state.data.quotes;
    const rawSpot =
      state.source === "shfe"
        ? (contract.futures_price || q.au0.price)
        : (contract.underlying_price || q.gc.price);

    const dispSpot = convertPrice(rawSpot, state.source, state.unitMode, contract);
    const dispMp = contract.max_pain != null ? convertPrice(contract.max_pain, state.source, state.unitMode, contract) : null;

    const srcLabel =
      state.source === "shfe"
        ? `${contract.code.toUpperCase()} 上期所沪金期权`
        : (contract.name || `芝商所 CME 纽约金期权 (${contract.label || contract.code})`);
    document.getElementById("wing-title").textContent = `${srcLabel}（${unitMeta.label}）`;
    document.getElementById("wing-asof").textContent = `清算日 ${ds.as_of || "--"}`;

    if (state.source === "shfe") {
      const basis = (contract.futures_price || q.au0.price) - (q.autd.price || q.au0.price);
      document.getElementById("m-basis").textContent =
        `${fmtSigned(basis, 2)} (期${fmtNum(contract.futures_price, 1)} / 现${fmtNum(q.autd.price, 1)})`;
    } else {
      document.getElementById("m-basis").textContent =
        `${fmtSigned(q.intl_basis, 1)} (期$${fmtNum(q.gc.price, 1)} / 现$${fmtNum(q.xau.price, 1)})`;
    }

    let mpChgText = "";
    if (contract.max_pain_chg != null) {
      const dispChg =
        convertPrice(contract.max_pain, state.source, state.unitMode, contract) -
        convertPrice(contract.max_pain - contract.max_pain_chg, state.source, state.unitMode, contract);
      const cleanChg = Math.abs(dispChg) < 1e-9 ? 0 : dispChg;
      mpChgText = ` (${fmtSigned(cleanChg, unitMeta.dec)})`;
    }
    document.getElementById("m-maxpain").textContent =
      dispMp != null ? `${fmtNum(dispMp, unitMeta.dec)}${mpChgText}` : "--";

    document.getElementById("m-pcr").textContent =
      `${fmtNum(contract.pcr, 2)} (${fmtInt(contract.total_put_oi)} : ${fmtInt(contract.total_call_oi)})`;

    document.getElementById("m-expiry").textContent =
      `${contract.expiry || "--"}${contract.days_to_expiry && contract.days_to_expiry !== "--" ? ` (余 ${contract.days_to_expiry} 天)` : ""}`;

    // Compute Call Walls & Put Walls (displayed in current chart unit only)
    const allStrikes = contract.strikes || [];
    const callCands = allStrikes
      .filter((s) => s.strike >= rawSpot * 0.99 && s.call_oi > 0)
      .sort((a, b) => b.call_oi - a.call_oi);
    const putCands = allStrikes
      .filter((s) => s.strike <= rawSpot * 1.01 && s.put_oi > 0)
      .sort((a, b) => b.put_oi - a.put_oi);

    const topCall = callCands[0] || [...allStrikes].sort((a, b) => b.call_oi - a.call_oi)[0];
    const secCall = callCands[1];
    const topPut = putCands[0] || [...allStrikes].sort((a, b) => b.put_oi - a.put_oi)[0];
    const secPut = putCands[1];

    if (topCall) {
      const cDisp = convertPrice(topCall.strike, state.source, state.unitMode, contract);
      document.getElementById("wall-call-main").textContent =
        `${fmtNum(cDisp, unitMeta.dec)} (存量 ${fmtInt(topCall.call_oi)}${ds.has_oi_change ? `, ${fmtSigned(topCall.call_chg, 0)}` : ""})`;
      document.getElementById("wall-call-sub").textContent = secCall
        ? `次强阻力: ${fmtNum(convertPrice(secCall.strike, state.source, state.unitMode, contract), unitMeta.dec)} (存量 ${fmtInt(secCall.call_oi)}${ds.has_oi_change ? `, ${fmtSigned(secCall.call_chg, 0)}` : ""})`
        : "上方无次级显著峰值";
    } else {
      document.getElementById("wall-call-main").textContent = "--";
      document.getElementById("wall-call-sub").textContent = "";
    }

    if (topPut) {
      const pDisp = convertPrice(topPut.strike, state.source, state.unitMode, contract);
      document.getElementById("wall-put-main").textContent =
        `${fmtNum(pDisp, unitMeta.dec)} (存量 ${fmtInt(topPut.put_oi)}${ds.has_oi_change ? `, ${fmtSigned(topPut.put_chg, 0)}` : ""})`;
      document.getElementById("wall-put-sub").textContent = secPut
        ? `次强支撑: ${fmtNum(convertPrice(secPut.strike, state.source, state.unitMode, contract), unitMeta.dec)} (存量 ${fmtInt(secPut.put_oi)}${ds.has_oi_change ? `, ${fmtSigned(secPut.put_chg, 0)}` : ""})`
        : "下方无次级显著峰值";
    } else {
      document.getElementById("wall-put-main").textContent = "--";
      document.getElementById("wall-put-sub").textContent = "";
    }

    // Dual-handle range filter over the effective strike pool for this contract
    const rangeKey = `${state.source}:${state.contractCode}`;
    const anchorSpot =
      state.strikeRange && state.strikeRange.key === rangeKey && state.strikeRange.anchorSpot > 0
        ? state.strikeRange.anchorSpot
        : rawSpot;
    const pool = getSliderStrikes(allStrikes, anchorSpot, contract, state.source);
    const maxPossible = Math.max(0, pool.length - 1);
    const minGap = Math.min(state.source === "cme" ? 10 : MIN_STRIKE_GAP, maxPossible);
    if (!state.strikeRange || state.strikeRange.key !== rangeKey) {
      state.strikeRange = { key: rangeKey, anchorSpot, ...getDefaultStrikeRange(pool, anchorSpot, state.source) };
    }
    let startIdx = Math.max(0, Math.min(maxPossible - minGap, state.strikeRange.minIdx));
    let endIdx = Math.max(startIdx + minGap, Math.min(maxPossible, state.strikeRange.maxIdx));
    state.strikeRange.minIdx = startIdx;
    state.strikeRange.maxIdx = endIdx;
    const visible = pool.slice(startIdx, endIdx + 1);
    state.wingVisible = visible;

    const minSlider = document.getElementById("strike-min");
    const maxSlider = document.getElementById("strike-max");
    const fillEl = document.getElementById("strike-range-fill");
    if (minSlider && maxSlider) {
      minSlider.min = "0";
      minSlider.max = String(maxPossible);
      minSlider.value = String(startIdx);
      maxSlider.min = "0";
      maxSlider.max = String(maxPossible);
      maxSlider.value = String(endIdx);
      // Raise lower thumb above upper thumb when near right edge so both remain easy to grab
      minSlider.style.zIndex = maxPossible > 0 && startIdx > maxPossible * 0.78 ? "4" : "2";
      maxSlider.style.zIndex = "3";
      if (fillEl) {
        const leftPct = maxPossible > 0 ? (startIdx / maxPossible) * 100 : 0;
        const rightPct = maxPossible > 0 ? (endIdx / maxPossible) * 100 : 100;
        fillEl.style.left = `${leftPct}%`;
        fillEl.style.width = `${Math.max(0, rightPct - leftPct)}%`;
      }
    }
    const lowDisp = convertPrice(visible[0]?.strike, state.source, state.unitMode, contract);
    const highDisp = convertPrice(visible[visible.length - 1]?.strike, state.source, state.unitMode, contract);
    document.getElementById("strike-span-label").textContent =
      `${fmtNum(lowDisp, unitMeta.dec)} ~ ${fmtNum(highDisp, unitMeta.dec)} (${visible.length}档)`;

    const yLabels = visible.map((s) =>
      fmtNum(convertPrice(s.strike, state.source, state.unitMode, contract), unitMeta.dec)
    );
    const callOis = visible.map((s) => s.call_oi || 0);
    const putOis = visible.map((s) => s.put_oi || 0);
    const callChgs = visible.map((s) => s.call_chg || 0);
    const putChgs = visible.map((s) => s.put_chg || 0);

    const rawMaxOi = Math.max(...callOis, ...putOis, 10);
    const niceStepOi = Math.pow(10, Math.floor(Math.log10(rawMaxOi))) || 10;
    const oiAxisMax = Math.ceil((rawMaxOi * 1.18) / niceStepOi) * niceStepOi;

    const rawMaxChg = Math.max(
      ...callChgs.map((x) => Math.abs(x)),
      ...putChgs.map((x) => Math.abs(x)),
      10
    );
    const niceStepChg = Math.pow(10, Math.floor(Math.log10(rawMaxChg))) || 10;
    const chgAxisMax = Math.ceil((rawMaxChg * 1.18) / niceStepChg) * niceStepChg;

    const callPeaks = pickPeakIndices(callOis, 7);
    const putPeaks = pickPeakIndices(putOis, 7);

    const callLineData = callOis.map((v, i) =>
      callPeaks.has(i)
        ? {
            value: v,
            label: {
              show: true,
              position: v > oiAxisMax * 0.78 ? "left" : "right",
              distance: 5,
              formatter: () => fmtInt(v),
              color: "#33302b",
              fontSize: 10.5,
              fontWeight: 600,
            },
          }
        : v
    );

    const putLineData = putOis.map((v, i) =>
      putPeaks.has(i)
        ? {
            value: v,
            label: {
              show: true,
              position: v > oiAxisMax * 0.78 ? "left" : "right",
              distance: 5,
              formatter: () => fmtInt(v),
              color: "#33302b",
              fontSize: 10.5,
              fontWeight: 600,
            },
          }
        : v
    );

    const styleBarData = (arr) =>
      arr.map((v) => ({
        value: v,
        itemStyle: {
          color: v >= 0 ? "#00898a" : "#679b9c",
          borderRadius: v >= 0 ? [0, 2, 2, 0] : [2, 0, 0, 2],
        },
      }));

    const findClosestIdx = (targetRaw) => {
      if (targetRaw == null || !visible.length) return null;
      let idx = 0;
      let dMin = Infinity;
      visible.forEach((s, i) => {
        const d = Math.abs(s.strike - targetRaw);
        if (d < dMin) {
          dMin = d;
          idx = i;
        }
      });
      return idx;
    };

    const spotIdx = findClosestIdx(rawSpot);
    const mpIdx = findClosestIdx(contract.max_pain);

    const mpOutTag =
      contract.max_pain == null
        ? ""
        : contract.max_pain > visible[visible.length - 1].strike
        ? " ↑"
        : contract.max_pain < visible[0].strike
        ? " ↓"
        : "";

    const spotOutTag =
      rawSpot == null || !visible.length
        ? ""
        : rawSpot > visible[visible.length - 1].strike
        ? " ↑"
        : rawSpot < visible[0].strike
        ? " ↓"
        : "";

    const spotLineText =
      state.unitMode === "raw"
        ? `期价: ${fmtNum(dispSpot, unitMeta.dec)}${spotOutTag}`
        : `价格: ${fmtNum(dispSpot, unitMeta.dec)}${spotOutTag}`;

    const buildMarkLines = () => {
      const lines = [];
      if (spotIdx !== null) {
        lines.push({
          yAxis: yLabels[spotIdx],
          lineStyle: { color: "#4a4640", type: "dashed", width: 1.3 },
          label: {
            show: true,
            position: "insideEndBottom",
            formatter: spotLineText,
            color: "#3b3833",
            fontSize: 10.5,
            fontWeight: 700,
            backgroundColor: "rgba(220,217,208,0.88)",
            padding: [1, 4],
            borderRadius: 2,
          },
        });
      }
      if (mpIdx !== null && dispMp !== null) {
        const mpPos = mpIdx === spotIdx ? "insideEndTop" : "insideEndBottom";
        lines.push({
          yAxis: yLabels[mpIdx],
          lineStyle: { color: "#5e5a52", type: "dashed", width: 1.2 },
          label: {
            show: true,
            position: mpPos,
            formatter: `最大痛苦价值: ${fmtNum(dispMp, unitMeta.dec)}${mpOutTag}`,
            color: "#4a4640",
            fontSize: 10.5,
            fontWeight: 700,
            backgroundColor: "rgba(220,217,208,0.88)",
            padding: [1, 4],
            borderRadius: 2,
          },
        });
      }
      return lines;
    };

    if (!charts.wing) {
      charts.wing = echarts.init(chartEl);
    }
    if (!state.wingTapBound) {
      bindWingTapHandler(chartEl);
      state.wingTapBound = true;
    }

    const markLines = buildMarkLines();
    const isNarrow = window.innerWidth < 680;
    const leftPad = isNarrow ? 44 : 54;
    const updateDateYmd = (ds.updated_date || ds.as_of || "").slice(0, 10);

    const option = {
      animation: !silent,
      animationDuration: silent ? 0 : 200,
      animationDurationUpdate: 0,
      backgroundColor: "#dcd9d0",
      title: [
        {
          text: "看涨分布",
          left: "25%",
          top: 8,
          textAlign: "center",
          textStyle: { fontSize: 13.5, fontWeight: 700, color: "#252320" },
        },
        {
          text: `更新于 ${updateDateYmd}`,
          left: "52%",
          top: 10,
          textAlign: "center",
          textStyle: { fontSize: 11, fontWeight: 500, color: "#68635a" },
        },
        {
          text: "看跌分布",
          left: "78%",
          top: 8,
          textAlign: "center",
          textStyle: { fontSize: 13.5, fontWeight: 700, color: "#252320" },
        },
      ],
      tooltip: {
        trigger: "axis",
        triggerOn: "none",
        confine: true,
        axisPointer: {
          type: "line",
          lineStyle: { color: "#7a756b", type: "dashed", width: 1 },
        },
        position: (point, _params, _dom, _rect, size) => {
          const viewW = size.viewSize[0];
          const viewH = size.viewSize[1];
          const boxW = size.contentSize[0];
          const boxH = size.contentSize[1];
          if (viewW < 680) {
            const x = Math.max(8, Math.min(viewW - boxW - 8, (viewW - boxW) / 2));
            const yAbove = point[1] - boxH - 14;
            const y = yAbove >= 84 ? yAbove : Math.min(viewH - boxH - 10, point[1] + 16);
            return [x, Math.max(8, y)];
          }
          const x = point[0] + boxW + 20 <= viewW ? point[0] + 14 : Math.max(8, point[0] - boxW - 14);
          const y = Math.max(12, Math.min(viewH - boxH - 12, point[1] - boxH / 2));
          return [x, y];
        },
        backgroundColor: "rgba(32, 30, 27, 0.94)",
        borderColor: "#575249",
        borderWidth: 1,
        textStyle: { color: "#f6f5f1", fontSize: 12 },
        formatter: (params) => {
          if (!params || !params.length) return "";
          const idx = params[0].dataIndex;
          const row = visible[idx];
          if (!row) return "";
          const dispVal = fmtNum(convertPrice(row.strike, state.source, state.unitMode, contract), unitMeta.dec);
          const rawLabel = state.source === "shfe" ? `${row.strike} 元/g` : `$${fmtNum(row.strike, 1)}`;
          const showOrig = state.unitMode !== "raw";
          const cChgColor = row.call_chg > 0 ? "#4fd1c5" : row.call_chg < 0 ? "#fca5a5" : "#ccc";
          const pChgColor = row.put_chg > 0 ? "#4fd1c5" : row.put_chg < 0 ? "#fca5a5" : "#ccc";
          return `
            <div style="min-width:210px;line-height:1.6;">
              <div style="font-weight:700;font-size:13px;border-bottom:1px solid rgba(255,255,255,0.16);padding-bottom:4px;margin-bottom:5px;">
                行权价: ${dispVal}${showOrig ? ` <span style="font-weight:400;color:#bfb9ad;font-size:11px;">(原 ${rawLabel})</span>` : ""}
              </div>
              <div style="display:flex;justify-content:space-between;gap:14px;">
                <div>
                  <div style="color:#ff8972;font-weight:700;">看涨 Call</div>
                  <div>存量: <b>${fmtInt(row.call_oi)}</b></div>
                  <div>变动: <b style="color:${cChgColor}">${ds.has_oi_change ? fmtSigned(row.call_chg, 0) : "--"}</b></div>
                  <div>成交: ${fmtInt(row.call_vol)}${row.call_iv ? ` · IV ${row.call_iv}%` : ""}</div>
                </div>
                <div style="border-left:1px solid rgba(255,255,255,0.14);padding-left:12px;">
                  <div style="color:#6dd5d6;font-weight:700;">看跌 Put</div>
                  <div>存量: <b>${fmtInt(row.put_oi)}</b></div>
                  <div>变动: <b style="color:${pChgColor}">${ds.has_oi_change ? fmtSigned(row.put_chg, 0) : "--"}</b></div>
                  <div>成交: ${fmtInt(row.put_vol)}${row.put_iv ? ` · IV ${row.put_iv}%` : ""}</div>
                </div>
              </div>
              <div style="margin-top:5px;padding-top:4px;border-top:1px solid rgba(255,255,255,0.12);font-size:10.5px;color:#a8a296;text-align:center;">
                再点同一价位关闭 · 点击其他价位切换
              </div>
            </div>`;
        },
      },
      axisPointer: {
        link: [{ yAxisIndex: "all" }],
        triggerOn: "none",
      },
      grid: [
        { left: leftPad, right: "52.5%", top: 84, bottom: 44, containLabel: false },
        { left: "54.5%", right: 14, top: 84, bottom: 44, containLabel: false },
      ],
      xAxis: [
        {
          type: "value",
          gridIndex: 0,
          position: "top",
          min: 0,
          max: oiAxisMax,
          splitNumber: 2,
          name: "存量",
          nameLocation: "middle",
          nameGap: 26,
          nameTextStyle: { color: "#4e4a42", fontSize: 11, fontWeight: 600 },
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: {
            color: "#57534a",
            fontSize: 10.5,
            margin: 8,
            formatter: (v) => (v >= 10000 ? `${(v / 1000).toFixed(0)}k` : fmtInt(v)),
          },
          splitLine: { show: true, lineStyle: { color: "#cfcbc1", width: 1 } },
        },
        {
          type: "value",
          gridIndex: 0,
          position: "bottom",
          min: -chgAxisMax,
          max: chgAxisMax,
          splitNumber: 4,
          name: "变动",
          nameLocation: "middle",
          nameGap: 24,
          nameTextStyle: { color: "#4e4a42", fontSize: 11, fontWeight: 600 },
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: {
            color: "#57534a",
            fontSize: 10,
            formatter: (v) => (Math.abs(v) >= 10000 ? `${(v / 1000).toFixed(0)}k` : fmtInt(v)),
          },
          splitLine: { show: false },
        },
        {
          type: "value",
          gridIndex: 1,
          position: "top",
          min: 0,
          max: oiAxisMax,
          splitNumber: 2,
          name: "存量",
          nameLocation: "middle",
          nameGap: 26,
          nameTextStyle: { color: "#4e4a42", fontSize: 11, fontWeight: 600 },
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: {
            color: "#57534a",
            fontSize: 10.5,
            margin: 8,
            formatter: (v) => (v >= 10000 ? `${(v / 1000).toFixed(0)}k` : fmtInt(v)),
          },
          splitLine: { show: true, lineStyle: { color: "#cfcbc1", width: 1 } },
        },
        {
          type: "value",
          gridIndex: 1,
          position: "bottom",
          min: -chgAxisMax,
          max: chgAxisMax,
          splitNumber: 4,
          name: "变动",
          nameLocation: "middle",
          nameGap: 24,
          nameTextStyle: { color: "#4e4a42", fontSize: 11, fontWeight: 600 },
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: {
            color: "#57534a",
            fontSize: 10,
            formatter: (v) => (Math.abs(v) >= 10000 ? `${(v / 1000).toFixed(0)}k` : fmtInt(v)),
          },
          splitLine: { show: false },
        },
      ],
      yAxis: [
        {
          type: "category",
          gridIndex: 0,
          data: yLabels,
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: { color: "#3d3a34", fontSize: 11, fontWeight: 500, margin: 6 },
          splitLine: { show: true, lineStyle: { color: "rgba(255,255,255,0.34)", width: 1 } },
        },
        {
          type: "category",
          gridIndex: 1,
          data: yLabels,
          axisLine: { show: false },
          axisTick: { show: false },
          axisLabel: { color: "#3d3a34", fontSize: 11, fontWeight: 500, margin: 6 },
          splitLine: { show: true, lineStyle: { color: "rgba(255,255,255,0.34)", width: 1 } },
        },
      ],
      series: [
        {
          name: "看涨变动",
          type: "bar",
          xAxisIndex: 1,
          yAxisIndex: 0,
          barMaxWidth: 15,
          z: 2,
          data: styleBarData(callChgs),
          markLine: {
            silent: true,
            symbol: "none",
            data: [{ xAxis: 0, lineStyle: { color: "#b6b2a8", type: "solid", width: 1 }, label: { show: false } }],
          },
        },
        {
          name: "看涨存量",
          type: "line",
          xAxisIndex: 0,
          yAxisIndex: 0,
          z: 5,
          symbol: "circle",
          symbolSize: (_val, p) => (visible.length <= 55 || callPeaks.has(p.dataIndex) ? 5 : 0),
          showAllSymbol: true,
          lineStyle: { color: "#e54d32", width: 1.8 },
          itemStyle: { color: "#ffffff", borderColor: "#e54d32", borderWidth: 1.6 },
          data: callLineData,
          markLine: { silent: true, symbol: "none", data: markLines },
        },
        {
          name: "看跌变动",
          type: "bar",
          xAxisIndex: 3,
          yAxisIndex: 1,
          barMaxWidth: 15,
          z: 2,
          data: styleBarData(putChgs),
          markLine: {
            silent: true,
            symbol: "none",
            data: [{ xAxis: 0, lineStyle: { color: "#b6b2a8", type: "solid", width: 1 }, label: { show: false } }],
          },
        },
        {
          name: "看跌存量",
          type: "line",
          xAxisIndex: 2,
          yAxisIndex: 1,
          z: 5,
          symbol: "circle",
          symbolSize: (_val, p) => (visible.length <= 55 || putPeaks.has(p.dataIndex) ? 5 : 0),
          showAllSymbol: true,
          lineStyle: { color: "#e54d32", width: 1.8 },
          itemStyle: { color: "#ffffff", borderColor: "#e54d32", borderWidth: 1.6 },
          data: putLineData,
          markLine: { silent: true, symbol: "none", data: markLines },
        },
      ],
    };

    if (!silent) {
      charts.wing.clear();
      charts.wing.setOption(option, true);
      charts.wing.resize();
    } else {
      charts.wing.setOption(option, true);
    }

    // Re-sync pinned tooltip if active strike is still inside visible range (e.g. after 30s live tick or unit change)
    if (state.wingActiveStrike != null) {
      const activeIdx = visible.findIndex((s) => s.strike === state.wingActiveStrike);
      if (activeIdx >= 0) {
        charts.wing.dispatchAction({ type: "showTip", seriesIndex: 0, dataIndex: activeIdx });
      } else {
        hideWingTip();
      }
    }
  }

  function hideWingTip() {
    state.wingActiveStrike = null;
    if (charts.wing) {
      charts.wing.dispatchAction({ type: "hideTip" });
      charts.wing.dispatchAction({ type: "updateAxisPointer", currTrigger: "leave" });
    }
  }

  function showWingTip(idx) {
    const visible = state.wingVisible || [];
    if (!charts.wing || idx < 0 || idx >= visible.length) return;
    state.wingActiveStrike = visible[idx].strike;
    charts.wing.dispatchAction({ type: "showTip", seriesIndex: 0, dataIndex: idx });
  }

  /**
   * Click/tap-to-toggle interaction on the dual-wing chart:
   * - Scrolling / dragging (> 10px) NEVER triggers the tooltip.
   * - Tapping a strike shows its Call/Put details.
   * - Tapping a different strike switches directly to the new strike.
   * - Tapping the SAME strike again closes the tooltip cleanly.
   */
  function bindWingTapHandler(chartEl) {
    let down = null;
    chartEl.addEventListener("pointerdown", (e) => {
      if (!e.isPrimary) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      down = { id: e.pointerId, x: e.clientX, y: e.clientY, time: Date.now() };
    });
    chartEl.addEventListener("pointercancel", () => {
      down = null;
    });
    chartEl.addEventListener("pointerup", (e) => {
      if (!down || e.pointerId !== down.id) return;
      const dist = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      const elapsed = Date.now() - down.time;
      down = null;
      // Ignore scrolls / swipes / long presses so phone scrolling stays completely unobstructed
      if (dist > 10 || elapsed > 550) return;
      if (!charts.wing || !state.wingVisible || !state.wingVisible.length) return;

      const rect = chartEl.getBoundingClientRect();
      const offsetY = e.clientY - rect.top;
      // Only trigger inside the plot vertical band (grid top=84, bottom=44); tapping header/footer closes open tip
      if (offsetY < 80 || offsetY > rect.height - 40) {
        if (state.wingActiveStrike != null) hideWingTip();
        return;
      }

      // Use canonical 2D convertFromPixel on gridIndex 0 (both Call & Put grids share identical Y bounds),
      // so tapping Call wing, Put wing, or Y-axis strike labels all map to the exact strike row.
      const probeX = Math.max(60, rect.width * 0.25);
      const pt = charts.wing.convertFromPixel({ gridIndex: 0 }, [probeX, offsetY]);
      const idx = Array.isArray(pt) ? Math.round(Number(pt[1])) : NaN;
      if (!Number.isFinite(idx) || idx < 0 || idx >= state.wingVisible.length) {
        if (state.wingActiveStrike != null) hideWingTip();
        return;
      }

      const tappedStrike = state.wingVisible[idx].strike;
      if (state.wingActiveStrike === tappedStrike) {
        hideWingTip();
      } else {
        showWingTip(idx);
      }
    });
  }

  // ---------- Right Column Trend Charts ----------

  /** Helper to format Chinese candlestick + overlay tooltip (aligned 100% with top quote cards: official chg_pct / prev close or prev settle) */
  function formatCandleTooltip(params, rows, dec, unit, extrasFn, prevBeforeFirst = null, opts = {}) {
    if (!params || !params.length) return "";
    const idx = params[0].dataIndex;
    const r = rows[idx];
    if (!r) return "";
    const prevRow = idx > 0 ? rows[idx - 1] : prevBeforeFirst;
    let chgPct = r.chg_pct != null && Number.isFinite(Number(r.chg_pct)) ? Number(r.chg_pct) : null;
    if (chgPct == null) {
      const prevBase =
        opts.usePrevSettle && prevRow && Number(prevRow.settle) > 0
          ? Number(prevRow.settle)
          : prevRow && Number(prevRow.close) > 0
          ? Number(prevRow.close)
          : Number(r.prev_close) > 0
          ? Number(r.prev_close)
          : null;
      if (prevBase != null && prevBase > 0) {
        chgPct = ((r.close - prevBase) / prevBase) * 100;
      }
    }
    const color =
      chgPct != null
        ? chgPct > 0
          ? "#ff8274"
          : chgPct < 0
          ? "#4fd1a5"
          : "#d8d4cc"
        : r.close > r.open
        ? "#ff8274"
        : r.close < r.open
        ? "#4fd1a5"
        : "#d8d4cc";
    const chgPctHtml =
      chgPct != null ? ` <span style="color:${color}">(${fmtSigned(chgPct, 2, "%")})</span>` : "";
    const lines = [
      `<div style="font-weight:700;margin-bottom:4px;border-bottom:1px solid rgba(255,255,255,0.16);padding-bottom:3px;">${r.date}${r.isLive ? ' <span style="color:#4fd1a5;font-weight:600;">(实时)</span>' : ""}</div>`,
      `<div>开盘: <b>${fmtNum(r.open, dec)}</b> &nbsp; 收盘: <b style="color:${color}">${fmtNum(r.close, dec)}</b>${chgPctHtml}</div>`,
      `<div>最高: <b>${fmtNum(r.high, dec)}</b> &nbsp; 最低: <b>${fmtNum(r.low, dec)}</b>${unit ? ` <span style="color:#aaa;">${unit}</span>` : ""}</div>`,
    ];
    if (extrasFn) {
      const extraLines = extrasFn(r);
      if (extraLines && extraLines.length) lines.push(...extraLines);
    }
    return `<div style="line-height:1.6;min-width:190px;">${lines.join("")}</div>`;
  }

  /**
   * Pixel-exact custom candlestick series renderer.
   * Built-in ECharts candlesticks snap wick and body independently, causing 1px off-center wicks
   * on even bar widths or dense series. Here body width is strictly odd (2*halfW + 1) symmetrically
   * centered on cx = Math.round(x) + 0.5, with separate upper/lower wicks so translucent bodies stay crisp.
   */
  function makeCandlestickSeries(name, rows, opts = {}) {
    const upColor = opts.upColor || "#d9483b";
    const downColor = opts.downColor || "#1b9a6f";
    const upWick = opts.upWick || upColor;
    const downWick = opts.downWick || downColor;
    return {
      name,
      type: "custom",
      yAxisIndex: 0,
      animation: false,
      clip: true,
      z: 2,
      itemStyle: { color: upColor },
      encode: { x: 0, y: [1, 2, 3, 4] },
      data: rows.map((r, i) => [i, r.open, r.close, r.low, r.high]),
      renderItem: (_params, api) => {
        const idx = api.value(0);
        const openVal = api.value(1);
        const closeVal = api.value(2);
        const lowVal = api.value(3);
        const highVal = api.value(4);
        if (!Number.isFinite(openVal) || !Number.isFinite(closeVal)) return null;

        const pOpen = api.coord([idx, openVal]);
        const pClose = api.coord([idx, closeVal]);
        const pLow = api.coord([idx, lowVal]);
        const pHigh = api.coord([idx, highVal]);
        const catW = api.size([1, 0])[0];

        // Strictly odd body width (2 * halfW + 1) centered exactly on cx = Math.round(x) + 0.5
        const targetW = Math.min(11, Math.max(3, Math.floor(catW * 0.64)));
        const halfW = Math.max(1, Math.floor((targetW - 1) / 2));
        const cx = Math.round(pOpen[0]) + 0.5;
        const yHigh = Math.round(pHigh[1]) + 0.5;
        const yLow = Math.round(pLow[1]) + 0.5;
        const yTop = Math.round(Math.min(pOpen[1], pClose[1]));
        const yBot = Math.round(Math.max(pOpen[1], pClose[1]));
        const bodyH = Math.max(1, yBot - yTop);
        const isUp = closeVal >= openVal;
        const fill = isUp ? upColor : downColor;
        const wickColor = isUp ? upWick : downWick;

        const children = [];
        if (yHigh < yTop) {
          children.push({
            type: "line",
            shape: { x1: cx, y1: yHigh, x2: cx, y2: yTop },
            style: { stroke: wickColor, lineWidth: 1 },
          });
        }
        if (yLow > yBot) {
          children.push({
            type: "line",
            shape: { x1: cx, y1: yBot, x2: cx, y2: yLow },
            style: { stroke: wickColor, lineWidth: 1 },
          });
        }
        children.push({
          type: "rect",
          shape: { x: cx - halfW - 0.5, y: yTop, width: halfW * 2 + 1, height: bodyH },
          style: { fill, stroke: "none" },
        });
        return { type: "group", children };
      },
    };
  }

  function renderTrendChart1(silent = false) {
    const key = state.t1Series;
    const allRows = (state.data.trends && state.data.trends[key]) || [];
    const rows = allRows.slice(-TREND_WINDOW.priceMp);
    const prevBeforeFirst = allRows.length > rows.length ? allRows[allRows.length - rows.length - 1] : null;
    if (!charts.priceMp) {
      charts.priceMp = echarts.init(document.getElementById("chart-price-mp"));
    }

    const metaMap = {
      shfe: { title: "上期所沪金主连（AU）价格与最大痛苦价值（Max Pain）", unit: "元/克", dec: 2, showMp: true },
      etf518880: { title: "黄金ETF 华安 价格 K 线与成交量", unit: "元", dec: 3, showMp: false },
      xau: { title: "国际伦敦金现货（XAU/USD）价格 K 线", unit: "$/oz", dec: 2, showMp: false },
      gc: { title: "COMEX 纽约金期货（GC）价格与最大痛苦价值（Max Pain）", unit: "$/oz", dec: 1, showMp: true },
    };
    const meta = metaMap[key] || metaMap.shfe;
    document.getElementById("t1-title").textContent = meta.title;

    const last = rows[rows.length - 1] || {};
    const mps = meta.showMp ? rows.map((r) => (r.max_pain != null ? r.max_pain : null)) : [];
    const mpValidCount = mps.filter((x) => x !== null).length;
    const lastMp = mpValidCount > 0 ? [...rows].reverse().find((r) => r.max_pain != null)?.max_pain : null;

    document.getElementById("t1-stat").innerHTML =
      `最新: <strong>${fmtNum(last.close, meta.dec)} ${meta.unit}</strong>` +
      (lastMp != null ? ` &nbsp;|&nbsp; 最大痛苦价值 (Max Pain): <strong>${fmtNum(lastMp, meta.dec)}</strong>` : "") +
      ` &nbsp;|&nbsp; 近 <strong>${rows.length}</strong> 交易日`;

    const dates = rows.map((r) => r.date);
    const vols = rows.map((r) => ({
      value: r.volume || 0,
      itemStyle: { color: r.close >= r.open ? "rgba(217, 72, 59, 0.35)" : "rgba(27, 154, 111, 0.35)" },
    }));

    const showMpLine = meta.showMp && mpValidCount > 0;
    const hasVol = rows.some((r) => (r.volume || 0) > 0);
    const legendData = [
      "K线价格",
      ...(showMpLine ? ["最大痛苦价值(Max Pain)"] : []),
      ...(hasVol ? ["成交量"] : []),
    ];
    const series = [];
    if (hasVol) {
      series.push({ name: "成交量", type: "bar", yAxisIndex: 1, z: 1, barMaxWidth: 6, animation: false, data: vols });
    }
    series.push(
      makeCandlestickSeries("K线价格", rows, {
        upColor: "#d9483b",
        downColor: "#1b9a6f",
      })
    );
    if (showMpLine) {
      series.push({
        name: "最大痛苦价值(Max Pain)",
        type: "line",
        yAxisIndex: 0,
        z: 4,
        showSymbol: mpValidCount <= 3,
        symbolSize: 7,
        connectNulls: true,
        animationDuration: 200,
        lineStyle: { color: "#d9961b", width: 2 },
        itemStyle: { color: "#d9961b" },
        data: mps,
      });
    }

    if (!silent) charts.priceMp.clear();
    charts.priceMp.setOption(
      {
        animation: !silent,
        animationDuration: silent ? 0 : 200,
        animationDurationUpdate: 0,
        legend: {
          top: 0,
          right: 6,
          itemWidth: 12,
          itemHeight: 8,
          textStyle: { fontSize: 11, color: "#5e5a52" },
          data: legendData,
        },
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "cross" },
          backgroundColor: "rgba(32, 30, 27, 0.94)",
          borderColor: "#575249",
          textStyle: { color: "#f6f5f1", fontSize: 11.5 },
          formatter: (params) =>
            formatCandleTooltip(
              params,
              rows,
              meta.dec,
              meta.unit,
              (r) => {
                const out = [];
                if (showMpLine && r.max_pain != null) {
                  out.push(`<div style="color:#f5c249;">最大痛苦价值 (Max Pain): <b>${fmtNum(r.max_pain, meta.dec)}</b></div>`);
                }
                if (hasVol && r.volume) {
                  out.push(`<div style="color:#bfb9ad;">成交量: <b>${fmtInt(r.volume)}</b></div>`);
                }
                return out;
              },
              prevBeforeFirst,
              { usePrevSettle: key === "shfe" }
            ),
        },
        grid: [{ left: 52, right: hasVol ? 56 : 16, top: 28, bottom: 26 }],
        xAxis: {
          type: "category",
          data: dates,
          axisLine: { lineStyle: { color: "#d5d1c8" } },
          axisLabel: { color: "#6b675e", fontSize: 10.5 },
        },
        yAxis: [
          {
            type: "value",
            scale: true,
            position: "left",
            axisLabel: { color: "#6b675e", fontSize: 10.5 },
            splitLine: { lineStyle: { color: "#efede6" } },
          },
          {
            type: "value",
            show: hasVol,
            position: "right",
            max: (val) => (val.max > 0 ? val.max * 4.2 : 100),
            axisLabel: {
              color: "#9a958b",
              fontSize: 10,
              formatter: (v) => (v >= 1e8 ? `${(v / 1e8).toFixed(1)}亿` : v >= 1e4 ? `${(v / 1e4).toFixed(0)}万` : fmtInt(v)),
            },
            splitLine: { show: false },
          },
        ],
        series,
      },
      true
    );
  }

  function renderTrendChart2(silent = false) {
    const src = state.t2Source;
    const allRows = state.data.trends[src === "gc" ? "gc" : "shfe"] || [];
    const rows = allRows.slice(-TREND_WINDOW.vol);
    const prevBeforeFirst = allRows.length > rows.length ? allRows[allRows.length - rows.length - 1] : null;
    if (!charts.vol) charts.vol = echarts.init(document.getElementById("chart-vol"));

    const dec = src === "gc" ? 1 : 2;
    const unit = src === "gc" ? "$/oz" : "元/克";

    const lastWithIv = [...rows].reverse().find((r) => r.iv != null);
    const lastWithHv = [...rows].reverse().find((r) => r.hv != null);
    const ivVal = lastWithIv ? lastWithIv.iv : null;
    const hvVal = lastWithHv ? lastWithHv.hv : null;
    const ratio = ivVal && hvVal ? ivVal / hvVal : null;
    const regime =
      ratio == null
        ? ""
        : ratio > 1.2
        ? '<span class="up">（情绪偏亢奋/警惕回撤）</span>'
        : ratio < 0.9
        ? '<span class="down">（波动偏低/持仓舒适区）</span>'
        : "（中性区间）";

    document.getElementById("t2-title").textContent =
      src === "gc" ? "COMEX 纽约金（GC）20日历史波动率 HV" : "上期所沪金波动率 IV vs HV";
    document.getElementById("t2-stat").innerHTML =
      (src === "gc"
        ? `20日历史波动率 HV: <strong>${hvVal != null ? hvVal + "%" : "--"}</strong>`
        : `IV/HV 比值: <strong>${ratio != null ? fmtNum(ratio, 2) : "--"}</strong> ${regime}` +
          ` &nbsp;|&nbsp; IV <strong>${ivVal != null ? ivVal + "%" : "--"}</strong> · HV <strong>${hvVal != null ? hvVal + "%" : "--"}</strong>`) +
      ` &nbsp;|&nbsp; 近 <strong>${rows.length}</strong> 交易日`;

    const dates = rows.map((r) => r.date);
    const ivs = rows.map((r) => (r.iv != null ? r.iv : null));
    const hvs = rows.map((r) => (r.hv != null ? r.hv : null));
    const hasIv = ivs.some((x) => x !== null);

    const series = [
      makeCandlestickSeries("K线价格", rows, {
        upColor: "rgba(217, 72, 59, 0.58)",
        downColor: "rgba(27, 154, 111, 0.58)",
        upWick: "rgba(217, 72, 59, 0.78)",
        downWick: "rgba(27, 154, 111, 0.78)",
      }),
      {
        name: "HV 20日历史波动率",
        type: "line",
        yAxisIndex: 1,
        z: 4,
        showSymbol: false,
        connectNulls: true,
        animationDuration: 220,
        animationEasing: "cubicOut",
        lineStyle: { color: "#e09b19", width: 1.8 },
        itemStyle: { color: "#e09b19" },
        data: hvs,
      },
    ];
    if (hasIv) {
      series.splice(1, 0, {
        name: "IV 隐含波动率",
        type: "line",
        yAxisIndex: 1,
        z: 5,
        showSymbol: false,
        connectNulls: true,
        animationDuration: 220,
        animationEasing: "cubicOut",
        lineStyle: { color: "#2f6db5", width: 2 },
        itemStyle: { color: "#2f6db5" },
        data: ivs,
      });
    }

    // Clear canvas on source switch to prevent tangled-yarn morphing; skip clear on silent live ticks
    if (!silent) charts.vol.clear();
    charts.vol.setOption(
      {
        animation: !silent,
        animationDuration: silent ? 0 : 220,
        animationDurationUpdate: 0,
        legend: {
          top: 0,
          right: 6,
          itemWidth: 12,
          itemHeight: 8,
          textStyle: { fontSize: 11, color: "#5e5a52" },
          data: hasIv ? ["K线价格", "IV 隐含波动率", "HV 20日历史波动率"] : ["K线价格", "HV 20日历史波动率"],
        },
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "cross" },
          backgroundColor: "rgba(32, 30, 27, 0.94)",
          borderColor: "#575249",
          textStyle: { color: "#f6f5f1", fontSize: 11.5 },
          formatter: (params) =>
            formatCandleTooltip(
              params,
              rows,
              dec,
              unit,
              (r) => {
                const out = [];
                if (hasIv && r.iv != null) out.push(`<div style="color:#78b3f5;">IV 隐含波动率: <b>${r.iv}%</b></div>`);
                if (r.hv != null) out.push(`<div style="color:#f5c249;">HV 20日历史波动率: <b>${r.hv}%</b></div>`);
                if (hasIv && r.iv != null && r.hv) {
                  out.push(`<div style="color:#ccc;">IV/HV 比值: <b>${(r.iv / r.hv).toFixed(2)}</b></div>`);
                }
                return out;
              },
              prevBeforeFirst,
              { usePrevSettle: src === "shfe" }
            ),
        },
        grid: { left: 52, right: 48, top: 28, bottom: 26 },
        xAxis: {
          type: "category",
          data: dates,
          axisLine: { lineStyle: { color: "#d5d1c8" } },
          axisLabel: { color: "#6b675e", fontSize: 10.5 },
        },
        yAxis: [
          {
            type: "value",
            scale: true,
            position: "left",
            axisLabel: { color: "#6b675e", fontSize: 10.5 },
            splitLine: { lineStyle: { color: "#efede6" } },
          },
          {
            type: "value",
            scale: true,
            position: "right",
            axisLabel: { color: "#3b78b8", fontSize: 10.5, formatter: "{value}%" },
            splitLine: { show: false },
          },
        ],
        series,
      },
      true
    );
  }

  function renderTrendCharts3And4() {
    const src = state.t34Source;
    if (!charts.oiVol) charts.oiVol = echarts.init(document.getElementById("chart-oi-vol"));
    if (!charts.pcr) charts.pcr = echarts.init(document.getElementById("chart-pcr"));

    const rawRows = state.data.trends[src === "cme" ? "gc" : "shfe"] || [];
    const optRowsAll = rawRows.filter((r) => r.opt_oi != null);
    const optRows = optRowsAll.slice(-TREND_WINDOW.opt);
    const rows = optRows.length >= 2 ? optRows : optRows.length === 1 ? rawRows.slice(-10) : rawRows.slice(-30);

    const latestOpt = optRows[optRows.length - 1] || {};
    const titlePrefix = src === "cme" ? "芝商所 CME 纽约金" : "上期所沪金";
    const optWindowNote =
      optRowsAll.length < TREND_WINDOW.opt
        ? `近 <strong>${optRows.length}</strong> 交易日（满 ${TREND_WINDOW.opt} 日自动滚动）`
        : `近 <strong>${optRows.length}</strong> 交易日`;
    document.getElementById("t3-title").textContent = `${titlePrefix} 全量期权持仓与交易趋势`;
    document.getElementById("t3-stat").innerHTML = optRows.length
      ? `最新总存量 (OI): <strong>${fmtInt(latestOpt.opt_oi)}</strong> &nbsp;|&nbsp; 日成交量: <strong>${fmtInt(latestOpt.opt_vol)}</strong> &nbsp;|&nbsp; ${optWindowNote}`
      : '<span style="color:#b07c15;">暂无期权日度历史数据，运行数据脚本后自动填充</span>';

    document.getElementById("t4-title").textContent = `${titlePrefix} 全合约持仓空多比（Put/Call）趋势`;
    document.getElementById("t4-stat").innerHTML = optRows.length
      ? `最新空多比 (PCR): <strong>${fmtNum(latestOpt.pcr, 2)}</strong>`
      : "--";
    document.getElementById("t4-note").textContent = "空多比 = Put 总存量 / Call 总存量";

    const dates = rows.map((r) => r.date);
    const optVols = rows.map((r) => (r.opt_vol != null ? r.opt_vol : null));
    const optOis = rows.map((r) => (r.opt_oi != null ? r.opt_oi : null));
    const prices = rows.map((r) => r.close);
    const pcrs = rows.map((r) => (r.pcr != null ? r.pcr : null));
    const showDots = optRows.length <= 15;

    charts.oiVol.clear();
    charts.oiVol.setOption(
      {
        animation: true,
        animationDuration: 220,
        animationDurationUpdate: 0,
        legend: {
          top: 0,
          right: 6,
          itemWidth: 12,
          itemHeight: 8,
          textStyle: { fontSize: 11, color: "#5e5a52" },
          data: ["期权成交量", "总未平仓量(OI)", "金价"],
        },
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(32, 30, 27, 0.94)",
          borderColor: "#575249",
          textStyle: { color: "#f6f5f1", fontSize: 11.5 },
          formatter: (params) => {
            if (!params || !params.length) return "";
            const r = rows[params[0].dataIndex];
            if (!r) return "";
            return `
              <div style="line-height:1.6;">
                <div style="font-weight:700;border-bottom:1px solid rgba(255,255,255,0.16);padding-bottom:3px;margin-bottom:4px;">${r.date}</div>
                <div style="color:#4fd1c5;">期权成交量: <b>${fmtInt(r.opt_vol)}</b></div>
                <div style="color:#78b3f5;">总未平仓量 (OI): <b>${fmtInt(r.opt_oi)}</b></div>
                <div style="color:#f5c249;">金价: <b>${fmtNum(r.close, 2)}</b></div>
              </div>`;
          },
        },
        grid: { left: 52, right: 98, top: 28, bottom: 26 },
        xAxis: {
          type: "category",
          data: dates,
          axisLine: { lineStyle: { color: "#d5d1c8" } },
          axisLabel: { color: "#6b675e", fontSize: 10.5 },
        },
        yAxis: [
          {
            type: "value",
            position: "left",
            axisLabel: {
              color: "#2a8f88",
              fontSize: 10,
              formatter: (v) => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(0)}k` : fmtInt(v)),
            },
            splitLine: { lineStyle: { color: "#efede6" } },
          },
          {
            type: "value",
            scale: optRows.length >= 2,
            min: optRows.length === 1 ? 0 : undefined,
            position: "right",
            axisLabel: {
              color: "#2f6db5",
              fontSize: 10,
              formatter: (v) => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(0)}k` : fmtInt(v)),
            },
            splitLine: { show: false },
          },
          {
            type: "value",
            scale: true,
            position: "right",
            offset: 46,
            axisLabel: { color: "#d9961b", fontSize: 10 },
            splitLine: { show: false },
          },
        ],
        series: [
          {
            name: "期权成交量",
            type: "bar",
            yAxisIndex: 0,
            barMaxWidth: 16,
            itemStyle: { color: "rgba(0, 137, 138, 0.56)", borderRadius: [2, 2, 0, 0] },
            data: optVols,
          },
          {
            name: "总未平仓量(OI)",
            type: "line",
            yAxisIndex: 1,
            showSymbol: showDots,
            symbolSize: 6,
            connectNulls: true,
            lineStyle: { color: "#2f6db5", width: 2 },
            itemStyle: { color: "#2f6db5" },
            data: optOis,
          },
          {
            name: "金价",
            type: "line",
            yAxisIndex: 2,
            showSymbol: false,
            lineStyle: { color: "#e5a01d", width: 2 },
            itemStyle: { color: "#e5a01d" },
            data: prices,
          },
        ],
      },
      true
    );

    charts.pcr.clear();
    charts.pcr.setOption(
      {
        animation: true,
        animationDuration: 220,
        animationDurationUpdate: 0,
        legend: {
          top: 0,
          right: 6,
          itemWidth: 12,
          itemHeight: 8,
          textStyle: { fontSize: 11, color: "#5e5a52" },
          data: ["原始空多比(PCR)", "金价"],
        },
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(32, 30, 27, 0.94)",
          borderColor: "#575249",
          textStyle: { color: "#f6f5f1", fontSize: 11.5 },
          formatter: (params) => {
            if (!params || !params.length) return "";
            const r = rows[params[0].dataIndex];
            if (!r) return "";
            return `
              <div style="line-height:1.6;">
                <div style="font-weight:700;border-bottom:1px solid rgba(255,255,255,0.16);padding-bottom:3px;margin-bottom:4px;">${r.date}</div>
                <div style="color:#78b3f5;">原始空多比 (PCR): <b>${fmtNum(r.pcr, 2)}</b></div>
                <div style="color:#f5c249;">金价: <b>${fmtNum(r.close, 2)}</b></div>
              </div>`;
          },
        },
        grid: { left: 48, right: 56, top: 28, bottom: 26 },
        xAxis: {
          type: "category",
          data: dates,
          axisLine: { lineStyle: { color: "#d5d1c8" } },
          axisLabel: { color: "#6b675e", fontSize: 10.5 },
        },
        yAxis: [
          {
            type: "value",
            scale: optRows.length >= 2,
            min: optRows.length === 1 ? 0 : undefined,
            max: optRows.length === 1 ? 1.2 : undefined,
            position: "left",
            axisLabel: { color: "#2f6db5", fontSize: 10.5 },
            splitLine: { lineStyle: { color: "#efede6" } },
          },
          {
            type: "value",
            scale: true,
            position: "right",
            axisLabel: { color: "#d9961b", fontSize: 10.5 },
            splitLine: { show: false },
          },
        ],
        series: [
          {
            name: "原始空多比(PCR)",
            type: "line",
            yAxisIndex: 0,
            showSymbol: showDots,
            symbolSize: 6,
            connectNulls: true,
            lineStyle: { color: "#2f6db5", width: 2 },
            itemStyle: { color: "#2f6db5" },
            areaStyle: {
              color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                { offset: 0, color: "rgba(47, 109, 181, 0.16)" },
                { offset: 1, color: "rgba(47, 109, 181, 0.01)" },
              ]),
            },
            data: pcrs,
          },
          {
            name: "金价",
            type: "line",
            yAxisIndex: 1,
            showSymbol: false,
            lineStyle: { color: "#e5a01d", width: 2 },
            itemStyle: { color: "#e5a01d" },
            data: prices,
          },
        ],
      },
      true
    );
  }

  // ---------- Local CME Table Paste & CSV Parser ----------
  function parseCmeText(text, customLabel) {
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) throw new Error("内容为空或行数不足");

    const detectDelimiter = (sampleLines) => {
      const joined = sampleLines.slice(0, 12).join("\n");
      if (joined.includes("\t")) return "\t";
      if ((joined.match(/,/g) || []).length >= sampleLines.slice(0, 12).length) return ",";
      return "spaces";
    };

    const delim = detectDelimiter(lines);
    const splitRow = (line) => {
      if (delim === "\t") return line.split("\t").map((s) => s.trim());
      if (delim === "spaces") return line.split(/\s{2,}|\t/).map((s) => s.trim());
      const out = [];
      let cur = "";
      let inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') inQ = !inQ;
        else if (ch === "," && !inQ) {
          out.push(cur.trim());
          cur = "";
        } else cur += ch;
      }
      out.push(cur.trim());
      return out;
    };

    const num = (v) => {
      if (v === undefined || v === null) return 0;
      const cleaned = String(v).replace(/[,$\s+]/g, "");
      if (!cleaned || cleaned === "-" || cleaned === "--") return 0;
      const n = Number(cleaned);
      return Number.isFinite(n) ? n : 0;
    };

    let headerRowIdx = -1;
    let headers = [];
    for (let i = 0; i < Math.min(18, lines.length); i++) {
      const cols = splitRow(lines[i]).map((h) => h.toLowerCase());
      if (cols.some((h) => h.includes("strike") || h.includes("行权价"))) {
        headerRowIdx = i;
        headers = cols;
        break;
      }
    }
    if (headerRowIdx === -1) {
      throw new Error("未找到包含 Strike（行权价）的表头行，请确保复制时包含表头");
    }

    const findIdx = (patterns) =>
      headers.findIndex((h) => patterns.some((p) => h.includes(p)));

    const strikeIdx = findIdx(["strike", "行权价"]);
    const typeIdx = findIdx(["type", "put/call", "call/put", "方向", "类型"]);

    const oiIndices = [];
    const chgIndices = [];
    const volIndices = [];
    headers.forEach((h, i) => {
      if (h.includes("open int") || h.includes("openinterest") || h === "oi" || h.includes("at close") || h.includes("存量")) {
        oiIndices.push(i);
      }
      if (h.includes("change") || h.includes("chg") || h.includes("变动") || h.includes("增减")) {
        chgIndices.push(i);
      }
      if (h.includes("total vol") || h === "volume" || h === "vol" || h.includes("成交")) {
        volIndices.push(i);
      }
    });

    const callOiIdx = findIdx(["call oi", "call_oi", "c_oi", "call open", "看涨存量"]);
    const putOiIdx = findIdx(["put oi", "put_oi", "p_oi", "put open", "看跌存量"]);
    const callChgIdx = findIdx(["call chg", "call_chg", "call change", "看涨变动"]);
    const putChgIdx = findIdx(["put chg", "put_chg", "put change", "看跌变动"]);

    const map = new Map();
    const ensureStrike = (k) => {
      if (!map.has(k)) {
        map.set(k, { strike: k, call_oi: 0, call_chg: 0, call_vol: 0, put_oi: 0, put_chg: 0, put_vol: 0 });
      }
      return map.get(k);
    };

    for (let i = headerRowIdx + 1; i < lines.length; i++) {
      const cols = splitRow(lines[i]);
      if (cols.length <= strikeIdx) continue;
      const rawStrike = cols[strikeIdx];
      const strikeMatch = String(rawStrike).match(/([0-9,.]+)/);
      if (!strikeMatch) continue;
      const strike = num(strikeMatch[1]);
      if (strike <= 0) continue;
      const row = ensureStrike(strike);

      if (callOiIdx !== -1 || putOiIdx !== -1) {
        if (callOiIdx !== -1) row.call_oi += Math.round(num(cols[callOiIdx]));
        if (putOiIdx !== -1) row.put_oi += Math.round(num(cols[putOiIdx]));
        if (callChgIdx !== -1) row.call_chg += Math.round(num(cols[callChgIdx]));
        if (putChgIdx !== -1) row.put_chg += Math.round(num(cols[putChgIdx]));
      } else if (oiIndices.length >= 2 && typeIdx === -1) {
        row.call_oi += Math.round(num(cols[oiIndices[0]]));
        row.put_oi += Math.round(num(cols[oiIndices[1]]));
        if (chgIndices.length >= 2) {
          row.call_chg += Math.round(num(cols[chgIndices[0]]));
          row.put_chg += Math.round(num(cols[chgIndices[1]]));
        }
        if (volIndices.length >= 2) {
          row.call_vol += Math.round(num(cols[volIndices[0]]));
          row.put_vol += Math.round(num(cols[volIndices[1]]));
        }
      } else if (oiIndices.length >= 1) {
        const typeStr = (typeIdx !== -1 ? cols[typeIdx] : rawStrike || "").toLowerCase();
        const isPut = /\bp\b|put|看跌|沽/.test(typeStr);
        const oi = Math.round(num(cols[oiIndices[0]]));
        const chg = chgIndices.length ? Math.round(num(cols[chgIndices[0]])) : 0;
        const vol = volIndices.length ? Math.round(num(cols[volIndices[0]])) : 0;
        if (isPut) {
          row.put_oi += oi;
          row.put_chg += chg;
          row.put_vol += vol;
        } else {
          row.call_oi += oi;
          row.call_chg += chg;
          row.call_vol += vol;
        }
      }
    }

    const strikes = Array.from(map.values())
      .filter((s) => s.call_oi > 0 || s.put_oi > 0 || s.call_chg !== 0 || s.put_chg !== 0)
      .sort((a, b) => a.strike - b.strike);
    if (!strikes.length) {
      throw new Error("未能识别出有效的行权价与持仓量数据，请检查复制内容是否包含 Open Interest / At Close 列");
    }

    let bestMp = strikes[0].strike;
    let minPay = Infinity;
    for (const cand of strikes) {
      let pay = 0;
      for (const s of strikes) {
        if (cand.strike > s.strike) pay += (cand.strike - s.strike) * s.call_oi;
        else if (cand.strike < s.strike) pay += (s.strike - cand.strike) * s.put_oi;
      }
      if (pay < minPay) {
        minPay = pay;
        bestMp = cand.strike;
      }
    }

    const cTotal = strikes.reduce((acc, s) => acc + s.call_oi, 0);
    const pTotal = strikes.reduce((acc, s) => acc + s.put_oi, 0);
    const hasChg = strikes.some((s) => s.call_chg !== 0 || s.put_chg !== 0);
    const label = (customLabel || "192-OG").trim().slice(0, 24);

    const nowLocal = new Date();
    const todayLocalYmd = `${nowLocal.getFullYear()}-${pad2(nowLocal.getMonth() + 1)}-${pad2(nowLocal.getDate())}`;

    return {
      as_of: todayLocalYmd,
      updated_date: todayLocalYmd,
      has_oi_change: hasChg,
      default_contract: "cme_local",
      contracts: {
        cme_local: {
          code: "cme_local",
          label,
          expiry: label,
          days_to_expiry: "--",
          underlying_price: state.data.quotes.gc.price,
          total_call_oi: cTotal,
          total_put_oi: pTotal,
          total_oi: cTotal + pTotal,
          pcr: cTotal > 0 ? pTotal / cTotal : 0,
          max_pain: bestMp,
          max_pain_chg: null,
          strikes,
        },
      },
    };
  }

  /** Parse CME official VoiDetailsForProduct.xls/.xlsx workbook directly in browser via SheetJS */
  function parseCmeXlsArrayBuffer(arrayBuffer, filename) {
    if (typeof XLSX === "undefined") {
      throw new Error("Excel 解析库未加载，请检查网络或上传到 data/cme_uploads/");
    }
    const wb = XLSX.read(new Uint8Array(arrayBuffer), { type: "array" });
    const sh = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sh, { header: 1, defval: "" });

    const MON_MAP = {
      JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
      JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
    };
    const num = (v) => {
      if (v === undefined || v === null) return 0;
      const s = String(v).replace(/[,$\s+]/g, "");
      if (!s || s === "-" || s === "--") return 0;
      const n = Number(s);
      return Number.isFinite(n) ? n : 0;
    };

    let curType = "";
    let curCode = null;
    let curIsCall = null;
    let colMap = { vol: 4, oi: 8, chg: 9 };
    const monthMeta = {};
    const grouped = {};

    for (const r of rows) {
      const c0 = String((r && r[0]) ?? "").trim();
      if (!c0) continue;
      if (c0.startsWith("OPTION TYPE:")) {
        curType = c0;
        curCode = null;
        curIsCall = null;
        continue;
      }
      if (curType !== "OPTION TYPE: American Options") continue;

      const bm = c0.match(/^([A-Z]{3})\s+(\d{2})\s+(Calls|Puts)$/i);
      if (bm) {
        const mon = MON_MAP[bm[1].toUpperCase()];
        if (mon) {
          const yy = bm[2];
          curCode = `${yy}${String(mon).padStart(2, "0")}`;
          monthMeta[curCode] = `${bm[1].toUpperCase()} ${yy}`;
          curIsCall = bm[3].toLowerCase() === "calls";
          colMap = { vol: 4, oi: 8, chg: 9 };
        }
        continue;
      }

      if (c0.toLowerCase() === "strike") {
        r.forEach((cell, idx) => {
          const h = String(cell || "").toLowerCase();
          if (h.includes("total vol")) colMap.vol = idx;
          else if (h.includes("at close") || h.includes("open int")) colMap.oi = idx;
          else if (h.includes("change")) colMap.chg = idx;
        });
        continue;
      }
      if (c0.toUpperCase().startsWith("TOTAL") || !curCode || curIsCall === null) continue;

      const strike = num(c0);
      if (strike <= 0) continue;
      const vol = Math.round(num(r[colMap.vol]));
      const oi = Math.round(num(r[colMap.oi]));
      const chg = Math.round(num(r[colMap.chg]));
      if (oi === 0 && chg === 0 && vol === 0) continue;

      if (!grouped[curCode]) grouped[curCode] = new Map();
      const sMap = grouped[curCode];
      if (!sMap.has(strike)) {
        sMap.set(strike, { strike, call_oi: 0, call_chg: 0, call_vol: 0, put_oi: 0, put_chg: 0, put_vol: 0 });
      }
      const entry = sMap.get(strike);
      if (curIsCall) {
        entry.call_oi = oi;
        entry.call_chg = chg;
        entry.call_vol = vol;
      } else {
        entry.put_oi = oi;
        entry.put_chg = chg;
        entry.put_vol = vol;
      }
    }

    const gcPrice = state.data.quotes.gc.price;
    const contracts = {};
    for (const code of Object.keys(grouped).sort()) {
      const allS = Array.from(grouped[code].values()).sort((a, b) => a.strike - b.strike);
      const cOi = allS.reduce((a, s) => a + s.call_oi, 0);
      const pOi = allS.reduce((a, s) => a + s.put_oi, 0);
      if (cOi + pOi < 200) continue;

      let bestMp = allS[0].strike;
      let minPay = Infinity;
      for (const cand of allS) {
        let pay = 0;
        for (const s of allS) {
          if (cand.strike > s.strike) pay += (cand.strike - s.strike) * s.call_oi;
          else if (cand.strike < s.strike) pay += (s.strike - cand.strike) * s.put_oi;
        }
        if (pay < minPay) {
          minPay = pay;
          bestMp = cand.strike;
        }
      }

      const trimmed = allS.length > 120
        ? allS.filter((s) => Math.abs(s.strike - gcPrice) / gcPrice <= 0.45 || s.call_oi >= 500 || s.put_oi >= 500)
        : allS;

      contracts[code] = {
        code,
        label: code,
        name: `20${code} 纽约金期权 (${monthMeta[code] || code})`,
        expiry: monthMeta[code] || code,
        days_to_expiry: "--",
        underlying_price: gcPrice,
        total_call_oi: cOi,
        total_put_oi: pOi,
        total_oi: cOi + pOi,
        total_vol: allS.reduce((a, s) => a + s.call_vol + s.put_vol, 0),
        pcr: cOi > 0 ? pOi / cOi : 0,
        max_pain: bestMp,
        max_pain_chg: null,
        strikes: trimmed,
      };
    }

    const codes = Object.keys(contracts);
    if (!codes.length) {
      throw new Error("未在 Excel 中识别出 CME American Options 月度期权数据");
    }
    const mainMonths = new Set(["02", "04", "06", "08", "12"]);
    const mainMonthCodes = codes.filter((k) => k.length === 4 && mainMonths.has(k.slice(2)));
    const defaultCode =
      state.liveMainCme && contracts[state.liveMainCme]
        ? state.liveMainCme
        : (mainMonthCodes.length ? mainMonthCodes : codes).reduce(
            (best, k) => (contracts[k].total_oi > contracts[best].total_oi ? k : best),
            mainMonthCodes.length ? mainMonthCodes[0] : codes[0]
          );
    const rawName = String(filename || "VoiDetailsForProduct.xls");
    const dateMatch = rawName.match(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})/);
    const gcLatest =
      state.data && state.data.trends && state.data.trends.gc && state.data.trends.gc.length
        ? state.data.trends.gc[state.data.trends.gc.length - 1].date
        : new Date().toISOString().slice(0, 10);
    const asOf = dateMatch ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}` : gcLatest;
    const prefixCompact = asOf.replace(/-/g, "");
    const cleanBase = rawName.replace(/\s*\(\d+\)(?=\.[^.]+$)/, "").replace(/^20\d{6}_/, "");
    const prefixedFilename = `${prefixCompact}_${cleanBase}`;

    const nowLocal = new Date();
    const todayLocalYmd = `${nowLocal.getFullYear()}-${pad2(nowLocal.getMonth() + 1)}-${pad2(nowLocal.getDate())}`;

    return {
      as_of: asOf,
      updated_date: todayLocalYmd,
      prefixed_filename: prefixedFilename,
      has_oi_change: true,
      default_contract: defaultCode,
      total_call_oi: codes.reduce((a, k) => a + contracts[k].total_call_oi, 0),
      total_put_oi: codes.reduce((a, k) => a + contracts[k].total_put_oi, 0),
      total_oi: codes.reduce((a, k) => a + contracts[k].total_oi, 0),
      total_vol: codes.reduce((a, k) => a + contracts[k].total_vol, 0),
      pcr:
        codes.reduce((a, k) => a + contracts[k].total_put_oi, 0) /
        Math.max(1, codes.reduce((a, k) => a + contracts[k].total_call_oi, 0)),
      contracts,
    };
  }

  function applyImportedCme(dataset, msgEl, originalFile) {
    state.cmeLocal = dataset;
    try {
      localStorage.setItem(CME_STORAGE_KEY, JSON.stringify(dataset));
    } catch (_) {}

    state.source = "cme";
    state.contractCode = dataset.default_contract || Object.keys(dataset.contracts)[0];
    state.unitMode = "raw";
    state.t1Series = "gc";
    state.t34Source = "cme";
    document.querySelectorAll(".source-btn").forEach((b) =>
      b.classList.toggle("active", b.dataset.source === "cme")
    );
    syncMiniTabs();
    renderContractControls();
    renderWingPanel();
    renderTrendChart1();
    renderTrendCharts3And4();
    if (msgEl) {
      const cnt = Object.keys(dataset.contracts).length;
      const prefName = dataset.prefixed_filename || "";
      let saveLinkHtml = "";
      if (originalFile && prefName) {
        const blobUrl = URL.createObjectURL(originalFile);
        saveLinkHtml = ` &nbsp;<a href="${blobUrl}" download="${prefName}" style="color:#00898a;font-weight:700;text-decoration:underline;">另存为 ${prefName}</a>`;
      }
      msgEl.innerHTML = `<span class="down">导入成功！已加载 ${cnt} 个月度合约（主力 ${state.contractCode}）。</span>${saveLinkHtml}`;
      if (!saveLinkHtml) {
        setTimeout(() => document.getElementById("modal-cme").classList.remove("open"), 700);
      }
    }
  }

  // ---------- Real-Time 3-Way Gold Converter (518880 <-> Au(T+D) <-> XAU/USD) ----------
  const CONV_FIELD_SPEC = {
    etf: { elId: "conv-etf", maxDec: 3, step: 0.01 },  // 小数后3位，增减按百分位 (0.01)
    autd: { elId: "conv-autd", maxDec: 2, step: 0.1 }, // 小数后2位，增减按十分位 (0.1)
    xau: { elId: "conv-xau", maxDec: 2, step: 1 },     // 小数后2位，增减按个位 (1)
  };

  function sanitizeDecimalStr(raw, maxDec) {
    let s = String(raw ?? "").replace(/[^\d.]/g, "");
    const dotIdx = s.indexOf(".");
    if (dotIdx >= 0) {
      const intPart = s.slice(0, dotIdx);
      const fracPart = s.slice(dotIdx + 1).replace(/\./g, "").slice(0, maxDec);
      s = `${intPart}.${fracPart}`;
    }
    return s;
  }

  function stepConverterField(driver, dir) {
    const spec = CONV_FIELD_SPEC[driver];
    if (!spec) return;
    const el = document.getElementById(spec.elId);
    if (!el) return;
    const p = getConverterParams();
    const fallbackLive = p ? (driver === "etf" ? p.liveEtf : driver === "autd" ? p.liveAutd : p.liveXau) : 0;
    const cur = Number(String(el.value || "").trim());
    const base = Number.isFinite(cur) && cur > 0 ? cur : fallbackLive;
    if (!(base > 0)) return;
    const next = Math.max(0, base + dir * spec.step);
    el.value = next.toFixed(spec.maxDec);
    state.convCustom = true;
    state.convDriver = driver;
    recalcConverterFrom(driver, true);
  }

  function isCnEtfTradingHours() {
    const nowCn = new Date(Date.now() + 8 * 3600 * 1000);
    const dow = nowCn.getUTCDay();
    if (dow === 0 || dow === 6) return false;
    const mins = nowCn.getUTCHours() * 60 + nowCn.getUTCMinutes();
    return (mins >= 9 * 60 + 25 && mins <= 11 * 60 + 35) || (mins >= 13 * 60 && mins <= 15 * 60 + 5);
  }

  function getConverterParams() {
    const q = state.data && state.data.quotes;
    const conv = state.data && state.data.conversions;
    if (!q || !conv) return null;

    const ozToG = Number(conv.troy_oz_to_gram) || 31.1034768;
    const fx = Number(conv.usdcny) || Number(q.usdcny) || 7.0;
    const liveEtf = Number(q.etf518880 && q.etf518880.price) || 0;
    const liveAutd = Number(q.autd && q.autd.price) || 0;
    const liveXau = Number(q.xau && q.xau.price) || 0;
    const autdPrev = Number(q.autd && q.autd.prev_close) || 0;

    let etfRatio = 0;
    let ratioMode = "收盘基准";
    if (isCnEtfTradingHours() && liveEtf > 0 && liveAutd > 0) {
      etfRatio = liveEtf / liveAutd;
      conv.autd_to_518880 = Number(etfRatio.toFixed(6));
      ratioMode = "实时盘中";
    } else if (Number(conv.autd_to_518880) > 0.005 && Number(conv.autd_to_518880) < 0.02) {
      etfRatio = Number(conv.autd_to_518880);
      ratioMode = "同步收盘";
    } else if (liveEtf > 0 && autdPrev > 0) {
      etfRatio = liveEtf / autdPrev;
      ratioMode = "昨收基准";
    } else if (liveEtf > 0 && liveAutd > 0) {
      etfRatio = liveEtf / liveAutd;
      ratioMode = "当前比值";
    } else {
      etfRatio = Number(conv.shfe_to_518880) || 0.00948;
    }

    const theoAutd = liveXau > 0 ? (liveXau * fx) / ozToG : 0;
    const premium = liveAutd > 0 && theoAutd > 0 ? liveAutd - theoAutd : 0;
    const activePrem = state.convUsePremium ? premium : 0;

    return {
      ozToG,
      fx,
      liveEtf,
      liveAutd,
      liveXau,
      etfRatio,
      ratioMode,
      theoAutd,
      premium,
      activePrem,
    };
  }

  function updateConverterMetaAndHighlights(p) {
    const metaEl = document.getElementById("conv-meta");
    if (metaEl && p) {
      const fxTag = state.liveFx ? "实时汇率" : "参考汇率";
      const premCls = p.premium > 0.05 ? "up" : p.premium < -0.05 ? "down" : "neutral";
      const premModeTxt = state.convUsePremium ? "已计入" : "未计入";
      metaEl.innerHTML =
        `${fxTag} (USD/CNH): <strong>${fmtNum(p.fx, 4)}</strong> &nbsp;·&nbsp; ` +
        `国内溢价: <strong class="${premCls}">${fmtSigned(p.premium, 2)} 元/g</strong> (${premModeTxt}) &nbsp;·&nbsp; ` +
        `1份ETF ≈ <strong>${p.etfRatio.toFixed(5)}g</strong> (${p.ratioMode})`;
    }
    document.querySelectorAll(".conv-field").forEach((el) => {
      el.classList.toggle("driving", Boolean(state.convCustom && el.dataset.convField === state.convDriver));
    });
  }

  function renderSingleDelta(elId, val, livePrice, isLiveMode) {
    const el = document.getElementById(elId);
    if (!el) return;
    if (!(livePrice > 0) || !Number.isFinite(val) || val <= 0) {
      el.className = "conv-delta neutral";
      el.textContent = "--";
      return;
    }
    if (isLiveMode) {
      el.className = "conv-delta neutral";
      el.textContent = "当前现价 (0.00%)";
      return;
    }
    const pct = ((val - livePrice) / livePrice) * 100;
    const cleanPct = Math.abs(pct) < 0.005 ? 0 : pct;
    el.className = `conv-delta ${chgClass(cleanPct)}`;
    el.textContent = `较现价 ${fmtSigned(cleanPct, 2, "%")}`;
  }

  function syncConverterToLive() {
    const p = getConverterParams();
    if (!p) return;
    state.convCustom = false;
    state.convDriver = null;

    const etfEl = document.getElementById("conv-etf");
    const autdEl = document.getElementById("conv-autd");
    const xauEl = document.getElementById("conv-xau");
    if (etfEl && p.liveEtf > 0) etfEl.value = p.liveEtf.toFixed(3);
    if (autdEl && p.liveAutd > 0) autdEl.value = p.liveAutd.toFixed(2);
    if (xauEl && p.liveXau > 0) xauEl.value = p.liveXau.toFixed(2);

    renderSingleDelta("conv-etf-delta", p.liveEtf, p.liveEtf, true);
    renderSingleDelta("conv-autd-delta", p.liveAutd, p.liveAutd, true);
    renderSingleDelta("conv-xau-delta", p.liveXau, p.liveXau, true);
    updateConverterMetaAndHighlights(p);
  }

  function recalcConverterFrom(driver, keepDriverText = true) {
    const p = getConverterParams();
    if (!p) return;

    const etfEl = document.getElementById("conv-etf");
    const autdEl = document.getElementById("conv-autd");
    const xauEl = document.getElementById("conv-xau");
    const inputMap = { etf: etfEl, autd: autdEl, xau: xauEl };
    const rawStr = inputMap[driver] ? String(inputMap[driver].value).trim() : "";
    const val = Number(rawStr);

    if (!rawStr || !Number.isFinite(val) || val <= 0) {
      if (driver !== "etf" && etfEl) etfEl.value = "";
      if (driver !== "autd" && autdEl) autdEl.value = "";
      if (driver !== "xau" && xauEl) xauEl.value = "";
      renderSingleDelta("conv-etf-delta", NaN, p.liveEtf, false);
      renderSingleDelta("conv-autd-delta", NaN, p.liveAutd, false);
      renderSingleDelta("conv-xau-delta", NaN, p.liveXau, false);
      updateConverterMetaAndHighlights(p);
      return;
    }

    let etfVal = 0;
    let autdVal = 0;
    let xauVal = 0;
    if (driver === "etf") {
      etfVal = val;
      autdVal = etfVal / p.etfRatio;
      xauVal = ((autdVal - p.activePrem) * p.ozToG) / p.fx;
    } else if (driver === "autd") {
      autdVal = val;
      etfVal = autdVal * p.etfRatio;
      xauVal = ((autdVal - p.activePrem) * p.ozToG) / p.fx;
    } else {
      xauVal = val;
      autdVal = (xauVal * p.fx) / p.ozToG + p.activePrem;
      etfVal = autdVal * p.etfRatio;
    }

    if (etfEl && (!keepDriverText || driver !== "etf")) etfEl.value = etfVal > 0 ? etfVal.toFixed(3) : "";
    if (autdEl && (!keepDriverText || driver !== "autd")) autdEl.value = autdVal > 0 ? autdVal.toFixed(2) : "";
    if (xauEl && (!keepDriverText || driver !== "xau")) xauEl.value = xauVal > 0 ? xauVal.toFixed(2) : "";

    renderSingleDelta("conv-etf-delta", etfVal, p.liveEtf, false);
    renderSingleDelta("conv-autd-delta", autdVal, p.liveAutd, false);
    renderSingleDelta("conv-xau-delta", xauVal, p.liveXau, false);
    updateConverterMetaAndHighlights(p);
  }

  function refreshConverterOnLiveTick() {
    if (!state.data) return;
    if (!state.convCustom) {
      syncConverterToLive();
    } else if (state.convDriver) {
      // Keep user's typed number untouched, silently update the other two & deltas with newest live FX/quotes
      recalcConverterFrom(state.convDriver, true);
    }
  }

  // ---------- Real-Time Live Quotes Engine (Multi-Source + Retry + Fallback) ----------
  function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function fetchWithTimeout(url, timeoutMs = 4500) {
    const hasAbort = typeof AbortController !== "undefined";
    const ctrl = hasAbort ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      return await fetch(url, {
        cache: "no-store",
        signal: ctrl ? ctrl.signal : undefined,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function fetchJsonp(url, timeoutMs = 4500) {
    return new Promise((resolve, reject) => {
      const cbName = `__emCb_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      const script = document.createElement("script");
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("JSONP timeout"));
      }, timeoutMs);
      function cleanup() {
        clearTimeout(timer);
        delete window[cbName];
        if (script.parentNode) script.parentNode.removeChild(script);
      }
      window[cbName] = (data) => {
        cleanup();
        resolve(data);
      };
      script.onerror = () => {
        cleanup();
        reject(new Error("JSONP load error"));
      };
      script.src = `${url}&cb=${cbName}`;
      document.head.appendChild(script);
    });
  }

  /** Backup Tier 2: Eastmoney push2his daily kline (separate cluster from push2, returns live intraday bar + exact trading date) */
  async function fetchPush2HisQuote(secid, timeoutMs = 4500) {
    const baseUrl =
      `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(secid)}` +
      `&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f59,f60&klt=101&fqt=0&lmt=2&end=20500101`;
    let payload = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const url = `${baseUrl}&_=${Date.now()}_${attempt}`;
      try {
        const resp = await fetchWithTimeout(url, timeoutMs);
        if (resp.ok) {
          const j = await resp.json();
          if (j && j.data && Array.isArray(j.data.klines) && j.data.klines.length) {
            payload = j.data;
            break;
          }
        }
      } catch (err) {
        if (!err || err.name !== "AbortError") {
          try {
            const j = await fetchJsonp(url, Math.min(timeoutMs, 3500));
            if (j && j.data && Array.isArray(j.data.klines) && j.data.klines.length) {
              payload = j.data;
              break;
            }
          } catch (_) {}
        }
      }
      if (attempt === 0) await sleepMs(250);
    }
    if (!payload) return null;
    const klines = payload.klines;
    const parts = String(klines[klines.length - 1] || "").split(",");
    if (parts.length < 6) return null;
    const date = parts[0];
    const open = Number(parts[1]);
    const price = Number(parts[2]);
    const high = Number(parts[3]);
    const low = Number(parts[4]);
    const volRaw = Number(parts[5]) || 0;
    const chgPct = parts.length >= 7 && Number.isFinite(Number(parts[6])) ? Number(parts[6]) : 0;
    const chg = parts.length >= 8 && Number.isFinite(Number(parts[7])) ? Number(parts[7]) : 0;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !(price > 0)) return null;
    let prev = Number.isFinite(chg) && chg !== 0 ? Number((price - chg).toFixed(4)) : 0;
    if (!(prev > 0) && klines.length >= 2) {
      const prevClose = Number(String(klines[klines.length - 2] || "").split(",")[2]);
      if (prevClose > 0) prev = prevClose;
    }
    if (!(prev > 0)) prev = price;
    return {
      code: String(payload.code || "").toUpperCase(),
      date,
      open: open > 0 ? open : price,
      price,
      high: high > 0 ? high : price,
      low: low > 0 ? low : price,
      volRaw: volRaw > 0 ? volRaw : 0,
      chgPct,
      chg,
      prev,
    };
  }

  /** Backup Tier 3: Tencent qt.gtimg.cn (CORS: *, independent provider for 518880 / GC / XAU / USDCNY) */
  async function fetchTencentFallbackQuotes(timeoutMs = 4500) {
    const out = {};
    const url = `https://qt.gtimg.cn/q=sh518880,hf_GC,hf_XAU,whUSDCNY&_=${Date.now()}`;
    try {
      const resp = await fetchWithTimeout(url, timeoutMs);
      if (!resp.ok) return out;
      const text = await resp.text();
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        const m = line.match(/^\s*v_([A-Za-z0-9_]+)="([^"]*)";?/);
        if (!m || !m[2]) continue;
        const sym = m[1];
        const body = m[2];
        if (sym === "sh518880") {
          const p = body.split("~");
          const price = Number(p[3]);
          const prev = Number(p[4]);
          const open = Number(p[5]);
          const volLots = Number(p[6]) || 0;
          const dtRaw = String(p[30] || "");
          const chg = Number(p[31]);
          const chgPct = Number(p[32]);
          const high = Number(p[33]);
          const low = Number(p[34]);
          const date =
            dtRaw.length >= 8 && /^\d{8}/.test(dtRaw)
              ? `${dtRaw.slice(0, 4)}-${dtRaw.slice(4, 6)}-${dtRaw.slice(6, 8)}`
              : getLiveTradeDate("etf518880", 0);
          if (price > 0) {
            out.etf518880 = {
              date,
              price,
              prev: prev > 0 ? prev : price,
              open: open > 0 ? open : price,
              high: high > 0 ? high : price,
              low: low > 0 ? low : price,
              chg: Number.isFinite(chg) ? chg : Number((price - (prev > 0 ? prev : price)).toFixed(3)),
              chgPct: Number.isFinite(chgPct) ? chgPct : 0,
              volume: Math.round(volLots * 100),
            };
          }
        } else if (sym === "hf_GC" || sym === "hf_XAU") {
          const p = body.split(",");
          const price = Number(p[0]);
          const chgPct = Number(p[1]);
          const high = Number(p[4]);
          const low = Number(p[5]);
          const prev = Number(p[7]);
          const open = Number(p[8]);
          const date = /^\d{4}-\d{2}-\d{2}$/.test(String(p[12] || ""))
            ? String(p[12])
            : getLiveTradeDate("gc", 0);
          if (price > 0) {
            const basePrev = prev > 0 ? prev : price;
            const chg = Number((price - basePrev).toFixed(2));
            const key = sym === "hf_GC" ? "gc" : "xau";
            out[key] = {
              date,
              price,
              prev: basePrev,
              open: open > 0 ? open : price,
              high: high > 0 ? high : price,
              low: low > 0 ? low : price,
              chg,
              chgPct: Number.isFinite(chgPct) ? chgPct : basePrev > 0 ? Number(((chg / basePrev) * 100).toFixed(2)) : 0,
              volume: 0,
            };
          }
        } else if (sym === "whUSDCNY") {
          const p = body.split("~");
          const fx = Number(p[3]);
          if (fx > 4 && fx < 12) {
            out.fx = fx;
          }
        }
      }
    } catch (_) {}
    return out;
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function shiftCalendarYmd(year, month, day, deltaDays) {
    const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
    return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  }

  /** Determine the official trading date (YYYY-MM-DD) for a live Eastmoney quote tick */
  function getLiveTradeDate(kind, tsSec) {
    const ms = Number(tsSec) > 1e9 ? Number(tsSec) * 1000 : Date.now();
    if (kind === "gc") {
      // COMEX Globex session: 18:00 ET -> next day 17:00 ET (handles EDT/EST automatically)
      try {
        const parts = new Intl.DateTimeFormat("en-US", {
          timeZone: "America/New_York",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          weekday: "short",
          hour12: false,
        }).formatToParts(new Date(ms));
        const get = (t) => parts.find((p) => p.type === t)?.value;
        const y = Number(get("year"));
        const m = Number(get("month"));
        const d = Number(get("day"));
        const hr = Number(get("hour")) % 24;
        const wd = get("weekday");
        if (hr >= 18) {
          if (wd === "Fri") return shiftCalendarYmd(y, m, d, 3);
          if (wd === "Sat") return shiftCalendarYmd(y, m, d, 2);
          return shiftCalendarYmd(y, m, d, 1);
        }
        return `${y}-${pad2(m)}-${pad2(d)}`;
      } catch (_) {
        const et = new Date(ms - 5 * 3600 * 1000);
        const y = et.getUTCFullYear();
        const m = et.getUTCMonth() + 1;
        const d = et.getUTCDate();
        const hr = et.getUTCHours();
        const dow = et.getUTCDay();
        if (hr >= 18) {
          return shiftCalendarYmd(y, m, d, dow === 5 ? 3 : dow === 6 ? 2 : 1);
        }
        return `${y}-${pad2(m)}-${pad2(d)}`;
      }
    }

    // Beijing time (UTC+8) for 518880 ETF & SHFE AU futures
    const cn = new Date(ms + 8 * 3600 * 1000);
    const y = cn.getUTCFullYear();
    const m = cn.getUTCMonth() + 1;
    const d = cn.getUTCDate();
    const hr = cn.getUTCHours();
    const dow = cn.getUTCDay(); // 0=Sun..6=Sat
    if (kind === "shfe") {
      // SHFE night session (21:00 ~ next 02:30 CST) belongs to the next trading weekday
      if (hr >= 21) {
        return shiftCalendarYmd(y, m, d, dow === 5 ? 3 : dow === 6 ? 2 : 1);
      }
      if (dow === 6 && hr < 5) {
        return shiftCalendarYmd(y, m, d, 2);
      }
    }
    return `${y}-${pad2(m)}-${pad2(d)}`;
  }

  /** Compute latest rolling annualized 20-day HV (%) matching backend compute_hv_series */
  function computeLatestHv(rows, windowSize = 20) {
    const closes = rows.map((r) => Number(r.close)).filter((c) => Number.isFinite(c) && c > 0);
    if (closes.length <= windowSize) return null;
    const recent = closes.slice(-(windowSize + 1));
    const rets = [];
    for (let i = 1; i < recent.length; i++) {
      rets.push(Math.log(recent[i] / recent[i - 1]));
    }
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / (rets.length - 1);
    const hv = Math.sqrt(variance) * Math.sqrt(252) * 100;
    return Number.isFinite(hv) ? Number(hv.toFixed(2)) : null;
  }

  /** Upsert the live intraday candle + live 20D HV onto a K-line trend series */
  function upsertLiveTrendBar(seriesKey, snap) {
    if (!state.data || !state.data.trends || !Array.isArray(state.data.trends[seriesKey])) return false;
    if (!snap || !(snap.price > 0) || !snap.date) return false;
    const rows = state.data.trends[seriesKey];
    const last = rows[rows.length - 1];
    if (last && snap.date < last.date) return false;

    const hasHistVol = rows.some((r) => !r.isLive && Number(r.volume) > 0);
    const open = snap.open > 0 ? snap.open : snap.price;
    const high = Math.max(snap.high > 0 ? snap.high : snap.price, open, snap.price);
    const low = Math.min(snap.low > 0 ? snap.low : snap.price, open, snap.price);
    const vol = hasHistVol && snap.volume > 0 ? snap.volume : 0;
    const snapChgPct = snap.chgPct != null && Number.isFinite(Number(snap.chgPct)) ? Number(snap.chgPct) : null;
    const snapPrevClose = snap.prevClose > 0 ? Number(snap.prevClose) : null;

    let changed = false;
    if (last && last.date === snap.date) {
      // Only overwrite OHLC if this bar is today's live/unsettled bar (never tamper with settled historical closes on weekends)
      const isSettledBar = Boolean(last.settle > 0 || last.opt_oi != null);
      if (isSettledBar) {
        // Keep settled OHLC untouched, but ensure chg_pct matches the live card if prices match
        if (snapChgPct != null && Math.abs(last.close - snap.price) < 0.1 && last.chg_pct !== snapChgPct) {
          last.chg_pct = snapChgPct;
          changed = true;
        }
        return changed;
      }
      const newHigh = Math.max(Number(last.high) || high, high);
      const newLow = Math.min(Number(last.low) || low, low);
      if (
        last.close !== snap.price ||
        last.high !== newHigh ||
        last.low !== newLow ||
        (vol > 0 && last.volume !== vol) ||
        (snapChgPct != null && last.chg_pct !== snapChgPct) ||
        !last.isLive
      ) {
        if (!(last.open > 0)) last.open = open;
        last.high = newHigh;
        last.low = newLow;
        last.close = snap.price;
        if (vol > 0) last.volume = vol;
        if (snapChgPct != null) last.chg_pct = snapChgPct;
        if (snapPrevClose != null) last.prev_close = snapPrevClose;
        last.isLive = true;
        const hv = computeLatestHv(rows, 20);
        if (hv != null) last.hv = hv;
        changed = true;
      }
    } else {
      const bar = {
        date: snap.date,
        open,
        high,
        low,
        close: snap.price,
        chg_pct: snapChgPct,
        prev_close: snapPrevClose,
        volume: vol,
        hv: null,
        max_pain: null,
        iv: null,
        opt_oi: null,
        opt_vol: null,
        pcr: null,
        isLive: true,
      };
      rows.push(bar);
      const hv = computeLatestHv(rows, 20);
      if (hv != null) bar.hv = hv;
      changed = true;
    }

    // For OTC XAU spot, if backend fell back to Sina (slight NY close cutoff diff vs Eastmoney card prev_close),
    // align yesterday's close seamlessly so K-line yesterday close == top XAU card 昨收.
    if (seriesKey === "xau" && snapPrevClose != null && rows.length >= 2) {
      const curBar = rows[rows.length - 1];
      const prevBar = rows[rows.length - 2];
      if (curBar.date === snap.date && prevBar.date < snap.date && prevBar.close > 0) {
        const diffRatio = Math.abs(prevBar.close - snapPrevClose) / snapPrevClose;
        if (Math.abs(prevBar.close - snapPrevClose) >= 0.01 && diffRatio < 0.008) {
          prevBar.close = snapPrevClose;
          if (prevBar.high < snapPrevClose) prevBar.high = snapPrevClose;
          if (prevBar.low > snapPrevClose) prevBar.low = snapPrevClose;
          const prevPrev = rows.length >= 3 ? rows[rows.length - 3] : null;
          if (prevPrev && prevPrev.close > 0) {
            prevBar.chg_pct = Number((((prevBar.close - prevPrev.close) / prevPrev.close) * 100).toFixed(2));
          }
          const hv = computeLatestHv(rows, 20);
          if (hv != null) curBar.hv = hv;
          changed = true;
        }
      }
    }
    return changed;
  }

  const CME_MONTH_CODE_MAP = {
    F: "01", G: "02", H: "03", J: "04", K: "05", M: "06",
    N: "07", Q: "08", U: "09", V: "10", X: "11", Z: "12",
  };

  /** Live auto-detection of current COMEX GC & SHFE AU main continuous contracts (主连) via Eastmoney */
  async function fetchLiveMainContracts() {
    if (!state.data) return;
    const emHosts = ["push2.eastmoney.com", "push2delay.eastmoney.com"];

    async function queryMarket(fs, pz) {
      for (const host of emHosts) {
        const url =
          `https://${host}/api/qt/clist/get?pn=1&pz=${pz}&po=1&np=1&fltt=2&invt=2` +
          `&fid=f5&fs=${encodeURIComponent(fs)}&fields=f2,f5,f12,f18&_=${Date.now()}`;
        try {
          const resp = await fetchWithTimeout(url, 4000);
          if (resp.ok) {
            const j = await resp.json();
            if (j && j.data && Array.isArray(j.data.diff) && j.data.diff.length) {
              return j.data.diff;
            }
          }
        } catch (err) {
          if (!err || err.name !== "AbortError") {
            try {
              const j = await fetchJsonp(url, 3500);
              if (j && j.data && Array.isArray(j.data.diff) && j.data.diff.length) {
                return j.data.diff;
              }
            } catch (_) {}
          }
        }
      }
      return [];
    }

    const [rows101, rows113] = await Promise.all([queryMarket("m:101", 60), queryMarket("m:113", 100)]);
    let changedQuote = false;
    let changedControls = false;
    let switchedActive = false;

    // 1. Detect COMEX Gold GC main contract (match GC00Y -> GC27G => "2702")
    if (rows101.length) {
      let ref = null;
      const cands = [];
      rows101.forEach((r) => {
        const code = String(r.f12 || "").trim().toUpperCase();
        const p = Number(r.f2) || 0;
        const vol = Number(r.f5) || 0;
        const prev = Number(r.f18) || 0;
        if (code === "GC00Y") {
          ref = { p, vol, prev };
          return;
        }
        const m = code.match(/^GC(\d{2})([FGHJKMNQUVXZ])$/);
        if (m && CME_MONTH_CODE_MAP[m[2]]) {
          cands.push({ yymm: `${m[1]}${CME_MONTH_CODE_MAP[m[2]]}`, p, vol, prev });
        }
      });
      if (cands.length) {
        let best = null;
        if (ref && ref.vol > 0) {
          const exact = cands.filter((c) => c.vol === ref.vol && (!(ref.p > 0) || Math.abs(c.p - ref.p) <= 0.5));
          if (exact.length) best = exact.sort((a, b) => b.vol - a.vol)[0].yymm;
        }
        if (!best && ref && ref.prev > 0) {
          const byPrev = cands.filter((c) => Math.abs(c.prev - ref.prev) <= 0.2 && c.vol > 0);
          if (byPrev.length) best = byPrev.sort((a, b) => b.vol - a.vol)[0].yymm;
        }
        if (!best) best = cands.sort((a, b) => b.vol - a.vol)[0].yymm;
        if (best) {
          state.liveMainCme = best;
          if (state.data.quotes && state.data.quotes.gc && state.data.quotes.gc.main_contract !== best) {
            state.data.quotes.gc.main_contract = best;
            changedQuote = true;
          }
          const cmeDs = state.cmeLocal || state.data.cme_options;
          if (cmeDs && cmeDs.contracts && cmeDs.contracts[best] && cmeDs.default_contract !== best) {
            cmeDs.default_contract = best;
            changedControls = true;
            if (state.source === "cme" && !state.userPickedContract) {
              state.contractCode = best;
              state.wingActiveStrike = null;
              switchedActive = true;
            }
          }
        }
      }
    }

    // 2. Detect SHFE Gold AU main contract (match aum -> au2702)
    if (rows113.length) {
      let ref = null;
      const cands = [];
      rows113.forEach((r) => {
        const code = String(r.f12 || "").trim().toLowerCase();
        const p = Number(r.f2) || 0;
        const vol = Number(r.f5) || 0;
        const prev = Number(r.f18) || 0;
        if (code === "aum") {
          ref = { p, vol, prev };
          return;
        }
        if (/^au\d{4}$/.test(code)) {
          cands.push({ code, p, vol, prev });
        }
      });
      if (cands.length) {
        let best = null;
        if (ref && ref.vol > 0) {
          const exact = cands.filter((c) => c.vol === ref.vol && (!(ref.p > 0) || Math.abs(c.p - ref.p) <= 0.5));
          if (exact.length) best = exact.sort((a, b) => b.vol - a.vol)[0].code;
        }
        if (!best && ref && ref.prev > 0) {
          const byPrev = cands.filter((c) => Math.abs(c.prev - ref.prev) <= 0.1 && c.vol > 0);
          if (byPrev.length) best = byPrev.sort((a, b) => b.vol - a.vol)[0].code;
        }
        if (!best) best = cands.sort((a, b) => b.vol - a.vol)[0].code;
        if (best) {
          state.liveMainShfe = best;
          const shortCode = best.replace(/^au/i, "");
          if (state.data.quotes && state.data.quotes.au0 && state.data.quotes.au0.main_contract !== shortCode) {
            state.data.quotes.au0.main_contract = shortCode;
            changedQuote = true;
          }
          const shfeDs = state.data.shfe_options;
          if (shfeDs && shfeDs.contracts && shfeDs.contracts[best] && shfeDs.default_contract !== best) {
            shfeDs.default_contract = best;
            changedControls = true;
            if (state.source === "shfe" && !state.userPickedContract) {
              state.contractCode = best;
              state.wingActiveStrike = null;
              switchedActive = true;
            }
          }
        }
      }
    }

    if (changedQuote) renderQuotes();
    if (changedControls) renderContractControls();
    if (switchedActive) renderWingPanel(true);
  }

  async function fetchLiveQuotes(manual = false) {
    if (!state.data || !state.data.quotes) return;
    if (state.liveInFlight && !manual) return;
    if (state.liveRetryTimer) {
      clearTimeout(state.liveRetryTimer);
      state.liveRetryTimer = null;
    }
    if (manual) state.liveRetryCount = 0;

    state.liveInFlight = true;
    const btn = document.getElementById("btn-refresh-live");
    if (manual && btn) btn.textContent = "刷新中...";

    try {
      const isFirstLive = !state.liveStatus;
      let updated = false;
      const q = state.data.quotes;
      const prevGc = q.gc.price;
      const prevAu = q.au0.price;
      const prevAutd = q.autd.price;

      // Dynamically include every active SHFE option underlying contract (e.g. 113.au2701, 113.au2702...)
      const shfeContracts = (state.data.shfe_options && state.data.shfe_options.contracts) || {};
      const shfeCodes = Object.keys(shfeContracts).filter((c) => /^au\d{4}$/i.test(c));
      const secids = [
        "1.518880",
        "113.aum",
        "118.AUTD",
        "122.XAU",
        "101.GC00Y",
        "133.USDCNH",
        ...shfeCodes.map((c) => `113.${c.toLowerCase()}`),
      ].join(",");

      const liveShfePrices = {};
      const liveCandles = {};
      const got = {
        etf518880: false,
        shfe: false,
        autd: false,
        xau: false,
        gc: false,
        fx: false,
      };

      // Tier 1: Eastmoney batch real-time quotes (2 quick rounds across push2 + push2delay, timeout-bounded)
      const emHosts = ["push2.eastmoney.com", "push2delay.eastmoney.com"];
      let emJson = null;
      for (let round = 0; round < 2 && !emJson; round++) {
        if (round > 0) await sleepMs(260);
        for (const host of emHosts) {
          const baseUrl =
            `https://${host}/api/qt/ulist.np/get?fltt=2&invt=2` +
            `&fields=f2,f3,f4,f5,f12,f15,f16,f17,f18,f124&secids=${encodeURIComponent(secids)}&_=${Date.now()}_${round}`;
          try {
            const resp = await fetchWithTimeout(baseUrl, 4000);
            if (resp.ok) {
              const j = await resp.json();
              if (j && j.data && j.data.diff && j.data.diff.length) {
                emJson = j;
                break;
              }
            }
          } catch (err) {
            if (!err || err.name !== "AbortError") {
              try {
                const j = await fetchJsonp(baseUrl, 3500);
                if (j && j.data && j.data.diff && j.data.diff.length) {
                  emJson = j;
                  break;
                }
              } catch (_) {}
            }
          }
        }
      }

      if (emJson) {
        const items = (emJson.data && emJson.data.diff) || [];
        const validNum = (v) => v !== null && v !== undefined && v !== "-" && Number.isFinite(Number(v)) && Number(v) > 0;

        items.forEach((it) => {
          const code = String(it.f12 || "").toUpperCase();
          if (!validNum(it.f2)) return;
          const price = Number(it.f2);
          const chgPct = Number.isFinite(Number(it.f3)) ? Number(it.f3) : 0;
          const chg = Number.isFinite(Number(it.f4)) ? Number(it.f4) : 0;
          const volRaw = validNum(it.f5) ? Number(it.f5) : 0;
          const high = validNum(it.f15) ? Number(it.f15) : price;
          const low = validNum(it.f16) ? Number(it.f16) : price;
          const open = validNum(it.f17) ? Number(it.f17) : price;
          const prev = validNum(it.f18) ? Number(it.f18) : price - chg;
          const tsSec = validNum(it.f124) ? Number(it.f124) : 0;

          if (code === "518880") {
            q.etf518880.price = price;
            q.etf518880.change = chg;
            q.etf518880.change_pct = chgPct;
            q.etf518880.open = open;
            q.etf518880.high = high;
            q.etf518880.low = low;
            q.etf518880.prev_close = prev;
            liveCandles.etf518880 = {
              date: getLiveTradeDate("etf518880", tsSec),
              open,
              high,
              low,
              price,
              prevClose: prev,
              chgPct,
              volume: Math.round(volRaw * 100), // Eastmoney ETF f5 is in lots (100 shares/lot)
            };
            got.etf518880 = true;
            updated = true;
          } else if (code === "AUM") {
            q.au0.price = price;
            q.au0.change = chg;
            q.au0.change_pct = chgPct;
            q.au0.open = open;
            q.au0.high = high;
            q.au0.low = low;
            q.au0.prev_close = prev;
            q.au0.prev_settle = Number((price - chg).toFixed(2));
            liveCandles.shfe = {
              date: getLiveTradeDate("shfe", tsSec),
              open,
              high,
              low,
              price,
              prevClose: Number((price - chg).toFixed(2)),
              chgPct,
              volume: Math.round(volRaw),
            };
            got.shfe = true;
            updated = true;
          } else if (code === "AUTD") {
            q.autd.price = price;
            q.autd.change = chg;
            q.autd.change_pct = chgPct;
            q.autd.high = high;
            q.autd.low = low;
            q.autd.prev_close = prev;
            got.autd = true;
            updated = true;
          } else if (code === "XAU") {
            q.xau.price = price;
            q.xau.change = chg;
            q.xau.change_pct = chgPct;
            q.xau.open = open;
            q.xau.high = high;
            q.xau.low = low;
            q.xau.prev_close = prev;
            liveCandles.xau = {
              date: getLiveTradeDate("gc", tsSec),
              open,
              high,
              low,
              price,
              prevClose: prev,
              chgPct,
              volume: 0,
            };
            got.xau = true;
            updated = true;
          } else if (code === "GC00Y") {
            q.gc.price = price;
            q.gc.change = chg;
            q.gc.change_pct = chgPct;
            q.gc.open = open;
            q.gc.high = high;
            q.gc.low = low;
            q.gc.prev_close = prev;
            liveCandles.gc = {
              date: getLiveTradeDate("gc", tsSec),
              open,
              high,
              low,
              price,
              prevClose: prev,
              chgPct,
              volume: Math.round(volRaw),
            };
            got.gc = true;
            updated = true;
          } else if (code === "USDCNH") {
            if (price > 4 && price < 12) {
              q.usdcny = price;
              if (state.data.conversions) state.data.conversions.usdcny = price;
              state.liveFx = true;
              got.fx = true;
              updated = true;
            }
          } else if (/^AU\d{4}$/.test(code)) {
            liveShfePrices[code.toLowerCase()] = price;
            updated = true;
          }
        });
      }

      // Tier 2: Eastmoney push2his parallel backup cluster when push2/push2delay returned 502 or missed core items
      const hisTasks = [];
      if (!got.etf518880) hisTasks.push({ key: "etf518880", secid: "1.518880" });
      if (!got.shfe) hisTasks.push({ key: "shfe", secid: "113.aum" });
      if (!got.autd) hisTasks.push({ key: "autd", secid: "118.AUTD" });
      if (!got.xau) hisTasks.push({ key: "xau", secid: "122.XAU" });
      if (!got.gc) hisTasks.push({ key: "gc", secid: "101.GC00Y" });
      if (!got.fx) hisTasks.push({ key: "fx", secid: "133.USDCNH" });

      if (hisTasks.length) {
        // Also fetch the active/default SHFE option underlying contract if push2 batch missed it
        const activeShfe =
          state.source === "shfe" && state.contractCode && /^au\d{4}$/i.test(state.contractCode)
            ? state.contractCode.toLowerCase()
            : state.data.shfe_options && /^au\d{4}$/i.test(String(state.data.shfe_options.default_contract || ""))
            ? String(state.data.shfe_options.default_contract).toLowerCase()
            : null;
        if (activeShfe && !(liveShfePrices[activeShfe] > 0)) {
          hisTasks.push({ key: `shfe_${activeShfe}`, secid: `113.${activeShfe}`, shfeCode: activeShfe });
        }

        const results = await Promise.allSettled(
          hisTasks.map(async (t) => ({ task: t, data: await fetchPush2HisQuote(t.secid, 4500) }))
        );
        results.forEach((res) => {
          if (res.status !== "fulfilled" || !res.value || !res.value.data) return;
          const { task, data: d } = res.value;
          if (task.key === "etf518880") {
            q.etf518880.price = d.price;
            q.etf518880.change = d.chg;
            q.etf518880.change_pct = d.chgPct;
            q.etf518880.open = d.open;
            q.etf518880.high = d.high;
            q.etf518880.low = d.low;
            q.etf518880.prev_close = d.prev;
            liveCandles.etf518880 = {
              date: d.date,
              open: d.open,
              high: d.high,
              low: d.low,
              price: d.price,
              prevClose: d.prev,
              chgPct: d.chgPct,
              volume: Math.round(d.volRaw * 100),
            };
            got.etf518880 = true;
            updated = true;
          } else if (task.key === "shfe") {
            q.au0.price = d.price;
            q.au0.change = d.chg;
            q.au0.change_pct = d.chgPct;
            q.au0.open = d.open;
            q.au0.high = d.high;
            q.au0.low = d.low;
            q.au0.prev_close = d.prev;
            liveCandles.shfe = {
              date: d.date,
              open: d.open,
              high: d.high,
              low: d.low,
              price: d.price,
              prevClose: d.prev,
              chgPct: d.chgPct,
              volume: Math.round(d.volRaw),
            };
            got.shfe = true;
            updated = true;
          } else if (task.key === "autd") {
            q.autd.price = d.price;
            q.autd.change = d.chg;
            q.autd.change_pct = d.chgPct;
            q.autd.high = d.high;
            q.autd.low = d.low;
            q.autd.prev_close = d.prev;
            got.autd = true;
            updated = true;
          } else if (task.key === "xau") {
            q.xau.price = d.price;
            q.xau.change = d.chg;
            q.xau.change_pct = d.chgPct;
            q.xau.open = d.open;
            q.xau.high = d.high;
            q.xau.low = d.low;
            q.xau.prev_close = d.prev;
            liveCandles.xau = {
              date: d.date,
              open: d.open,
              high: d.high,
              low: d.low,
              price: d.price,
              prevClose: d.prev,
              chgPct: d.chgPct,
              volume: 0,
            };
            got.xau = true;
            updated = true;
          } else if (task.key === "gc") {
            q.gc.price = d.price;
            q.gc.change = d.chg;
            q.gc.change_pct = d.chgPct;
            q.gc.open = d.open;
            q.gc.high = d.high;
            q.gc.low = d.low;
            q.gc.prev_close = d.prev;
            liveCandles.gc = {
              date: d.date,
              open: d.open,
              high: d.high,
              low: d.low,
              price: d.price,
              prevClose: d.prev,
              chgPct: d.chgPct,
              volume: Math.round(d.volRaw),
            };
            got.gc = true;
            updated = true;
          } else if (task.key === "fx") {
            if (d.price > 4 && d.price < 12) {
              q.usdcny = d.price;
              if (state.data.conversions) state.data.conversions.usdcny = d.price;
              state.liveFx = true;
              got.fx = true;
              updated = true;
            }
          } else if (task.shfeCode) {
            liveShfePrices[task.shfeCode] = d.price;
            updated = true;
          }
        });
      }

      // Tier 3: Independent Tencent qt.gtimg.cn backup (CORS: *) if any of ETF / XAU / GC / FX is still missing
      if (!got.etf518880 || !got.xau || !got.gc || !got.fx) {
        const qq = await fetchTencentFallbackQuotes(4500);
        if (!got.etf518880 && qq.etf518880) {
          const d = qq.etf518880;
          q.etf518880.price = d.price;
          q.etf518880.change = d.chg;
          q.etf518880.change_pct = d.chgPct;
          q.etf518880.open = d.open;
          q.etf518880.high = d.high;
          q.etf518880.low = d.low;
          q.etf518880.prev_close = d.prev;
          liveCandles.etf518880 = {
            date: d.date,
            open: d.open,
            high: d.high,
            low: d.low,
            price: d.price,
            prevClose: d.prev,
            chgPct: d.chgPct,
            volume: d.volume,
          };
          got.etf518880 = true;
          updated = true;
        }
        if (!got.gc && qq.gc) {
          const d = qq.gc;
          q.gc.price = d.price;
          q.gc.change = d.chg;
          q.gc.change_pct = d.chgPct;
          q.gc.open = d.open;
          q.gc.high = d.high;
          q.gc.low = d.low;
          q.gc.prev_close = d.prev;
          liveCandles.gc = {
            date: d.date,
            open: d.open,
            high: d.high,
            low: d.low,
            price: d.price,
            prevClose: d.prev,
            chgPct: d.chgPct,
            volume: 0,
          };
          got.gc = true;
          updated = true;
        }
        if (!got.xau && qq.xau) {
          const d = qq.xau;
          q.xau.price = d.price;
          q.xau.change = d.chg;
          q.xau.change_pct = d.chgPct;
          q.xau.open = d.open;
          q.xau.high = d.high;
          q.xau.low = d.low;
          q.xau.prev_close = d.prev;
          liveCandles.xau = {
            date: d.date,
            open: d.open,
            high: d.high,
            low: d.low,
            price: d.price,
            prevClose: d.prev,
            chgPct: d.chgPct,
            volume: 0,
          };
          got.xau = true;
          updated = true;
        }
        if (!got.fx && qq.fx > 4 && qq.fx < 12) {
          q.usdcny = qq.fx;
          if (state.data.conversions) state.data.conversions.usdcny = qq.fx;
          state.liveFx = true;
          got.fx = true;
          updated = true;
        }
      }

      // Tier 4: Final international XAU fallback via Gold-API (CORS: *) if XAU still missing
      if (!got.xau) {
        try {
          const r2 = await fetchWithTimeout("https://api.gold-api.com/price/XAU", 4500);
          if (r2.ok) {
            const j2 = await r2.json();
            if (j2 && Number(j2.price) > 0) {
              const p = Number(j2.price);
              q.xau.price = Number(p.toFixed(2));
              if (q.xau.prev_close > 0) {
                q.xau.change = Number((p - q.xau.prev_close).toFixed(2));
                q.xau.change_pct = Number(((q.xau.change / q.xau.prev_close) * 100).toFixed(2));
              }
              got.xau = true;
              updated = true;
            }
          }
        } catch (_) {}
      }

      if (updated) {
        q.cn_basis = Number((q.au0.price - q.autd.price).toFixed(2));
        q.intl_basis = Number((q.gc.price - q.xau.price).toFixed(2));

        // Sync latest live futures price into BOTH CME and SHFE option contracts!
        if (state.data.cme_options && state.data.cme_options.contracts) {
          Object.values(state.data.cme_options.contracts).forEach((c) => {
            c.underlying_price = q.gc.price;
          });
        }
        if (state.data.shfe_options) {
          state.data.shfe_options.underlying_price = q.au0.price;
          state.data.shfe_options.spot_price = q.autd.price;
          Object.entries(shfeContracts).forEach(([code, c]) => {
            const exactLive = liveShfePrices[code.toLowerCase()];
            if (exactLive > 0) {
              c.futures_price = exactLive;
            } else if (q.au0.price > 0) {
              c.futures_price = q.au0.price;
            }
          });
        }

        // Sync real-time K-line candles + live 20D HV for ETF 518880, XAU, SHFE AU, and COMEX GC
        let trendChanged = false;
        if (liveCandles.etf518880 && upsertLiveTrendBar("etf518880", liveCandles.etf518880)) trendChanged = true;
        if (liveCandles.xau && upsertLiveTrendBar("xau", liveCandles.xau)) trendChanged = true;
        if (liveCandles.shfe && upsertLiveTrendBar("shfe", liveCandles.shfe)) trendChanged = true;
        if (liveCandles.gc && upsertLiveTrendBar("gc", liveCandles.gc)) trendChanged = true;

        const now = new Date();
        state.liveStatus = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
        renderQuotes();
        refreshConverterOnLiveTick();

        // Re-render wing panel silently on first live quote sync, or whenever price/basis moved
        if (
          isFirstLive ||
          manual ||
          Math.abs(q.gc.price - prevGc) >= 0.3 ||
          Math.abs(q.au0.price - prevAu) >= 0.05 ||
          Math.abs(q.autd.price - prevAutd) >= 0.05
        ) {
          renderWingPanel(true);
        }

        // Silently update K-line & 20D HV charts in-place without flicker (option charts 3 & 4 stay post-close only)
        if (trendChanged || isFirstLive || manual) {
          renderTrendChart1(true);
          renderTrendChart2(true);
        }
      }

      // Fast automatic retry (1.5s -> 3.5s -> 7s) if any of the 4 core K-line instruments missed live quotes
      const allCoreReady = got.etf518880 && got.shfe && got.xau && got.gc;
      if (allCoreReady) {
        state.liveRetryCount = 0;
      } else if (state.liveRetryCount < 3 && document.visibilityState === "visible") {
        const retryDelays = [1500, 3500, 7000];
        const delayMs = retryDelays[state.liveRetryCount] || 5000;
        state.liveRetryCount += 1;
        state.liveRetryTimer = setTimeout(() => {
          state.liveRetryTimer = null;
          if (document.visibilityState === "visible") {
            fetchLiveQuotes(false);
          }
        }, delayMs);
      }
    } finally {
      state.liveInFlight = false;
      if (manual && btn) btn.textContent = "刷新行情";
    }
  }

  function startLivePolling() {
    if (state.liveTimer) clearInterval(state.liveTimer);
    // Refresh live prices every 30 seconds only when tab is active/visible
    state.liveTimer = setInterval(() => {
      if (document.visibilityState === "visible") {
        state.liveRetryCount = 0;
        fetchLiveQuotes(false);
      }
    }, 30000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        state.liveRetryCount = 0;
        fetchLiveQuotes(false);
      }
    });
  }

  // ---------- Event Wiring ----------
  function bindEvents() {
    document.querySelectorAll(".source-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const src = btn.dataset.source;
        if (src === state.source) return;
        state.source = src;
        state.contractCode = null;
        state.userPickedContract = false;
        state.wingActiveStrike = null;
        state.unitMode = UNIT_CONFIG[src][0].id;

        document.querySelectorAll(".source-btn").forEach((b) =>
          b.classList.toggle("active", b.dataset.source === src)
        );

        if (src === "cme") {
          state.t1Series = "gc";
          state.t2Source = "gc";
          state.t34Source = "cme";
        } else {
          state.t1Series = "shfe";
          state.t2Source = "shfe";
          state.t34Source = "shfe";
        }
        syncMiniTabs();
        renderContractControls();
        renderWingPanel();
        renderTrendChart1();
        renderTrendChart2();
        renderTrendCharts3And4();
      });
    });

    document.getElementById("contract-select").addEventListener("change", (e) => {
      state.userPickedContract = true;
      state.contractCode = e.target.value;
      state.wingActiveStrike = null;
      renderContractControls();
      renderWingPanel();
    });

    const minSlider = document.getElementById("strike-min");
    const maxSlider = document.getElementById("strike-max");
    const onDualRangeInput = (changedSide) => {
      const ds = getActiveOptionDataset();
      const contract = ds && ds.contracts && ds.contracts[state.contractCode];
      if (!contract || !contract.strikes || !contract.strikes.length) return;
      const q = state.data.quotes;
      const rawSpot =
        state.source === "shfe"
          ? (contract.futures_price || q.au0.price)
          : (contract.underlying_price || q.gc.price);
      const rangeKey = `${state.source}:${state.contractCode}`;
      const anchorSpot =
        state.strikeRange && state.strikeRange.key === rangeKey && state.strikeRange.anchorSpot > 0
          ? state.strikeRange.anchorSpot
          : rawSpot;
      const pool = getSliderStrikes(contract.strikes, anchorSpot, contract, state.source);
      const maxPossible = Math.max(0, pool.length - 1);
      const minGap = Math.min(state.source === "cme" ? 10 : MIN_STRIKE_GAP, maxPossible);
      let minVal = Number(minSlider.value);
      let maxVal = Number(maxSlider.value);
      if (changedSide === "min" && minVal > maxVal - minGap) {
        minVal = Math.max(0, maxVal - minGap);
        minSlider.value = String(minVal);
      } else if (changedSide === "max" && maxVal < minVal + minGap) {
        maxVal = Math.min(maxPossible, minVal + minGap);
        maxSlider.value = String(maxVal);
      }
      state.wingActiveStrike = null;
      state.strikeRange = {
        key: rangeKey,
        anchorSpot,
        minIdx: minVal,
        maxIdx: maxVal,
      };
      renderWingPanel(true);
    };
    minSlider.addEventListener("input", () => onDualRangeInput("min"));
    maxSlider.addEventListener("input", () => onDualRangeInput("max"));

    document.getElementById("btn-range-reset").addEventListener("click", () => {
      state.wingActiveStrike = null;
      state.strikeRange = null;
      renderWingPanel(true);
    });

    document.querySelectorAll("#t1-tabs .mini-tab").forEach((b) => {
      b.addEventListener("click", () => {
        state.t1Series = b.dataset.series;
        syncMiniTabs();
        renderTrendChart1();
      });
    });

    document.querySelectorAll("#t2-tabs .mini-tab").forEach((b) => {
      b.addEventListener("click", () => {
        state.t2Source = b.dataset.vol;
        syncMiniTabs();
        renderTrendChart2();
      });
    });

    document.querySelectorAll("#t3-tabs .mini-tab").forEach((b) => {
      b.addEventListener("click", () => {
        state.t34Source = b.dataset.opt;
        syncMiniTabs();
        renderTrendCharts3And4();
      });
    });

    const openCmeModal = () => {
      document.getElementById("cme-parse-msg").innerHTML = "";
      document.getElementById("modal-cme").classList.add("open");
    };
    document.getElementById("btn-open-cme").addEventListener("click", openCmeModal);
    document.getElementById("btn-empty-open-cme").addEventListener("click", openCmeModal);
    document.getElementById("btn-refresh-live").addEventListener("click", () => {
      fetchLiveQuotes(true);
      fetchLiveMainContracts();
    });

    document.getElementById("btn-open-guide").addEventListener("click", () => {
      document.getElementById("modal-guide").classList.add("open");
    });
    document.querySelectorAll("[data-close]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.getElementById(btn.dataset.close).classList.remove("open");
      });
    });
    document.querySelectorAll(".modal-backdrop").forEach((bg) => {
      bg.addEventListener("click", (e) => {
        if (e.target === bg) bg.classList.remove("open");
      });
    });

    const msgEl = document.getElementById("cme-parse-msg");
    document.getElementById("btn-parse-cme-paste").addEventListener("click", () => {
      const txt = document.getElementById("cme-paste-input").value;
      const customLabel = document.getElementById("cme-contract-label").value || "192-OG";
      try {
        const parsed = parseCmeText(txt, customLabel);
        applyImportedCme(parsed, msgEl);
      } catch (err) {
        msgEl.innerHTML = `<span class="up">解析失败：${err.message}</span>`;
      }
    });

    const dropZone = document.getElementById("cme-drop-zone");
    const fileInput = document.getElementById("cme-file-input");

    const handleFile = (file) => {
      if (!file) return;
      const isExcel = /\.(xls|xlsx)$/i.test(file.name);
      const reader = new FileReader();
      reader.onload = () => {
        try {
          if (isExcel) {
            const parsed = parseCmeXlsArrayBuffer(reader.result, file.name);
            applyImportedCme(parsed, msgEl, file);
          } else {
            const customLabel =
              document.getElementById("cme-contract-label").value ||
              file.name.replace(/\.[^.]+$/, "");
            const parsed = parseCmeText(String(reader.result || ""), customLabel);
            applyImportedCme(parsed, msgEl, file);
          }
        } catch (err) {
          msgEl.innerHTML = `<span class="up">解析失败：${err.message}</span>`;
        }
      };
      if (isExcel) reader.readAsArrayBuffer(file);
      else reader.readAsText(file, "utf-8");
    };

    dropZone.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", (e) => handleFile(e.target.files[0]));
    dropZone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropZone.classList.add("dragover");
    });
    dropZone.addEventListener("dragleave", () => dropZone.classList.remove("dragover"));
    dropZone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropZone.classList.remove("dragover");
      handleFile(e.dataTransfer.files[0]);
    });

    // 3-Way Gold Price Converter events (strict decimal precision + exact step buttons & arrow keys)
    Object.entries(CONV_FIELD_SPEC).forEach(([driver, spec]) => {
      const el = document.getElementById(spec.elId);
      if (!el) return;
      el.addEventListener("input", () => {
        const cleaned = sanitizeDecimalStr(el.value, spec.maxDec);
        if (cleaned !== el.value) el.value = cleaned;
        state.convCustom = true;
        state.convDriver = driver;
        recalcConverterFrom(driver, true);
      });
      el.addEventListener("keydown", (e) => {
        if (e.key === "ArrowUp") {
          e.preventDefault();
          stepConverterField(driver, 1);
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          stepConverterField(driver, -1);
        }
      });
    });

    document.querySelectorAll(".conv-step-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const driver = btn.dataset.convStep;
        const dir = Number(btn.dataset.dir) || 1;
        stepConverterField(driver, dir);
      });
    });

    const convPremEl = document.getElementById("conv-use-premium");
    if (convPremEl) {
      convPremEl.addEventListener("change", (e) => {
        state.convUsePremium = Boolean(e.target.checked);
        if (state.convCustom && state.convDriver) {
          recalcConverterFrom(state.convDriver, true);
        } else if (!state.convUsePremium) {
          // Preview pure-FX theoretical price driven by current live XAU
          state.convCustom = true;
          state.convDriver = "xau";
          recalcConverterFrom("xau", true);
        } else {
          syncConverterToLive();
        }
      });
    }

    const convSyncBtn = document.getElementById("btn-conv-sync");
    if (convSyncBtn) {
      convSyncBtn.addEventListener("click", () => syncConverterToLive());
    }

    let resizeTimer = null;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        Object.values(charts).forEach((c) => c && c.resize());
      }, 120);
    });
  }

  function syncMiniTabs() {
    document.querySelectorAll("#t1-tabs .mini-tab").forEach((b) =>
      b.classList.toggle("active", b.dataset.series === state.t1Series)
    );
    document.querySelectorAll("#t2-tabs .mini-tab").forEach((b) =>
      b.classList.toggle("active", b.dataset.vol === state.t2Source)
    );
    document.querySelectorAll("#t3-tabs .mini-tab").forEach((b) =>
      b.classList.toggle("active", b.dataset.opt === state.t34Source)
    );
  }

  // ---------- Bootstrap ----------
  async function init() {
    bindEvents();
    try {
      const resp = await fetch(`./data/dashboard.json?t=${Date.now()}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      state.data = await resp.json();

      // If repo has no server-parsed CME file yet, restore any browser-saved local CME import
      if (!state.data.cme_options) {
        try {
          const savedCme = localStorage.getItem(CME_STORAGE_KEY);
          if (savedCme) state.cmeLocal = JSON.parse(savedCme);
        } catch (_) {}
      }

      // Default to CME COMEX Gold Options when CME data is present, else SHFE
      if (state.data.cme_options || state.cmeLocal) {
        state.source = "cme";
        state.unitMode = "raw";
        state.t1Series = "gc";
        state.t2Source = "gc";
        state.t34Source = "cme";
      } else {
        state.source = "shfe";
        state.unitMode = "raw";
        state.t1Series = "shfe";
        state.t2Source = "shfe";
        state.t34Source = "shfe";
      }

      document.querySelectorAll(".source-btn").forEach((b) =>
        b.classList.toggle("active", b.dataset.source === state.source)
      );

      renderQuotes();
      syncConverterToLive();
      syncMiniTabs();
      renderContractControls();
      renderWingPanel();
      renderTrendChart1();
      renderTrendChart2();
      renderTrendCharts3And4();

      // Immediately pull live real-time prices & live futures main contracts in browser, then poll every 30s
      fetchLiveQuotes(false);
      fetchLiveMainContracts();
      startLivePolling();
    } catch (err) {
      document.getElementById("updated-at").textContent = "数据加载失败";
      const noticeEl = document.getElementById("wing-notice");
      noticeEl.textContent = `无法读取 data/dashboard.json（${err.message}）。如果在本地直接双击 HTML 打开，请改用 preview.bat 启动本地服务，或部署到 GitHub Pages 访问。`;
      noticeEl.classList.add("show");
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
